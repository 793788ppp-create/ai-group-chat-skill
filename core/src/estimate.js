// 成本预估：发送前估算调用次数与 token 上限（带历史的模式输入随成员数×轮数增长）。
// 平台无关，浏览器与 Node 通用。

// usage 缺失时的 token 估算兜底（保守：约 2 字符/token），标注 estimated，不冒充账单
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 2))
}

export function estimateDiscussion({ topic, memberCount, mode, rounds, maxTokensPerMember, contextMaxPrior = 6 }) {
  const N = memberCount, M = maxTokensPerMember
  const calls = N * rounds
  const priorExtra = mode === 'independent' ? 0
    : mode === 'debate' ? M * (N * (N - 1) / 2) * rounds + M * N * N * (rounds * (rounds - 1) / 2)
    : mode === 'review' ? M * N * Math.min(N - 1, contextMaxPrior)
    : M * N * (N - 1) / 2 // roundtable
  const estInput = calls * estimateTokens(topic) + priorExtra
  return {
    calls,
    estInputTokens: estInput,
    estOutputTokensMax: calls * M,
    estTotalTokensMax: estInput + calls * M,
  }
}

export const monthKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
