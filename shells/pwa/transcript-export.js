// 本轮讨论记录导出：把话题与各成员发言拼成 Markdown 文本供下载存档。
// 纯函数、不碰存储与 DOM；只用记录里已有字段（话题/模式/时间/发言/用量），
// 绝不读 key，导出文件不含任何密钥。截断保存的记录如实标注。
export function buildTranscriptMarkdown(record, summaryText = '') {
  const results = Array.isArray(record?.results) ? record.results : []
  const lines = [
    '# AI群聊讨论记录',
    '',
    `- 话题：${record?.topic ?? ''}`,
  ]
  if (record?.mode) lines.push(`- 模式：${record.mode}`)
  if (record?.at) lines.push(`- 完成时间：${record.at}`)
  if (record?.truncated) {
    lines.push('- 注意：本机保存时内容过长，回复为截断版，导出的是截断版。')
  }
  const used = results.reduce((s, r) => s + (r?.usage?.total_tokens ?? 0), 0)
  lines.push(`- 本轮用量：${used} token（厂商 usage 优先，缺失为估算）`)
  if (record?.monthlyUsedTokens !== undefined && record?.monthlyUsedTokens !== null) {
    lines.push(`- 本月累计：${record.monthlyUsedTokens} token`)
  }
  lines.push('', '## 各成员发言', '')
  for (const r of results) {
    const who = `${r?.member ?? '未知成员'}${r?.round ? `（第 ${r.round} 轮）` : ''}`
    lines.push(`### ${who}`, '')
    if (r?.ok) lines.push(String(r.reply ?? ''))
    else if (r?.skipped) lines.push(`已跳过：${r.error ?? ''}`)
    else lines.push(`发言失败：${r?.error ?? ''}`)
    if (r?.usage?.total_tokens !== undefined) {
      lines.push('', `用量 ${r.usage.total_tokens} tokens${r.usage.estimated ? '（估算）' : ''}`)
    }
    lines.push('')
  }
  if (summaryText) lines.push('## 主持人总结', '', summaryText, '')
  lines.push('---', '由 AI群聊导出；不含任何 key。成员引文/数据未联网核查，标记待核实。')
  return lines.join('\n')
}

// 文件名只用完成时间（无时间用导出时刻），不把话题塞进文件名，
// 防特殊字符与过长话题让下载失败。
export function transcriptFilename(at, now = new Date()) {
  const d = at && !Number.isNaN(Date.parse(at)) ? new Date(at) : now
  const pad = (n) => String(n).padStart(2, '0')
  return `ai-group-chat-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}.md`
}
