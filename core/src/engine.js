// AI群聊核心引擎：调度、成本/预算、上下文、停止、成员管理。
// 平台无关：存储、fetch、key 全部注入，不依赖 DSH 或任何宿主，
// Node / 浏览器（手机 PWA）/ mock 测试共用同一份代码。
//
// createGroupChat({
//   members,               // 初始成员（存储里有存档时以存档为准）
//   storage,               // 存储适配器，默认内存版（见 storage-memory.js 接口）
//   getApiKey(member),     // 取 key：Node 外壳读环境变量，PWA 读本机存储
//   fetchImpl,             // 默认 globalThis.fetch，可注入 mock
//   maxTokensPerMember, timeoutMs, showThinking,
//   monthlyBudgetTokens,   // 月度上限，0 = 不限
//   contextMaxPrior, contextMaxCharsPerReply,
// })
//
// 返回 { discuss, check, manageMembers, stop, listMembers, monthlyUsage,
//        previewEstimate, listUnknown, reconcileUnknown }
//
// 预算口径：每次真实发送（含 429 重试、空回复重试）前按
// estimate=prompt 估计+maxTokens 向账本预留月度额度，限额不足不发送；
// 每次尝试结束结算实际用量。请求状态未确认（已发出无响应）与结算
// 写入失败转待处理的金额按预留估值记一笔带唯一 id 的待核对，
// 有限月限时跨场次占用额度（已结算+预留+待核对+新预留不超限），
// listUnknown 查明细、reconcileUnknown 按 id 核销（charge 按实际
// 入账/release 释放，重复核销不重复计）。账本损坏/无法可靠写入且
// 有有限月限时暂停新请求并明确报错（ledgerError，
// monthlyUsedTokens=null 表示未知），不回退空账放行；无限额时可
// 继续但带警告。付费确认仅布尔 true 算已确认，字符串/数字/对象/
// 缺失一律未确认；previewEstimate 与 discuss 共用同一计划构建
// （立场/轮数/人设/实际名单），预览与执行预估一致。
// 停止口径：每场讨论独立本地取消状态，stop() 先置位本地再落盘，
// 落盘失败如实返回 persisted=false；每次发送前核查讨论未取消、
// 成员按原 ID 仍存在（有 ID 禁止同名回退）、启用、baseUrl/model
// 与确认快照一致；停用/删除/换址/换模型递增成员版本，发出 fetch
// 的同一同步步骤再核对取消标记+成员版本（中间不再 await），
// 不符不发送并标 skipped/stopped、释放预留。

import {
  MODES, isEnabled, resolveOnly, validateBaseUrl, ensureMemberIds,
  newMemberId, normalizeBaseUrl, memberVersion, bumpMemberVersion,
} from './members.js'
import { buildPriorContext, toMarkdown } from './context.js'
import { estimateDiscussion, estimateInputTokens, normalizeMonthlyLimit, monthKey } from './estimate.js'
import { callMember, checkMember, buildMessages } from './provider.js'
import {
  createMemoryStorage, validateUsageData, applyReserve, applySettle,
  applyReconcileUnknown, listUnknownRecords, newUnknownId, applySearchReserve,
} from './storage-memory.js'
import {
  normalizeSearchConfig, resolveSearchQueries, runSearchQuery,
  formatSearchContext, normalizeSearchResults, estimateSearchCost,
} from './search.js'

// 自定义适配器无 reserve/settle 时的兜底：按 storage 对象串行队列，
// 保证同一 storage 对象的多引擎读-改-写不互相覆盖。多个适配器共享
// 同一底层存储（如两个 localStorage 适配器）时兜底看不见彼此，
// 那种适配器必须自己实现 reserve/settle（内存/文件/PWA 版已实现）。
const fallbackQueues = new WeakMap()
function withFallbackQueue(storage, fn) {
  const prev = fallbackQueues.get(storage) ?? Promise.resolve()
  const task = prev.then(fn, fn)
  fallbackQueues.set(storage, task.catch(() => {}))
  return task
}

export function createGroupChat(config = {}) {
  const storage = config.storage ?? createMemoryStorage()
  const getApiKey = config.getApiKey ?? (() => undefined)
  // 月限配置边界规范化：数字字符串转数字，无法解析明确拒绝（零调用），
  // 绝不静默当不限——配置写成 "1" 曾绕过熔断（GPT v0.5.2 复审 04 项）
  const configuredLimitNorm = normalizeMonthlyLimit(config.monthlyBudgetTokens)
  const baseOpts = {
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
    showThinking: config.showThinking ?? false,
    monthlyBudgetTokens: configuredLimitNorm.ok ? configuredLimitNorm.limit : 0,
    contextMaxPrior: config.contextMaxPrior ?? 6,
    contextMaxCharsPerReply: config.contextMaxCharsPerReply ?? 2000,
    // 共享记忆：用户维护、全员可见，注入每位成员 system 提示；
    // 估算与实际发送同源（buildMessages 第三参），长记忆不漏算
    sharedMemory: typeof config.sharedMemory === 'string' ? config.sharedMemory : '',
  }
  const providerOpts = { ...baseOpts, getApiKey, fetchImpl: config.fetchImpl }
  // 联网搜索（本地版）：默认关。config.search 为引擎级默认，
  // discuss 的 search 参数可逐场开关/覆盖；key 经 getSearchApiKey
  // (provider) 注入（服务端读环境变量、PWA 读本机存储），
  // searchImpl 为 custom provider 的注入实现。
  const searchBase = config.search ?? {}
  const getSearchApiKey = config.getSearchApiKey ?? (() => undefined)
  const searchImpl = config.searchImpl

  let members = Array.isArray(config.members) ? [...config.members] : []
  let loaded = false
  const activeDiscussions = new Map() // discussionId -> { id, startedAt, cancelled }
  const cancelledIds = new Set() // stop(discussionId) 先于讨论注册/跨场次的本地取消
  // 删除墓碑：成员 id -> 删除时的版本+1。异步旧快照不得复活已删
  // 成员；同 id 重建的新成员版本高于墓碑，旧讨论计划版本低于
  // 墓碑被拦、新讨论计划正常放行。
  const memberTombstones = new Map()

  async function ensureLoaded() {
    if (loaded) return
    loaded = true
    const saved = await storage.loadMembers()
    if (Array.isArray(saved)) members = saved
    // 旧数据补发唯一 ID 并持久化：key 绑定（ID+授权地址）的前提
    if (ensureMemberIds(members)) await persistMembers()
  }
  // 发言前从存储刷新成员真相：讨论中途停用/删除/改地址要立刻生效，
  // 不能拿开场快照继续调用（存储无存档时保持内存名单）。
  // 合并口径防旧快照回滚：异步 loadMembers 读到的是调用时快照，
  // 挂起期间本机已停用/删除/换址/换模型（版本已递增）时，旧快照
  // 不得覆盖更新的内存状态——同 id 取版本高者，已删成员（墓碑
  // 版本更高）不复活。存储里真删除（其他引擎）时快照里没有该
  // 成员，照常生效（不做并集复活）。
  function mergeMembersSnapshot(saved) {
    ensureMemberIds(saved)
    const currentById = new Map(members.filter((m) => m.id).map((m) => [m.id, m]))
    const merged = []
    for (const m of saved) {
      const tombstone = m.id ? memberTombstones.get(m.id) : undefined
      if (tombstone !== undefined && memberVersion(m) < tombstone) continue
      const current = m.id ? currentById.get(m.id) : undefined
      merged.push(current && memberVersion(current) > memberVersion(m) ? current : m)
    }
    members = merged
    return members
  }
  async function refreshMembers() {
    try {
      const saved = await storage.loadMembers()
      if (Array.isArray(saved)) mergeMembersSnapshot(saved)
    } catch { /* 刷新失败用内存名单，不阻塞 */ }
  }
  // 同步读存储快照（发送最后一步用）：内存/文件/localStorage
  // 适配器 loadMembers/loadStop 本就是同步返回，可在不 await 的
  // 前提下拿到其他引擎/标签页/进程刚写入的真相；异步适配器
  // 不调用（挂起的旧快照正是要防的窗口，调用它也拿不到同步
  // 结果），退回内存版本+取消标记判定。同步函数却返回 Promise
  // 的适配器同样不等待、吞掉拒绝。
  const isAsyncFn = (fn) => fn?.constructor?.name === 'AsyncFunction'
  function syncStorageSnapshot() {
    if (isAsyncFn(storage.loadMembers)) return
    try {
      const saved = storage.loadMembers()
      if (Array.isArray(saved)) mergeMembersSnapshot(saved)
      else if (saved && typeof saved.catch === 'function') saved.catch(() => {})
    } catch { /* 同步读失败用内存名单 */ }
  }
  function syncStopMark() {
    if (isAsyncFn(storage.loadStop)) return null
    try {
      const mark = storage.loadStop()
      if (mark && typeof mark.catch === 'function') {
        mark.catch(() => {})
        return null
      }
      return mark ?? null
    } catch { return null }
  }
  const persistMembers = async () => {
    try { return Boolean(await storage.saveMembers(members)) } catch { return false }
  }

  // ---- 月度账本：预留/结算 ----
  async function loadUsage() {
    try {
      const r = await storage.loadUsage()
      if (r?.error || r?.data == null) {
        const error = r?.error ?? '月度用量账本不可读（适配器未返回数据），未回退空账。'
        return { data: null, warning: r?.warning ?? error, error }
      }
      const shapeError = validateUsageData(r.data)
      if (shapeError) return { data: null, warning: shapeError, error: shapeError }
      return { data: r.data, warning: r.warning ?? null, error: null }
    } catch (err) {
      const error = `月度用量账本读取失败（${err?.message ?? err}），未回退空账。`
      return { data: null, warning: error, error }
    }
  }

  // 适配器返回契约防御性映射：旧/自定义适配器自创的 reason 别名
  // （如 PWA 旧版 'budget'）统一成 insufficient / ledger_error，
  // 额度不足绝不误报成账本损坏（GPT v0.5.2 复审 C 项）。
  const normalizeReserveResult = (r) => {
    if (!r || r.ok) return r
    const reason = r.reason === 'insufficient' || r.reason === 'budget'
      ? 'insufficient' : 'ledger_error'
    return { ...r, reason }
  }
  // 旧同步适配器兼容：saveUsage 可同步返回也可返回 Promise，
  // 统一 try/await/catch，不对同步返回值调 .catch（复审 E 项）。
  const saveUsageCompat = async (data) => {
    try { return await storage.saveUsage(data) }
    catch (err) { return { ok: false, error: err?.message } }
  }

  async function reserveUsage(args) {
    if (typeof storage.reserveUsage === 'function') {
      try { return normalizeReserveResult(await storage.reserveUsage(args)) } catch (err) {
        return { ok: false, reason: 'ledger_error', used: null, reserved: null,
          error: `月度账本预留失败（${err?.message ?? err}），未发送。` }
      }
    }
    return withFallbackQueue(storage, async () => {
      const { data, error } = await loadUsage()
      if (error) return { ok: false, reason: 'ledger_error', used: null, reserved: null, error }
      const result = applyReserve(data, args)
      if (!result.ok) return result
      const saved = await saveUsageCompat(data)
      if (saved && saved.ok === false) {
        return { ok: false, reason: 'ledger_error', used: result.used,
          reserved: result.reserved - Math.max(0, Number(args.amount) || 0),
          error: saved.error ?? saved.warning ?? '月度账本写入失败，未发送。' }
      }
      return result
    })
  }

  async function settleUsage(args) {
    if (typeof storage.settleUsage === 'function') {
      try { return await storage.settleUsage(args) } catch (err) {
        return { ok: false, used: null, error: `月度账本结算失败（${err?.message ?? err}）。` }
      }
    }
    return withFallbackQueue(storage, async () => {
      const { data, error } = await loadUsage()
      if (error) return { ok: false, used: null, error }
      const result = applySettle(data, args)
      const saved = await saveUsageCompat(data)
      if (saved && saved.ok === false) {
        return { ok: false, used: null,
          error: saved.error ?? saved.warning ?? '月度账本写入失败，本次用量未能持久化累计。' }
      }
      return result
    })
  }

  // ---- 停止机制：每场独立本地取消状态 + 落盘标记防串话 ----
  function markMatches(mark, discussion) {
    if (!mark || typeof mark !== 'object') return false
    const ids = mark.discussionIds ?? (mark.discussionId ? [mark.discussionId] : [])
    if (ids.includes(discussion.id)) return true
    if (mark.discussionId === discussion.id) return true
    // 全停标记 / 旧版无 id 标记：讨论开始后写入的才算命中
    if ((mark.all || (!mark.discussionId && !ids.length))
      && typeof mark.ts === 'number' && mark.ts >= discussion.startedAt) return true
    return false
  }
  async function checkStop(discussion) {
    if (discussion.cancelled || cancelledIds.has(discussion.id)) return true
    let mark = null
    try { mark = await storage.loadStop() } catch { /* 读不到标记：靠本地状态 */ }
    if (!mark) return false
    if (markMatches(mark, discussion)) return true
    if (Array.isArray(mark.marks)) return mark.marks.some((m) => markMatches(m, discussion))
    return false
  }
  // 新讨论开始只清过期标记：近期标记可能正停着其他进程/引擎的讨论，
  // 清掉会让对方漏停；本场本地取消状态与落盘标记完全分离，永不清。
  // 旧标记对新讨论本就不命中（id 不符 / ts 早于 startedAt），不清也安全。
  async function clearStaleStopMark(discussion) {
    let mark = null
    try { mark = await storage.loadStop() } catch { return }
    if (!mark) return
    const marks = [mark, ...(Array.isArray(mark.marks) ? mark.marks : [])]
    for (const other of activeDiscussions.values()) {
      if (marks.some((m) => markMatches(m, other))) return
    }
    const newestTs = Math.max(...marks.map((m) => m.ts ?? 0))
    if (Date.now() - newestTs <= 30 * 60 * 1000) {
      // 全停标记与本场同毫秒写入多半是开场前的喊停（当时本场未注册），
      // 不误停本场；严格晚于 startedAt 的全停标记仍正常命中。
      if (!discussion.cancelled && newestTs === discussion.startedAt) {
        discussion.startedAt = newestTs + 1
      }
      return
    }
    try { await storage.clearStop() } catch { /* 清不掉也不阻塞讨论 */ }
  }

  // 成员与确认快照的一致性判定（同步）：按原 ID 仍存在（planned
  // 有 ID 时禁止同名回退，删除后同名重建不接旧话题）、版本未变
  // （停用/删除/换址/换模型都会递增版本）、启用、baseUrl/model
  // 与快照一致。返回拦截结果或 null（可发送）。
  function memberBlock(planned) {
    const tombstone = planned.id ? memberTombstones.get(planned.id) : undefined
    if (tombstone !== undefined && memberVersion(planned) < tombstone) {
      return { ok: false, skipped: true, reason: 'member_invalid',
        error: '讨论中途已被删除（成员版本已变更，同名新成员不接替），跳过未调用' }
    }
    const member = planned.id
      ? members.find((m) => m.id === planned.id)
      : members.find((m) => m.name === planned.name)
    if (!member) {
      return { ok: false, skipped: true, reason: 'member_invalid',
        error: planned.id
          ? '讨论中途已被删除（原成员 ID 不存在，同名新成员不接替），跳过未调用'
          : '讨论中途已被删除，跳过未调用' }
    }
    if (memberVersion(member) !== memberVersion(planned)) {
      return { ok: false, skipped: true, reason: 'member_invalid',
        error: !isEnabled(member)
          ? '讨论中途已被停用（成员版本已变更），跳过未调用'
          : '成员已变更（停用/换址/换模型，成员版本与确认快照不一致），跳过未调用；请重新预览确认后再聊' }
    }
    if (!isEnabled(member)) {
      return { ok: false, skipped: true, reason: 'member_invalid', error: '讨论中途已被停用，跳过未调用' }
    }
    if (normalizeBaseUrl(member.baseUrl) !== normalizeBaseUrl(planned.baseUrl)) {
      return { ok: false, skipped: true, reason: 'member_invalid',
        error: '接口地址已变更（与确认快照不一致），跳过未调用；请重新预览确认名单与地址后再聊' }
    }
    if (member.model !== planned.model) {
      return { ok: false, skipped: true, reason: 'member_invalid',
        error: '模型已变更（与确认快照不一致），跳过未调用；请重新预览确认后再聊' }
    }
    return null
  }

  // 每次发送前授权核查（异步版）：查停止标记、刷新成员真相后，
  // 再同步复查本地取消（刷新挂起期间 stop 已成功时 checkStop
  // 的旧结论作废）与成员版本/字段一致性。
  async function authorize(discussion, planned) {
    if (await checkStop(discussion)) {
      return { ok: false, stopped: true, reason: 'stopped', error: '已喊停，未再发起调用' }
    }
    await refreshMembers()
    if (discussion.cancelled || cancelledIds.has(discussion.id)) {
      return { ok: false, stopped: true, reason: 'stopped', error: '已喊停，未再发起调用' }
    }
    const block = memberBlock(planned)
    if (block) return block
    const member = planned.id
      ? members.find((m) => m.id === planned.id)
      : members.find((m) => m.name === planned.name)
    return { ok: true, member }
  }

  // 发送最后一步同步核对（provider 在发出 fetch 的同一同步步骤
  // 调用，中间不再 await）：本地取消标记 + 同步可读的停止标记 +
  // 成员版本/字段。异步旧快照挂起期间成功的 stop/disable/删除/
  // 换址/换模型在此必然命中（取消标记已置位或版本已递增），
  // 返回拦截结果，provider 零请求并释放预留。
  function finalCheckSync(discussion, planned) {
    if (discussion.cancelled || cancelledIds.has(discussion.id)) {
      return { stopped: true, reason: 'stopped', error: '已喊停，未再发起调用' }
    }
    const mark = syncStopMark()
    if (mark && (markMatches(mark, discussion)
      || (Array.isArray(mark.marks) && mark.marks.some((m) => markMatches(m, discussion))))) {
      return { stopped: true, reason: 'stopped', error: '已喊停，未再发起调用' }
    }
    syncStorageSnapshot()
    // 同步读期间本机 stop 可能已置位（适配器回调重入等），再查一次
    if (discussion.cancelled || cancelledIds.has(discussion.id)) {
      return { stopped: true, reason: 'stopped', error: '已喊停，未再发起调用' }
    }
    const block = memberBlock(planned)
    return block ? { skipped: true, reason: block.reason, error: block.error } : null
  }

  // 共享计划构建：previewEstimate 与 discuss 必须走同一函数——
  // 实际名单（only 解析）、模式/轮数、辩论立场（自定义优先）、
  // 人设（system）与首轮实际 messages 一并估算。旧版预览漏立场，
  // 自定义双人辩论预览与执行预估不一致（v0.5.3 复审 03 项）。
  function buildPlan(args = {}) {
    const topic = typeof args.topic === 'string' ? args.topic : ''
    const mode = args.mode ?? 'roundtable'
    if (!MODES.includes(mode)) {
      return { error: `未知模式 ${args.mode}。可用模式：${MODES.join(' / ')}（roundtable 圆桌、debate 辩论、independent 独立回答、review 交叉审查）。本次零调用。` }
    }
    const { selected, error, unknown, disabled } = resolveOnly(members, args.only)
    if (error) return { error, ...(unknown ? { unknown } : {}), ...(disabled ? { disabled } : {}) }
    if (mode === 'review' && selected.length < 2) {
      return { error: '交叉审查至少需要 2 位成员（单人无可审查对象），本次零调用。请再启用/指定一位成员，或换独立回答模式。' }
    }
    // 确认快照：后续每次发送都按此核查成员 ID/版本/启用/baseUrl/model
    const plannedList = selected.map((m) => ({ ...m }))
    const speakerNames = plannedList.map((m) => m.name)
    // 辩论立场分配：调用方传 stances（成员名->立场）优先，否则按出场顺序自动正反交替
    const stances = {}
    if (mode === 'debate') {
      plannedList.forEach((m, i) => {
        stances[m.name] = (args.stances && typeof args.stances === 'object' && args.stances[m.name])
          ? String(args.stances[m.name])
          : (i % 2 === 0 ? '正方（支持话题主张）' : '反方（反对话题主张）')
      })
    }
    const roundsRaw = Number(args.rounds)
    const rounds = mode === 'debate'
      ? Math.min(Math.max(Number.isFinite(roundsRaw) ? Math.trunc(roundsRaw) : 1, 1), 3)
      : mode === 'review' ? 2 : 1
    const contextOpts = {
      maxPrior: args.contextMaxPrior ?? baseOpts.contextMaxPrior,
      maxCharsPerReply: args.contextMaxCharsPerReply ?? baseOpts.contextMaxCharsPerReply,
    }
    // 预估按实际发送 messages：每位成员 system（人设+固定提示）+
    // 首轮 user（话题，辩论含立场指令）逐个构建估算，长人设/长
    // 立场不再漏算，预览与执行确认估算同源同值
    const baseInputTokens = plannedList.reduce((sum, m) => {
      const firstContent = mode === 'debate'
        ? `${topic}\n\n你的立场：${stances[m.name]}。请守住该立场发言（第 1 轮），针对前面带署名的发言逐点回应，不要改投对方。`
        : topic
      return sum + estimateInputTokens(buildMessages(m, firstContent, baseOpts.sharedMemory))
    }, 0)
    const estimate = estimateDiscussion({
      topic, memberCount: plannedList.length, mode, rounds,
      maxTokensPerMember: baseOpts.maxTokensPerMember,
      contextMaxPrior: contextOpts.maxPrior, baseInputTokens,
    })
    // 联网搜索计划：开关/配置在计划阶段就校验（未知 provider、
    // 月限非法等零调用拒绝）；预估含搜索资料注入的输入 token
    // （每位成员每次调用都带同一份资料，按字符上限估）与搜索
    // 本身的标价预估，预览与执行同源。
    const searchNorm = normalizeSearchConfig(searchBase, args.search)
    if (!searchNorm.ok) return { error: searchNorm.error }
    const search = searchNorm.config
    const searchQueries = search.enabled
      ? resolveSearchQueries(topic, args.searchQueries, search.maxQueriesPerDiscussion)
      : []
    if (search.enabled) {
      const searchContextTokens = estimate.calls * Math.ceil(search.maxContextChars / 2)
      estimate.estInputTokens += searchContextTokens
      estimate.estTotalTokensMin += searchContextTokens
      estimate.estTotalTokensMax += searchContextTokens
      estimate.tokenRange = [estimate.estTotalTokensMin, estimate.estTotalTokensMax]
      estimate.search = {
        provider: search.provider,
        queries: searchQueries,
        maxResults: search.maxResults,
        monthlyLimit: search.monthlyLimit,
        estimatedCost: estimateSearchCost(search.provider, searchQueries.length),
        note: '搜索只在讨论前做一次、全员共享同一份资料；预估已含资料注入的输入 token（按字符上限估）。',
      }
    }
    return { topic, mode, plannedList, speakerNames, stances, rounds, contextOpts, estimate, search, searchQueries }
  }

  async function discuss(args = {}) {
    await ensureLoaded()
    if (!args.topic || typeof args.topic !== 'string') {
      return { ok: false, error: 'topic 必填且必须是字符串。' }
    }
    const plan = buildPlan(args)
    if (plan.error) {
      return { ok: false, error: plan.error,
        ...(plan.unknown ? { unknown: plan.unknown } : {}),
        ...(plan.disabled ? { disabled: plan.disabled } : {}) }
    }
    const { mode, plannedList, speakerNames, stances, rounds, contextOpts, estimate, search, searchQueries } = plan
    const opts = { ...providerOpts, showThinking: args.showThinking ?? baseOpts.showThinking }
    const discussionId = typeof args.discussionId === 'string' && args.discussionId
      ? args.discussionId
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    if (activeDiscussions.has(discussionId)) {
      return { ok: false, discussionId, error: `讨论 ${discussionId} 正在进行中，discussionId 不能重复使用。本次零调用。` }
    }

    if (!configuredLimitNorm.ok) {
      return { ok: false, members: speakerNames, mode, estimate,
        error: configuredLimitNorm.error }
    }
    // 单次传参只能收紧、不能放宽已配置月度上限；传 0/负数视为未传
    // （防绕过熔断）；数字字符串同样解析，无法解析明确拒绝零调用
    const configuredLimit = baseOpts.monthlyBudgetTokens ?? 0
    const perCallRaw = args.monthlyBudgetTokens
    const perCallNorm = (typeof perCallRaw === 'number' && perCallRaw <= 0)
      ? { ok: true, limit: 0 } : normalizeMonthlyLimit(perCallRaw)
    if (!perCallNorm.ok) {
      return { ok: false, members: speakerNames, mode, estimate, error: perCallNorm.error }
    }
    const perCallLimit = perCallNorm.limit
    // let：存储适配器可在预留时报告更严格的有效限额（如 PWA 另一
    // 标签页刚保存/导入的最新月限），本场后续口径随之收紧
    let monthlyLimit = configuredLimit > 0 && perCallLimit > 0
      ? Math.min(configuredLimit, perCallLimit)
      : (configuredLimit || perCallLimit)
    const budgetTokens = Number(args.budgetTokens) > 0 ? Number(args.budgetTokens) : 0

    const state = {
      usageWarning: null,
      ledgerError: null,
      monthlyUsed: null, // null = 未知（账本损坏/不可读）
      monthlyReserved: 0,
      attemptUsedTokens: 0, // 本场已结算用量（单次预算口径）
      monthlyBudgetHit: false,
      budgetHit: false,
      monthlyUnknownTokens: 0, // 请求状态未确认、待核对占用（不进已结算）
      monthlyUnknownCalls: 0,
      monthlyUnknownRecords: [], // 待核对明细（id/tokens/member/at）
      usageUnknown: false, // 本场发生过请求状态未确认
      pauseBlocked: false, // 适配器明确暂停（如最新设置失效）拦截过发送
    }
    const initial = await loadUsage()
    if (initial.warning) state.usageWarning = initial.warning
    if (initial.error) {
      state.ledgerError = initial.error
      state.monthlyUsed = null
    } else {
      const bucket = initial.data[monthKey()]
      state.monthlyUsed = bucket?.total_tokens ?? 0
      const now = Date.now()
      state.monthlyReserved = Object.values(bucket?.reservations ?? {})
        .filter((r) => now - r.ts <= 30 * 60 * 1000)
        .reduce((s, r) => s + r.amount, 0)
      state.monthlyUnknownTokens = bucket?.unknown_tokens ?? 0
      state.monthlyUnknownCalls = bucket?.unknown_calls ?? 0
      state.monthlyUnknownRecords = listUnknownRecords(initial.data, monthKey())
    }
    const monthlyFields = () => ({
      usageMonth: monthKey(),
      monthlyUsedTokens: state.monthlyUsed,
      monthlyReservedTokens: state.monthlyReserved,
      monthlyUnknownTokens: state.monthlyUnknownTokens,
      monthlyUnknownCalls: state.monthlyUnknownCalls,
      monthlyUnknownRecords: state.monthlyUnknownRecords,
      monthlyBudgetTokens: monthlyLimit || 0,
      ...(state.usageWarning ? { usageWarning: state.usageWarning } : {}),
      ...(state.ledgerError ? { ledgerError: state.ledgerError } : {}),
    })

    // 统一付费确认：debate 任何规模未确认都零调用；其余模式
    // >3 位成员 / >9 次调用 / >20000 token 任一触发确认门。
    // 仅布尔 true 算已确认：字符串 "false"/"true"、数字、对象、
    // 缺失一律未确认（核心独立检查，不依赖宿主参数类型校验）。
    const confirmed = args.confirmed === true
    const needsConfirm = !confirmed
      && (mode === 'debate' || plannedList.length > 3
        || estimate.calls > 9 || estimate.estTotalTokensMax > 20000)
    if (needsConfirm) {
      return {
        ok: false, needsConfirmation: true, discussionId,
        members: speakerNames, mode, estimate, ...monthlyFields(),
        error: (mode === 'debate'
          ? `辩论模式需先确认：出场 ${plannedList.length} 位成员（${speakerNames.join('、')}），预估 ${estimate.calls} 次调用、token 范围约 ${estimate.estTotalTokensMin}–${estimate.estTotalTokensMax}。请先把出场名单、模式与预估报给用户确认，确认后带 confirmed=true 再调用。本次零调用。`
          : `出场 ${plannedList.length} 位成员，预估 ${estimate.calls} 次调用、token 范围约 ${estimate.estTotalTokensMin}–${estimate.estTotalTokensMax}，触发确认门（>3 位成员 / >9 次调用 / >20000 token）。请先把出场名单与预估报给用户确认，确认后带 confirmed=true 再调用。本次零调用。`)
          + (args.confirmed !== undefined && !confirmed
            ? '注意：confirmed 仅布尔 true 算已确认，字符串/数字/对象不算。' : ''),
      }
    }
    // 账本损坏/不可读且有有限月限：暂停新请求，不回退空账放行。
    // 无限额时继续，但结果带 ledgerError/usageWarning 警告。
    if (state.ledgerError && monthlyLimit > 0) {
      return {
        ok: false, discussionId, members: speakerNames, mode, estimate, ...monthlyFields(),
        error: `月度账本异常，已暂停新请求（零调用）：${state.ledgerError} 有限月度上限 ${monthlyLimit} token 下无法确认已用量，不回退空账放行；修复账本后重试，或改用无限额配置（仍会带警告）。`,
      }
    }

    const discussion = {
      id: discussionId, startedAt: Date.now(),
      cancelled: cancelledIds.has(discussionId),
    }
    activeDiscussions.set(discussion.id, discussion)
    const results = []
    let contextTruncated = false
    // 联网搜索结果（讨论前填）：finish 透传 + 纪要带出处
    let searchInfo = search.enabled
      ? { enabled: true, provider: search.provider, queries: searchQueries, results: [] }
      : { enabled: false }
    let searchContext = ''
    const finish = (extra = {}) => {
      const successCount = results.filter((r) => r.ok).length
      const skippedCount = results.filter((r) => r.skipped).length
      const failureCount = results.length - successCount - skippedCount
      // 全部成员调用失败 = 讨论失败；月度/账本拦截且无人成功也算失败
      // （零发送被拦不能报 ok）。部分成功保持 ok:true，计数写清。
      // 喊停/跳过不算失败，单独计数标注。
      const blockedNoSuccess = successCount === 0 && failureCount === 0
        && (state.monthlyBudgetHit || state.pauseBlocked
          || (state.ledgerError && monthlyLimit > 0 && extra.ledgerBlocked))
      const allFailed = (failureCount > 0 && successCount === 0) || blockedNoSuccess
      const { ledgerBlocked, ...restExtra } = extra
      return {
        ok: !allFailed,
        ...(allFailed && failureCount > 0
          ? { error: `全部成员调用失败（${failureCount}/${failureCount + successCount}），本轮无任何真实回复。失败明细见 results，请逐成员排查（key/模型名/限流/余额）后重试。` }
          : {}),
        ...(blockedNoSuccess
          ? { error: results.find((r) => r.error)?.error ?? '预算/账本拦截，本次未发送。' }
          : {}),
        discussionId: discussion.id,
        topic: args.topic, mode, members: speakerNames, estimate,
        search: searchInfo,
        results, successCount, failureCount, skippedCount, contextTruncated,
        usedTokens: state.attemptUsedTokens,
        ...(state.monthlyBudgetHit ? { monthlyBudgetHit: true } : {}),
        ...(state.budgetHit ? { budgetHit: true } : {}),
        ...(state.usageUnknown ? { usageUnknown: true } : {}),
        ...(budgetTokens ? {
          budgetTokens, budgetSoftCap: true,
          budgetNote: '单次预算为软上限：首发按预估放行、结算后熔断，单次实际用量可能超过上限；自动重试按预估严查、超限不重试。',
        } : {}),
        ...monthlyFields(), ...restExtra,
        summary: args.summary === false ? undefined : toMarkdown(args.topic, results, searchInfo),
        summaryNote: '纪要为各成员回复拼接；共识与分歧请主持人读 results 后自行总结'
          + (failureCount ? ` 本轮成功 ${successCount}、失败 ${failureCount}，失败成员未发言、不要替其补位。` : '')
          + (skippedCount ? ` 另有 ${skippedCount} 位成员被跳过未调用（停用/删除/变更/无审查材料/预算拦截），见 results。` : ''),
      }
    }
    const emit = (r) => {
      if (args.onResult) { try { args.onResult(r) } catch { /* 外壳回调出错不影响讨论 */ } }
    }

    try {
      await clearStaleStopMark(discussion)
      // 联网搜索：确认门之后、成员发言之前只搜一次。先按月度
      // 上限计数熔断（失败也计数，保守防超免费额度），再逐个
      // 查询、合并去重、格式化为带出处的资料块注入每位成员。
      // 默认 fail-open：搜索失败带 search.error 继续讨论；
      // search.required=true 时 fail-closed 零成员调用。
      if (search.enabled) {
        if (await checkStop(discussion)) {
          return finish({ stopped: true, stopNote: '已按要求停止：联网搜索与成员调用均未发起。' })
        }
        const searchFail = (error) => {
          searchInfo = { ...searchInfo, error }
          return search.required
            ? finish({ stopNote: `联网搜索失败且 search.required=true，已中止讨论（零成员调用）：${error}` })
            : null
        }
        let reserved
        if (typeof storage.reserveSearch === 'function') {
          try {
            reserved = await storage.reserveSearch({
              month: monthKey(), queries: searchQueries.length, limit: search.monthlyLimit,
            })
          } catch (err) {
            reserved = { ok: false, reason: 'ledger_error', error: `搜索计数失败（${err?.message ?? err}）` }
          }
        } else {
          reserved = await withFallbackQueue(storage, async () => {
            const { data, error } = await loadUsage()
            if (error) return { ok: false, reason: 'ledger_error', error }
            const r = applySearchReserve(data, {
              month: monthKey(), queries: searchQueries.length, limit: search.monthlyLimit,
            })
            if (!r.ok) return r
            const saved = await saveUsageCompat(data)
            return saved && saved.ok === false
              ? { ok: false, reason: 'ledger_error', error: saved.error ?? '搜索计数写入失败' }
              : r
          })
        }
        if (!reserved.ok) {
          const aborted = searchFail(reserved.error ?? '联网搜索被预算/账本拦截，已跳过搜索。')
          if (aborted) return aborted
        } else {
          searchInfo.monthlySearchUsed = reserved.searchUsed
          searchInfo.monthlySearchLimit = search.monthlyLimit
          try {
            const apiKey = search.provider === 'mock' || search.provider === 'custom'
              ? undefined : await getSearchApiKey(search.provider)
            const collected = []
            for (const query of searchQueries) {
              if (await checkStop(discussion)) {
                return finish({ stopped: true, stopNote: '已按要求停止：搜索中断，成员未再调用。' })
              }
              collected.push(...await runSearchQuery({
                provider: search.provider, query, apiKey,
                fetchImpl: config.fetchImpl, searchImpl,
                maxResults: search.maxResults,
                maxSnippetChars: search.maxSnippetChars,
                timeoutMs: search.timeoutMs, freshness: search.freshness,
              }))
            }
            const merged = normalizeSearchResults(collected, {
              maxResults: search.maxResults * searchQueries.length,
              maxSnippetChars: search.maxSnippetChars,
            })
            searchInfo.results = merged
            searchInfo.estimatedCost = estimateSearchCost(search.provider, searchQueries.length)
            searchContext = formatSearchContext(merged, {
              queries: searchQueries, provider: search.provider,
              maxContextChars: search.maxContextChars,
            })
            searchInfo.contextChars = searchContext.length
            if (!merged.length) {
              const aborted = searchFail('联网搜索无结果，成员按无联网资料发言。')
              if (aborted) return aborted
            }
          } catch (err) {
            const aborted = searchFail(String(err?.message ?? err))
            if (aborted) return aborted
          }
        }
      }
      for (let round = 1; round <= rounds; round++) {
        // 交叉审查第一轮无成功回复：没有审查对象，不进第二轮白烧调用
        if (mode === 'review' && round === 2 && !results.some((r) => r.ok && r.round === 1)) {
          return finish({ stopNote: '交叉审查第一轮无成功回复，无审查对象，已跳过第二轮（零额外调用）。' })
        }
        for (const planned of plannedList) {
          if (await checkStop(discussion)) {
            return finish({ stopped: true, stopNote: '已按要求停止：后续成员未再调用，已发言内容如上。' })
          }
          if (budgetTokens && state.attemptUsedTokens >= budgetTokens) {
            state.budgetHit = true
            return finish({ stopNote: `单次预算熔断：本轮已用 ${state.attemptUsedTokens} token，达到单次上限 ${budgetTokens}，后续成员未再调用。` })
          }
          // independent 互不可见；review 第一轮独立、第二轮每位审查者
          // 单独过滤本人及无效（失败/空/跳过）回答；roundtable/debate
          // 看此前所有成功发言（带上下文上限截断）
          let prior = []
          if (mode === 'roundtable' || mode === 'debate') {
            prior = results.filter((r) => r.ok && String(r.reply ?? '').trim())
          } else if (mode === 'review' && round === 2) {
            prior = results.filter((r) => r.ok && r.round === 1
              && r.member !== planned.name && String(r.reply ?? '').trim())
            if (!prior.length) {
              const skipped = {
                member: planned.name, ok: false, skipped: true, round,
                error: '交叉审查无他人有效回答材料，跳过未调用（不重发原题）',
              }
              results.push(skipped)
              emit(skipped)
              continue
            }
          }
          const built = buildPriorContext(args.topic, prior, mode, { ...contextOpts, searchContext })
          if (built.truncated) contextTruncated = true
          const content = mode === 'debate'
            ? `${built.content}\n\n你的立场：${stances[planned.name]}。请守住该立场发言（第 ${round} 轮），针对前面带署名的发言逐点回应，不要改投对方。`
            : built.content

          // 每次发送前 gate：授权核查 -> 单次预算 -> 月度额度预留
          // -> 预留后复查授权（异步预留期间 stop/disable 须生效）
          const reservationAmounts = new Map()
          const attemptGate = async ({ maxTokens, messages, promptText, isRetry }) => {
            const auth = await authorize(discussion, planned)
            if (!auth.ok) {
              return { ok: false, reason: auth.reason, error: auth.error,
                skipped: Boolean(auth.skipped), stopped: Boolean(auth.stopped) }
            }
            const estimateAmt = estimateInputTokens(messages ?? promptText) + maxTokens
            if (budgetTokens) {
              // 首发保持软上限（已用>=上限才拒）；重试按 used+estimate 严查，
              // 防空回复/429 自动重试突破单次预算
              if (isRetry && state.attemptUsedTokens + estimateAmt > budgetTokens) {
                state.budgetHit = true
                return { ok: false, reason: 'budget', budgetHit: true, skipped: true,
                  error: `单次预算拦截重试：本轮已用 ${state.attemptUsedTokens} token，重试预估 ${estimateAmt} token，合计超过单次上限 ${budgetTokens} token，未再发送。` }
              }
              if (!isRetry && state.attemptUsedTokens >= budgetTokens) {
                state.budgetHit = true
                return { ok: false, reason: 'budget', budgetHit: true, skipped: true,
                  error: `单次预算熔断：本轮已用 ${state.attemptUsedTokens} token，达到单次上限 ${budgetTokens} token，未发送。` }
              }
            }
            const reserve = await reserveUsage({
              month: monthKey(), amount: estimateAmt,
              limit: monthlyLimit || 0, memberName: planned.name,
            })
            // 适配器锁内读到的最新限额更严格时，本场口径立即收紧
            // （旧页面/讨论中途调低限额，下一笔即受限）
            if (Number(reserve.effectiveLimit) > 0
              && (monthlyLimit === 0 || reserve.effectiveLimit < monthlyLimit)) {
              monthlyLimit = reserve.effectiveLimit
            }
            if (reserve.ok) {
              state.monthlyUsed = reserve.used ?? state.monthlyUsed
              state.monthlyReserved = reserve.reserved ?? state.monthlyReserved
              if (reserve.unknownTokens !== undefined) {
                state.monthlyUnknownTokens = reserve.unknownTokens
              }
              if (reserve.unknownCalls !== undefined) {
                state.monthlyUnknownCalls = reserve.unknownCalls
              }
              if (reserve.warning) state.usageWarning = reserve.warning
              if (reserve.reservationId) {
                reservationAmounts.set(reserve.reservationId, estimateAmt)
              }
              // 预留挂起期间授权可能已失效（stop/disable 已成功返回）：
              // 真正发送前复查，失效释放预留、零请求（复审 B 项）
              const reauth = await authorize(discussion, planned)
              if (!reauth.ok) {
                const released = await settleUsage({
                  month: monthKey(), reservationId: reserve.reservationId,
                  actual: 0, memberName: planned.name,
                })
                if (released.ok) {
                  state.monthlyUsed = released.used ?? state.monthlyUsed
                  state.monthlyReserved = released.reserved
                    ?? Math.max(0, state.monthlyReserved - estimateAmt)
                } else {
                  // 未发送但预留释放写入失败：预留暂留账本（30 分钟
                  // 过期清理），如实报账本异常，有限额暂停后续
                  state.ledgerError = released.error ?? '月度账本预留释放失败'
                  state.usageWarning = state.ledgerError
                }
                reservationAmounts.delete(reserve.reservationId)
                return { ok: false, reason: reauth.reason, error: reauth.error,
                  skipped: Boolean(reauth.skipped), stopped: Boolean(reauth.stopped) }
              }
              return { ok: true, reservationId: reserve.reservationId }
            }
            if (reserve.reason === 'insufficient') {
              state.monthlyBudgetHit = true
              state.monthlyUsed = reserve.used
              state.monthlyReserved = reserve.reserved
              if (reserve.unknownTokens !== undefined) {
                state.monthlyUnknownTokens = reserve.unknownTokens
              }
              if (reserve.unknownCalls !== undefined) {
                state.monthlyUnknownCalls = reserve.unknownCalls
              }
              return { ok: false, reason: 'insufficient', monthlyBudgetHit: true, skipped: true,
                error: reserve.error
                  ?? `月度预算熔断：本月已用 ${reserve.used} token，合计超过月度上限 ${monthlyLimit} token，已拒绝发送（未发起新调用）。` }
            }
            // ledger_error：有限额暂停新请求；无限额带警告继续。
            // 例外：适配器明确 pause（如最新设置失效/读不到，无法
            // 确认限额）时即使本引擎以为不限额也暂停，零调用
            state.ledgerError = reserve.error ?? '月度账本异常'
            state.usageWarning = state.ledgerError
            state.monthlyUsed = null
            if (monthlyLimit > 0 || reserve.pause) {
              if (reserve.pause) state.pauseBlocked = true
              return { ok: false, reason: 'ledger_error', ledgerError: state.ledgerError, skipped: true,
                error: `月度账本异常，已暂停新请求（未发送）：${state.ledgerError}` }
            }
            return { ok: true, reservationId: null, ledgerError: state.ledgerError }
          }
          const onAttemptUsage = async (reservationId, usage, meta) => {
            const actual = Math.max(0, Number(usage?.total_tokens) || 0)
            state.attemptUsedTokens += actual
            const reservedAmt = reservationAmounts.get(reservationId) ?? 0
            reservationAmounts.delete(reservationId)
            // 请求状态未确认：按预留额记一笔带唯一 id 的待核对，
            // 不按 0 消失；有限月限时跨场次占用额度直到核销
            const unknownAmt = meta?.unknown ? reservedAmt : 0
            if (meta?.unknown) state.usageUnknown = true
            const unknownId = unknownAmt > 0 ? newUnknownId() : null
            const applySettledState = (settled, amt) => {
              state.monthlyUsed = settled.used ?? state.monthlyUsed
              // 适配器未返回 reserved 时按本场预留额扣减兜底，
              // 返回值不留假预留（复审 C 项）
              state.monthlyReserved = settled.reserved
                ?? Math.max(0, state.monthlyReserved - reservedAmt)
              if (settled.unknownTokens !== undefined) {
                state.monthlyUnknownTokens = settled.unknownTokens
              } else if (amt > 0) {
                state.monthlyUnknownTokens += amt
              }
              if (settled.unknownCalls !== undefined) {
                state.monthlyUnknownCalls = settled.unknownCalls
              } else if (amt > 0) {
                state.monthlyUnknownCalls += 1
              }
              const record = settled.unknownRecord
                ?? (amt > 0 && unknownId ? {
                  id: unknownId, tokens: amt, member: planned.name,
                  at: Date.now(), month: monthKey(),
                } : null)
              if (record && !state.monthlyUnknownRecords.some((r) => r.id === record.id)) {
                state.monthlyUnknownRecords.push(record)
              }
              return record
            }
            const settled = await settleUsage({
              month: monthKey(), reservationId, actual, memberName: planned.name,
              ...(unknownAmt > 0 ? {
                unknown: unknownAmt, unknownId,
                unknownReason: meta?.unknownReason ?? 'unconfirmed',
              } : {}),
            })
            if (settled.ok) {
              const record = applySettledState(settled, unknownAmt)
              if (state.ledgerError && monthlyLimit === 0) {
                // 账本恢复可写：用量重新可知，警告保留在 usageWarning
                state.ledgerError = null
              }
              return { ...settled, ...(record ? { unknownId: record.id, unknownRecord: record } : {}) }
            }
            // ---- 结算写入失败 ----
            const settleError = settled.error ?? '月度账本结算失败'
            state.ledgerError = settleError
            state.usageWarning = settleError
            state.monthlyUsed = null
            if (meta?.released) {
              // 请求未发出、只是释放预留失败：再试一次释放，
              // 仍失败则预留暂留账本（30 分钟过期清理）如实报错，
              // 不把未发送的请求记成待核对费用
              const retryRelease = await settleUsage({
                month: monthKey(), reservationId, actual: 0, memberName: planned.name,
              })
              if (retryRelease.ok) applySettledState(retryRelease, 0)
              return { ok: false, error: settleError, blockRetry: true }
            }
            // 已发送的尝试结算失败：转一笔待处理记录保留——移除
            // 悬空预留、按 max(预留, 实际) 占用额度、实际用量随
            // 记录保存供核销 charge。有限月限时 blockRetry 禁止
            // provider 自动重试（空回复/429），先核对再继续。
            const pendingAmt = Math.max(reservedAmt, unknownAmt, actual)
            const pendingId = unknownId ?? newUnknownId()
            if (pendingAmt > 0) {
              const pending = await settleUsage({
                month: monthKey(), reservationId, actual: 0,
                memberName: planned.name, unknown: pendingAmt,
                unknownId: pendingId,
                ...(meta?.unknown ? {} : { unknownActualTokens: actual }),
                unknownReason: meta?.unknown
                  ? (meta.unknownReason ?? 'unconfirmed') : 'settle_failed',
              })
              if (pending.ok) {
                state.usageUnknown = true
                const record = applySettledState(pending, pendingAmt)
                return {
                  ok: false, error: settleError,
                  blockRetry: monthlyLimit > 0, pendingRecorded: true,
                  unknownId: pendingId,
                  ...(record ? { unknownRecord: record } : {}),
                  used: pending.used, reserved: pending.reserved,
                  unknownTokens: pending.unknownTokens,
                }
              }
              // 待处理记录也写不进去（账本持续异常）：预留暂留
              // 账本等待过期清理，本场结果里如实带未落盘的待处理
              // 明细，绝不假报已保留
              state.usageUnknown = true
              const unrecorded = {
                id: pendingId, tokens: pendingAmt, member: planned.name,
                at: Date.now(), month: monthKey(),
                ...(meta?.unknown ? {} : { actualTokens: actual }),
                reason: 'settle_failed', recorded: false,
              }
              if (!state.monthlyUnknownRecords.some((r) => r.id === pendingId)) {
                state.monthlyUnknownRecords.push(unrecorded)
                state.monthlyUnknownTokens += pendingAmt
                state.monthlyUnknownCalls += 1
              }
              return {
                ok: false, error: settleError,
                blockRetry: monthlyLimit > 0, pendingRecorded: false,
                unknownId: pendingId, unknownRecord: unrecorded,
              }
            }
            return { ok: false, error: settleError, blockRetry: monthlyLimit > 0 }
          }

          const result = await callMember(planned, content, {
            ...opts,
            shouldStop: async () => {
              const auth = await authorize(discussion, planned)
              return auth.ok ? false : auth
            },
            attemptGate,
            onAttemptUsage,
            // 发送最后一步同步核对：取消标记+成员版本，与 fetch
            // 同一同步步骤，中间不再 await
            finalCheckSync: () => finalCheckSync(discussion, planned),
          })
          if (mode === 'debate' || mode === 'review') result.round = round
          if (mode === 'debate') result.stance = stances[planned.name]
          results.push(result)
          emit(result)
          if (result.stopped) {
            return finish({ stopped: true, stopNote: '已按要求停止：退避/等待期间命中喊停，未再重试或发起新调用，已发言内容如上。' })
          }
          if (result.usageUnknown && monthlyLimit > 0) {
            return finish({ stopNote: `有一次调用请求状态未确认（待核对占用 ${state.monthlyUnknownTokens} token，明细见 monthlyUnknownRecords），有限月度上限下已暂停后续成员调用，避免未知费用叠加超限；请到厂商控制台核对账单后用 reconcileUnknown 按 id 核销/释放再继续。` })
          }
          if (state.monthlyBudgetHit) {
            return finish({ stopNote: `月度预算熔断：本月已用 ${state.monthlyUsed} token（预留中 ${state.monthlyReserved}），月度上限 ${monthlyLimit}，后续成员未再调用。` })
          }
          if (state.ledgerError && (monthlyLimit > 0 || state.pauseBlocked)) {
            return finish({ ledgerBlocked: true,
              stopNote: `月度账本异常，已暂停后续新请求：${state.ledgerError}` })
          }
          if (state.budgetHit) {
            return finish({ stopNote: `单次预算熔断：本轮已用 ${state.attemptUsedTokens} token，单次上限 ${budgetTokens}，后续成员未再调用。` })
          }
          if (budgetTokens && state.attemptUsedTokens >= budgetTokens) {
            state.budgetHit = true
            return finish({ stopNote: `单次预算熔断：本轮已用 ${state.attemptUsedTokens} token，达到单次上限 ${budgetTokens}，后续成员未再调用。` })
          }
        }
      }
      return finish()
    } finally {
      activeDiscussions.delete(discussion.id)
      cancelledIds.delete(discussion.id)
    }
  }

  async function check(args = {}) {
    await ensureLoaded()
    const { selected, error, unknown, disabled } = resolveOnly(members, args.only)
    if (error) return { ok: false, error, ...(unknown ? { unknown } : {}), ...(disabled ? { disabled } : {}) }
    // 并行检测：同时查所有成员，总时长约等于最慢的一个
    const results = await Promise.all(selected.map((member) => checkMember(member, providerOpts)))
    return { ok: results.every((r) => r.ok), members: selected.map((m) => m.name), results }
  }

  async function listMembers() {
    await ensureLoaded()
    const out = []
    for (const m of members) {
      out.push({
        id: m.id,
        name: m.name,
        baseUrl: m.baseUrl,
        model: m.model,
        apiKeyEnv: m.apiKeyEnv,
        persona: m.persona,
        enabled: isEnabled(m),
        version: memberVersion(m),
        keySet: Boolean(await getApiKey(m)),
      })
    }
    return out
  }

  // action: add / remove / list / enable / disable / update
  // update 为 PWA 等外壳编辑成员用（改 baseUrl/model/persona/apiKeyEnv/enabled），
  // DSH 插件工具不暴露 update，行为与 v0.4.0 一致。
  async function manageMembers(args = {}) {
    // 已加载时不 await：停用/删除/换址/换模型的版本递增同步生效，
    // 与发送最后一步的同步核对之间没有异步窗口
    if (!loaded) await ensureLoaded()
    if (args.action === 'list') {
      return { ok: true, members: await listMembers() }
    }
    if (args.action === 'remove' || args.action === 'enable' || args.action === 'disable') {
      const i = members.findIndex((m) => m.name === args.name)
      if (i < 0) return { ok: false, error: `没有成员 ${args.name}` }
      if (args.action === 'remove') {
        const [removed] = members.splice(i, 1)
        // 删除递增版本并留墓碑：旧快照不复活、旧讨论计划被拦
        if (removed.id) {
          memberTombstones.set(removed.id, memberVersion(removed) + 1)
        }
        return { ok: true, removed: args.name, total: members.length, persisted: await persistMembers() }
      }
      members[i].enabled = args.action === 'enable'
      bumpMemberVersion(members[i]) // 停用/启用更新成员版本并持久化
      return {
        ok: true,
        [args.action === 'enable' ? 'enabled' : 'disabled']: args.name,
        member: { name: members[i].name, enabled: members[i].enabled, version: members[i].version },
        persisted: await persistMembers(),
      }
    }
    if (args.action === 'add') {
      for (const field of ['name', 'baseUrl', 'model', 'apiKeyEnv']) {
        if (!args[field]) return { ok: false, error: `缺少 ${field}` }
      }
      const urlErr = validateBaseUrl(args.baseUrl)
      if (urlErr) return { ok: false, error: urlErr }
      if (members.some((m) => m.name === args.name)) return { ok: false, error: `成员 ${args.name} 已存在，先 remove 再 add` }
      const newId = args.id && !members.some((m) => m.id === args.id) ? args.id : newMemberId()
      members.push({
        id: newId,
        name: args.name,
        baseUrl: args.baseUrl,
        model: args.model,
        apiKeyEnv: args.apiKeyEnv,
        persona: args.persona,
        enabled: args.enabled !== false,
        // 同 id 删除后重建：版本高于墓碑，新计划放行、旧计划仍拦
        version: memberTombstones.has(newId)
          ? memberTombstones.get(newId) + 1 : 0,
      })
      return {
        ok: true,
        added: args.name,
        total: members.length,
        keySet: Boolean(await getApiKey(members[members.length - 1])),
        persisted: await persistMembers(),
        hint: '建议检测一遍该成员是否连通',
      }
    }
    if (args.action === 'update') {
      const i = members.findIndex((m) => m.name === args.name)
      if (i < 0) return { ok: false, error: `没有成员 ${args.name}` }
      if (args.baseUrl !== undefined) {
        const urlErr = validateBaseUrl(args.baseUrl)
        if (urlErr) return { ok: false, error: urlErr }
        // key 与授权地址绑定：改地址必须重新确认绑定，防旧 key 发给新地址
        if (normalizeBaseUrl(args.baseUrl) !== normalizeBaseUrl(members[i].baseUrl)
            && !args.confirmKeyBinding) {
          return {
            ok: false, needsKeyRebind: true,
            error: `成员 ${args.name} 的接口地址将从 ${members[i].baseUrl} 改为 ${args.baseUrl}：原 key 是绑定旧地址授权的，不能自动发给新地址。确认新地址可信、并已为新地址准备 key 后，带 confirmKeyBinding=true 再改；PWA 里旧 key 将失效需重新填写。`,
          }
        }
      }
      // 换址/换模型/启停变化更新成员版本（人设/apiKeyEnv 变更不
      // 影响已确认的发送目标，不递增）；版本随成员一起持久化，
      // 发送最后一步同步核对版本差即可拦下中途变更
      const versionRelevantChange =
        (args.baseUrl !== undefined
          && normalizeBaseUrl(args.baseUrl) !== normalizeBaseUrl(members[i].baseUrl))
        || (args.model !== undefined && args.model !== members[i].model)
        || (args.enabled !== undefined
          && Boolean(args.enabled) !== isEnabled(members[i]))
      for (const field of ['baseUrl', 'model', 'apiKeyEnv', 'persona']) {
        if (args[field] !== undefined) members[i][field] = args[field]
      }
      if (args.enabled !== undefined) members[i].enabled = Boolean(args.enabled)
      if (versionRelevantChange) bumpMemberVersion(members[i])
      return { ok: true, updated: args.name, member: { ...members[i] }, persisted: await persistMembers() }
    }
    return { ok: false, error: 'action 只能是 add / remove / list / enable / disable' }
  }

  // stop() 停全部活动场；stop({ discussionId }) 只停该场。
  // 先置位本地取消状态（同步，立即生效），再尝试落盘通知其他进程；
  // 落盘失败返回 persisted=false 并如实说明本机已生效、其他进程
  // 可能未收到，绝不谎称已写入。
  async function stop(args = {}) {
    const targetId = typeof args.discussionId === 'string' && args.discussionId
      ? args.discussionId : null
    const targets = targetId
      ? [activeDiscussions.get(targetId)].filter(Boolean)
      : [...activeDiscussions.values()]
    for (const d of targets) d.cancelled = true
    if (targetId) cancelledIds.add(targetId)
    // 合并已有标记的 id，避免覆盖掉其他讨论的停止通知
    let existingIds = []
    try {
      const existing = await storage.loadStop()
      const marks = existing ? [existing, ...(Array.isArray(existing.marks) ? existing.marks : [])] : []
      for (const m of marks) {
        if (Date.now() - (m.ts ?? 0) > 30 * 60 * 1000) continue // 过期 id 不再累积
        existingIds.push(...(m.discussionIds ?? (m.discussionId ? [m.discussionId] : [])))
      }
    } catch { /* 读不到旧标记不阻塞本次停止 */ }
    const ids = [...new Set([...existingIds, ...targets.map((d) => d.id),
      ...(targetId ? [targetId] : [])])]
    const mark = {
      discussionId: targetId ?? (targets.length === 1 ? targets[0].id : null),
      discussionIds: ids,
      all: !targetId,
      ts: Date.now(),
      ...(args.reason ? { reason: args.reason } : {}),
    }
    let persisted = false
    try { persisted = Boolean(await storage.saveStop(mark)) } catch { persisted = false }
    let note
    if (targets.length) {
      note = persisted
        ? '本机停止已生效：当前发言结束后不再发起新调用（含重试），停止标记已落盘，其他进程也会收到。已发言内容正常返回。'
        : '本机停止已生效：当前发言结束后不再发起新调用（含重试）；但停止标记落盘失败，其他进程可能未收到停止通知。已发言内容正常返回。'
    } else if (targetId) {
      note = persisted
        ? '本机没有该活动讨论；停止标记已落盘，其他进程中的该讨论应会停止。'
        : '本机没有该活动讨论，且停止标记落盘失败，其他进程可能未收到停止通知。'
    } else {
      note = persisted
        ? '当前没有进行中的讨论；标记已记录，将在下次讨论开始时自动清除，不会误停下一次。'
        : '当前没有进行中的讨论；停止标记落盘失败，其他进程可能未收到停止通知。'
    }
    return {
      ok: true,
      stopped: targets.length > 0,
      discussionId: mark.discussionId,
      discussionIds: targets.map((d) => d.id),
      persisted,
      note,
    }
  }

  async function monthlyUsage() {
    const { data, warning, error } = await loadUsage()
    const key = monthKey()
    if (error) {
      return {
        usageMonth: key,
        monthlyUsedTokens: null, // 未知：账本损坏/不可读，不报假 0
        monthlyBudgetTokens: baseOpts.monthlyBudgetTokens || 0,
        monthlyUnknownTokens: null,
        monthlyUnknownCalls: null,
        monthlyUnknownRecords: [],
        members: {},
        calls: null,
        usageWarning: warning,
        ledgerError: error,
      }
    }
    const bucket = data[key]
    const now = Date.now()
    const records = listUnknownRecords(data, key)
    return {
      usageMonth: key,
      monthlyUsedTokens: bucket?.total_tokens ?? 0,
      monthlyReservedTokens: Object.values(bucket?.reservations ?? {})
        .filter((r) => now - r.ts <= 30 * 60 * 1000)
        .reduce((sum, r) => sum + r.amount, 0),
      monthlyBudgetTokens: baseOpts.monthlyBudgetTokens || 0,
      // 请求状态未确认的待核对：占用额度（有限月限时），明细逐笔可核销
      monthlyUnknownTokens: bucket?.unknown_tokens ?? 0,
      monthlyUnknownCalls: bucket?.unknown_calls ?? 0,
      monthlyUnknownRecords: records,
      unknownRecords: records,
      members: bucket?.members ?? {},
      calls: bucket?.calls ?? 0,
      monthlySearchUsed: bucket?.search_calls ?? 0,
      monthlySearchLimit: normalizeSearchConfig(searchBase).config?.monthlyLimit ?? 900,
      ...(warning ? { usageWarning: warning } : {}),
    }
  }

  // 待核对明细：默认列全部月份（跨月遗留也看得见），传 month 只列该月。
  // 每笔含 id/tokens（占用估值）/member/at，结算失败转待处理的
  // 还含 actualTokens（已知实际用量）。刷新/重建引擎后仍在账本里。
  async function listUnknown(args = {}) {
    const month = typeof args?.month === 'string' && args.month ? args.month : undefined
    if (typeof storage.listUnknown === 'function') {
      try {
        const r = await storage.listUnknown(month)
        if (r && r.ok) {
          return {
            ok: true, usageMonth: monthKey(),
            records: r.records ?? [],
            monthlyUnknownRecords: r.records ?? [],
            totalUnknownTokens: (r.records ?? []).reduce((sum, x) => sum + x.tokens, 0),
          }
        }
        if (r && r.error) {
          return { ok: false, records: [], monthlyUnknownRecords: [],
            ledgerError: r.error, error: r.error }
        }
      } catch { /* 落到 loadUsage 口径 */ }
    }
    const { data, error } = await loadUsage()
    if (error) {
      return { ok: false, records: [], monthlyUnknownRecords: [],
        ledgerError: error, error }
    }
    const records = listUnknownRecords(data, month)
    return {
      ok: true, usageMonth: monthKey(), records,
      monthlyUnknownRecords: records,
      totalUnknownTokens: records.reduce((sum, x) => sum + x.tokens, 0),
    }
  }

  // 核销一笔待核对：reconcileUnknown({ id, action:'charge'|'release',
  // actualTokens?, month? })。charge 按 actualTokens（缺省=记录
  // actualTokens，再缺省=预留估值）转入已结算；release 释放占用。
  // 重复核销同一 id 返回 alreadyResolved、不重复计。落账本存储，
  // 刷新/重建引擎后仍生效。
  async function reconcileUnknown(args = {}) {
    let result
    if (typeof storage.reconcileUnknown === 'function') {
      try { result = await storage.reconcileUnknown(args) } catch (err) {
        result = { ok: false, reason: 'ledger_error',
          error: `月度账本核销失败（${err?.message ?? err}），待核对占用不变。` }
      }
    } else {
      // 自定义适配器无 reconcileUnknown：串行队列兜底读-改-写
      result = await withFallbackQueue(storage, async () => {
        const { data, error } = await loadUsage()
        if (error) return { ok: false, reason: 'ledger_error', error }
        const applied = applyReconcileUnknown(data, args)
        if (!applied.ok || applied.alreadyResolved) return applied
        const saved = await saveUsageCompat(data)
        if (saved && saved.ok === false) {
          return { ok: false, reason: 'ledger_error',
            error: saved.error ?? saved.warning ?? '月度账本核销写入失败，待核对占用不变。' }
        }
        return applied
      })
    }
    if (!result?.ok) return result ?? { ok: false, error: '核销失败，待核对占用不变。' }
    const usage = await monthlyUsage()
    return {
      ...result,
      monthlyUsedTokens: usage.monthlyUsedTokens,
      monthlyUnknownTokens: usage.monthlyUnknownTokens,
      monthlyUnknownCalls: usage.monthlyUnknownCalls,
      monthlyUnknownRecords: usage.monthlyUnknownRecords,
    }
  }

  // 发送前预估（不调用）：外壳在开聊前展示/确认用。与 discuss
  // 共用 buildPlan（立场/轮数/人设/实际名单），预览与执行预估一致。
  async function previewEstimate(args = {}) {
    await ensureLoaded()
    const plan = buildPlan(args)
    if (plan.error) {
      return { ok: false, error: plan.error,
        ...(plan.unknown ? { unknown: plan.unknown } : {}),
        ...(plan.disabled ? { disabled: plan.disabled } : {}) }
    }
    return {
      ok: true,
      members: plan.speakerNames,
      mode: plan.mode,
      rounds: plan.rounds,
      ...(plan.mode === 'debate' ? { stances: plan.stances } : {}),
      search: plan.search.enabled
        ? { enabled: true, provider: plan.search.provider, queries: plan.searchQueries,
            monthlyLimit: plan.search.monthlyLimit }
        : { enabled: false },
      estimate: plan.estimate,
    }
  }

  return {
    discuss, check, manageMembers, stop, listMembers, monthlyUsage,
    previewEstimate, listUnknown, reconcileUnknown,
  }
}
