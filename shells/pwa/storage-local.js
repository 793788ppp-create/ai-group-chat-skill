// PWA 存储适配器：core 存储接口的 localStorage 实现。
// 成员/用量/停止标记/key/设置全部只存用户手机本机浏览器存储，
// 不经过任何服务器。以后换 IndexedDB 只需换本文件，core 不改。

const PREFIX = 'ai-group-chat:'
const read = (key, fallback) => {
  try {
    const raw = localStorage.getItem(PREFIX + key)
    return raw === null ? fallback : JSON.parse(raw)
  } catch { return fallback }
}
const write = (key, value) => {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); return true }
  catch { return false }
}

export function createLocalStorageAdapter() {
  return {
    loadMembers: () => read('members', null),
    saveMembers: (members) => write('members', members),
    loadUsage: () => {
      const data = read('usage', {})
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { data: {}, warning: '本机月度用量数据损坏，已重置，本月累计从 0 重新记。' }
      }
      return { data }
    },
    saveUsage: (data) => write('usage', data)
      ? { ok: true }
      : { ok: false, warning: '月度用量写入本机存储失败（可能存储空间不足），本次用量未能持久化累计。' },
    loadStop: () => read('stop', null),
    saveStop: (mark) => write('stop', mark),
    clearStop: () => { try { localStorage.removeItem(PREFIX + 'stop') } catch { /* 忽略 */ } },
  }
}

// key 单独存：成员名 -> key。只存本机，导出配置默认不带 key。
export const keyStore = {
  get: (name) => read('keys', {})[name] || undefined,
  set: (name, key) => {
    const keys = read('keys', {})
    if (key) keys[name] = key; else delete keys[name]
    return write('keys', keys)
  },
  all: () => read('keys', {}),
  clearAll: () => { try { localStorage.removeItem(PREFIX + 'keys') } catch { /* 忽略 */ } },
}

// 外壳设置：月度上限、单成员输出上限等
export const settingsStore = {
  get: () => read('settings', {}),
  set: (patch) => write('settings', { ...read('settings', {}), ...patch }),
}
