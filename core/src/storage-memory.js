// 存储适配器接口（核心只依赖这组方法，不假设落盘方式）：
//
//   loadMembers()        -> 成员数组 | null（null = 无存档，用初始配置）
//   saveMembers(members) -> boolean 是否持久化成功
//   loadUsage()          -> { data, warning?, error? }
//                           data 按 YYYY-MM 分桶；账本损坏/不可读时
//                           error 非空、data 为 null（不抛错、不回退空账）
//   saveUsage(data)      -> { ok, warning?, error? }
//   reserveUsage({ month, amount, limit, memberName })
//                        -> { ok:true, reservationId, used, reserved,
//                             unknownTokens, unknownCalls }
//                           | { ok:false, reason:'insufficient'|'ledger_error',
//                               used, reserved, unknownTokens, error }
//                           发送前按预估预留月度额度：适配器内部同步
//                           完成读-改-写（临界区内不 await），多实例/
//                           多适配器共享同一存储不丢账、不超发。
//                           预留存 bucket.reservations（含时间戳），
//                           超过 30 分钟自动清理，防进程死亡后永久占用。
//                           有限月限时待核对额（unknown_tokens）同样
//                           占用额度：已结算+当前预留+待核对+新预留
//                           不得超限，跨场次不得重复使用同一额度
//                           （v0.5.3 复审 A 项发布阻断）。
//   settleUsage({ month, reservationId, actual, memberName, unknown?,
//                 unknownId?, unknownActualTokens?, unknownReason? })
//                        -> { ok, used, reserved, unknownTokens,
//                             unknownCalls, unknownId?, unknownRecord?,
//                             error? }
//                           移除预留，actual 计入 total/calls/members
//                           （actual>0 才计 calls）；reserved 必须返回
//                           结算后未结算预留总量（归零要报 0）。
//                           unknown>0 = 请求状态未确认（已发出但无
//                           响应/结算写入失败），按预留额记待核对
//                           （unknown_tokens/calls 聚合 + 一条带唯一
//                           id 的 unknown_records 明细），不进 total。
//   reconcileUnknown({ id, action:'charge'|'release', actualTokens?,
//                      month? })
//                        -> { ok, status:'resolved'|'already_resolved',
//                             action, chargedTokens, used, reserved,
//                             unknownTokens, unknownCalls, record }
//                           | { ok:false, reason:'not_found'|..., error }
//                           按 id 核销一笔待核对：charge 按
//                           actualTokens（缺省=记录 actualTokens，
//                           再缺省=预留估值）转入已结算，release
//                           直接释放占用。重复核销同一 id 不重复计
//                           （返回 already_resolved 与首次结果）。
//                           自定义适配器可不实现，引擎用串行队列
//                           兜底（loadUsage/applyReconcileUnknown/
//                           saveUsage）；内存/文件/localStorage 版
//                           均已实现且临界区同步。
//   返回契约（所有适配器统一，引擎也做防御性映射）：
//   预留拒绝 reason 只用 'insufficient'（额度不足，带 used/reserved）
//   或 'ledger_error'（账本损坏/写失败）；不要自创 'budget' 等别名，
//   否则额度不足会被误报成账本损坏。
//   loadStop()           -> 停止标记 { discussionId, discussionIds?, ts } | null
//   saveStop(mark)       -> boolean
//   clearStop()          -> void
//
// 方法可以同步也可以返回 Promise，引擎统一 await；但 reserve/settle
// 的临界区必须在适配器内部同步完成（或用锁串行），不能把读-改-写
// 拆到 await 两侧。自定义适配器没有 reserve/settle 时，引擎用
// WeakMap 按 storage 对象串行队列兜底（只保证同一 storage 对象，
// 多适配器共享同一底层存储时请实现 reserve/settle）。
// 已有实现：本文件内存版（默认）、storage-file.js 文件系统版（Node）、
// PWA 外壳的 localStorage 版（shells/pwa/storage-local.js）。

export const RESERVATION_TTL_MS = 30 * 60 * 1000

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isNonNegNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0

// 账本形状校验：任一分桶字段类型不对都算损坏，宁可报错暂停，
// 不把坏账当空账放行付费。返回错误文案或 null（正常）。
export function validateUsageData(data) {
  if (!isPlainObject(data)) return '月度用量账本损坏：顶层不是对象，已保留原账本未重建。'
  for (const [month, bucket] of Object.entries(data)) {
    if (!isPlainObject(bucket)) return `月度用量账本损坏：${month} 分桶不是对象，已保留原账本未重建。`
    if (bucket.total_tokens !== undefined && !isNonNegNumber(bucket.total_tokens)) {
      return `月度用量账本损坏：${month} 的 total_tokens 不是非负数，已保留原账本未重建。`
    }
    if (bucket.calls !== undefined && !isNonNegNumber(bucket.calls)) {
      return `月度用量账本损坏：${month} 的 calls 不是非负数，已保留原账本未重建。`
    }
    for (const field of ['unknown_tokens', 'unknown_calls', 'search_calls']) {
      if (bucket[field] !== undefined && !isNonNegNumber(bucket[field])) {
        return `月度用量账本损坏：${month} 的 ${field} 不是非负数，已保留原账本未重建。`
      }
    }
    if (bucket.members !== undefined) {
      if (!isPlainObject(bucket.members)
        || Object.values(bucket.members).some((v) => !isNonNegNumber(v))) {
        return `月度用量账本损坏：${month} 的 members 明细异常，已保留原账本未重建。`
      }
    }
    if (bucket.reservations !== undefined) {
      if (!isPlainObject(bucket.reservations)) {
        return `月度用量账本损坏：${month} 的 reservations 不是对象，已保留原账本未重建。`
      }
      for (const r of Object.values(bucket.reservations)) {
        if (!isPlainObject(r) || !isNonNegNumber(r.amount)
          || typeof r.ts !== 'number' || !Number.isFinite(r.ts)) {
          return `月度用量账本损坏：${month} 有一条预留记录异常，已保留原账本未重建。`
        }
      }
    }
    // 待核对明细/已核销记录：形状不对算损坏，宁可暂停也不把
    // 待核对占用静默清零放行（占用额度是发布阻断项的修复核心）
    for (const field of ['unknown_records', 'unknown_resolved']) {
      if (bucket[field] === undefined) continue
      if (!isPlainObject(bucket[field])) {
        return `月度用量账本损坏：${month} 的 ${field} 不是对象，已保留原账本未重建。`
      }
      for (const rec of Object.values(bucket[field])) {
        if (!isPlainObject(rec) || typeof rec.id !== 'string' || !rec.id
          || !isNonNegNumber(rec.tokens)
          || (rec.actualTokens !== undefined && !isNonNegNumber(rec.actualTokens))
          || (rec.at !== undefined && rec.at !== null
            && (typeof rec.at !== 'number' || !Number.isFinite(rec.at)))) {
          return `月度用量账本损坏：${month} 有一条待核对记录异常，已保留原账本未重建。`
        }
      }
    }
  }
  return null
}

const randomSuffix = () => (globalThis.crypto?.randomUUID
  ? globalThis.crypto.randomUUID()
  : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
export function newReservationId() { return `r-${randomSuffix()}` }
export function newUnknownId() { return `u-${randomSuffix()}` }

function bucketOf(data, month, create = false) {
  let bucket = data[month]
  if (!bucket && create) {
    bucket = { total_tokens: 0, calls: 0, members: {}, reservations: {} }
    data[month] = bucket
  }
  if (bucket) {
    bucket.total_tokens = bucket.total_tokens ?? 0
    bucket.calls = bucket.calls ?? 0
    bucket.members = bucket.members ?? {}
    bucket.reservations = bucket.reservations ?? {}
    bucket.unknown_tokens = bucket.unknown_tokens ?? 0
    bucket.unknown_calls = bucket.unknown_calls ?? 0
    bucket.unknown_records = bucket.unknown_records ?? {}
    bucket.unknown_resolved = bucket.unknown_resolved ?? {}
    bucket.search_calls = bucket.search_calls ?? 0
  }
  return bucket ?? null
}

// ---- 待核对（请求状态未确认）明细 ----
// 不变量：unknown_tokens = 明细 tokens 之和 + 旧版无明细的遗留额；
// unknown_calls = 明细条数 + 遗留笔数。遗留额以伪记录
// legacy-YYYY-MM 暴露，可整笔核销；核销结果存 unknown_resolved，
// 重复核销同一 id 返回首次结果、不重复计。
export const legacyUnknownId = (month) => `legacy-${month}`
function legacyUnknown(bucket, month) {
  const records = Object.values(bucket.unknown_records ?? {})
  const tokens = (bucket.unknown_tokens ?? 0)
    - records.reduce((s, r) => s + r.tokens, 0)
  if (tokens <= 0) return null
  const calls = Math.max(1, (bucket.unknown_calls ?? 0) - records.length)
  return {
    id: legacyUnknownId(month), tokens, member: null, at: null,
    month, legacy: true, calls,
    reason: '旧版账本遗留待核对（无逐笔明细，整笔核销）',
  }
}
export function unknownRecordsOfBucket(bucket, month) {
  if (!bucket) return []
  const records = Object.values(bucket.unknown_records ?? {})
    .map((r) => ({ ...r, month }))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const legacy = legacyUnknown(bucket, month)
  return legacy ? [legacy, ...records] : records
}
// 列待核对明细：month 传了只列该月，不传列全部月份（跨月遗留也看得见）
export function listUnknownRecords(data, month) {
  if (!isPlainObject(data)) return []
  const months = month ? [month] : Object.keys(data).sort()
  return months.flatMap((m) => unknownRecordsOfBucket(data[m], m))
}

// 清理过期预留（进程死亡/请求悬挂遗留），返回是否删了东西
function cleanupReservations(bucket, now) {
  let changed = false
  for (const [id, r] of Object.entries(bucket.reservations)) {
    if (now - r.ts > RESERVATION_TTL_MS) { delete bucket.reservations[id]; changed = true }
  }
  return changed
}

const reservedSum = (bucket) =>
  Object.values(bucket.reservations).reduce((s, r) => s + r.amount, 0)

// 在已校验的 data 上同步预留（就地修改 data）。调用方负责临界区与落盘。
// limit<=0/非有限 = 不限额（仍记预留，保证并发账目完整）。
// 有限额时占用口径 = 已结算 + 当前预留 + 待核对（请求状态未确认）
// + 新预留：待核对不核销就一直占额度，跨场次不重复使用同一额度。
export function applyReserve(data, { month, amount, limit, memberName, now = Date.now() }) {
  const bucket = bucketOf(data, month, true)
  cleanupReservations(bucket, now)
  const used = bucket.total_tokens
  const reserved = reservedSum(bucket)
  const unknownTokens = bucket.unknown_tokens ?? 0
  const unknownCalls = bucket.unknown_calls ?? 0
  const amt = Math.max(0, Number(amount) || 0)
  if (Number.isFinite(limit) && limit > 0
    && used + reserved + unknownTokens + amt > limit) {
    return {
      ok: false, reason: 'insufficient', used, reserved, unknownTokens, unknownCalls,
      error: `月度预算熔断：本月已结算 ${used} token，预留中 ${reserved} token，`
        + (unknownTokens > 0
          ? `另有请求状态未确认的待核对 ${unknownTokens} token 占用额度（核对厂商账单后核销/释放前一直占用），`
          : '')
        + `本次发送预估 ${amt} token，合计超过月度上限 ${limit} token，已拒绝发送（未发起新调用）。`,
    }
  }
  const reservationId = newReservationId()
  bucket.reservations[reservationId] = { amount: amt, memberName: memberName ?? null, ts: now }
  return {
    ok: true, reservationId, used, reserved: reserved + amt, unknownTokens, unknownCalls,
  }
}

// 在已校验的 data 上同步结算（就地修改 data）：移除预留，actual 入账。
// 预留已过期/不存在时 actual 照样入账，不丢真实用量。
export function applySettle(data, {
  month, reservationId, actual, memberName, unknown = 0,
  unknownId, unknownActualTokens, unknownReason, now = Date.now(),
}) {
  const bucket = bucketOf(data, month, true)
  cleanupReservations(bucket, now)
  if (reservationId) delete bucket.reservations[reservationId]
  const act = Math.max(0, Number(actual) || 0)
  if (act > 0) {
    bucket.total_tokens += act
    bucket.calls += 1
    if (memberName) bucket.members[memberName] = (bucket.members[memberName] ?? 0) + act
  }
  // 请求状态未确认（网络异常/超时无响应、或结算写入失败转待处理）：
  // 按预留额记一笔带唯一 id 的待核对明细 + 聚合，不进 total（不能
  // 冒充已结算），也不按 0 消失（不能冒充免费）。同 id 重复结算
  // 不重复记（幂等），已核销的 id 也不再记。
  const unk = Math.max(0, Number(unknown) || 0)
  let unknownRecord = null
  if (unk > 0) {
    const id = typeof unknownId === 'string' && unknownId ? unknownId : newUnknownId()
    if (bucket.unknown_records[id]) {
      unknownRecord = { ...bucket.unknown_records[id], month }
    } else if (!bucket.unknown_resolved[id]) {
      const record = {
        id, tokens: unk, member: memberName ?? null, at: now,
        ...(isNonNegNumber(unknownActualTokens)
          ? { actualTokens: unknownActualTokens } : {}),
        ...(unknownReason ? { reason: String(unknownReason) } : {}),
      }
      bucket.unknown_records[id] = record
      bucket.unknown_tokens = (bucket.unknown_tokens ?? 0) + unk
      bucket.unknown_calls = (bucket.unknown_calls ?? 0) + 1
      unknownRecord = { ...record, month }
    }
  }
  return {
    ok: true, used: bucket.total_tokens, reserved: reservedSum(bucket),
    unknownTokens: bucket.unknown_tokens ?? 0,
    unknownCalls: bucket.unknown_calls ?? 0,
    ...(unknownRecord
      ? { unknownId: unknownRecord.id, unknownRecord } : {}),
  }
}

// 在已校验的 data 上同步核销一笔待核对（就地修改 data）。
// action='charge'：按 actualTokens（缺省=记录 actualTokens，再缺省
// =预留估值 tokens）转入已结算；'release'：释放占用不入账。
// 重复核销同一 id 返回 already_resolved + 首次结果，不重复计。
// month 不传时跨月份查找（旧月遗留也能核销）。
export function applyReconcileUnknown(data, {
  id, action, actualTokens, month, now = Date.now(),
} = {}) {
  if (typeof id !== 'string' || !id) {
    return { ok: false, reason: 'invalid', error: '核销待核对需要记录 id（listUnknown 明细里的 id）。' }
  }
  if (action !== 'charge' && action !== 'release') {
    return { ok: false, reason: 'invalid', error: `核销动作只能是 charge（按实际用量入账）或 release（释放占用），收到 ${JSON.stringify(action) ?? String(action)}。` }
  }
  if (actualTokens !== undefined && !isNonNegNumber(actualTokens)) {
    return { ok: false, reason: 'invalid', error: 'actualTokens 必须是非负数（厂商账单实际 token），未核销、占用不变。' }
  }
  const months = month ? [month] : Object.keys(data).sort()
  for (const m of months) {
    const bucket = data[m]
    if (!bucket) continue
    bucketOf(data, m)
    const resolved = bucket.unknown_resolved[id]
    if (resolved) {
      return {
        ok: true, status: 'already_resolved', alreadyResolved: true,
        id, month: m, action: resolved.action,
        chargedTokens: resolved.chargedTokens,
        used: bucket.total_tokens, reserved: reservedSum(bucket),
        unknownTokens: bucket.unknown_tokens ?? 0,
        unknownCalls: bucket.unknown_calls ?? 0,
        record: { ...resolved, month: m },
        note: '该笔待核对已核销过，本次未重复计账。',
      }
    }
    const record = bucket.unknown_records[id]
      ?? (id === legacyUnknownId(m) ? legacyUnknown(bucket, m) : null)
    if (!record) continue
    const chargedTokens = action === 'charge'
      ? (actualTokens ?? record.actualTokens ?? record.tokens) : 0
    if (chargedTokens > 0) {
      bucket.total_tokens += chargedTokens
      bucket.calls += 1
      if (record.member) {
        bucket.members[record.member] = (bucket.members[record.member] ?? 0) + chargedTokens
      }
    }
    bucket.unknown_tokens = Math.max(0, (bucket.unknown_tokens ?? 0) - record.tokens)
    bucket.unknown_calls = Math.max(0,
      (bucket.unknown_calls ?? 0) - (record.legacy ? record.calls : 1))
    delete bucket.unknown_records[id]
    const resolvedRecord = {
      id, tokens: record.tokens, member: record.member ?? null,
      at: record.at ?? null, action, chargedTokens, resolvedAt: now,
      ...(record.legacy ? { legacy: true } : {}),
    }
    bucket.unknown_resolved[id] = resolvedRecord
    return {
      ok: true, status: 'resolved', alreadyResolved: false,
      id, month: m, action, chargedTokens,
      used: bucket.total_tokens, reserved: reservedSum(bucket),
      unknownTokens: bucket.unknown_tokens ?? 0,
      unknownCalls: bucket.unknown_calls ?? 0,
      record: { ...resolvedRecord, month: m },
      note: action === 'charge'
        ? `已按 ${chargedTokens} token 转入已结算，待核对占用已释放。`
        : '已释放待核对占用，未入账（确认厂商未收费后使用）。',
    }
  }
  return {
    ok: false, reason: 'not_found',
    error: `没有 id 为 ${id} 的待核对记录（可能已核销且记录不在本账本、或 id 写错），未做任何改动。`,
  }
}

// 联网搜索月度计数（本地版）：搜索发出前先按查询数计数并查月限，
// 失败也计数（保守口径：厂商可能已计费，宁可少搜不超免费额度）。
// limit<=0 = 不限（仍计数）。就地修改 data，调用方负责临界区与落盘。
export function applySearchReserve(data, { month, queries = 1, limit = 0 } = {}) {
  const bucket = bucketOf(data, month, true)
  const used = bucket.search_calls ?? 0
  const q = Math.max(0, Math.trunc(Number(queries)) || 0)
  if (Number.isFinite(limit) && limit > 0 && used + q > limit) {
    return {
      ok: false, reason: 'search_budget', searchUsed: used, searchLimit: limit,
      error: `联网搜索月度预算熔断：本月已搜 ${used} 次，本次需 ${q} 次，超过月度上限 ${limit} 次，已跳过搜索（未发起搜索请求）。调高 search.monthlyLimit（0=不限）或等下月再搜。`,
    }
  }
  bucket.search_calls = used + q
  return { ok: true, searchUsed: bucket.search_calls, searchLimit: limit || 0 }
}

export function createMemoryStorage(initial = {}) {
  let members = initial.members ?? null
  // usage 就地修改、永不换引用：两个适配器以同一 initial.usage 对象
  // 共享账本时，reserve/settle 的同步读-改-写对彼此立即可见。
  const usage = initial.usage ?? {}
  let stop = initial.stop ?? null
  const ledgerError = () => validateUsageData(usage)
  return {
    loadMembers: () => (members ? structuredClone(members) : null),
    saveMembers: (m) => { members = structuredClone(m); return true },
    loadUsage() {
      const error = ledgerError()
      if (error) return { data: null, error, warning: error }
      return { data: structuredClone(usage) }
    },
    saveUsage(data) {
      const current = ledgerError()
      if (current) return { ok: false, error: current, warning: current }
      const incoming = validateUsageData(data)
      if (incoming) return { ok: false, error: incoming, warning: incoming }
      for (const k of Object.keys(usage)) delete usage[k]
      Object.assign(usage, structuredClone(data))
      return { ok: true }
    },
    // 同步临界区：函数内无 await，多引擎共享同一存储也串行不丢账
    reserveUsage(args) {
      const error = ledgerError()
      if (error) return { ok: false, reason: 'ledger_error', used: null, reserved: null, error }
      return applyReserve(usage, args)
    },
    settleUsage(args) {
      const error = ledgerError()
      if (error) return { ok: false, used: null, error }
      return applySettle(usage, args)
    },
    reconcileUnknown(args) {
      const error = ledgerError()
      if (error) return { ok: false, reason: 'ledger_error', used: null, error }
      return applyReconcileUnknown(usage, args)
    },
    reserveSearch(args) {
      const error = ledgerError()
      if (error) return { ok: false, reason: 'ledger_error', searchUsed: null, error }
      return applySearchReserve(usage, args)
    },
    listUnknown(month) {
      const error = ledgerError()
      if (error) return { ok: false, reason: 'ledger_error', records: [], error }
      return { ok: true, records: listUnknownRecords(usage, month) }
    },
    loadStop: () => (stop ? structuredClone(stop) : null),
    saveStop: (mark) => { stop = structuredClone(mark); return true },
    clearStop: () => { stop = null },
  }
}
