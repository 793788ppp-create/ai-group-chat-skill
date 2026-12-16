// 成本预估：发送前估算调用次数与 token 上限（带历史的模式输入随成员数×轮数增长）。
// 平台无关，浏览器与 Node 通用。
//
// 输入估算口径（v0.5.3 统一）：预览、付费确认、每次预留、usage 缺失
// 兜底共用同一份实际发送输入——先构建 messages（system 人设+固定
// 系统提示、user 话题/上下文/署名/辩论指令），再对整份 messages 估算。
// 只估 user 正文会漏掉长人设，导致确认门与月限被突破（GPT 复审 A 项）。

// usage 缺失时的 token 估算兜底（保守：约 2 字符/token），标注 estimated，不冒充账单
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 2))
}

// 整份 messages 的输入估算：每条 content 估算之和（role 等结构开销
// 忽略，估算本身是近似值，文档与返回均标注为预估而非账单）。
// input 可传 messages 数组，也可传单段文本（旧调用兼容）。
export function estimateInputTokens(input) {
  if (Array.isArray(input)) {
    return input.reduce((sum, m) => sum + estimateTokens(m?.content ?? ''), 0)
  }
  return estimateTokens(input)
}

// 月度上限配置边界规范化：数字与数字字符串（如插件配置写成 "1"）
// 统一转成有限非负数；undefined/null/空字符串 = 未设（0，不限）；
// 无法解析、负数、NaN/Infinity、布尔/对象等一律明确拒绝（ok:false），
// 绝不静默当不限放行——字符串上限曾绕过熔断（GPT 复审 04 项）。
export function normalizeMonthlyLimit(value) {
  if (value === undefined || value === null || value === '') return { ok: true, limit: 0 }
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value)
    : NaN
  if (!Number.isFinite(n) || n < 0) {
    return {
      ok: false, limit: null,
      error: `月度 token 上限配置无效（${JSON.stringify(value) ?? String(value)}）：必须是有限非负数（0/未设=不限，数字字符串也可），已拒绝本次调用（零调用），不会静默当不限处理。请修正配置后重试。`,
    }
  }
  return { ok: true, limit: n }
}

// baseInputTokens：每位成员首轮实际 messages 输入估算之和（system+
// user，由引擎按 buildMessages 构建后传入）；每轮重复计入。
// 未传时退回旧口径（每位只算话题），仅供纯函数旧调用兼容。
export function estimateDiscussion({
  topic, memberCount, mode, rounds, maxTokensPerMember,
  contextMaxPrior = 6, baseInputTokens = null,
}) {
  const N = memberCount, M = maxTokensPerMember
  const calls = N * rounds
  const priorExtra = mode === 'independent' ? 0
    : mode === 'debate' ? M * (N * (N - 1) / 2) * rounds + M * N * N * (rounds * (rounds - 1) / 2)
    : mode === 'review' ? M * N * Math.min(N - 1, contextMaxPrior)
    : M * N * (N - 1) / 2 // roundtable
  const basePerRound = baseInputTokens ?? calls / Math.max(1, rounds) * estimateTokens(topic)
  const estInput = basePerRound * rounds + priorExtra
  const estTotalMax = estInput + calls * M
  return {
    calls,
    estInputTokens: estInput,
    estOutputTokensMax: calls * M,
    // token 范围：下限≈只算输入（输出可为 0），上限=输入+每位输出打满
    estTotalTokensMin: estInput,
    estTotalTokensMax: estTotalMax,
    tokenRange: [estInput, estTotalMax],
    estimateNote: '预估按实际发送 messages（system 人设+固定提示+user 上下文）约 2 字符/token 估算，是近似值不是厂商账单；实际以厂商 usage 为准。',
  }
}

export const monthKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
