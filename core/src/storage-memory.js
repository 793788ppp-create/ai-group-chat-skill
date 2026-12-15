// 存储适配器接口（核心只依赖这组方法，不假设落盘方式）：
//
//   loadMembers()        -> 成员数组 | null（null = 无存档，用初始配置）
//   saveMembers(members) -> boolean 是否持久化成功
//   loadUsage()          -> { data, warning? }  data 按 YYYY-MM 分桶
//   saveUsage(data)      -> { ok, warning? }
//   loadStop()           -> 停止标记 { discussionId, ts, reason? } | null
//   saveStop(mark)       -> boolean
//   clearStop()          -> void
//
// 方法可以同步也可以返回 Promise，引擎统一 await。
// 已有实现：本文件内存版（默认）、storage-file.js 文件系统版（Node）、
// PWA 外壳的 localStorage 版（shells/pwa/storage-local.js）。
// 以后手机端换 IndexedDB 只需再写一个同接口适配器，核心不改。

export function createMemoryStorage(initial = {}) {
  let members = initial.members ?? null
  let usage = initial.usage ?? {}
  let stop = initial.stop ?? null
  return {
    loadMembers: () => (members ? structuredClone(members) : null),
    saveMembers: (m) => { members = structuredClone(m); return true },
    loadUsage: () => ({ data: structuredClone(usage) }),
    saveUsage: (data) => { usage = structuredClone(data); return { ok: true } },
    loadStop: () => (stop ? { ...stop } : null),
    saveStop: (mark) => { stop = { ...mark }; return true },
    clearStop: () => { stop = null },
  }
}
