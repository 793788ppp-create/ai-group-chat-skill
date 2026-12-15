// 成员规则：启用判定、only 名单解析、baseUrl 校验。
// 平台无关：不 import 任何宿主/Node 专有模块，浏览器与 Node 通用。

export const MODES = ['roundtable', 'debate', 'independent', 'review']

export const isEnabled = (m) => m.enabled !== false // 旧数据无 enabled 字段视为启用

// 成员唯一 ID：key 绑定用（PWA 的 key 与成员 ID + 授权 baseUrl 绑定，
// 同名成员换地址后旧 key 不得发给新地址）。旧数据无 id 时补发并持久化。
export function newMemberId() {
  const rand = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `m-${rand}`
}
export function ensureMemberIds(members) {
  let changed = false
  const seen = new Set()
  for (const m of members) {
    if (!m.id || seen.has(m.id)) { m.id = newMemberId(); changed = true }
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

// baseUrl 校验：默认只允许 https；http 仅限本机/内网（本地 Ollama 等）
export function validateBaseUrl(u) {
  let url
  try { url = new URL(u) } catch { return 'base_url 不是合法 URL' }
  if (url.protocol === 'https:') return null
  if (url.protocol !== 'http:') return 'base_url 必须是 https 地址（本机/内网 http 除外）'
  const h = url.hostname
  const local = h === 'localhost' || h === '::1' || /^127\./.test(h) || /^192\.168\./.test(h) ||
    /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  return local ? null : 'base_url 默认只允许 https；http 仅限本机/内网地址'
}

// 解析 only 名单。规则（宁可报错，绝不静默）：
// - 不传 only（undefined/null）= 全部启用中的成员（默认全员）
// - 传空数组 = 明确报错、零调用，绝不变全员
// - 含不存在的名字 = 报错并列出查不到谁，不静默丢弃；全部不存在时说明是名字写错/查不到
// - 指定了已停用成员 = 报错提示已停用，不静默跳过
// - 返回顺序 = only 数组顺序（@ 按出现顺序发言）；重复名字只保留第一次
export function resolveOnly(members, only) {
  if (only === undefined || only === null) {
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
