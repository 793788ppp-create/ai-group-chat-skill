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

// key 绑定存储：以成员唯一 ID 为键，条目带授权 baseUrl。
// 取 key 时成员当前 baseUrl 必须与授权地址一致（归一化后），
// 否则视为未填——导入配置/改地址后旧 key 绝不发给新地址。
// 旧版按成员名存的条目（字符串）由 migrateLegacy 在启动时
// 按当时成员地址绑定迁移；迁移不了的（成员已不存在）直接丢弃。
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
  // 返回是否写入成功，失败必须由界面如实提示
  set: (member, key) => {
    if (!member?.id) return false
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
    const accepted = []
    const rejected = []
    for (const [id, entry] of Object.entries(entries ?? {})) {
      const member = members.find((m) => m.id === id)
      if (member && entry && typeof entry === 'object' && entry.key &&
          normalizeBaseUrl(entry.baseUrl) === normalizeBaseUrl(member.baseUrl)) {
        keys[id] = { key: entry.key, baseUrl: normalizeBaseUrl(member.baseUrl), name: member.name }
        accepted.push(member.name)
      } else {
        rejected.push(entry?.name ?? id)
      }
    }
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
  migrateLegacy: (members) => {
    const keys = read('keys', {})
    let changed = false
    for (const [k, v] of Object.entries(keys)) {
      if (typeof v !== 'string') continue // 新格式条目不动
      const member = members.find((m) => m.name === k)
      delete keys[k]
      changed = true
      if (member?.id && v) {
        keys[member.id] = { key: v, baseUrl: normalizeBaseUrl(member.baseUrl), name: member.name }
      }
    }
    if (changed) write('keys', keys)
    return changed
  },
  // 返回是否真的清掉；失败（存储异常）界面必须如实提示，不能假报成功
  clearAll: () => {
    try {
      localStorage.removeItem(PREFIX + 'keys')
      return localStorage.getItem(PREFIX + 'keys') === null
    } catch { return false }
  },
}

// 外壳设置：月度上限、单成员输出上限等
export const settingsStore = {
  get: () => read('settings', {}),
  set: (patch) => write('settings', { ...read('settings', {}), ...patch }),
}
