// 成员规则：启用判定、only 名单解析、baseUrl 校验。
// 平台无关：不 import 任何宿主/Node 专有模块，浏览器与 Node 通用。

export const MODES = ['roundtable', 'debate', 'independent', 'review']

export const isEnabled = (m) => m.enabled !== false // 旧数据无 enabled 字段视为启用

// 成员版本：停用/启用/删除/换址/换模型时由成员存储层（引擎
// manageMembers）递增并随成员一起持久化。发送授权快照带版本号，
// 真正发出 fetch 的同一同步步骤核对版本未变——异步读到旧快照
// 期间发生的停用/删除/变更靠版本差识别，不靠快照内容猜。
// 旧数据无 version 字段视为 0。
export const memberVersion = (m) =>
  (typeof m?.version === 'number' && Number.isFinite(m.version) && m.version >= 0
    ? m.version : 0)
export function bumpMemberVersion(m) {
  m.version = memberVersion(m) + 1
  return m.version
}

// 成员唯一 ID：key 绑定用（PWA 的 key 与成员 ID + 授权 baseUrl 绑定，
// 同名成员换地址后旧 key 不得发给新地址）。旧数据无 id 时补发并持久化。
// 补发用确定性 ID（由名字+地址+模型派生）：两个引擎共享同一存储、
// 拿同一份初始配置并发首启时补出同一个 ID，不会互相把对方的成员
// 当成"已删除"；运行时 add 的新成员仍用随机 ID，删除后同名重建
// 必然是新 ID，不接替旧讨论的计划。
export function newMemberId() {
  const rand = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `m-${rand}`
}
function derivedMemberId(m) {
  const seed = `${m.name ?? ''}\n${m.baseUrl ?? ''}\n${m.model ?? ''}\n${m.apiKeyEnv ?? ''}`
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < seed.length; i++) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (seed.charCodeAt(i) + i), 0x85ebca6b) >>> 0
  }
  return `m-${h1.toString(36)}${h2.toString(36)}`
}
export function ensureMemberIds(members) {
  let changed = false
  const seen = new Set()
  for (const m of members) {
    if (!m.id) {
      const derived = derivedMemberId(m)
      m.id = seen.has(derived) ? newMemberId() : derived
      changed = true
    } else if (seen.has(m.id)) { m.id = newMemberId(); changed = true }
    seen.add(m.id)
  }
  return changed
}

// baseUrl 归一化：key 绑定与地址变更判定统一口径（去尾斜杠、协议/主机小写）
export function normalizeBaseUrl(u) {
  try {
    const url = new URL(String(u ?? '').trim())
    url.protocol = url.protocol.toLowerCase()
    url.hostname = url.hostname.toLowerCase()
    return url.toString().replace(/\/$/, '')
  } catch {
    return String(u ?? '').trim().replace(/\/$/, '')
  }
}

// baseUrl 校验：默认只允许 https；http 仅限本机/内网（本地 Ollama 等）。
// 私网判断只认完整解析的真实 IP（IPv4/IPv6 私网段）与 localhost：
// 形似私网前缀的非 IP 域名（如 127.0.0.1.evil.example、
// 192.168.1.1.evil.example、10.evil.example）是公网域名，拒绝明文
// HTTP——旧版只核对主机名前缀曾把这类域名当内网放行（v0.5.3 复审
// 13 项）。手动添加/配置导入/绑定凭据三路共用本校验。

// 严格 IPv4：恰好四段十进制、每段 0–255（URL 解析器已把
// 0x7f.1 / 2130706433 / 127.1 等异形写法归一为点分十进制）。
function parseIPv4(h) {
  const parts = String(h).split('.')
  if (parts.length !== 4) return null
  const octets = []
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null
    const n = Number(p)
    if (n > 255) return null
    octets.push(n)
  }
  return octets
}
function isPrivateIPv4([a, b]) {
  return a === 127 // 回环 127.0.0.0/8
    || a === 10 // 10.0.0.0/8
    || (a === 172 && b >= 16 && b <= 31) // 172.16.0.0/12
    || (a === 192 && b === 168) // 192.168.0.0/16
    || (a === 169 && b === 254) // 链路本地 169.254.0.0/16（不可公网路由）
}

// 严格 IPv6：完整解析 :: 压缩与内嵌 IPv4 尾段，返回 8 组 16 位数。
function parseIPv6(h) {
  let s = String(h).trim().toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  const zone = s.indexOf('%') // 链路本地 zone id（%25eth0 等）不参与网段判断
  if (zone >= 0) s = s.slice(0, zone)
  if (!s.includes(':')) return null
  // 内嵌 IPv4 尾段（如 ::ffff:127.0.0.1）先换成两组十六进制
  const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4) {
    const octets = parseIPv4(v4[1])
    if (!octets) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    s = `${s.slice(0, v4.index)}${hi}:${lo}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const parseGroups = (part) => {
    if (part === '') return []
    const groups = part.split(':')
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
    return groups.map((g) => parseInt(g, 16))
  }
  const head = parseGroups(halves[0])
  if (!head) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const tail = parseGroups(halves[1])
  if (!tail || head.length + tail.length > 7) return null
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
}
function isPrivateIPv6(g) {
  const isLoopback = g.every((x, i) => x === (i === 7 ? 1 : 0)) // ::1
  if (isLoopback) return true
  if ((g[0] & 0xfe00) === 0xfc00) return true // 唯一本地 fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true // 链路本地 fe80::/10
  // IPv4 映射 ::ffff:a.b.c.d：按内嵌 IPv4 私网段判断
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPrivateIPv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
  }
  return false
}

// 主机名是否本机/私网：localhost（可带根域尾点）或真实私网 IP。
export function isLocalOrPrivateHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase()
  if (h === 'localhost' || h === 'localhost.') return true
  const v4 = parseIPv4(h)
  if (v4) return isPrivateIPv4(v4)
  const v6 = parseIPv6(h)
  if (v6) return isPrivateIPv6(v6)
  return false // 普通域名（含形似私网前缀者）一律不是内网
}

export function validateBaseUrl(u) {
  let url
  try { url = new URL(u) } catch { return 'base_url 不是合法 URL' }
  if (url.protocol === 'https:') return null
  if (url.protocol !== 'http:') return 'base_url 必须是 https 地址（本机/内网 http 除外）'
  return isLocalOrPrivateHost(url.hostname)
    ? null
    : 'base_url 默认只允许 https；http 仅限本机/内网地址（真实私网 IP 或 localhost，形似私网前缀的域名不算内网）'
}

// 解析 only 名单。规则（宁可报错，绝不静默）：
// - 不传 only（undefined）= 全部启用中的成员（默认全员，约定行为）
// - 显式传 null / 非数组 = 明确报错、零调用，绝不变全员
//   （null 多半是调用方参数丢失/拼装出错，静默变全员会意外全员付费）
// - 传空数组 = 明确报错、零调用，绝不变全员
// - 含不存在的名字 = 报错并列出查不到谁，不静默丢弃；全部不存在时说明是名字写错/查不到
// - 指定了已停用成员 = 报错提示已停用，不静默跳过
// - 返回顺序 = only 数组顺序（@ 按出现顺序发言）；重复名字只保留第一次
export function resolveOnly(members, only) {
  if (only === null) {
    return { error: 'only 显式传了 null：已拒绝本次调用（零调用），不会自动变成全员。不指定成员请不要传 only（undefined=默认全员）；要指定请填成员名数组。' }
  }
  if (only === undefined) {
    const selected = members.filter(isEnabled)
    if (!selected.length) {
      return {
        error: members.length
          ? '全部成员都已停用：请先启用至少一位成员。'
          : '没有可用成员：请先添加成员并设置 key。',
      }
    }
    return { selected }
  }
  if (!Array.isArray(only)) return { error: 'only 必须是成员名数组；不指定成员请不要传 only（默认全员）。' }
  if (!only.length) {
    return { error: 'only 传了空数组：已拒绝本次调用（零调用），不会自动变成全员。不指定成员请不要传 only；要指定请填成员名。' }
  }
  const names = [...new Set(only)]
  const byName = new Map(members.map((m) => [m.name, m]))
  const unknown = names.filter((n) => !byName.has(n))
  if (unknown.length) {
    const known = members.length ? `现有成员：${members.map((m) => m.name).join('、')}。` : '当前还没有配置任何成员。'
    return {
      unknown,
      error: unknown.length === names.length
        ? `only 里的成员全部查不到（名字可能写错）：${unknown.join('、')}。${known}本次零调用，请核对名字后重试。`
        : `only 里有查不到的成员：${unknown.join('、')}（未静默丢弃，本次已拒绝、零调用）。${known}请核对名字后重试。`,
    }
  }
  const disabled = names.filter((n) => !isEnabled(byName.get(n)))
  if (disabled.length) {
    return {
      disabled,
      error: `only 指定了已停用成员：${disabled.join('、')}（未静默跳过，本次已拒绝、零调用）。请先启用，或从 only 里去掉。`,
    }
  }
  return { selected: names.map((n) => byName.get(n)) }
}
