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
// 返回 { discuss, check, manageMembers, stop, listMembers, monthlyUsage }

import { MODES, isEnabled, resolveOnly, validateBaseUrl } from './members.js'
import { buildPriorContext, toMarkdown } from './context.js'
import { estimateDiscussion, monthKey } from './estimate.js'
import { callMember, checkMember } from './provider.js'
import { createMemoryStorage } from './storage-memory.js'

export function createGroupChat(config = {}) {
  const storage = config.storage ?? createMemoryStorage()
  const getApiKey = config.getApiKey ?? (() => undefined)
  const baseOpts = {
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
    showThinking: config.showThinking ?? false,
    monthlyBudgetTokens: config.monthlyBudgetTokens ?? 0,
    contextMaxPrior: config.contextMaxPrior ?? 6,
    contextMaxCharsPerReply: config.contextMaxCharsPerReply ?? 2000,
  }
  const providerOpts = { ...baseOpts, getApiKey, fetchImpl: config.fetchImpl }

  let members = Array.isArray(config.members) ? [...config.members] : []
  let loaded = false
  let activeDiscussion = null // { id, startedAt }

  async function ensureLoaded() {
    if (loaded) return
    loaded = true
    const saved = await storage.loadMembers()
    if (Array.isArray(saved)) members = saved
  }
  const persistMembers = async () => {
    try { return Boolean(await storage.saveMembers(members)) } catch { return false }
  }

  // ---- 月度用量 ----
  async function loadUsage() {
    const { data, warning } = await storage.loadUsage()
    return { data: data ?? {}, warning: warning ?? null }
  }
  const monthUsed = (data, key = monthKey()) => data[key]?.total_tokens ?? 0
  // 每次真实调用后累计：写入前重新读存储合并，尽量不丢其他进程/标签页的增量
  async function recordUsage(memberName, tokens, state) {
    if (!tokens) return monthUsed((await loadUsage()).data)
    const { data, warning } = await loadUsage()
    if (warning && !state.usageWarning) state.usageWarning = warning
    const key = monthKey()
    const bucket = data[key] ?? (data[key] = { total_tokens: 0, calls: 0, members: {} })
    bucket.total_tokens += tokens
    bucket.calls = (bucket.calls ?? 0) + 1
    bucket.members = bucket.members ?? {}
    bucket.members[memberName] = (bucket.members[memberName] ?? 0) + tokens
    const saved = await storage.saveUsage(data)
    if (saved && saved.ok === false && saved.warning && !state.usageWarning) {
      state.usageWarning = saved.warning
    }
    return bucket.total_tokens
  }

  // ---- 停止机制：标记带讨论 id/时间戳防串话 ----
  async function checkStop(discussion) {
    let mark = null
    try { mark = await storage.loadStop() } catch { /* 读不到标记：不停止 */ }
    if (!mark) return false
    if (mark.discussionId === discussion.id) return true
    // 讨论开始后写入的无 id 标记（外部进程停止）也算命中
    if (!mark.discussionId && mark.ts >= discussion.startedAt) return true
    return false
  }

  async function discuss(args = {}) {
    await ensureLoaded()
    if (!args.topic || typeof args.topic !== 'string') {
      return { ok: false, error: 'topic 必填且必须是字符串。' }
    }
    const mode = args.mode ?? 'roundtable'
    if (!MODES.includes(mode)) {
      return { ok: false, error: `未知模式 ${args.mode}。可用模式：${MODES.join(' / ')}（roundtable 圆桌、debate 辩论、independent 独立回答、review 交叉审查）。本次零调用。` }
    }
    const { selected, error, unknown, disabled } = resolveOnly(members, args.only)
    if (error) return { ok: false, error, ...(unknown ? { unknown } : {}), ...(disabled ? { disabled } : {}) }
    const speakerNames = selected.map((m) => m.name)
    const opts = { ...providerOpts, showThinking: args.showThinking ?? baseOpts.showThinking }
    const rounds = mode === 'debate' ? Math.min(Math.max(args.rounds ?? 1, 1), 3)
      : mode === 'review' ? 2 : 1
    const contextOpts = {
      maxPrior: args.contextMaxPrior ?? baseOpts.contextMaxPrior,
      maxCharsPerReply: args.contextMaxCharsPerReply ?? baseOpts.contextMaxCharsPerReply,
    }
    const estimate = estimateDiscussion({
      topic: args.topic, memberCount: selected.length, mode, rounds,
      maxTokensPerMember: opts.maxTokensPerMember, contextMaxPrior: contextOpts.maxPrior,
    })

    // 月度熔断（调用前）：本月已用量 + 本次预估超限则拒绝，零调用
    const state = { usageWarning: null }
    const monthlyLimit = args.monthlyBudgetTokens ?? baseOpts.monthlyBudgetTokens ?? 0
    const initial = await loadUsage()
    if (initial.warning) state.usageWarning = initial.warning
    let monthlyUsed = monthUsed(initial.data)
    const monthlyFields = () => ({
      usageMonth: monthKey(),
      monthlyUsedTokens: monthlyUsed,
      monthlyBudgetTokens: monthlyLimit || 0,
      ...(state.usageWarning ? { usageWarning: state.usageWarning } : {}),
    })
    if (monthlyLimit > 0 && monthlyUsed + estimate.estTotalTokensMax > monthlyLimit) {
      return {
        ok: false, monthlyBudgetHit: true, members: speakerNames, mode, estimate, ...monthlyFields(),
        error: `月度预算熔断：本月（${monthKey()}）已用 ${monthlyUsed} token，本次预估上限约 ${estimate.estTotalTokensMax} token，合计超过月度上限 ${monthlyLimit} token，已拒绝本次调用（零调用）。可调高月度上限，或下月再聊。`,
      }
    }
    if ((estimate.calls > 9 || estimate.estTotalTokensMax > 20000) && !args.confirmed) {
      return {
        ok: false, needsConfirmation: true, members: speakerNames, mode, estimate, ...monthlyFields(),
        error: `预估 ${estimate.calls} 次调用、token 上限约 ${estimate.estTotalTokensMax}，超过默认上限（9 次/20000 token）。请先把预估报给用户确认，确认后带 confirmed=true 再调用。`,
      }
    }

    // 新讨论开始：清除旧停止标记，避免误停本次；标记带讨论 id 防串话
    try { await storage.clearStop() } catch { /* 清不掉也不阻塞讨论 */ }
    const discussion = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, startedAt: Date.now() }
    activeDiscussion = discussion
    const results = []
    let contextTruncated = false
    const finish = (extra = {}) => {
      const successCount = results.filter((r) => r.ok).length
      const failureCount = results.length - successCount
      // 全部成员调用失败 = 讨论失败，ok:false 并保留失败明细；
      // 部分成功保持 ok:true，成功/失败数写清。喊停且尚无人发言（results 为空）不算失败。
      const allFailed = results.length > 0 && successCount === 0
      return {
        ok: !allFailed,
        ...(allFailed
          ? { error: `全部成员调用失败（${failureCount}/${results.length}），本轮无任何真实回复。失败明细见 results，请逐成员排查（key/模型名/限流/余额）后重试。` }
          : {}),
        topic: args.topic, mode, members: speakerNames, estimate,
        results, successCount, failureCount, contextTruncated, ...monthlyFields(), ...extra,
        summary: args.summary === false ? undefined : toMarkdown(args.topic, results),
        summaryNote: '纪要为各成员回复拼接；共识与分歧请主持人读 results 后自行总结'
          + (failureCount ? ` 本轮成功 ${successCount}、失败 ${failureCount}，失败成员未发言、不要替其补位。` : ''),
      }
    }
    try {
      for (let round = 1; round <= rounds; round++) {
        for (const member of selected) {
          // 每位成员发言前检查停止标记，命中则不再发起新调用，已发言内容正常返回
          if (await checkStop(discussion)) {
            return finish({ stopped: true, stopNote: '已按要求停止：后续成员未再调用，已发言内容如上。' })
          }
          if (monthlyLimit > 0 && monthlyUsed >= monthlyLimit) {
            return finish({ monthlyBudgetHit: true, stopNote: `月度预算熔断：本月已用 ${monthlyUsed} token，达到月度上限 ${monthlyLimit}，后续成员未再调用。` })
          }
          // 串行发言：顺序稳定，也避免触发厂商并发限流
          // independent 互不可见；review 第一轮独立、第二轮看他人第一轮回答；
          // roundtable/debate 看此前所有成功发言（带上下文上限截断）
          let prior = []
          if (mode === 'roundtable' || mode === 'debate') {
            prior = results.filter((r) => r.ok)
          } else if (mode === 'review' && round === 2) {
            prior = results.filter((r) => r.ok && r.round === 1 && r.member !== member.name)
          }
          const built = buildPriorContext(args.topic, prior, mode, contextOpts)
          if (built.truncated) contextTruncated = true
          const result = await callMember(member, built.content, opts)
          if (mode === 'debate' || mode === 'review') result.round = round
          results.push(result)
          if (result.ok && result.usage?.total_tokens) {
            monthlyUsed = await recordUsage(member.name, result.usage.total_tokens, state)
          }
          if (args.onResult) { try { args.onResult(result) } catch { /* 外壳回调出错不影响讨论 */ } }
          const used = results.reduce((s, r) => s + (r.usage?.total_tokens ?? 0), 0)
          if (args.budgetTokens && used >= args.budgetTokens) {
            return finish({ budgetHit: true, usedTokens: used })
          }
        }
      }
      return finish()
    } finally {
      if (activeDiscussion?.id === discussion.id) activeDiscussion = null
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
        name: m.name,
        baseUrl: m.baseUrl,
        model: m.model,
        apiKeyEnv: m.apiKeyEnv,
        persona: m.persona,
        enabled: isEnabled(m),
        keySet: Boolean(await getApiKey(m)),
      })
    }
    return out
  }

  // action: add / remove / list / enable / disable / update
  // update 为 PWA 等外壳编辑成员用（改 baseUrl/model/persona/apiKeyEnv/enabled），
  // DSH 插件工具不暴露 update，行为与 v0.4.0 一致。
  async function manageMembers(args = {}) {
    await ensureLoaded()
    if (args.action === 'list') {
      return { ok: true, members: await listMembers() }
    }
    if (args.action === 'remove' || args.action === 'enable' || args.action === 'disable') {
      const i = members.findIndex((m) => m.name === args.name)
      if (i < 0) return { ok: false, error: `没有成员 ${args.name}` }
      if (args.action === 'remove') {
        members.splice(i, 1)
        return { ok: true, removed: args.name, total: members.length, persisted: await persistMembers() }
      }
      members[i].enabled = args.action === 'enable'
      return {
        ok: true,
        [args.action === 'enable' ? 'enabled' : 'disabled']: args.name,
        member: { name: members[i].name, enabled: members[i].enabled },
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
      members.push({
        name: args.name,
        baseUrl: args.baseUrl,
        model: args.model,
        apiKeyEnv: args.apiKeyEnv,
        persona: args.persona,
        enabled: args.enabled !== false,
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
      }
      for (const field of ['baseUrl', 'model', 'apiKeyEnv', 'persona']) {
        if (args[field] !== undefined) members[i][field] = args[field]
      }
      if (args.enabled !== undefined) members[i].enabled = Boolean(args.enabled)
      return { ok: true, updated: args.name, member: { ...members[i] }, persisted: await persistMembers() }
    }
    return { ok: false, error: 'action 只能是 add / remove / list / enable / disable' }
  }

  async function stop(args = {}) {
    const mark = {
      discussionId: activeDiscussion?.id ?? null,
      ts: Date.now(),
      ...(args.reason ? { reason: args.reason } : {}),
    }
    let persisted = false
    try { persisted = Boolean(await storage.saveStop(mark)) } catch { persisted = false }
    return {
      ok: true,
      stopped: Boolean(activeDiscussion),
      discussionId: mark.discussionId,
      persisted,
      note: activeDiscussion
        ? '已写入停止标记：当前发言成员结束后，讨论将在下一位成员发言前停止，已发言内容正常返回。'
        : '当前没有进行中的讨论；标记已记录，将在下次讨论开始时自动清除，不会误停下一次。',
    }
  }

  async function monthlyUsage() {
    const { data, warning } = await loadUsage()
    const key = monthKey()
    return {
      usageMonth: key,
      monthlyUsedTokens: monthUsed(data, key),
      monthlyBudgetTokens: baseOpts.monthlyBudgetTokens || 0,
      members: data[key]?.members ?? {},
      calls: data[key]?.calls ?? 0,
      ...(warning ? { usageWarning: warning } : {}),
    }
  }

  // 发送前预估（不调用）：外壳在开聊前展示/确认用
  async function previewEstimate(args = {}) {
    await ensureLoaded()
    const { selected, error } = resolveOnly(members, args.only)
    if (error) return { ok: false, error }
    const mode = args.mode ?? 'roundtable'
    const rounds = mode === 'debate' ? Math.min(Math.max(args.rounds ?? 1, 1), 3)
      : mode === 'review' ? 2 : 1
    return {
      ok: true,
      members: selected.map((m) => m.name),
      mode,
      estimate: estimateDiscussion({
        topic: args.topic ?? '', memberCount: selected.length, mode, rounds,
        maxTokensPerMember: baseOpts.maxTokensPerMember,
        contextMaxPrior: args.contextMaxPrior ?? baseOpts.contextMaxPrior,
      }),
    }
  }

  return { discuss, check, manageMembers, stop, listMembers, monthlyUsage, previewEstimate }
}
