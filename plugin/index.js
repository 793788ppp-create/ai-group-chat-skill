// dsh-ai-group-chat — DeepSeek Harness (DSH) 插件
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
//
// 注册工具 ai_group_chat / ai_group_chat_check / ai_group_chat_members /
// ai_group_chat_stop：把同一话题依次发给配置中的多位成员（OpenAI 兼容接口），
// 收集各自回复与 token 用量，汇总返回给主持人。
// key 只从环境变量读取，绝不写进仓库、日志或返回结果。

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync} from 'node:fs'
import { homedir} from 'node:os'
import { dirname, join} from 'node:path'

export const name = 'ai-group-chat'
export const inject = ['tools']

// defineTool 在 DSH 运行时由 @deepseek-ai/dsh-tools 提供（ESM 动态 import，
// 不能用 require——本包 type:module，require 会被静默吞掉导致导入不到）；
// 无该依赖时（本地自检/mock 测试）退化为直接注册同名工具对象。
let defineTool
try {
;({ defineTool} = await import('@deepseek-ai/dsh-tools'))
} catch {
defineTool = (def) => def
}

// baseUrl 校验：默认只允许 https；http 仅限本机/内网（本地 Ollama 等）
export function validateBaseUrl(u) {
let url
try { url = new URL(u)} catch { return 'base_url 不是合法 URL'}
if (url.protocol === 'https:') return null
if (url.protocol!== 'http:') return 'base_url 必须是 https 地址（本机/内网 http 除外）'
const h = url.hostname
const local = h === 'localhost' || h === '::1' || /^127\./.test(h) || /^192\.168\./.test(h) ||
/^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
return local? null: 'base_url 默认只允许 https；http 仅限本机/内网地址'
}

// usage 缺失时的 token 估算兜底（保守：约 2 字符/token），标注 estimated，不冒充账单
export function estimateTokens(text) {
return Math.max(1, Math.ceil(String(text?? '').length / 2))
}

export const MODES = ['roundtable', 'debate', 'independent', 'review']
const isEnabled = (m) => m.enabled!== false // 旧数据无 enabled 字段视为启用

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
? '全部成员都已停用：请先用 ai_group_chat_members 的 enable 启用至少一位成员。'
: '没有可用成员：请在 cordis.patch.yml 的 config.members 里配置成员，并设置对应环境变量 key。',
}
}
return { selected}
}
if (!Array.isArray(only)) return { error: 'only 必须是成员名数组；不指定成员请不要传 only（默认全员）。'}
if (!only.length) {
return { error: 'only 传了空数组：已拒绝本次调用（零调用），不会自动变成全员。不指定成员请不要传 only；要指定请填成员名。'}
}
const names = [...new Set(only)]
const byName = new Map(members.map((m) => [m.name, m]))
const unknown = names.filter((n) =>!byName.has(n))
if (unknown.length) {
const known = members.length? `现有成员：${members.map((m) => m.name).join('、')}。`: '当前还没有配置任何成员。'
return {
unknown,
error: unknown.length === names.length
? `only 里的成员全部查不到（名字可能写错）：${unknown.join('、')}。${known}本次零调用，请核对名字后重试。`
: `only 里有查不到的成员：${unknown.join('、')}（未静默丢弃，本次已拒绝、零调用）。${known}请核对名字后重试。`,
}
}
const disabled = names.filter((n) =>!isEnabled(byName.get(n)))
if (disabled.length) {
return {
disabled,
error: `only 指定了已停用成员：${disabled.join('、')}（未静默跳过，本次已拒绝、零调用）。请先用 ai_group_chat_members 的 enable 启用，或从 only 里去掉。`,
}
}
return { selected: names.map((n) => byName.get(n))}
}

const NO_FLUFF = '直接回答，不要寒暄，不要复述问题，保持简洁。'

// 把前面成员的发言拼成上下文，带上限策略：
// 只保留最近 maxPrior 条完整发言，更早的省略并插入明确提示；
// 单条发言超过 maxCharsPerReply 字时截断并标注。返回是否发生截断。
export function buildPriorContext(topic, prior, style, { maxPrior = 6, maxCharsPerReply = 2000} = {}) {
if (!prior.length) return { content: topic, truncated: false, omitted: 0}
const cap = Math.max(1, Math.floor(maxPrior) || 6)
const kept = prior.slice(-cap)
const omitted = prior.length - kept.length
let truncated = omitted > 0
const entries = kept.map((r) => {
let reply = String(r.reply?? '')
if (reply.length > maxCharsPerReply) {
truncated = true
reply = `${reply.slice(0, maxCharsPerReply)}\n[该发言过长，已截断，原文 ${reply.length} 字]`
}
return `${reply}`
})
const head = style === 'review'? '其他成员第一轮的回答：': '前面成员的发言：'
const ask = style === 'debate'
? '请针对上面的发言表明你的立场：同意哪点、反驳哪点，并给出你的论据。'
: style === 'review'
? '请指出上面回答中的错误或遗漏，并补充你的看法；不要只重复你自己的回答。'
: '请接着讨论：可以补充、回应前面成员，或提出不同看法。'
const omittedNote = omitted > 0? `[更早的 ${omitted} 条发言已省略，可查原始记录]\n\n`: ''
return {
content: `话题：${topic}\n\n${head}\n${omittedNote}${entries.join('\n\n')}\n\n${ask}`,
truncated,
omitted,
}
}

function toMarkdown(topic, results) {
const lines = [`# 群聊纪要：${topic}`, '']
for (const r of results) {
lines.push(`## ${r.member}${r.round? `（第 ${r.round} 轮）`: ''}`)
lines.push(r.ok? r.reply: `（发言失败：${r.error}）`)
if (r.usage) lines.push(`> 用量 ${r.usage.total_tokens?? '?'} tokens`)
lines.push('')
}
return lines.join('\n')
}

async function callMember(member, userContent, opts) {
const apiKey = process.env[member.apiKeyEnv]
if (!apiKey) {
return { member: member.name, ok: false, error: `环境变量 ${member.apiKeyEnv} 未设置`}
}
for (let attempt = 0;; attempt++) {
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
try {
const res = await fetch(`${member.baseUrl.replace(/\/$/, '')}/chat/completions`, {
method: 'POST',
headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`},
body: JSON.stringify({
model: member.model,
messages: [
{ role: 'system', content: member.persona? `${member.persona} ${NO_FLUFF}`: NO_FLUFF},
{ role: 'user', content: userContent},
],
max_tokens: opts.maxTokensPerMember,
}),
signal: controller.signal,
})
if (res.status === 429 && attempt < 2) {
// 限流退避重试：优先 Retry-After（上限 10s），否则 1s/2s 指数退避
const ra = Number(res.headers?.get?.('retry-after'))
const wait = Number.isFinite(ra) && ra > 0? Math.min(ra * 1000, 10000): 1000 * 2 ** attempt
clearTimeout(timer)
await new Promise((r) => setTimeout(r, wait))
continue
}
if (!res.ok) {
// 只报状态码，不回显响应体，避免带出敏感信息
return { member: member.name, ok: false, error: `HTTP ${res.status}`}
}
const data = await res.json()
const msg = data.choices?.[0]?.message?? {}
const result = {
member: member.name,
ok: true,
model: member.model,
reply: msg.content?? '',
usage: data.usage?? { total_tokens: estimateTokens(userContent) + estimateTokens(msg.content?? ''), estimated: true}, // 厂商不返回 usage 时估算兜底并标注，保证预算熔断能触发
}
if (opts.showThinking) {
// 各厂商字段不一：reasoning_content（DeepSeek/千问等）、reasoning、thinking
// 厂商不返回思考过程时如实标注，不编造
result.thinking = msg.reasoning_content?? msg.reasoning?? msg.thinking?? null
if (result.thinking === null) result.thinkingNote = '该模型接口未返回思考过程'
}
return result
} catch (err) {
return { member: member.name, ok: false, error: err.name === 'AbortError'? '超时': '网络错误'}
} finally {
clearTimeout(timer)
}
}
}

// 已知支持余额查询的厂商（OpenAI 兼容基址 -> 余额接口路径）
// 其余厂商普通 key 无余额 API，如实标注，不编造数字
const BALANCE_ENDPOINTS = [
{ match: 'api.deepseek.com', path: '/user/balance'},
{ match: 'api.moonshot.cn', path: '/users/me/balance'},
{ match: 'api.moonshot.ai', path: '/users/me/balance'},
]

async function checkMember(member, opts) {
const started = Date.now()
const apiKey = process.env[member.apiKeyEnv]
if (!apiKey) {
return { member: member.name, ok: false, stage: 'key', error: `环境变量 ${member.apiKeyEnv} 未设置`}
}
const base = member.baseUrl.replace(/\/$/, '')
const headers = { Authorization: `Bearer ${apiKey}`}
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
try {
// 1) 拉模型列表：验证 key 有效 + 配置的模型名真实存在
const res = await fetch(`${base}/models`, { headers, signal: controller.signal})
if (!res.ok) {
return { member: member.name, ok: false, stage: 'models', error: `HTTP ${res.status}`, latencyMs: Date.now() - started}
}
const data = await res.json()
const ids = (data.data?? []).map((m) => m.id)
const modelOk = ids.includes(member.model)
const result = {
member: member.name,
ok: modelOk,
model: member.model,
modelExists: modelOk,
availableModels: ids.length,
latencyMs: Date.now() - started,
}
if (!modelOk) result.error = `模型 ${member.model} 不在该账号可用列表里`
// 2) 余额（仅已知支持的厂商；失败不影响连通结论）
const bal = BALANCE_ENDPOINTS.find((b) => { try { return new URL(base).hostname === b.match} catch { return false}})
if (bal) {
try {
const bres = await fetch(`${base}${bal.path}`, { headers, signal: controller.signal})
result.balance = bres.ok? await bres.json(): { error: `HTTP ${bres.status}`}
} catch {
result.balance = { error: '余额查询失败'}
}
} else {
result.balanceNote = '该厂商普通 key 无余额查询接口，请到厂商控制台看'
}
return result
} catch (err) {
return { member: member.name, ok: false, stage: 'network', error: err.name === 'AbortError'? '超时': '网络错误', latencyMs: Date.now() - started}
} finally {
clearTimeout(timer)
}
}

const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`

export function apply(ctx, config = {}) {
// 成员持久化：运行时增删/启停写入配置文件（只存环境变量名，绝不存 key 原文），重启不丢。
// 文件存在时以文件为准，否则用配置初始值。config.membersFile 可改路径，设为 null 关闭持久化。
const membersFile = config.membersFile === null? null
: (config.membersFile?? join(homedir(), '.dsh', 'ai-group-chat-members.json'))
// 月度用量累计：~/.dsh/ai-group-chat-usage.json，按 YYYY-MM 分桶。
// config.usageFile 可改路径，设为 null 则只记内存（重启清零）。
const usageFile = config.usageFile === null? null
: (config.usageFile?? join(homedir(), '.dsh', 'ai-group-chat-usage.json'))
// 停止标记文件：~/.dsh/ai-group-chat-stop.json（带讨论 id/时间戳防串话）。
// config.stopFile 可改路径，设为 null 则只用内存标记。
const stopFile = config.stopFile === null? null
: (config.stopFile?? join(homedir(), '.dsh', 'ai-group-chat-stop.json'))

let members = Array.isArray(config.members)? [...config.members]: []
if (membersFile) {
try {
const saved = JSON.parse(readFileSync(membersFile, 'utf8'))
if (Array.isArray(saved)) members = saved
} catch { /* 文件不存在/损坏：用配置初始值 */}
}
const persist = () => {
if (!membersFile) return true
try {
mkdirSync(dirname(membersFile), { recursive: true})
writeFileSync(membersFile, JSON.stringify(members, null, 2), { mode: 0o600})
return true
} catch { return false}
}
const baseOpts = {
maxTokensPerMember: config.maxTokensPerMember?? 800,
timeoutMs: config.timeoutMs?? 120000,
showThinking: config.showThinking?? false,
// 月度 token 上限：0/未设 = 不限。config.monthlyBudgetTokens 或 monthly_budget_tokens 均可。
monthlyBudgetTokens: config.monthlyBudgetTokens?? config.monthly_budget_tokens?? 0,
// 上下文上限：喂给后发言者的历史最多保留最近 N 条、单条最多多少字
contextMaxPrior: config.contextMaxPrior?? config.context_max_prior?? 6,
contextMaxCharsPerReply: config.contextMaxCharsPerReply?? config.context_max_chars_per_reply?? 2000,
}

// ---- 月度用量：读/写都容错，文件损坏则备份重建并提示，绝不崩 ----
let memoryUsage = {} // usageFile 为 null 时的内存账本
let usageWarning = null
const writeUsageFile = (data) => {
if (!usageFile) { memoryUsage = data; return true}
try {
mkdirSync(dirname(usageFile), { recursive: true})
const tmp = `${usageFile}.tmp-${process.pid}`
writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600})
renameSync(tmp, usageFile) // 原子替换，防并发写坏
return true
} catch { return false}
}
const loadUsage = () => {
if (!usageFile) return memoryUsage
let raw
try { raw = readFileSync(usageFile, 'utf8')} catch { return {}} // 不存在 = 还没记过账
try {
const data = JSON.parse(raw)
if (!data || typeof data!== 'object' || Array.isArray(data)) throw new Error('shape')
return data
} catch {
const backup = `${usageFile}.corrupt-${Date.now()}`
try { renameSync(usageFile, backup)} catch { /* 备份失败也继续重建 */}
usageWarning = `月度用量文件损坏，已备份为 ${backup} 并重建，本月累计从 0 重新记。`
writeUsageFile({})
return {}
}
}
const monthUsed = (data, key = monthKey()) => data[key]?.total_tokens?? 0
// 每次真实调用后累计：写入前重新读文件合并，尽量不丢其他进程的增量
const recordUsage = (memberName, tokens) => {
if (!tokens) return monthUsed(loadUsage())
const data = loadUsage()
const key = monthKey()
const bucket = data[key]?? (data[key] = { total_tokens: 0, calls: 0, members: {}})
bucket.total_tokens += tokens
bucket.calls = (bucket.calls?? 0) + 1
bucket.members = bucket.members?? {}
bucket.members[memberName] = (bucket.members[memberName]?? 0) + tokens
if (!writeUsageFile(data) &&!usageWarning) {
usageWarning = '月度用量文件写入失败，本次用量未能持久化累计（内存中仍会计入本次返回）。'
memoryUsage = data
}
return bucket.total_tokens
}

// ---- 停止机制：内存标记 + 文件标记，带讨论 id/时间戳防串话 ----
let activeDiscussion = null // { id, startedAt}
let memoryStop = null // { discussionId, ts, reason}
const clearStop = () => {
memoryStop = null
if (stopFile) { try { rmSync(stopFile, { force: true})} catch { /* 清不掉也不阻塞讨论 */}}
}
const checkStop = (discussion) => {
if (memoryStop && memoryStop.discussionId === discussion.id) return true
if (stopFile) {
try {
const mark = JSON.parse(readFileSync(stopFile, 'utf8'))
// 标记属于本次讨论，或是讨论开始后写入的无 id 标记（外部进程停止），都算命中
if (mark.discussionId === discussion.id) return true
if (!mark.discussionId && mark.ts >= discussion.startedAt) return true
} catch { /* 无标记/标记损坏：不停止 */}
}
return false
}

ctx.tools.register(
defineTool({
name: 'ai_group_chat',
description:
'让配置中的多位 AI 成员就同一话题依次发言，返回各自回复与 token 用量。only 不传=全部启用成员，传空数组会报错零调用，传不存在/已停用成员会报错列名；only 顺序即发言顺序。mode：roundtable 圆桌（看前面发言接着聊，默认）/ debate 辩论（表态反驳）/ independent 独立回答（互不可见）/ review 交叉审查（第一轮独立、第二轮看他人回答挑错补充）。注意：话题内容会分别发给每位成员背后的厂商，敏感内容先提醒用户。',
parameters: {
topic: { type: 'string', required: true, description: '讨论话题'},
only: {
type: 'array',
items: { type: 'string'},
description: '只让这些成员发言（按成员名，数组顺序即发言顺序）；不传则全部启用成员轮流。传空数组会报错（零调用），不会变全员；名字写错或指定已停用成员会报错列名',
},
show_thinking: {
type: 'boolean',
description: '是否附带每位成员的思考过程（厂商接口返回时才有），默认按插件配置',
},
mode: {
type: 'string',
description: 'roundtable=圆桌，后发言者看得到前面发言接着聊（默认）；debate=辩论，后发言者表态反驳；independent=独立回答，互不可见；review=交叉审查，第一轮独立、第二轮看他人回答挑错补充',
},
rounds: {
type: 'number',
description: 'debate 模式轮数，默认 1，上限 3（防费用失控）；review 固定 2 轮',
},
summary: {
type: 'boolean',
description: '是否附带 Markdown 纪要，默认 true；不想要纪要填 false',
},
budget_tokens: {
type: 'number',
description: '单次预算熔断：本轮累计 token 达到此数立即停止后续发言（厂商返回 usage 优先，缺失时估算兜底；不填不限）',
},
monthly_budget_tokens: {
type: 'number',
description: '月度 token 上限（覆盖插件配置 monthlyBudgetTokens）：本月已用量+本次预估超限则拒绝新调用；0=不限',
},
context_max_prior: {
type: 'number',
description: '喂给后发言者的历史最多保留最近几条完整发言（默认按配置，6），更早的省略并插入提示',
},
context_max_chars_per_reply: {
type: 'number',
description: '单条历史发言最多喂多少字（默认按配置，2000），过长截断并标注',
},
confirmed: {
type: 'boolean',
description: '预估超过默认上限（9 次调用/20000 token）时，用户已确认才填 true',
},
},
output: {
schema: { type: 'object', additionalProperties: true},
render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2)}],
},
async execute(args) {
if (!args.topic || typeof args.topic!== 'string') {
return { ok: false, error: 'topic 必填且必须是字符串。'}
}
const mode = args.mode?? 'roundtable'
if (!MODES.includes(mode)) {
return { ok: false, error: `未知模式 ${args.mode}。可用模式：${MODES.join(' / ')}（roundtable 圆桌、debate 辩论、independent 独立回答、review 交叉审查）。本次零调用。`}
}
const { selected, error, unknown, disabled} = resolveOnly(members, args.only)
if (error) return { ok: false, error,...(unknown? { unknown}: {}),...(disabled? { disabled}: {})}
const speakerNames = selected.map((m) => m.name)
const opts = {...baseOpts, showThinking: args.show_thinking?? baseOpts.showThinking}
const rounds = mode === 'debate'? Math.min(Math.max(args.rounds?? 1, 1), 3)
: mode === 'review'? 2: 1
const contextOpts = {
maxPrior: args.context_max_prior?? baseOpts.contextMaxPrior,
maxCharsPerReply: args.context_max_chars_per_reply?? baseOpts.contextMaxCharsPerReply,
}
// 发送前预估：带历史的模式输入随成员数×轮数增长
const N = selected.length, M = opts.maxTokensPerMember
const calls = N * rounds
const priorExtra = mode === 'independent'? 0
: mode === 'debate'? M * (N * (N - 1) / 2) * rounds + M * N * N * (rounds * (rounds - 1) / 2)
: mode === 'review'? M * N * Math.min(N - 1, contextOpts.maxPrior)
: M * N * (N - 1) / 2 // roundtable
const estInput = calls * estimateTokens(args.topic) + priorExtra
const estimate = { calls, estInputTokens: estInput, estOutputTokensMax: calls * M, estTotalTokensMax: estInput + calls * M}

// 月度熔断（调用前）：本月已用量 + 本次预估超限则拒绝，零调用
usageWarning = null
const monthlyLimit = args.monthly_budget_tokens?? baseOpts.monthlyBudgetTokens?? 0
let monthlyUsed = monthUsed(loadUsage())
const monthlyFields = () => ({
usageMonth: monthKey(),
monthlyUsedTokens: monthlyUsed,
monthlyBudgetTokens: monthlyLimit || 0,
...(usageWarning? { usageWarning}: {}),
})
if (monthlyLimit > 0 && monthlyUsed + estimate.estTotalTokensMax > monthlyLimit) {
return {
ok: false, monthlyBudgetHit: true, members: speakerNames, mode, estimate,...monthlyFields(),
error: `月度预算熔断：本月（${monthKey()}）已用 ${monthlyUsed} token，本次预估上限约 ${estimate.estTotalTokensMax} token，合计超过月度上限 ${monthlyLimit} token，已拒绝本次调用（零调用）。可调高 monthly_budget_tokens/插件配置 monthlyBudgetTokens，或下月再聊。`,
}
}
if ((calls > 9 || estimate.estTotalTokensMax > 20000) &&!args.confirmed) {
return { ok: false, needsConfirmation: true, members: speakerNames, mode, estimate,...monthlyFields(),
error: `预估 ${calls} 次调用、token 上限约 ${estimate.estTotalTokensMax}，超过默认上限（9 次/20000 token）。请先把预估报给用户确认，确认后带 confirmed=true 再调用。`}
}

// 新讨论开始：清除旧停止标记，避免误停本次；标记带讨论 id 防串话
clearStop()
const discussion = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, startedAt: Date.now()}
activeDiscussion = discussion
const results = []
let contextTruncated = false
const finish = (extra = {}) => ({
ok: true, topic: args.topic, mode, members: speakerNames, estimate,
results, contextTruncated,...monthlyFields(),...extra,
summary: args.summary === false? undefined: toMarkdown(args.topic, results),
summaryNote: '纪要为各成员回复拼接；共识与分歧请主持人读 results 后自行总结',
})
try {
for (let round = 1; round <= rounds; round++) {
for (const member of selected) {
// 每位成员发言前检查停止标记，命中则不再发起新调用，已发言内容正常返回
if (checkStop(discussion)) {
return finish({ stopped: true, stopNote: '已按要求停止：后续成员未再调用，已发言内容如上。'})
}
if (monthlyLimit > 0 && monthlyUsed >= monthlyLimit) {
return finish({ monthlyBudgetHit: true, stopNote: `月度预算熔断：本月已用 ${monthlyUsed} token，达到月度上限 ${monthlyLimit}，后续成员未再调用。`})
}
// 串行发言：顺序稳定，也避免触发厂商并发限流
// independent 互不可见；review 第一轮独立、第二轮看他人第一轮回答；
// roundtable/debate 看此前所有成功发言（带上下文上限截断）
let prior = []
let style = mode
if (mode === 'roundtable' || mode === 'debate') {
prior = results.filter((r) => r.ok)
} else if (mode === 'review' && round === 2) {
prior = results.filter((r) => r.ok && r.round === 1 && r.member!== member.name)
}
const built = buildPriorContext(args.topic, prior, style, contextOpts)
if (built.truncated) contextTruncated = true
const result = await callMember(member, built.content, opts)
if (mode === 'debate' || mode === 'review') result.round = round
results.push(result)
if (result.ok && result.usage?.total_tokens) {
monthlyUsed = recordUsage(member.name, result.usage.total_tokens)
}
const used = results.reduce((s, r) => s + (r.usage?.total_tokens?? 0), 0)
if (args.budget_tokens && used >= args.budget_tokens) {
return finish({ budgetHit: true, usedTokens: used})
}
}
}
return finish()
} finally {
if (activeDiscussion?.id === discussion.id) activeDiscussion = null
}
},
}),
)

ctx.tools.register(
defineTool({
name: 'ai_group_chat_stop',
description:
'停止正在进行的群聊讨论：写入停止标记，讨论在下一位成员发言前命中后不再发起新调用，已发言内容正常返回并标注 stopped=true。当前没有进行中的讨论时标记会在下次讨论开始时自动清除，不会误停下一次。',
parameters: {
reason: { type: 'string', description: '停止原因（可选，记入标记）'},
},
output: {
schema: { type: 'object', additionalProperties: true},
render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2)}],
},
async execute(args) {
const mark = {
discussionId: activeDiscussion?.id?? null,
ts: Date.now(),
...(args.reason? { reason: args.reason}: {}),
}
memoryStop = mark
let persisted = false
if (stopFile) {
try {
mkdirSync(dirname(stopFile), { recursive: true})
writeFileSync(stopFile, JSON.stringify(mark, null, 2), { mode: 0o600})
persisted = true
} catch { /* 文件写失败时内存标记仍有效 */}
}
return {
ok: true,
stopped: Boolean(activeDiscussion),
discussionId: mark.discussionId,
persisted,
note: activeDiscussion
? '已写入停止标记：当前发言成员结束后，讨论将在下一位成员发言前停止，已发言内容正常返回。'
: '当前没有进行中的讨论；标记已记录，将在下次讨论开始时自动清除，不会误停下一次。',
}
},
}),
)

ctx.tools.register(
defineTool({
name: 'ai_group_chat_check',
description:
'检测每位成员的 API：key 是否已设置、接口是否连通、配置的模型名是否真实存在、延迟多少；DeepSeek/Kimi 额外查余额。只检测不发言，不产生对话费用。only 不传=全部启用成员（停用成员跳过），传空数组/不存在/已停用成员会报错列名。',
parameters: {
only: {
type: 'array',
items: { type: 'string'},
description: '只检测这些成员（按成员名，数组顺序即检测顺序）；不传则检测全部启用成员。传空数组会报错（零检测），名字写错或指定已停用成员会报错列名',
},
},
output: {
schema: { type: 'object', additionalProperties: true},
render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2)}],
},
async execute(args) {
const { selected, error, unknown, disabled} = resolveOnly(members, args.only)
if (error) return { ok: false, error,...(unknown? { unknown}: {}),...(disabled? { disabled}: {})}
// 并行检测：同时查所有成员，总时长约等于最慢的一个
const results = await Promise.all(selected.map((member) => checkMember(member, baseOpts)))
return { ok: results.every((r) => r.ok), members: selected.map((m) => m.name), results}
},
}),
)

ctx.tools.register(
defineTool({
name: 'ai_group_chat_members',
description:
'管理群聊成员：添加任意 OpenAI 兼容接口的模型（名字、接口地址、模型名、key 的环境变量名、人设可选）、删除、启用/停用、列出成员。key 只填环境变量名，绝不填 key 原文。停用成员发言与检测时都会跳过。添加后建议用 ai_group_chat_check 检测一遍。',
parameters: {
action: { type: 'string', required: true, description: 'add=添加成员；remove=删除成员；list=列出成员；enable=启用成员；disable=停用成员'},
name: { type: 'string', description: '成员名（add/remove/enable/disable 时必填）'},
base_url: { type: 'string', description: '接口地址，如 https://api.deepseek.com/v1（add 时必填）'},
model: { type: 'string', description: '模型名，如 deepseek-flash（add 时必填）'},
api_key_env: { type: 'string', description: '存放 key 的环境变量名，如 DEEPSEEK_API_KEY（add 时必填，只填变量名）'},
persona: { type: 'string', description: '人设（可选）：用户自己写，不预设、不强加'},
enabled: { type: 'boolean', description: 'add 时可选：是否启用，默认 true'},
},
output: {
schema: { type: 'object', additionalProperties: true},
render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2)}],
},
async execute(args) {
if (args.action === 'list') {
return {
ok: true,
members: members.map((m) => ({
name: m.name,
baseUrl: m.baseUrl,
model: m.model,
apiKeyEnv: m.apiKeyEnv,
enabled: isEnabled(m),
keySet: Boolean(process.env[m.apiKeyEnv]),
})),
}
}
if (args.action === 'remove' || args.action === 'enable' || args.action === 'disable') {
const i = members.findIndex((m) => m.name === args.name)
if (i < 0) return { ok: false, error: `没有成员 ${args.name}`}
if (args.action === 'remove') {
members.splice(i, 1)
return { ok: true, removed: args.name, total: members.length, persisted: persist()}
}
members[i].enabled = args.action === 'enable'
return {
ok: true,
[args.action === 'enable'? 'enabled': 'disabled']: args.name,
member: { name: members[i].name, enabled: members[i].enabled},
persisted: persist(),
}
}
if (args.action === 'add') {
for (const field of ['name', 'base_url', 'model', 'api_key_env']) {
if (!args[field]) return { ok: false, error: `缺少 ${field}`}
}
const urlErr = validateBaseUrl(args.base_url)
if (urlErr) return { ok: false, error: urlErr}
if (members.some((m) => m.name === args.name)) return { ok: false, error: `成员 ${args.name} 已存在，先 remove 再 add`}
members.push({
name: args.name,
baseUrl: args.base_url,
model: args.model,
apiKeyEnv: args.api_key_env,
persona: args.persona,
enabled: args.enabled!== false,
})
return {
ok: true,
added: args.name,
total: members.length,
keySet: Boolean(process.env[args.api_key_env]),
persisted: persist(),
hint: '建议用 ai_group_chat_check 检测该成员是否连通',
}
}
return { ok: false, error: 'action 只能是 add / remove / list / enable / disable'}
},
}),
)

}
