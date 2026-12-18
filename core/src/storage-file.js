// 文件系统存储适配器（仅 Node 环境：DSH 插件外壳、独立 CLI 外壳使用）。
// 浏览器外壳不要 import 本文件（会拉入 node:fs）；手机端用 localStorage 适配器。
// 成员文件只存环境变量名，绝不存 key 原文；文件权限 0o600。
//
// 月度账本：reserve/settle/load/save 全部同步 IO + 锁文件（open 'wx'
// 重试超时）串行临界区，多实例/多进程共享同一账本文件不丢账、不超发。
// 账本损坏/不可读时 loadUsage 返回 { data:null, error }，保留原文件
// 不备份重建、不回退空账；拿不到锁/写失败返回 ledger_error。
import {
  readFileSync, writeFileSync, mkdirSync, renameSync, rmSync,
  openSync, closeSync, statSync,
} from 'node:fs'
import { dirname } from 'node:path'
import {
  validateUsageData, applyReserve, applySettle,
  applyReconcileUnknown, listUnknownRecords, applySearchReserve,
} from './storage-memory.js'

const LOCK_TIMEOUT_MS = 5000
const LOCK_STALE_MS = 10000 // 临界区是毫秒级同步 IO，锁超过 10s 视为持有进程已死

// membersFile / usageFile / stopFile 任一为 null = 该项只记内存。
export function createFileStorage({ membersFile = null, usageFile = null, stopFile = null } = {}) {
  let memoryMembers = null
  const memoryUsage = {} // 就地修改不换引用（usageFile=null 时的账本）
  let memoryStop = null

  const writeJson = (file, data) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
  }

  // ---- 账本原始读写（调用方持有锁时用，不再加锁） ----
  function readUsageRaw() {
    if (!usageFile) {
      const error = validateUsageData(memoryUsage)
      return error ? { data: null, error } : { data: structuredClone(memoryUsage) }
    }
    let raw
    try { raw = readFileSync(usageFile, 'utf8') } catch (err) {
      if (err?.code === 'ENOENT') return { data: {}, missing: true }
      return { data: null, error: `月度用量文件不可读（${usageFile}：${err?.code ?? err?.message ?? '未知错误'}），已保留原文件，未回退空账。` }
    }
    let data
    try { data = JSON.parse(raw) } catch {
      return { data: null, error: `月度用量文件损坏（${usageFile} 不是合法 JSON），已保留原文件未重建、未回退空账；请人工修复或移走该文件后重试。` }
    }
    const shapeError = validateUsageData(data)
    if (shapeError) return { data: null, error: `${shapeError}（文件：${usageFile}）` }
    return { data }
  }

  function writeUsageRaw(data) {
    if (!usageFile) {
      for (const k of Object.keys(memoryUsage)) delete memoryUsage[k]
      Object.assign(memoryUsage, structuredClone(data))
      return
    }
    mkdirSync(dirname(usageFile), { recursive: true })
    const tmp = `${usageFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, usageFile) // 原子替换，防并发写坏
  }

  // 锁文件临界区：open 'wx' 抢锁，失败分片等待重试，超时抛错；
  // 锁文件过旧（持有进程死亡）则回收再抢。
  function withUsageLock(fn) {
    if (!usageFile) return fn()
    const lockFile = `${usageFile}.lock`
    mkdirSync(dirname(usageFile), { recursive: true })
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    const waitBuf = new Int32Array(new SharedArrayBuffer(4))
    let fd = null
    for (;;) {
      try {
        fd = openSync(lockFile, 'wx', 0o600)
        break
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err
        try {
          if (Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
            // 过期锁回收前确认持有进程已死，避免误删慢临界区的活锁
            const holderPid = Number.parseInt(readFileSync(lockFile, 'utf8'), 10)
            let holderAlive = false
            if (holderPid && holderPid !== process.pid) {
              try { process.kill(holderPid, 0); holderAlive = true } catch { holderAlive = false }
            }
            if (!holderAlive) {
              rmSync(lockFile, { force: true })
              continue
            }
          }
        } catch { continue } // 锁刚被释放，重抢
        if (Date.now() >= deadline) {
          const e = new Error(`月度账本锁等待超时（${lockFile} 被其他进程占用），本次未记账。`)
          e.code = 'LEDGER_LOCK_TIMEOUT'
          throw e
        }
        Atomics.wait(waitBuf, 0, 0, 10)
      }
    }
    try {
      try { writeFileSync(fd, `${process.pid} ${Date.now()}`) } catch { /* 锁内容仅供排查 */ }
      return fn()
    } finally {
      try { closeSync(fd) } catch { /* 已关闭 */ }
      // 只删自己持有的锁（内容 pid 匹配），防误删回收后他人的新锁
      try {
        if (Number.parseInt(readFileSync(lockFile, 'utf8'), 10) === process.pid) {
          rmSync(lockFile, { force: true })
        }
      } catch { /* 下次靠过期回收 */ }
    }
  }

  const ledgerFail = (err) => `月度账本无法可靠写入（${err?.message ?? err}），本次未记账。`

  return {
    loadMembers() {
      if (!membersFile) return memoryMembers
      try {
        const saved = JSON.parse(readFileSync(membersFile, 'utf8'))
        if (Array.isArray(saved)) return saved
      } catch { /* 文件不存在/损坏：用配置初始值 */ }
      return null
    },
    saveMembers(members) {
      if (!membersFile) { memoryMembers = members; return true }
      try { writeJson(membersFile, members); return true } catch { return false }
    },
    loadUsage() {
      try {
        return withUsageLock(() => {
          const { data, error, missing } = readUsageRaw()
          if (error) return { data: null, error, warning: error }
          if (missing) {
            // 文件不存在 = 还没记过账（本月零用量）。首次检查时落一个
            // 初始文件，免得用户查不到文件误以为熔断没生效；落盘失败
            // 带警告返回空账——真正发送前的 reserve 会因写失败被拦。
            try { writeUsageRaw({}) } catch (err) {
              const warning = `月度用量文件尚不存在且无法创建（${err?.code ?? err?.message ?? '未知错误'}），有限额时发送前预留会拦截。`
              return { data: {}, warning }
            }
          }
          return { data }
        })
      } catch (err) {
        const error = ledgerFail(err)
        return { data: null, error, warning: error }
      }
    },
    saveUsage(data) {
      const incoming = validateUsageData(data)
      if (incoming) return { ok: false, error: incoming, warning: incoming }
      try {
        return withUsageLock(() => {
          const current = readUsageRaw()
          if (current.error) return { ok: false, error: current.error, warning: current.error }
          try { writeUsageRaw(data) } catch (err) {
            const error = ledgerFail(err)
            return { ok: false, error, warning: error }
          }
          return { ok: true }
        })
      } catch (err) {
        const error = ledgerFail(err)
        return { ok: false, error, warning: error }
      }
    },
    // 同步临界区（锁内读-改-写，无 await）：多实例/多进程不丢账
    reserveUsage(args) {
      try {
        return withUsageLock(() => {
          const { data, error } = readUsageRaw()
          if (error) return { ok: false, reason: 'ledger_error', used: null, reserved: null, error }
          const result = applyReserve(data, args)
          if (!result.ok) return result // 额度不足不落盘（过期预留下次再清）
          try { writeUsageRaw(data) } catch (err) {
            return {
              ok: false, reason: 'ledger_error',
              used: result.used, reserved: result.reserved - Math.max(0, Number(args.amount) || 0),
              error: ledgerFail(err),
            }
          }
          return result
        })
      } catch (err) {
        return { ok: false, reason: 'ledger_error', used: null, reserved: null, error: ledgerFail(err) }
      }
    },
    settleUsage(args) {
      try {
        return withUsageLock(() => {
          const { data, error } = readUsageRaw()
          if (error) return { ok: false, used: null, error }
          const before = data[args.month]?.total_tokens ?? 0
          const result = applySettle(data, args)
          try { writeUsageRaw(data) } catch (err) {
            return { ok: false, used: before, error: ledgerFail(err) }
          }
          return result
        })
      } catch (err) {
        return { ok: false, used: null, error: ledgerFail(err) }
      }
    },
    // 核销待核对：与 reserve/settle 同一锁内读-改-写；已核销/未找到
    // 不落盘；写失败如实报错且文件不变（占用仍在，可重试核销）。
    reconcileUnknown(args) {
      try {
        return withUsageLock(() => {
          const { data, error } = readUsageRaw()
          if (error) return { ok: false, reason: 'ledger_error', used: null, error }
          const result = applyReconcileUnknown(data, args)
          if (!result.ok || result.alreadyResolved) return result
          try { writeUsageRaw(data) } catch (err) {
            return { ok: false, reason: 'ledger_error', used: null, error: ledgerFail(err) }
          }
          return result
        })
      } catch (err) {
        return { ok: false, reason: 'ledger_error', used: null, error: ledgerFail(err) }
      }
    },
    // 联网搜索月度计数：与 reserve/settle 同一锁内读-改-写
    reserveSearch(args) {
      try {
        return withUsageLock(() => {
          const { data, error } = readUsageRaw()
          if (error) return { ok: false, reason: 'ledger_error', searchUsed: null, error }
          const result = applySearchReserve(data, args)
          if (!result.ok) return result
          try { writeUsageRaw(data) } catch (err) {
            return { ok: false, reason: 'ledger_error', searchUsed: null, error: ledgerFail(err) }
          }
          return result
        })
      } catch (err) {
        return { ok: false, reason: 'ledger_error', searchUsed: null, error: ledgerFail(err) }
      }
    },
    listUnknown(month) {
      try {
        return withUsageLock(() => {
          const { data, error } = readUsageRaw()
          if (error) return { ok: false, reason: 'ledger_error', records: [], error }
          return { ok: true, records: listUnknownRecords(data, month) }
        })
      } catch (err) {
        return { ok: false, reason: 'ledger_error', records: [], error: ledgerFail(err) }
      }
    },
    loadStop() {
      let fileMark = null
      if (stopFile) {
        // 每次都读文件：外部进程写入的停止标记也要能命中
        try { fileMark = JSON.parse(readFileSync(stopFile, 'utf8')) } catch { fileMark = null }
      }
      if (!memoryStop) return fileMark
      if (!fileMark) return memoryStop
      // 本机标记（可能落盘失败只在内存）与文件标记合并：id 取并集，
      // 任一命中即停，不因另一份标记覆盖而漏停。
      const ids = new Set([
        ...(memoryStop.discussionIds ?? (memoryStop.discussionId ? [memoryStop.discussionId] : [])),
        ...(fileMark.discussionIds ?? (fileMark.discussionId ? [fileMark.discussionId] : [])),
      ])
      // marks 保留两份原始标记：all/ts 必须成对判定，合并成一份会误停
      return {
        discussionId: fileMark.discussionId ?? memoryStop.discussionId ?? null,
        discussionIds: [...ids],
        ts: Math.max(memoryStop.ts ?? 0, fileMark.ts ?? 0),
        marks: [memoryStop, fileMark],
      }
    },
    saveStop(mark) {
      memoryStop = mark
      if (!stopFile) return true
      try { writeJson(stopFile, mark); return true } catch { return false }
    },
    clearStop() {
      memoryStop = null
      if (stopFile) {
        try { rmSync(stopFile, { force: true }); return true } catch { return false }
      }
      return true
    },
  }
}
