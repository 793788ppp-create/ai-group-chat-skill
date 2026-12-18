#!/usr/bin/env node
// 独立外壳（验证用）：不依赖 DSH，直接套 core 引擎跑一次讨论。
// 证明 core 平台无关；正式手机软件外壳见 shells/pwa/。
//
// 用法：
// node shells/standalone/cli.mjs --mock "话题" # 离线 mock，零费用
// DEEPSEEK_API_KEY=xxx node shells/standalone/cli.mjs "话题"
// 选项：--mode roundtable|independent|debate|review --only 甲,乙
//       --rounds 1|2|3（debate）--check --yes（已看预估并确认）
// 联网搜索（本地版，默认关）：--search bocha|tavily|exa|brave|mock
//       [--search-query 查询词] [--search-monthly-limit N] [--search-required]
//       搜索 key 读环境变量 BOCHA_API_KEY/TAVILY_API_KEY/EXA_API_KEY/
//       BRAVE_SEARCH_API_KEY；--mock --search mock 离线演示注入流程。
// 待核对（请求状态未确认）核销入口（不发讨论、零调用）：
// node shells/standalone/cli.mjs --list-unknown
// node shells/standalone/cli.mjs --reconcile-unknown <id> --reconcile-action charge [--actual-tokens N]
// node shells/standalone/cli.mjs --reconcile-unknown <id> --reconcile-action release
// 数据目录默认 ~/.ai-group-chat，可用环境变量 AI_GROUP_CHAT_DATA_DIR 改
// （--mock 用内存账本，待核对恒为空，只验参数纪律）。
// 参数纪律：--only/--mode/--rounds 缺值（后面无参数或以 -- 开头）
// 直接报错退出（非零），绝不把缺值当未指定而全员出场；
// debate 任何规模先确认（--yes 或交互确认），--mock 演示同样走确认。
import { createGroupChat, SEARCH_KEY_ENV, SEARCH_PROVIDERS } from '../../core/src/index.js'
import { createFileStorage } from '../../core/src/storage-file.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MODES = ['roundtable', 'independent', 'debate', 'review']
const usageError = (msg) => {
  console.error(`参数错误：${msg}`)
  console.error('用法：node shells/standalone/cli.mjs [--mock] [--mode 模式] [--only 甲,乙] [--rounds 轮数] [--check] [--yes] "话题"；或 --list-unknown；或 --reconcile-unknown <id> --reconcile-action charge|release [--actual-tokens N]')
  process.exit(2)
}

// 严格解析：带值选项必须有值，未知选项报错，话题为位置参数
const opts = { mock: false, check: false, yes: false, mode: undefined, only: undefined, rounds: undefined,
  listUnknown: false, reconcileUnknown: undefined, reconcileAction: undefined, actualTokens: undefined,
  search: undefined, searchQuery: undefined, searchMonthlyLimit: undefined, searchRequired: false }
const positional = []
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
  const name = eq > 2 ? arg.slice(0, eq) : arg
  const inlineValue = eq > 2 ? arg.slice(eq + 1) : undefined
  if (name === '--mock' || name === '--check' || name === '--yes' || name === '--list-unknown' || name === '--search-required') {
    if (inlineValue !== undefined) usageError(`${name} 不带值`)
    opts[name === '--list-unknown' ? 'listUnknown' : name === '--search-required' ? 'searchRequired' : name.slice(2)] = true
  } else if (name === '--mode' || name === '--only' || name === '--rounds' ||
      name === '--reconcile-unknown' || name === '--reconcile-action' ||
      name === '--actual-tokens' || name === '--search' ||
      name === '--search-query' || name === '--search-monthly-limit') {
    let value = inlineValue
    if (value === undefined) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        usageError(`${name} 缺少值（后面无参数或紧跟另一个选项）；缺值不会当作未指定处理，已零调用退出`)
      }
      value = next
      i++
    }
    if (!value.trim()) usageError(`${name} 的值为空`)
    const key = { '--reconcile-unknown': 'reconcileUnknown',
      '--reconcile-action': 'reconcileAction',
      '--actual-tokens': 'actualTokens', '--search-query': 'searchQuery',
      '--search-monthly-limit': 'searchMonthlyLimit' }[name] ?? name.slice(2)
    opts[key] = value
  } else if (arg.startsWith('--')) {
    usageError(`未知选项 ${arg}`)
  } else {
    positional.push(arg)
  }
}
const mode = opts.mode ?? 'roundtable'
if (!MODES.includes(mode)) usageError(`未知模式 ${mode}，可用：${MODES.join(' / ')}`)
let only
if (opts.only !== undefined) {
  only = opts.only.split(',').map((s) => s.trim()).filter(Boolean)
  if (!only.length) usageError('--only 名单为空（只有逗号/空白）；空名单不会当作全员处理')
}
let rounds
if (opts.rounds !== undefined) {
  rounds = Number(opts.rounds)
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 3) {
    usageError('--rounds 必须是 1–3 的整数')
  }
}
if (opts.listUnknown && opts.reconcileUnknown !== undefined) {
  usageError('--list-unknown 与 --reconcile-unknown 不能同时用')
}
if (opts.reconcileUnknown !== undefined) {
  if (!['charge', 'release'].includes(opts.reconcileAction)) {
    usageError('--reconcile-unknown 必须配 --reconcile-action charge|release（先核对厂商账单再选）')
  }
  if (opts.actualTokens !== undefined) {
    const n = Number(opts.actualTokens)
    if (!Number.isFinite(n) || n < 0) usageError('--actual-tokens 必须是非负数')
    opts.actualTokens = n
  }
  if (opts.reconcileAction === 'release' && opts.actualTokens !== undefined) {
    usageError('release 不带 --actual-tokens（释放不入账）')
  }
} else if (opts.reconcileAction !== undefined || opts.actualTokens !== undefined) {
  usageError('--reconcile-action/--actual-tokens 只能与 --reconcile-unknown 一起用')
}
if (opts.search !== undefined && !SEARCH_PROVIDERS.includes(opts.search)) {
  usageError(`未知搜索 provider ${opts.search}，可用：${SEARCH_PROVIDERS.join(' / ')}`)
}
if (opts.searchMonthlyLimit !== undefined) {
  const n = Number(opts.searchMonthlyLimit)
  if (!Number.isInteger(n) || n < 0) usageError('--search-monthly-limit 必须是非负整数（0=不限）')
  opts.searchMonthlyLimit = n
}
if ((opts.searchQuery !== undefined || opts.searchMonthlyLimit !== undefined || opts.searchRequired)
    && opts.search === undefined) {
  usageError('--search-query/--search-monthly-limit/--search-required 必须配 --search <provider>')
}
const topic = positional.join(' ') || '独立核心验证：用一句话介绍你自己'
const mock = opts.mock

const members = mock
  ? [
      { name: '甲', baseUrl: 'https://mock.invalid/v1', model: 'mock-a', apiKeyEnv: 'MOCK_KEY' },
      { name: '乙', baseUrl: 'https://mock.invalid/v1', model: 'mock-b', apiKeyEnv: 'MOCK_KEY' },
    ]
  : [
      { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' },
    ]

// mock fetch：离线假厂商，零网络零费用
const mockFetch = async (url, fetchOpts = {}) => {
  if (url.endsWith('/models')) {
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ data: [{ id: 'mock-a' }, { id: 'mock-b' }] }) }
  }
  const body = JSON.parse(fetchOpts.body)
  return { ok: true, status: 200, headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content: `（mock 回复）我是 ${body.model}，这是离线验证发言，未调用真实模型、未产生费用。` } }],
      usage: { total_tokens: 42 },
    }) }
}

const dataDir = process.env.AI_GROUP_CHAT_DATA_DIR || join(homedir(), '.ai-group-chat')
const chat = createGroupChat({
  members,
  storage: mock
    ? undefined // mock 用内存存储，不落盘
    : createFileStorage({
        membersFile: join(dataDir, 'members.json'),
        usageFile: join(dataDir, 'usage.json'),
        stopFile: join(dataDir, 'stop.json'),
      }),
  getApiKey: (m) => (mock ? 'mock-key' : process.env[m.apiKeyEnv]),
  fetchImpl: mock ? mockFetch : undefined,
  // 联网搜索 key 只读环境变量，绝不接收明文参数
  getSearchApiKey: (provider) => process.env[SEARCH_KEY_ENV[provider]],
})

// 待核对入口：只读写本机账本，不发讨论、零厂商调用。
// charge 按实际 token 补记入账（可超月限如实记），release 释放占用；
// 重复核销同一 id 返回 alreadyResolved、不重复计（核心幂等）。
if (opts.listUnknown) {
  const result = await chat.listUnknown()
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
if (opts.reconcileUnknown !== undefined) {
  const result = await chat.reconcileUnknown({
    id: opts.reconcileUnknown,
    action: opts.reconcileAction,
    ...(opts.actualTokens !== undefined ? { actualTokens: opts.actualTokens } : {}),
  })
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

if (opts.check) {
  // --check 传递指定名单：只检测 --only 指定的成员，未指定才检测全部启用成员
  const result = await chat.check({ only })
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

async function askConfirm(prompt) {
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const answer = await rl.question(prompt)
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

// debate 任何规模先确认（核心也强制 confirmed，CLI 不硬编码绕过）；
// --mock 零费用演示同样走确认或明示，不静默直跑。
let confirmed = opts.yes
if (mode === 'debate' && !confirmed) {
  const preview = await chat.previewEstimate({ topic, only, mode, rounds })
  if (!preview.ok) {
    console.error('讨论未开始：', preview.error)
    process.exit(1)
  }
  console.error(
    `辩论模式（debate）任何规模都需先确认：出场 ${preview.members.join('、')}，` +
    `预估 ${preview.estimate.calls} 次调用、token 上限约 ${preview.estimate.estTotalTokensMax}` +
    `${mock ? '（--mock 离线演示，零费用，但同样走确认）' : '，话题会发给每位成员背后的厂商并真实扣费'}。`)
  if (process.stdin.isTTY) {
    confirmed = await askConfirm('确认开始辩论？输入 y 继续：')
    if (!confirmed) {
      console.error('已取消，零调用。')
      process.exit(1)
    }
  } else {
    console.error('非交互环境：确认无误后加 --yes 重跑。本次零调用。')
    process.exit(1)
  }
}

const discussArgs = {
  topic,
  mode,
  only,
  rounds,
  // 不硬编码 confirmed：--yes/交互确认才为 true，其余走核心确认门
  // （>3 位成员/>9 次/>20000 token/debate 先确认）
  confirmed,
  ...(opts.search !== undefined ? {
    search: {
      enabled: true, provider: opts.search,
      ...(opts.searchMonthlyLimit !== undefined ? { monthlyLimit: opts.searchMonthlyLimit } : {}),
      ...(opts.searchRequired ? { required: true } : {}),
    },
    ...(opts.searchQuery !== undefined ? { searchQueries: [opts.searchQuery] } : {}),
  } : {}),
  onResult: (r) => console.log('\n—— ' + r.member + ' ——\n' + (r.ok ? r.reply : '发言失败：' + r.error)),
}
let result = await chat.discuss(discussArgs)
if (result.needsConfirmation && !confirmed) {
  console.error(result.error)
  if (process.stdin.isTTY) {
    if (await askConfirm('确认按上面预估开始？输入 y 继续：')) {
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
if (result.search?.enabled) {
  console.log(result.search.error
    ? `\n— 联网搜索（${result.search.provider}）失败：${result.search.error}（成员按无联网资料发言）`
    : `\n— 联网搜索（${result.search.provider}）：命中 ${result.search.results.length} 条资料全员共享，本月已搜 ${result.search.monthlySearchUsed}/${result.search.monthlySearchLimit || '不限'} 次`)
}
console.log(`\n— 本轮成功 ${result.successCount}、失败 ${result.failureCount}；预估 ${result.estimate.calls} 次调用 / 上限约 ${result.estimate.estTotalTokensMax} token；` +
  `本月累计 ${result.monthlyUsedTokens} token${mock ? '（mock，未产生费用）' : ''}`)
