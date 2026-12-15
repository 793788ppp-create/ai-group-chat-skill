#!/usr/bin/env node
// 独立外壳（验证用）：不依赖 DSH，直接套 core 引擎跑一次讨论。
// 证明 core 平台无关；正式手机软件外壳见 shells/pwa/。
//
// 用法：
// node shells/standalone/cli.mjs --mock "话题" # 离线 mock，零费用
// DEEPSEEK_API_KEY=xxx node shells/standalone/cli.mjs "话题" # 真实调用（环境变量 key）
// 选项：--mode roundtable|independent|debate|review --only 甲,乙 --check --yes（确认门预估）
import { createGroupChat} from '../../core/src/index.js'
import { createFileStorage} from '../../core/src/storage-file.js'
import { homedir} from 'node:os'
import { join} from 'node:path'

const args = process.argv.slice(2)
const flag = (name) => {
const i = args.indexOf(name)
return i >= 0? args[i + 1]: undefined
}
const mock = args.includes('--mock')
const topic = args.filter((a) =>!a.startsWith('--') && a!== flag('--mode') && a!== flag('--only')).join(' ')
|| '独立核心验证：用一句话介绍你自己'

const members = mock
? [
{ name: '甲', baseUrl: 'https://mock.invalid/v1', model: 'mock-a', apiKeyEnv: 'MOCK_KEY'},
{ name: '乙', baseUrl: 'https://mock.invalid/v1', model: 'mock-b', apiKeyEnv: 'MOCK_KEY'},
]
: [
{ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY'},
]

// mock fetch：离线假厂商，零网络零费用
const mockFetch = async (url, opts = {}) => {
if (url.endsWith('/models')) {
return { ok: true, status: 200, headers: { get: () => null},
json: async () => ({ data: [{ id: 'mock-a'}, { id: 'mock-b'}]})}
}
const body = JSON.parse(opts.body)
return { ok: true, status: 200, headers: { get: () => null},
json: async () => ({
choices: [{ message: { content: `（mock 回复）我是 ${body.model}，这是离线验证发言，未调用真实模型、未产生费用。`}}],
usage: { total_tokens: 42},
})}
}

const dataDir = join(homedir(), '.ai-group-chat')
const chat = createGroupChat({
members,
storage: mock
? undefined // mock 用内存存储，不落盘
: createFileStorage({
membersFile: join(dataDir, 'members.json'),
usageFile: join(dataDir, 'usage.json'),
stopFile: join(dataDir, 'stop.json'),
}),
getApiKey: (m) => (mock? 'mock-key': process.env[m.apiKeyEnv]),
fetchImpl: mock? mockFetch: undefined,
})

if (args.includes('--check')) {
console.log(JSON.stringify(await chat.check({}), null, 2))
process.exit(0)
}

const only = flag('--only')?.split(',').map((s) => s.trim()).filter(Boolean)
const discussArgs = {
topic,
mode: flag('--mode')?? 'roundtable',
only,
// 不再硬编码 confirmed：走核心确认门（>3 位成员/>9 次/>20000 token 先确认）；
// --yes 表示已看过预估并确认，交互终端下会当场询问
confirmed: args.includes('--yes'),
  onResult: (r) => console.log('\n—— ' + r.member + ' ——\n' + (r.ok ? r.reply : '发言失败：' + r.error)),
}
let result = await chat.discuss(discussArgs)
if (result.needsConfirmation && !args.includes('--yes')) {
console.error(result.error)
if (process.stdin.isTTY) {
const { createInterface } = await import('node:readline/promises')
const rl = createInterface({ input: process.stdin, output: process.stderr })
const answer = await rl.question('确认按上面预估开始？输入 y 继续：')
rl.close()
if (/^y(es)?$/i.test(answer.trim())) {
result = await chat.discuss({ ...discussArgs, confirmed: true })
}
} else {
console.error('非交互环境：确认无误后加 --yes 重跑。')
}
}
if (!result.ok) {
console.error(result.results?.length ? '讨论失败：' : '讨论未开始：', result.error)
process.exit(1)
}
console.log(`\n— 本轮成功 ${result.successCount}、失败 ${result.failureCount}；预估 ${result.estimate.calls} 次调用 / 上限约 ${result.estimate.estTotalTokensMax} token；` +
`本月累计 ${result.monthlyUsedTokens} token${mock? '（mock，未产生费用）': ''}`)
