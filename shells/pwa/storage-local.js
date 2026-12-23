// PWA 存储适配器：core 存储接口的 localStorage 实现。
// 成员/用量/停止标记/key/设置全部只存用户手机本机浏览器存储，
// 不经本项目应用服务器中转（直连时浏览器将 key 发给厂商接口）。
// 以后换 IndexedDB 只需换本文件，core 不改。
//
// 账本契约（与 core 约定）：
//   loadUsage() -> { data, warning?, error? }
//     账本损坏（不可解析/结构不对）时 error 非空、data=null、不抛错，
//     绝不回退空账——回退空账等于把已花用量清零、熔断失效。
//   reserveUsage({ month, amount, limit, memberName })
//     -> { ok:true, reservationId, used, reserved, unknownTokens }
//        used=已结算总量，reserved=含本次在内的未结算预留总量；
//        有限额时待核对额（请求状态未确认）同样占用额度，口径与
//        core 内存/文件适配器一致（共用 applyReserve）。
//     -> { ok:false, reason, error }（额度不足/账本损坏/写入失败）
//   settleUsage({ month, reservationId, actual, memberName, unknown? })
//     -> { ok:true, used, reserved, unknownTokens, unknownRecord? }
//        / { ok:false, error }；unknown>0 记一笔带唯一 id 的待核对
//   reconcileUnknown({ id, action, actualTokens? })
//     -> 按 id 核销待核对（charge 入账/release 释放，重复核销
//        不重复计），与 core 共用 applyReconcileUnknown
// 预留存在 bucket.reservations（带时间戳，30 分钟过期清理）。
// reserve/settle 临界区（读-改-写）同步完成、中间不 await；
// 同源多标签页之间靠 Web Locks（navigator.locks）跨页面互斥串行
// 临界区，防两页读同一旧快照互相覆盖预留（GPT v0.5.2 复审 C 项）。
// 浏览器不支持 Web Locks 时退回同步临界区：同标签页多实例仍不丢账，
// 但跨标签页强一致不保证——有限月限时预留返回带 warning 如实提示，
// 文档同步降级宣称。跨设备/不同浏览器各记各的账本，不在此保证范围。
//
// 返回契约与 core 统一：预留拒绝 reason 只用 'insufficient'
// （额度不足，带 used/reserved）或 'ledger_error'（损坏/写失败）；
// 结算返回 { ok, used, reserved, unknownTokens, unknownCalls }，
// reserved 为结算后未结算预留总量（归零报 0）。

import { validateBaseUrl } from '../../core/src/members.js'
import {
  applyReserve, applySettle, applyReconcileUnknown,
  listUnknownRecords, validateUsageData, applySearchReserve,
} from '../../core/src/storage-memory.js'

const PREFIX = 'ai-group-chat:'
const RESERVATION_TTL_MS = 30 * 60 * 1000

const readRaw = (key) => {
  try { return { ok: true, raw: localStorage.getItem(PREFIX + key) } }
  catch { return { ok: false, raw: null } }
}
const read = (key, fallback) => {
  const { ok, raw } = readRaw(key)
  if (!ok || raw === null) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}
const write = (key, value) => {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); return true }
  catch { return false }
}
const writeRaw = (key, raw) => {
  // raw=null 表示该键原本不存在，恢复为不存在；读回校验判定是否真恢复
  try {
    if (raw === null) localStorage.removeItem(PREFIX + key)
    else localStorage.setItem(PREFIX + key, raw)
  } catch { /* 由读回校验判定 */ }
  const back = readRaw(key)
  return back.ok && back.raw === raw
}

const LEDGER_CORRUPT = '本机月度用量账本已损坏（数据不可解析），为防熔断失效已暂停新的付费调用；' +
  '请勿直接清零重记，先导出/备份本机数据后联系维护者处理。'

// 读账本：区分「还没有账本」（空账）与「账本损坏」（error，绝不回退空账）
function readUsageLedger() {
  const { ok, raw } = readRaw('usage')
  if (!ok) return { data: null, error: '本机月度用量账本读取失败，已暂停新的付费调用。' }
  if (raw === null) return { data: {} }
  let data
  try { data = JSON.parse(raw) } catch { return { data: null, error: LEDGER_CORRUPT } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { data: null, error: LEDGER_CORRUPT }
  }
  return { data }
}

function usageBucket(data, month) {
  const bucket = data[month] ?? (data[month] = { total_tokens: 0, calls: 0, members: {} })
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return null
  // 字段类型不对算账本损坏，不静默 Number()||0 清零已花用量
  for (const field of ['total_tokens', 'calls', 'unknown_tokens', 'unknown_calls', 'search_calls']) {
    if (bucket[field] !== undefined &&
        (typeof bucket[field] !== 'number' || !Number.isFinite(bucket[field]) || bucket[field] < 0)) {
      return null
    }
    bucket[field] = bucket[field] ?? 0
  }
  if (!bucket.members || typeof bucket.members !== 'object' || Array.isArray(bucket.members)) {
    bucket.members = {}
  }
  if (!bucket.reservations || typeof bucket.reservations !== 'object' ||
      Array.isArray(bucket.reservations)) {
    bucket.reservations = {}
  }
  // 待核对明细/已核销记录形状不对算损坏：静默重置会把占用额度
  // 清零放行，绝不允许（与 core validateUsageData 同口径）
  for (const field of ['unknown_records', 'unknown_resolved']) {
    if (bucket[field] === undefined) bucket[field] = {}
    else if (!bucket[field] || typeof bucket[field] !== 'object' ||
        Array.isArray(bucket[field])) return null
  }
  return bucket
}

// 清理过期预留（进程被杀/标签页关闭后残留的预留不能永久占用额度）
function pruneReservations(bucket, now = Date.now()) {
  let changed = false
  for (const [id, r] of Object.entries(bucket.reservations)) {
    if (!r || typeof r !== 'object' || !(Number(r.amount) >= 0) ||
        !Number.isFinite(Number(r.ts)) || now - Number(r.ts) > RESERVATION_TTL_MS) {
      delete bucket.reservations[id]
      changed = true
    }
  }
  return changed
}
// 跨标签页互斥：Web Locks 可用时用它串行临界区（返回 Promise，
// 引擎统一 await）；不可用时同步执行并在有限额预留时带 warning
// 如实提示跨标签页强一致不保证（文档同步降级宣称）。
const LEDGER_LOCK_NAME = 'ai-group-chat:usage-ledger'
const hasWebLocks = () =>
  typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
function withLedgerLock(fn) {
  if (hasWebLocks()) return navigator.locks.request(LEDGER_LOCK_NAME, fn)
  return fn()
}
const noLockWarning = (cap) => (!hasWebLocks() && cap > 0
  ? '当前浏览器不支持 Web Locks：同源多标签页同时发送时月度账本跨页强一致不保证，建议只在一个标签页开聊。'
  : undefined)

// 读最新保存的月限（每次预留在锁内调用）：旧标签页引擎创建时
// 读到的限额可能已过期——另一页刚保存/导入的更严格限额必须对
// 旧页的下一笔预留立即生效，不能沿用旧配置放行（GPT v0.5.4
// 复审 P0-1）。设置不存在 = 未设限额（0）；设置存在但读不到/
// 不可解析/月限值非法（空、负数、布尔、非数字）= 失效，暂停
// 新请求并提示，绝不静默当不限。
export function readLatestMonthlyLimit() {
  const { ok, raw } = readRaw('settings')
  if (!ok) {
    return { ok: false, error: '本机设置读取失败，无法确认最新月度上限，已暂停新的付费调用（零调用）。请刷新页面或检查浏览器存储后重试。' }
  }
  if (raw === null) return { ok: true, limit: 0 }
  let settings
  try { settings = JSON.parse(raw) } catch {
    return { ok: false, error: '本机设置数据已损坏（不可解析），无法确认最新月度上限，已暂停新的付费调用（零调用）。请到设置页重新保存月度上限后重试。' }
  }
  if (!isPlainObject(settings)) {
    return { ok: false, error: '本机设置数据格式不对，无法确认最新月度上限，已暂停新的付费调用（零调用）。请到设置页重新保存月度上限后重试。' }
  }
  const value = settings.monthlyBudgetTokens
  if (value === undefined) return { ok: true, limit: 0 }
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value)
    : NaN
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `本机设置中的月度上限无效（${JSON.stringify(value) ?? String(value)}），已暂停新的付费调用（零调用），不会静默当不限处理。请到设置页填有限非负数（明确填 0 才是不限）后重试。` }
  }
  return { ok: true, limit: n }
}

// 同步临界区：锁内读最新设置月限并与调用方限额合并更严格者 ->
// 读账本 -> 查额度 -> 写预留，中间不 await。
// 占用口径与 core 共用 applyReserve：已结算+当前预留+待核对
// （请求状态未确认）+新预留，有限额时待核对跨场次一直占额度。
function reserveSync({ month, amount, limit, memberName } = {}) {
  const amt = Number(amount)
  if (!month || !Number.isFinite(amt) || amt < 0) {
    return { ok: false, reason: 'ledger_error', error: '预留参数无效（month/amount），本次零调用。' }
  }
  const latest = readLatestMonthlyLimit()
  if (!latest.ok) {
    // pause：即使调用方引擎以为不限额也必须停（旧页口径已过期）
    return { ok: false, reason: 'ledger_error', pause: true, settingsError: true,
      error: latest.error }
  }
  const callerCap = Number(limit) > 0 ? Number(limit) : 0
  const cap = callerCap > 0 && latest.limit > 0
    ? Math.min(callerCap, latest.limit)
    : (callerCap || latest.limit)
  const { data, error } = readUsageLedger()
  if (error) return { ok: false, reason: 'ledger_error', effectiveLimit: cap, error }
  if (validateUsageData(data)) {
    return { ok: false, reason: 'ledger_error', effectiveLimit: cap, error: LEDGER_CORRUPT }
  }
  const bucket = usageBucket(data, month)
  if (!bucket) {
    return { ok: false, reason: 'ledger_error', effectiveLimit: cap, error: LEDGER_CORRUPT }
  }
  pruneReservations(bucket) // 畸形/过期预留先清，再走 core 占用口径
  const result = applyReserve(data, { month, amount: amt, limit: cap, memberName })
  if (!result.ok) {
    write('usage', data) // 顺带把过期清理落盘，失败不影响拒绝结论
    return { ...result, effectiveLimit: cap }
  }
  if (!write('usage', data)) {
    return { ok: false, reason: 'ledger_error', used: result.used,
      reserved: result.reserved - amt, unknownTokens: result.unknownTokens,
      effectiveLimit: cap,
      error: '用量预留写入本机存储失败（可能存储空间不足），为防超支已拒绝本次调用（零调用）。' }
  }
  const warning = noLockWarning(cap)
  return { ...result, effectiveLimit: cap, ...(warning ? { warning } : {}) }
}

// 同步临界区：删预留 -> 累计实际用量，中间不 await。
// 预留已过期被清理时仍如实记账（钱已花，不能因为预留没了就不记）。
// unknown>0：请求状态未确认，按预留额记一笔带唯一 id 的待核对
// 明细（core applySettle），不进已结算总量、占用后续额度。
function settleSync(args = {}) {
  const { month, reservationId, actual } = args
  const act = Number(actual)
  if (!month || !Number.isFinite(act) || act < 0) {
    return { ok: false, error: '结算参数无效（month/actual），实际用量未能记账。' }
  }
  const { data, error } = readUsageLedger()
  if (error) return { ok: false, error }
  if (validateUsageData(data)) return { ok: false, error: LEDGER_CORRUPT }
  const bucket = usageBucket(data, month)
  if (!bucket) return { ok: false, error: LEDGER_CORRUPT }
  const hadReservation = Boolean(reservationId && bucket.reservations[reservationId])
  pruneReservations(bucket)
  const result = applySettle(data, { ...args, actual: act })
  if (!write('usage', data)) {
    return { ok: false, used: result.used, reserved: result.reserved,
      unknownTokens: result.unknownTokens,
      error: '用量结算写入本机存储失败（可能存储空间不足），本次实际用量未能持久化累计。' }
  }
  return { ...result,
    ...(hadReservation ? {} : { warning: '未找到对应预留（可能已过期清理），实际用量已如实记账。' }) }
}

// 同步临界区：按 id 核销待核对（charge 入账/release 释放，
// 重复核销不重复计），与 core 共用 applyReconcileUnknown。
// 已核销/未找到不落盘；写失败如实报错且占用不变，可重试。
function reconcileSync(args = {}) {
  const { data, error } = readUsageLedger()
  if (error) return { ok: false, reason: 'ledger_error', error }
  if (validateUsageData(data)) return { ok: false, reason: 'ledger_error', error: LEDGER_CORRUPT }
  const result = applyReconcileUnknown(data, args)
  if (!result.ok || result.alreadyResolved) return result
  if (!write('usage', data)) {
    return { ok: false, reason: 'ledger_error', used: null,
      error: '核销写入本机存储失败（可能存储空间不足），待核对占用不变，请重试核销。' }
  }
  return result
}

// 联网搜索月度计数：与 reserve/settle 同一账本锁内读-改-写
function reserveSearchSync(args = {}) {
  const { data, error } = readUsageLedger()
  if (error) return { ok: false, reason: 'ledger_error', searchUsed: null, error }
  if (validateUsageData(data)) {
    return { ok: false, reason: 'ledger_error', searchUsed: null, error: LEDGER_CORRUPT }
  }
  const bucket = usageBucket(data, args.month)
  if (!bucket) return { ok: false, reason: 'ledger_error', searchUsed: null, error: LEDGER_CORRUPT }
  const result = applySearchReserve(data, args)
  if (!result.ok) return result
  if (!write('usage', data)) {
    return { ok: false, reason: 'ledger_error', searchUsed: null,
      error: '搜索计数写入本机存储失败，为防超免费额度已跳过搜索。' }
  }
  return result
}

function listUnknownSync(month) {
  const { data, error } = readUsageLedger()
  if (error) return { ok: false, reason: 'ledger_error', records: [], error }
  if (validateUsageData(data)) {
    return { ok: false, reason: 'ledger_error', records: [], error: LEDGER_CORRUPT }
  }
  return { ok: true, records: listUnknownRecords(data, month) }
}

export function createLocalStorageAdapter() {
  return {
    loadMembers: () => read('members', null),
    saveMembers: (members) => write('members', members),
    loadUsage: () => {
      const { data, error } = readUsageLedger()
      return error ? { data: null, error, warning: error } : { data }
    },
    saveUsage: (data) => write('usage', data)
      ? { ok: true }
      : { ok: false, error: '月度用量写入本机存储失败（可能存储空间不足），本次用量未能持久化累计。',
          warning: '月度用量写入本机存储失败（可能存储空间不足），本次用量未能持久化累计。' },
    reserveUsage: (args = {}) => withLedgerLock(() => reserveSync(args)),
    settleUsage: (args = {}) => withLedgerLock(() => settleSync(args)),
    reconcileUnknown: (args = {}) => withLedgerLock(() => reconcileSync(args)),
    reserveSearch: (args = {}) => withLedgerLock(() => reserveSearchSync(args)),
    listUnknown: (month) => withLedgerLock(() => listUnknownSync(month)),
    loadStop: () => read('stop', null),
    saveStop: (mark) => write('stop', mark),
    clearStop: () => { try { localStorage.removeItem(PREFIX + 'stop') } catch { /* 忽略 */ } },
  }
}

// key 绑定存储：以成员唯一 ID 为键，条目带授权 baseUrl。
// 取 key 时成员当前 baseUrl 必须与授权地址一致（归一化后），
// 否则视为未填——导入配置/改地址后旧 key 绝不发给新地址。
// 旧版按成员名存的条目（字符串）无授权地址记录、无法证明当初授权给
// 哪个地址：不自动迁移、不按当前地址绑定，一律视为不可用，
// 界面提示用户重新填写（重新绑定）；用户确认后可删除旧记录。
export const normalizeBaseUrl = (u) => {
  try {
    const url = new URL(String(u ?? '').trim())
    url.protocol = url.protocol.toLowerCase()
    url.hostname = url.hostname.toLowerCase()
    return url.toString().replace(/\/$/, '')
  } catch {
    return String(u ?? '').trim().replace(/\/$/, '')
  }
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
// 把文件里的绑定 key 合并进 keys 对象（就地修改），返回接受/拒绝名单。
// 只接受与导入成员 ID+baseUrl 完全匹配的条目，其余拒绝。
function mergeBoundKeys(keys, entries, members) {
  const accepted = []
  const rejected = []
  for (const [id, entry] of Object.entries(entries ?? {})) {
    const member = members.find((m) => m.id === id)
    // 绑定凭据与手动添加/导入共用同一地址校验：形似私网前缀的
    // 非 IP 域名不许明文 HTTP 绑定，旧 key 不发给这类地址
    if (member && entry && typeof entry === 'object' && entry.key &&
        !validateBaseUrl(entry.baseUrl) && !validateBaseUrl(member.baseUrl) &&
        normalizeBaseUrl(entry.baseUrl) === normalizeBaseUrl(member.baseUrl)) {
      keys[id] = { key: entry.key, baseUrl: normalizeBaseUrl(member.baseUrl), name: member.name }
      accepted.push(member.name)
    } else {
      rejected.push(entry?.name ?? id)
    }
  }
  return { accepted, rejected }
}

export const keyStore = {
  // member: { id, name, baseUrl }
  get: (member) => {
    if (!member?.id) return undefined
    const entry = read('keys', {})[member.id]
    if (!entry || typeof entry !== 'object' || !entry.key) return undefined
    return normalizeBaseUrl(entry.baseUrl) === normalizeBaseUrl(member.baseUrl)
      ? entry.key
      : undefined
  },
  // 返回是否写入成功，失败必须由界面如实提示。
  // 绑定新 key 前与手动添加/导入共用同一地址校验：成员地址不合规
  // （如形似私网前缀域名的明文 HTTP）拒绝绑定；清除 key 不受限。
  set: (member, key) => {
    if (!member?.id) return false
    if (key && validateBaseUrl(member.baseUrl)) return false
    const keys = read('keys', {})
    if (key) keys[member.id] = { key, baseUrl: normalizeBaseUrl(member.baseUrl), name: member.name }
    else delete keys[member.id]
    return write('keys', keys)
  },
  // 导出用：带绑定信息（成员 ID + 授权地址），导入时逐条核对
  all: () => read('keys', {}),
  // 导入用：只接受与导入成员 ID+baseUrl 完全匹配的条目，其余拒绝并返回名单
  importBound: (entries, members) => {
    const keys = read('keys', {})
    const { accepted, rejected } = mergeBoundKeys(keys, entries, members)
    return { ok: write('keys', keys), accepted, rejected }
  },
  // 成员地址变更/导入换地址时作废旧绑定，返回被作废的成员名
  invalidateFor: (memberIds) => {
    const keys = read('keys', {})
    const names = []
    for (const id of memberIds) {
      if (keys[id]) { names.push(keys[id].name ?? id); delete keys[id] }
    }
    write('keys', keys)
    return names
  },
  // 旧版按名 key 检测：只报告、不迁移、不绑定当前地址（无可靠授权依据）
  legacyKeyNames: () =>
    Object.entries(read('keys', {}))
      .filter(([, v]) => typeof v === 'string')
      .map(([k]) => k),
  // 用户确认后删除旧版按名记录；返回是否写入成功。新格式条目不动。
  discardLegacyKeys: () => {
    const keys = read('keys', {})
    let changed = false
    for (const [k, v] of Object.entries(keys)) {
      if (typeof v === 'string') { delete keys[k]; changed = true }
    }
    return changed ? write('keys', keys) : true
  },
  // 返回是否真的清掉；失败（存储异常）界面必须如实提示，不能假报成功
  clearAll: () => {
    try {
      localStorage.removeItem(PREFIX + 'keys')
      return localStorage.getItem(PREFIX + 'keys') === null
    } catch { return false }
  },
}

// 搜索 key 存储：按 provider 分开存，只存本机；导出默认不带
// （与成员 key 同口径，明文备份也不含搜索 key，换机需重填）。
export const searchKeyStore = {
  get: (provider) => read('searchKeys', {})[provider] || undefined,
  set: (provider, key) => {
    const all = read('searchKeys', {})
    if (key) all[provider] = key
    else delete all[provider]
    return write('searchKeys', all)
  },
  clearAll: () => write('searchKeys', {}),
}

// 外壳设置：月度上限、单成员输出上限等。set 返回是否写入成功，
// 调用方必须检查——写入失败绝不能提示保存/导入完成。
export const settingsStore = {
  get: () => read('settings', {}),
  set: (patch) => write('settings', { ...read('settings', {}), ...patch }),
}

// 共享记忆：用户在设置页维护、全员可见的长期记忆文本，只存本机；
// 讨论时注入每位成员 system 提示（core sharedMemory）。不是 key，
// 导出配置默认携带，方便换机恢复。
export const memoryStore = {
  get: () => {
    const v = read('sharedMemory', '')
    return typeof v === 'string' ? v : ''
  },
  set: (text) => write('sharedMemory', String(text ?? '')),
  clear: () => write('sharedMemory', ''),
}

// 话题草稿：输入时自动存本机，刷新/重开恢复，防写一半丢失；
// 只存本机，不进配置导出、不进调试日志。封顶防误粘贴撑爆存储。
// 带唯一 revision（含标签页 ID）：讨论成功只清自己提交的那一版，
// 另一标签页等待期间写的新草稿（哪怕同字）不被旧讨论清掉
// （豆龙 2026-12-24 复审 P1-1）。旧版纯字符串草稿仍可读，rev=null。
export const TOPIC_DRAFT_MAX = 20000
// 草稿在 localStorage 的完整键名：界面层订阅 storage 事件做多标签页同步用
export const DRAFT_STORAGE_KEY = `${PREFIX}topicDraft`
const draftRecord = (v) => {
  if (typeof v === 'string') return { text: v.slice(0, TOPIC_DRAFT_MAX), rev: null }
  if (v && typeof v === 'object' && typeof v.text === 'string') {
    return {
      text: v.text.slice(0, TOPIC_DRAFT_MAX),
      rev: typeof v.rev === 'string' && v.rev ? v.rev : null,
    }
  }
  return { text: '', rev: null }
}
export const draftStore = {
  get: () => draftRecord(read('topicDraft', '')).text,
  getRecord: () => draftRecord(read('topicDraft', '')),
  // 成功返回本次 revision，写失败返回 false（界面据此报警）
  set: (text, rev) => {
    const r = typeof rev === 'string' && rev ? rev : null
    return write('topicDraft', { text: String(text ?? '').slice(0, TOPIC_DRAFT_MAX), rev: r })
      ? (r ?? true)
      : false
  },
  clear: () => write('topicDraft', { text: '', rev: null }),
  // 只清指定版本：存储里已是别的 revision（另一页新草稿）返回
  // 'kept' 不动它；版本对上清掉返回 'cleared'；写失败 'failed'。
  // 调用方应在跨页锁内调用（界面层 navigator.locks），比较与清除
  // 同一临界区，防比较后被另一页抢先写入。
  clearIf: ({ rev, text } = {}) => {
    const cur = draftRecord(read('topicDraft', ''))
    const same = rev ? cur.rev === rev : (cur.rev === null && cur.text === String(text ?? ''))
    if (!same) return 'kept'
    return write('topicDraft', { text: '', rev: null }) ? 'cleared' : 'failed'
  },
}

// 上一轮讨论记录：讨论成功后存本机，刷新/误关重开能恢复发言与
// 总结（花了 token 的结果不因刷新全丢）。只留上一轮、新一轮成功
// 后覆盖；只存本机，不进配置导出、不进调试日志。字段白名单：
// 只落话题/模式/成员名/轮次/成败/回复或错误/用量，多余字段
// （含任何 key 样式字段）一律不落盘。总量封顶，超限按比例截断
// 各回复并标记 truncated，界面明示，不假装全文都在。
export const TRANSCRIPT_MAX_CHARS = 120000
// 记录在 localStorage 的完整键名：界面层订阅 storage 事件做多标签页同步用
export const TRANSCRIPT_STORAGE_KEY = `${PREFIX}lastTranscript`
const normalizeTranscript = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.topic !== 'string' || !Array.isArray(value.results)) return null
  // 任何一处截断（话题/results 数/error/总量封顶）都标记 truncated，
  // 界面与导出如实标注，不假装全文都在（豆龙 2026-12-24 复审 P1-4）
  let truncated = value.truncated === true
  if (value.results.length > 64) truncated = true
  const results = value.results.slice(0, 64).map((r) => {
    if (!r || typeof r !== 'object') return null
    if (typeof r.error === 'string' && r.error.length > 2000) truncated = true
    return {
      member: String(r.member ?? '未知成员').slice(0, 100),
      ...(Number.isFinite(r.round) ? { round: r.round } : {}),
      ok: r.ok === true,
      ...(r.skipped === true ? { skipped: true } : {}),
      ...(typeof r.reply === 'string' ? { reply: r.reply } : {}),
      ...(typeof r.error === 'string' ? { error: r.error.slice(0, 2000) } : {}),
      ...(r.usage && Number.isFinite(r.usage.total_tokens)
        ? { usage: { total_tokens: r.usage.total_tokens, ...(r.usage.estimated ? { estimated: true } : {}) } }
        : {}),
    }
  }).filter(Boolean)
  if (value.topic.length > TOPIC_DRAFT_MAX) truncated = true
  const out = {
    topic: value.topic.slice(0, TOPIC_DRAFT_MAX),
    mode: typeof value.mode === 'string' ? value.mode.slice(0, 30) : '',
    at: typeof value.at === 'string' ? value.at.slice(0, 40) : '',
    monthlyUsedTokens: Number.isFinite(value.monthlyUsedTokens) ? value.monthlyUsedTokens : 0,
    results,
    ...(truncated ? { truncated: true } : {}),
  }
  // 总量封顶按最终序列化长度反复限缩：先按比例缩最长的正文字段
  // （reply/error/topic），仍超就丢末尾 results，保证落盘 <= 封顶；
  // 读取时再 normalize 不二次缩水（已封顶且标记保留）。
  let size = JSON.stringify(out).length
  while (size > TRANSCRIPT_MAX_CHARS) {
    out.truncated = true
    const fields = [
      { get: () => out.topic, set: (v) => { out.topic = v } },
      ...out.results.flatMap((r) => [
        ...(typeof r.reply === 'string'
          ? [{ get: () => r.reply, set: (v) => { r.reply = v } }] : []),
        ...(typeof r.error === 'string'
          ? [{ get: () => r.error, set: (v) => { r.error = v } }] : []),
      ]),
    ].filter((f) => f.get().length > 0)
    if (!fields.length) {
      if (!out.results.length) break
      out.results.pop()
    } else {
      const excess = size - TRANSCRIPT_MAX_CHARS
      const totalText = fields.reduce((s, f) => s + f.get().length, 0)
      for (const f of fields) {
        const cut = Math.max(1, Math.ceil(excess * f.get().length / totalText))
        f.set(f.get().slice(0, Math.max(0, f.get().length - cut)))
      }
    }
    size = JSON.stringify(out).length
  }
  return out
}
export const transcriptStore = {
  get: () => normalizeTranscript(read('lastTranscript', null)),
  // 返回 { ok, truncated }：写失败 ok=false，界面明示刷新会丢
  set: (value) => {
    const normalized = normalizeTranscript(value)
    if (!normalized) return { ok: false, truncated: false }
    return { ok: write('lastTranscript', normalized), truncated: normalized.truncated === true }
  },
  clear: () => write('lastTranscript', null),
}

// 调试日志：本机环形保存最近 50 条（错误/系统事件），设置页调试区
// 查看与导出。写入前抹掉 key 样式字符串，日志绝不含密钥。
const DEBUG_LOG_MAX = 50
const scrubSecrets = (text) => String(text ?? '')
  .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  .replace(/Bearer\s+[A-Za-z0-9_.-]{8,}/gi, 'Bearer ***')
export const debugLog = {
  list: () => {
    const v = read('debugLog', [])
    return Array.isArray(v) ? v : []
  },
  add: (level, text) => {
    const entries = debugLog.list()
    entries.push({
      at: new Date().toISOString(),
      level: String(level ?? 'info'),
      text: scrubSecrets(text).slice(0, 500),
    })
    return write('debugLog', entries.slice(-DEBUG_LOG_MAX))
  },
  clear: () => write('debugLog', []),
}

// ---------- 配置导入：先逐项校验、整体拒绝，再快照回滚写入 ----------

const SETTINGS_KEYS = ['monthlyBudgetTokens', 'maxTokensPerMember']

export function validateImportPayload(payload) {
  const errors = []
  if (!isPlainObject(payload)) return { ok: false, errors: ['配置文件不是 JSON 对象。'] }
  if (!Array.isArray(payload.members)) {
    errors.push('members 必须是数组。')
  } else if (!payload.members.length) {
    errors.push('members 为空：导入空名单会清空现有成员，已拒绝。')
  } else {
    const names = new Set()
    const ids = new Set()
    payload.members.forEach((m, i) => {
      const at = `第 ${i + 1} 位成员`
      if (!isPlainObject(m)) { errors.push(`${at}不是对象。`); return }
      const name = typeof m.name === 'string' ? m.name.trim() : ''
      if (!name) errors.push(`${at} name 为空或不是字符串。`)
      else if (names.has(name)) errors.push(`${at} name「${name}」重复。`)
      else names.add(name)
      if (m.id !== undefined) {
        if (typeof m.id !== 'string' || !m.id.trim()) errors.push(`${at} id 不是非空字符串。`)
        else if (ids.has(m.id)) errors.push(`${at} id「${m.id}」重复。`)
        else ids.add(m.id)
      }
      // 与核心手动添加共用同一地址校验：默认只允许 https，
      // http 仅限本机/内网，公网明文 HTTP 导入同样拒绝（复审 E 项）
      if (typeof m.baseUrl !== 'string' || validateBaseUrl(m.baseUrl.trim())) {
        errors.push(`${at}${name ? `「${name}」` : ''} baseUrl 不合规：${typeof m.baseUrl === 'string' ? validateBaseUrl(m.baseUrl.trim()) : '不是字符串'}。`)
      }
      if (typeof m.model !== 'string' || !m.model.trim()) {
        errors.push(`${at}${name ? `「${name}」` : ''} model 为空或不是字符串。`)
      }
      if (m.enabled !== undefined && typeof m.enabled !== 'boolean') {
        errors.push(`${at}${name ? `「${name}」` : ''} enabled 必须是布尔值。`)
      }
      if (m.apiKeyEnv !== undefined && typeof m.apiKeyEnv !== 'string') {
        errors.push(`${at}${name ? `「${name}」` : ''} apiKeyEnv 必须是字符串。`)
      }
      if (m.persona !== undefined && typeof m.persona !== 'string') {
        errors.push(`${at}${name ? `「${name}」` : ''} persona 必须是字符串。`)
      }
    })
  }
  if (payload.settings !== undefined) {
    if (!isPlainObject(payload.settings)) {
      errors.push('settings 必须是对象。')
    } else {
      const s = payload.settings
      if (s.monthlyBudgetTokens !== undefined &&
          !((typeof s.monthlyBudgetTokens === 'number' ||
             (typeof s.monthlyBudgetTokens === 'string' && s.monthlyBudgetTokens.trim() !== '')) &&
           Number.isFinite(Number(s.monthlyBudgetTokens)) && Number(s.monthlyBudgetTokens) >= 0)) {
        errors.push('settings.monthlyBudgetTokens 必须是非负数字（数字字符串也可，导入时转数字）。')
      }
      if (s.maxTokensPerMember !== undefined &&
          (typeof s.maxTokensPerMember !== 'number' ||
           !Number.isFinite(s.maxTokensPerMember) || s.maxTokensPerMember <= 0)) {
        errors.push('settings.maxTokensPerMember 必须是正数。')
      }
    }
  }
  if (payload.keys !== undefined) {
    if (!isPlainObject(payload.keys)) {
      errors.push('keys 必须是对象。')
    } else {
      for (const [id, entry] of Object.entries(payload.keys)) {
        if (!isPlainObject(entry) || typeof entry.key !== 'string' || !entry.key ||
            typeof entry.baseUrl !== 'string' || validateBaseUrl(entry.baseUrl.trim())) {
          errors.push(`keys 条目「${entry?.name ?? id}」格式不对（需含 key 与合法授权 baseUrl）。`)
        }
      }
    }
  }
  return { ok: !errors.length, errors }
}

// 整体导入：任一校验不合规整体拒绝、零写入；写入任一步失败
// 回滚到导入前快照，回滚不成的部分逐项列明。绝不假报导入完成。
// oldMembers：导入前成员名单（算地址/启用/额度变化摘要与 key 作废用）。
export function applyImport(payload, { oldMembers = [] } = {}) {
  const validation = validateImportPayload(payload)
  if (!validation.ok) {
    return { ok: false, stage: 'validate', errors: validation.errors,
      error: `导入已整体拒绝，未写入任何内容：\n${validation.errors.join('\n')}` }
  }

  // 整理导入成员 + key 绑定核对：同 ID/同名成员地址变了，旧 key 作废；
  // 地址未变沿用旧 ID，绑定继续有效。绝不把旧地址授权的 key 发给新地址。
  const imported = payload.members.map((m) => ({
    ...m, name: m.name.trim(), baseUrl: m.baseUrl.trim(), model: m.model.trim(),
  }))
  const invalidatedIds = []
  const changes = []
  for (const m of imported) {
    const old = oldMembers.find((o) => (m.id && o.id === m.id) || o.name === m.name)
    if (old && normalizeBaseUrl(old.baseUrl) !== normalizeBaseUrl(m.baseUrl)) {
      if (old.id) invalidatedIds.push(old.id)
      if (m.id && m.id !== old.id) invalidatedIds.push(m.id)
      m.id = m.id ?? old.id
      changes.push(`${m.name}：接口地址 ${old.baseUrl} → ${m.baseUrl}（旧 key 作废，需重新填写）`)
    } else if (old) {
      if (!m.id) m.id = old.id
      if (Boolean(old.enabled) !== Boolean(m.enabled ?? true)) {
        changes.push(`${m.name}：启用状态 ${old.enabled ? '启用' : '停用'} → ${(m.enabled ?? true) ? '启用' : '停用'}`)
      }
    } else {
      changes.push(`${m.name}：新增成员（${m.baseUrl}，${(m.enabled ?? true) ? '启用' : '停用'}）`)
    }
  }
  for (const old of oldMembers) {
    if (!imported.some((m) => (old.id && m.id === old.id) || m.name === old.name)) {
      changes.push(`${old.name}：导入后移除`)
    }
  }

  const settingsBefore = settingsStore.get()
  let settingsAfter = settingsBefore
  if (payload.settings) {
    settingsAfter = { ...settingsBefore }
    for (const k of SETTINGS_KEYS) {
      if (payload.settings[k] !== undefined) settingsAfter[k] = Number(payload.settings[k])
    }
    if ((settingsBefore.monthlyBudgetTokens ?? 0) !== (settingsAfter.monthlyBudgetTokens ?? 0)) {
      changes.push(`月度 token 上限：${settingsBefore.monthlyBudgetTokens ?? 0} → ${settingsAfter.monthlyBudgetTokens ?? 0}`)
    }
    if ((settingsBefore.maxTokensPerMember ?? 800) !== (settingsAfter.maxTokensPerMember ?? 800)) {
      changes.push(`单成员输出上限：${settingsBefore.maxTokensPerMember ?? 800} → ${settingsAfter.maxTokensPerMember ?? 800}`)
    }
  }

  // 快照：导入前三处原始值，任一步失败按快照回滚
  const snapshot = {}
  for (const key of ['members', 'keys', 'settings']) {
    const { ok, raw } = readRaw(key)
    if (!ok) {
      return { ok: false, stage: 'snapshot',
        error: '导入前读取本机存储失败，已放弃导入，未写入任何内容。' }
    }
    snapshot[key] = raw
  }

  // 预先算好 keys 新值（作废换地址旧绑定 + 合并文件绑定 key）
  let nextKeys = null
  let acceptedKeys = []
  let rejectedKeys = []
  const invalidatedNames = []
  if (invalidatedIds.length || payload.keys) {
    const current = read('keys', null)
    if (snapshot.keys !== null && !isPlainObject(current)) {
      return { ok: false, stage: 'keys',
        error: '本机 key 存储数据损坏，无法安全导入，已放弃导入，未写入任何内容。' }
    }
    nextKeys = { ...(current ?? {}) }
    for (const id of invalidatedIds) {
      if (nextKeys[id]) { invalidatedNames.push(nextKeys[id].name ?? id); delete nextKeys[id] }
    }
    if (payload.keys) {
      ;({ accepted: acceptedKeys, rejected: rejectedKeys } =
        mergeBoundKeys(nextKeys, payload.keys, imported))
    }
  }

  const steps = [
    { key: 'members', label: '成员配置', value: imported },
    ...(nextKeys ? [{ key: 'keys', label: 'key 绑定', value: nextKeys }] : []),
    ...(payload.settings ? [{ key: 'settings', label: '设置（额度等）', value: settingsAfter }] : []),
  ]
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    const expected = JSON.stringify(step.value)
    const okWrite = write(step.key, step.value) && readRaw(step.key).raw === expected
    if (!okWrite) {
      const notWritten = steps.slice(i).map((s) => s.label)
      const labels = { members: '成员配置', keys: 'key 绑定', settings: '设置（额度等）' }
      const rollbackFailed = []
      for (const key of ['members', 'keys', 'settings']) {
        if (!writeRaw(key, snapshot[key])) rollbackFailed.push(labels[key])
      }
      return {
        ok: false, stage: step.key, notWritten, rollbackFailed,
        error: `导入失败：「${step.label}」写入本机存储失败（可能存储空间不足），导入未完成。` +
          `未写入：${notWritten.join('、')}。` +
          (rollbackFailed.length
            ? `回滚未恢复：${rollbackFailed.join('、')}（请检查本机存储后手动核对）。`
            : '已回滚到导入前状态。'),
      }
    }
  }

  return { ok: true, members: imported, changes, invalidatedNames, acceptedKeys, rejectedKeys,
    settingsBefore, settingsAfter }
}
