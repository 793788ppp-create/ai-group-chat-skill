// 上下文管理：把前面成员的发言拼成喂给后发言者的上下文，带上限策略。
// 平台无关，浏览器与 Node 通用。

export const NO_FLUFF = '直接回答，不要寒暄，不要复述问题，保持简洁。'

// 只保留最近 maxPrior 条完整发言，更早的省略并插入明确提示；
// 单条发言超过 maxCharsPerReply 字时截断并标注。返回是否发生截断。
export function buildPriorContext(topic, prior, style, { maxPrior = 6, maxCharsPerReply = 2000, searchContext = '' } = {}) {
  const searchBlock = searchContext ? `\n\n${searchContext}` : ''
  if (!prior.length) return { content: `${topic}${searchBlock}`, truncated: false, omitted: 0 }
  const cap = Math.max(1, Math.floor(maxPrior) || 6)
  const kept = prior.slice(-cap)
  const omitted = prior.length - kept.length
  let truncated = omitted > 0
  const entries = kept.map((r) => {
    let reply = String(r.reply ?? '')
    if (reply.length > maxCharsPerReply) {
      truncated = true
      reply = `${reply.slice(0, maxCharsPerReply)}\n[该发言过长，已截断，原文 ${reply.length} 字]`
    }
    // 带署名：后发言者能分清谁说了什么，引用/反驳时指名道姓，不张冠李戴
    const sign = `【${r.member}${r.round ? ` · 第 ${r.round} 轮` : ''}】`
    return `${sign}\n${reply}`
  })
  const head = style === 'review' ? '其他成员第一轮的回答：' : '前面成员的发言：'
  const ask = style === 'debate'
    ? '请针对上面的发言表明你的立场：同意哪点、反驳哪点，并给出你的论据。'
    : style === 'review'
      ? '请指出上面回答中的错误或遗漏，并补充你的看法；不要只重复你自己的回答。'
      : '请接着讨论：可以补充、回应前面成员，或提出不同看法。'
  const omittedNote = omitted > 0 ? `[更早的 ${omitted} 条发言已省略，可查原始记录]\n\n` : ''
  return {
    content: `话题：${topic}${searchBlock}\n\n${head}\n${omittedNote}${entries.join('\n\n')}\n\n${ask}`,
    truncated,
    omitted,
  }
}

// 纪要：各成员回复的忠实拼接（不是主持人总结）
export function toMarkdown(topic, results, search = null) {
  const lines = [`# 群聊纪要：${topic}`, '']
  if (search?.enabled) {
    lines.push(`> 联网搜索：${search.provider}，查询 ${search.queries?.join('；') ?? ''}` +
      (search.error ? `，搜索失败（${search.error}），成员按无联网资料发言` : `，命中 ${search.results?.length ?? 0} 条资料（全员共享同一份）`), '')
    for (const [i, r] of (search.results ?? []).entries()) {
      lines.push(`> [${i + 1}] ${r.title} ${r.url}`)
    }
    if (search.results?.length) lines.push('')
  }
  for (const r of results) {
    lines.push(`## ${r.member}${r.round ? `（第 ${r.round} 轮）` : ''}`)
    lines.push(r.ok ? r.reply : r.skipped ? `（已跳过未调用：${r.error}）` : `（发言失败：${r.error}）`)
    if (r.usage) lines.push(`> 用量 ${r.usage.total_tokens ?? '?'} tokens`)
    lines.push('')
  }
  return lines.join('\n')
}
