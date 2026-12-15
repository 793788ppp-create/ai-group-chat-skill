// 文件系统存储适配器（仅 Node 环境：DSH 插件外壳、独立 CLI 外壳使用）。
// 浏览器外壳不要 import 本文件（会拉入 node:fs）；手机端用 localStorage 适配器。
// 成员文件只存环境变量名，绝不存 key 原文；文件权限 0o600。
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

// membersFile / usageFile / stopFile 任一为 null = 该项只记内存。
export function createFileStorage({ membersFile = null, usageFile = null, stopFile = null } = {}) {
  let memoryMembers = null
  let memoryUsage = {}
  let memoryStop = null

  const writeJson = (file, data) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
  }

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
      if (!usageFile) return { data: memoryUsage }
      let raw
      try { raw = readFileSync(usageFile, 'utf8') } catch (err) {
        // 文件不存在 = 还没记过账（本月零用量）。首次检查时落一个初始文件，
        // 免得用户查不到文件误以为月度熔断没生效；落盘失败也不阻塞（内存口径不变）。
        if (err?.code === 'ENOENT') { try { this.saveUsage({}) } catch { /* 落盘失败不阻塞 */ } }
        return { data: {} }
      }
      try {
        const data = JSON.parse(raw)
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('shape')
        return { data }
      } catch {
        const backup = `${usageFile}.corrupt-${Date.now()}`
        try { renameSync(usageFile, backup) } catch { /* 备份失败也继续重建 */ }
        const warning = `月度用量文件损坏，已备份为 ${backup} 并重建，本月累计从 0 重新记。`
        this.saveUsage({})
        return { data: {}, warning }
      }
    },
    saveUsage(data) {
      if (!usageFile) { memoryUsage = data; return { ok: true } }
      try {
        mkdirSync(dirname(usageFile), { recursive: true })
        const tmp = `${usageFile}.tmp-${process.pid}`
        writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
        renameSync(tmp, usageFile) // 原子替换，防并发写坏
        return { ok: true }
      } catch {
        memoryUsage = data
        return { ok: false, warning: '月度用量文件写入失败，本次用量未能持久化累计（内存中仍会计入本次返回）。' }
      }
    },
    loadStop() {
      if (memoryStop) return memoryStop
      if (!stopFile) return null
      // 每次都读文件：外部进程写入的停止标记也要能命中
      try { return JSON.parse(readFileSync(stopFile, 'utf8')) } catch { return null }
    },
    saveStop(mark) {
      memoryStop = mark
      if (!stopFile) return true
      try { writeJson(stopFile, mark); return true } catch { return false }
    },
    clearStop() {
      memoryStop = null
      if (stopFile) { try { rmSync(stopFile, { force: true }) } catch { /* 清不掉也不阻塞讨论 */ } }
    },
  }
}
