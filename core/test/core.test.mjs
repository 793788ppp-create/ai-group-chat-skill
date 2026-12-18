// 核心引擎单元测试：全部离线，fetch 与 key 注入 mock，不发真实网络请求。
// 证明 core 不依赖 DSH、不依赖 Node 环境变量/文件系统即可跑通讨论流程
// （这正是手机 PWA 外壳在浏览器里复用 core 的方式）。
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createGroupChat, createMemoryStorage, resolveOnly, estimateDiscussion, CORE_VERSION,
  normalizeUsage, callMember, monthKey, validateBaseUrl,
} from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))

// 注入式 mock fetch：记录调用，按 model 返回固定回复
function mockFetch() {
  const calls = []
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {}
    calls.push({ url, model: body.model, auth: opts.headers?.Authorization })
    if (url.endsWith('/models')) {
      return { ok: true, status: 200, headers: { get: () => null },
        json: async () => ({ data: [{ id: 'mock-a' }, { id: 'mock-b' }] }) }
    }
    const user = body.messages?.find((m) => m.role === 'user')?.content ?? ''
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({
        choices: [{ message: { content: `我是 ${body.model}，看到的话题长度 ${user.length}` } }],
        usage: { total_tokens: 50 },
      }) }
  }
  return { calls, fetchImpl }
}

function setup(extra = {}) {
  const { calls, fetchImpl } = mockFetch()
  const keys = { 甲: 'key-a', 乙: 'key-b' }
  const chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A_KEY' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B_KEY' },
    ],
    storage: createMemoryStorage(),
    getApiKey: (m) => keys[m.name], // key 由调用方注入，核心不读环境变量
    fetchImpl,
    maxTokensPerMember: 100,
    ...extra,
  })
  return { chat, calls, keys }
}

test('core 版本号', () => assert.equal(CORE_VERSION, '0.5.5'))

test('独立跑通：注入 fetch+key+内存存储即可讨论（无 DSH、无文件系统）', async () => {
  const { chat, calls } = setup()
  const r = await chat.discuss({ topic: '独立性测试', mode: 'independent' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.members, ['甲', '乙'])
  assert.equal(r.results.length, 2)
  assert.equal(r.monthlyUsedTokens, 100)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].auth, 'Bearer key-a') // key 只进请求头
  assert.ok(!JSON.stringify(r).includes('key-a')) // 返回结果不带 key
})

test('空名单零调用、不存在成员报错列名（核心层语义）', async () => {
  const { chat, calls } = setup()
  assert.equal((await chat.discuss({ topic: 'x', only: [] })).ok, false)
  const bad = await chat.discuss({ topic: 'x', only: ['甲', '丙'] })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.unknown, ['丙'])
  assert.equal(calls.length, 0)
})

test('resolveOnly：顺序、停用、默认全员', () => {
  const members = [
    { name: '甲' }, { name: '乙', enabled: false }, { name: '丙' },
  ]
  assert.deepEqual(resolveOnly(members, undefined).selected.map((m) => m.name), ['甲', '丙'])
  assert.deepEqual(resolveOnly(members, ['丙', '甲']).selected.map((m) => m.name), ['丙', '甲'])
  assert.match(resolveOnly(members, ['乙']).error, /已停用/)
  assert.match(resolveOnly(members, []).error, /空数组/)
})

test('成员增删启停 + update（外壳编辑用）经存储适配器持久化', async () => {
  const storage = createMemoryStorage()
  const { chat } = setup({ storage })
  await chat.manageMembers({ action: 'disable', name: '乙' })
  assert.deepEqual((await chat.listMembers()).map((m) => [m.name, m.enabled]),
    [['甲', true], ['乙', false]])
  const upd = await chat.manageMembers({ action: 'update', name: '甲', model: 'mock-b', persona: '人设' })
  assert.equal(upd.ok, true)
  // 新引擎实例读同一存储：状态还在（模拟重启/刷新页面）
  const { chat: chat2 } = setup({ storage })
  const list = await chat2.listMembers()
  assert.equal(list.find((m) => m.name === '乙').enabled, false)
  assert.equal(list.find((m) => m.name === '甲').model, 'mock-b')
})

test('月度熔断与单次预算（核心层）', async () => {
  const { chat, calls } = setup({ monthlyBudgetTokens: 10 })
  const r = await chat.discuss({ topic: 'x' }) // 预估远超上限 10
  assert.equal(r.ok, false)
  assert.equal(r.monthlyBudgetHit, true)
  assert.equal(calls.length, 0)
  const { chat: chat2 } = setup()
  const r2 = await chat2.discuss({ topic: 'x', budgetTokens: 1 })
  assert.equal(r2.budgetHit, true)
  assert.equal(r2.results.length, 1)
})

test('喊停：讨论中 stop 后后续成员零调用', async () => {
  const { calls, fetchImpl } = mockFetch()
  let chat
  const wrapped = async (url, opts) => {
    const res = await fetchImpl(url, opts)
    await chat.stop({ reason: '测试' })
    return res
  }
  chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' },
    ],
    storage: createMemoryStorage(),
    getApiKey: () => 'k',
    fetchImpl: wrapped,
    maxTokensPerMember: 100,
  })
  const r = await chat.discuss({ topic: 'x', mode: 'independent' })
  assert.equal(r.stopped, true)
  assert.equal(r.results.length, 1)
  assert.equal(calls.length, 1)
})

test('check 检测：接口连通/模型存在口径', async () => {
  const { chat } = setup()
  const r = await chat.check({})
  assert.equal(r.ok, true)
  assert.deepEqual(r.members, ['甲', '乙'])
  assert.ok(r.results.every((x) => x.modelExists))
})

test('estimateDiscussion 与文档公式一致（8 成员辩论 3 轮量级）', () => {
  const est = estimateDiscussion({
    topic: '话题', memberCount: 8, mode: 'debate', rounds: 3, maxTokensPerMember: 800,
  })
  assert.equal(est.calls, 24)
  assert.equal(est.estOutputTokensMax, 19200)
  // 历史回复输入 220,800 + 话题输入，量级约 22 万（文档修正示例）
  assert.ok(est.estInputTokens >= 220800 && est.estInputTokens < 221000)
})

test('core 不 import 任何 DSH/宿主模块；浏览器入口不拉 Node 专有 API', () => {
  const srcDir = join(here, '..', 'src')
  const browserSafe = ['index.js', 'engine.js', 'members.js', 'context.js',
    'estimate.js', 'provider.js', 'storage-memory.js']
  for (const f of readdirSync(srcDir)) {
    const text = readFileSync(join(srcDir, f), 'utf8')
    assert.doesNotMatch(text, /@deepseek-ai|dsh-tools|cordis/i, `${f} 不应引用 DSH`)
    if (browserSafe.includes(f)) {
      assert.doesNotMatch(text, /from\s+['"]node:/, `${f} 不应 import Node 专有模块`)
      assert.doesNotMatch(text, /process\.env/, `${f} 不应读环境变量`)
    }
  }
  // storage-file.js 是唯一允许 node:fs 的文件，且不被 index 导出
  const index = readFileSync(join(srcDir, 'index.js'), 'utf8')
  assert.doesNotMatch(index, /(?:from|import)\s+['"][^'"]*storage-file/)
})

test('全部成员失败：ok:false 且保留失败明细（dev 实测 bug 修复）', async () => {
  const failFetch = async () => ({
    ok: false, status: 500, headers: { get: () => null }, json: async () => ({}),
  })
  const { chat } = setup({ fetchImpl: failFetch })
  const r = await chat.discuss({ topic: '全失败测试' })
  assert.equal(r.ok, false)
  assert.match(r.error, /全部成员调用失败（2\/2）/)
  assert.equal(r.successCount, 0)
  assert.equal(r.failureCount, 2)
  assert.equal(r.results.length, 2)
  assert.ok(r.results.every((x) => !x.ok && x.error))
})

test('部分成员失败：ok:true 且成功/失败数写清', async () => {
  const halfFetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body)
    if (body.model === 'mock-b') {
      return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }
    }
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '好' } }], usage: { total_tokens: 10 } }) }
  }
  const { chat } = setup({ fetchImpl: halfFetch })
  const r = await chat.discuss({ topic: '部分失败测试' })
  assert.equal(r.ok, true)
  assert.equal(r.successCount, 1)
  assert.equal(r.failureCount, 1)
  assert.match(r.summaryNote, /成功 1、失败 1/)
})

test('月度用量文件不存在：首次检查落初始文件（dev 实测 bug 修复）', async () => {
  const { mkdtempSync, existsSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { createFileStorage } = await import('../src/storage-file.js')
  const dir = mkdtempSync(join(tmpdir(), 'ai-group-chat-usage-'))
  const usageFile = join(dir, 'sub', 'usage.json')
  const storage = createFileStorage({ usageFile })
  assert.equal(existsSync(usageFile), false)
  const { data } = storage.loadUsage()
  assert.deepEqual(data, {})
  assert.equal(existsSync(usageFile), true)
  assert.deepEqual(JSON.parse(readFileSync(usageFile, 'utf8')), {})
})

// ---------- v0.5.1 GPT 审查修复回归 ----------
const okFetch = (usage, content = '好') => async () => ({
  ok: true, status: 200, headers: { get: () => null },
  json: async () => ({ choices: [{ message: { content } }], ...(usage ? { usage } : {}) }),
})
function setupN(n, extra = {}) {
  const members = Array.from({ length: n }, (_, i) => ({
    name: `M${i}`, baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K',
  }))
  let calls = 0
  const chat = createGroupChat({
    members, storage: createMemoryStorage(), getApiKey: () => 'k',
    fetchImpl: async (...a) => { calls++; return okFetch({ total_tokens: 10 })(...a) },
    maxTokensPerMember: 100, ...extra,
  })
  return { chat, calls: () => calls }
}

test('v0.5.1 确认门下沉核心：>3 位成员未经 confirmed 零调用拒绝', async () => {
  const { chat, calls } = setupN(4)
  const r = await chat.discuss({ topic: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.needsConfirmation, true)
  assert.equal(calls(), 0)
  const r2 = await chat.discuss({ topic: 'x', confirmed: true })
  assert.equal(r2.ok, true)
  assert.equal(calls(), 4)
})

test('v0.5.1 月度预算单次传参只能收紧不能放宽，传 0 不绕过', async () => {
  const { chat, calls } = setupN(2, { monthlyBudgetTokens: 1 })
  for (const v of [0, 100000, -5]) {
    const r = await chat.discuss({ topic: 'x', monthlyBudgetTokens: v })
    assert.equal(r.monthlyBudgetHit, true, `传 ${v} 不应绕过`)
    assert.equal(r.monthlyBudgetTokens, 1)
  }
  assert.equal(calls(), 0)
  // 收紧有效：配置不限、单次设 1 -> 拒绝
  const { chat: chat2 } = setupN(2)
  const r2 = await chat2.discuss({ topic: 'x', monthlyBudgetTokens: 1 })
  assert.equal(r2.monthlyBudgetHit, true)
  assert.equal(r2.monthlyBudgetTokens, 1)
})

test('v0.5.1 usage 无 total_tokens 时 prompt+completion 兜底记账', async () => {
  const { chat } = setup({ fetchImpl: okFetch({ prompt_tokens: 30, completion_tokens: 20 }) })
  const r = await chat.discuss({ topic: 'x', mode: 'independent' })
  assert.equal(r.ok, true)
  assert.equal(r.results[0].usage.total_tokens, 50)
  assert.equal(r.monthlyUsedTokens, 100)
})

test('v0.5.1 并发讨论记账串行队列不丢更新', async () => {
  // 异步存储适配器放大竞态窗口
  const inner = createMemoryStorage()
  const slow = {
    ...inner,
    loadUsage: async () => { await new Promise((r) => setTimeout(r, 5)); return inner.loadUsage() },
    saveUsage: async (d) => { await new Promise((r) => setTimeout(r, 5)); return inner.saveUsage(d) },
  }
  const chat = createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
    storage: slow, getApiKey: () => 'k',
    fetchImpl: okFetch({ total_tokens: 800 }), maxTokensPerMember: 100,
  })
  await Promise.all([chat.discuss({ topic: 'a' }), chat.discuss({ topic: 'b' })])
  const u = await chat.monthlyUsage()
  assert.equal(u.monthlyUsedTokens, 1600)
  assert.equal(u.calls, 2)
})

test('v0.5.1 429 退避期间喊停不再重试', async () => {
  let calls = 0
  let chat
  const fetchImpl = async () => {
    calls++
    setTimeout(() => chat.stop({ reason: '测试' }), 50)
    return { ok: false, status: 429, headers: { get: () => '5' }, json: async () => ({}) }
  }
  chat = createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
    storage: createMemoryStorage(), getApiKey: () => 'k', fetchImpl, maxTokensPerMember: 100,
  })
  const started = Date.now()
  const r = await chat.discuss({ topic: 'x' })
  assert.equal(calls, 1) // 退避中喊停，零重试
  assert.equal(r.stopped, true)
  assert.ok(Date.now() - started < 4000, '不应等满 5 秒退避')
})

test('v0.5.1 讨论中途停用/删除成员：后续跳过未调用并标注', async () => {
  const { calls, fetchImpl } = mockFetch()
  let chat
  const wrapped = async (url, opts) => {
    const res = await fetchImpl(url, opts)
    await chat.manageMembers({ action: 'disable', name: '乙' })
    return res
  }
  chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' },
    ],
    storage: createMemoryStorage(), getApiKey: () => 'k', fetchImpl: wrapped, maxTokensPerMember: 100,
  })
  const r = await chat.discuss({ topic: 'x', mode: 'independent' })
  assert.equal(calls.length, 1)
  assert.equal(r.successCount, 1)
  assert.equal(r.skippedCount, 1)
  assert.equal(r.failureCount, 0)
  assert.match(r.results[1].error, /停用/)
})

test('v0.5.1 空正文判失败：重试一次仍空，成功计数为 0 且用量记账', async () => {
  let calls = 0
  const emptyFetch = async () => {
    calls++
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '  ' } }],
        usage: { prompt_tokens: 10, completion_tokens: 0 } }) }
  }
  const { chat } = setup({ fetchImpl: emptyFetch })
  const r = await chat.discuss({ topic: 'x', only: ['甲'] })
  assert.equal(calls, 2) // 原调用 + 加大上限重试一次
  assert.equal(r.ok, false)
  assert.equal(r.successCount, 0)
  assert.match(r.results[0].error, /空回复/)
  assert.equal(r.monthlyUsedTokens, 20) // 两次用量都记账
})

test('v0.5.1 空回复重试成功：ok 且用量累计', async () => {
  let calls = 0
  const flakyEmpty = async () => {
    calls++
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: calls === 1 ? '' : '有内容了' } }],
        usage: { total_tokens: 10 } }) }
  }
  const { chat } = setup({ fetchImpl: flakyEmpty })
  const r = await chat.discuss({ topic: 'x', only: ['甲'] })
  assert.equal(r.ok, true)
  assert.equal(r.results[0].retriedEmpty, true)
  assert.equal(r.monthlyUsedTokens, 20)
})

test('v0.5.1 review 单人报错零调用；第一轮全失败不进第二轮', async () => {
  const { chat, calls } = setup()
  const r = await chat.discuss({ topic: 'x', mode: 'review', only: ['甲'] })
  assert.equal(r.ok, false)
  assert.match(r.error, /至少需要 2 位/)
  assert.equal(calls.length, 0)
  let n = 0
  const failFetch = async () => {
    n++
    return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) }
  }
  const { chat: chat2 } = setup({ fetchImpl: failFetch })
  const r2 = await chat2.discuss({ topic: 'x', mode: 'review' })
  assert.equal(n, 2) // 只跑第一轮
  assert.match(r2.stopNote, /跳过第二轮/)
})

test('v0.5.1 前文带署名 + 辩论自动立场分配写进 prompt', async () => {
  const prompts = []
  const fetchImpl = async (url, opts = {}) => {
    const body = JSON.parse(opts.body)
    prompts.push(body.messages.find((m) => m.role === 'user').content)
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: `${body.model} 的观点` } }],
        usage: { total_tokens: 10 } }) }
  }
  const { chat } = setup({ fetchImpl })
  const r = await chat.discuss({ topic: '该不该上线', mode: 'debate', confirmed: true }) // debate 任何规模须确认
  assert.equal(r.ok, true)
  assert.match(prompts[0], /你的立场：正方/)
  assert.match(prompts[1], /你的立场：反方/)
  assert.match(prompts[1], /【甲 · 第 1 轮】/)
  assert.equal(r.results[0].stance.startsWith('正方'), true)
  // 调用方指定立场优先
  prompts.length = 0
  await chat.discuss({ topic: 'x', mode: 'debate', confirmed: true, stances: { 甲: '中立主持', 乙: '正方' } })
  assert.match(prompts[0], /你的立场：中立主持/)
})

test('v0.5.1 成员唯一 ID + update 改地址须重新确认 key 绑定', async () => {
  const { chat } = setup()
  const list = await chat.listMembers()
  assert.ok(list.every((m) => m.id))
  assert.notEqual(list[0].id, list[1].id)
  const denied = await chat.manageMembers({
    action: 'update', name: '甲', baseUrl: 'https://other.example.com/v1',
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.needsKeyRebind, true)
  assert.equal((await chat.listMembers())[0].baseUrl, 'https://example.com/v1')
  const allowed = await chat.manageMembers({
    action: 'update', name: '甲', baseUrl: 'https://other.example.com/v1', confirmKeyBinding: true,
  })
  assert.equal(allowed.ok, true)
  // 同地址（尾斜杠差异）不算变更，无需确认
  const same = await chat.manageMembers({
    action: 'update', name: '甲', baseUrl: 'https://other.example.com/v1/',
  })
  assert.equal(same.ok, true)
})

// ---------- v0.5.1 复审（GPT 二轮）修复回归 ----------
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
function oneMemberChat({ storage, limit = 0, fetchImpl, maxTokens = 800 }) {
  return createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
    storage, getApiKey: () => 'k', fetchImpl,
    maxTokensPerMember: maxTokens, monthlyBudgetTokens: limit,
  })
}
const delayedUsageFetch = (counter, usage = 800, delay = 40) => async () => {
  counter.n++
  await sleepMs(delay)
  return { ok: true, status: 200, headers: { get: () => null },
    json: async () => ({ choices: [{ message: { content: '好' } }], usage: { total_tokens: usage } }) }
}

test('复审 only 显式 null / 非数组拒绝零调用；undefined 默认全员', async () => {
  const { chat, calls } = setup()
  for (const only of [null, '甲', 42, {}]) {
    const r = await chat.discuss({ topic: 'x', only })
    assert.equal(r.ok, false, `only=${JSON.stringify(only)} 应拒绝`)
    assert.match(r.error, /only/)
  }
  assert.equal((await chat.check({ only: null })).ok, false)
  assert.equal((await chat.previewEstimate({ topic: 'x', only: null })).ok, false)
  assert.match(resolveOnly([{ name: '甲' }], null).error, /null/)
  assert.equal(calls.length, 0)
  const r = await chat.discuss({ topic: 'x', mode: 'independent' }) // undefined 默认全员
  assert.equal(r.ok, true)
  assert.deepEqual(r.members, ['甲', '乙'])
})

test('复审 并发预留同实例：月限900两场各估801，第二场不得发送', async () => {
  const counter = { n: 0 }
  const chat = oneMemberChat({ storage: createMemoryStorage(), limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const rs = await Promise.all([chat.discuss({ topic: 'x' }), chat.discuss({ topic: 'x' })])
  assert.equal(counter.n, 1) // 只有一场真正发送
  assert.equal(rs.filter((r) => r.ok).length, 1)
  const blocked = rs.find((r) => !r.ok)
  assert.equal(blocked.monthlyBudgetHit, true)
  const u = await chat.monthlyUsage()
  assert.equal(u.monthlyUsedTokens, 800)
  assert.equal(u.calls, 1)
  assert.equal(u.monthlyReservedTokens, 0)
})

test('复审 并发预留限额充足：两场各800记1600/2次', async () => {
  const counter = { n: 0 }
  const chat = oneMemberChat({ storage: createMemoryStorage(), limit: 5000, fetchImpl: delayedUsageFetch(counter) })
  const rs = await Promise.all([chat.discuss({ topic: 'x' }), chat.discuss({ topic: 'x' })])
  assert.ok(rs.every((r) => r.ok))
  assert.equal(counter.n, 2)
  const u = await chat.monthlyUsage()
  assert.equal(u.monthlyUsedTokens, 1600)
  assert.equal(u.calls, 2)
})

test('复审 双引擎共享同一内存存储：限900拦一场、充足记1600/2次', async () => {
  const counter = { n: 0 }
  const storage = createMemoryStorage()
  const a = oneMemberChat({ storage, limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const b = oneMemberChat({ storage, limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const rs = await Promise.all([a.discuss({ topic: 'x' }), b.discuss({ topic: 'x' })])
  assert.equal(counter.n, 1)
  assert.equal(rs.filter((r) => r.monthlyBudgetHit).length, 1)
  assert.equal((await a.monthlyUsage()).monthlyUsedTokens, 800)

  const counter2 = { n: 0 }
  const storage2 = createMemoryStorage()
  const c = oneMemberChat({ storage: storage2, limit: 5000, fetchImpl: delayedUsageFetch(counter2) })
  const d = oneMemberChat({ storage: storage2, limit: 5000, fetchImpl: delayedUsageFetch(counter2) })
  await Promise.all([c.discuss({ topic: 'x' }), d.discuss({ topic: 'x' })])
  assert.equal(counter2.n, 2)
  const u = await c.monthlyUsage()
  assert.equal(u.monthlyUsedTokens, 1600)
  assert.equal(u.calls, 2)
})

test('复审 文件存储多实例共享账本：限900拦一场、充足记1600/2次', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { createFileStorage } = await import('../src/storage-file.js')
  const dir = mkdtempSync(join(tmpdir(), 'ai-group-chat-ledger-'))
  const counter = { n: 0 }
  const usageFile = join(dir, 'usage.json')
  const a = oneMemberChat({ storage: createFileStorage({ usageFile }), limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const b = oneMemberChat({ storage: createFileStorage({ usageFile }), limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const rs = await Promise.all([a.discuss({ topic: 'x' }), b.discuss({ topic: 'x' })])
  assert.equal(counter.n, 1)
  assert.equal(rs.filter((r) => r.monthlyBudgetHit).length, 1)
  assert.equal((await a.monthlyUsage()).monthlyUsedTokens, 800)

  const counter2 = { n: 0 }
  const usageFile2 = join(dir, 'usage2.json')
  const c = oneMemberChat({ storage: createFileStorage({ usageFile: usageFile2 }), limit: 5000, fetchImpl: delayedUsageFetch(counter2) })
  const d = oneMemberChat({ storage: createFileStorage({ usageFile: usageFile2 }), limit: 5000, fetchImpl: delayedUsageFetch(counter2) })
  await Promise.all([c.discuss({ topic: 'x' }), d.discuss({ topic: 'x' })])
  assert.equal(counter2.n, 2)
  const saved = JSON.parse(readFileSync(usageFile2, 'utf8'))
  assert.equal(saved[monthKey()].total_tokens, 1600)
  assert.equal(saved[monthKey()].calls, 2)
  assert.deepEqual(saved[monthKey()].reservations, {})
})

test('复审 自定义适配器无 reserve/settle：WeakMap 串行队列兜底不丢账', async () => {
  const inner = createMemoryStorage()
  const custom = {
    loadMembers: () => inner.loadMembers(),
    saveMembers: (m) => inner.saveMembers(m),
    loadUsage: async () => { await sleepMs(5); return inner.loadUsage() },
    saveUsage: async (d) => { await sleepMs(5); return inner.saveUsage(d) },
    loadStop: () => inner.loadStop(),
    saveStop: (m) => inner.saveStop(m),
    clearStop: () => inner.clearStop(),
  }
  assert.equal(custom.reserveUsage, undefined)
  const counter = { n: 0 }
  const a = oneMemberChat({ storage: custom, limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const b = oneMemberChat({ storage: custom, limit: 900, fetchImpl: delayedUsageFetch(counter) })
  const rs = await Promise.all([a.discuss({ topic: 'x' }), b.discuss({ topic: 'x' })])
  assert.equal(counter.n, 1)
  assert.equal(rs.filter((r) => r.monthlyBudgetHit).length, 1)
  assert.equal((await a.monthlyUsage()).monthlyUsedTokens, 800)
})

test('复审 预留过期清理 + settle actual=0 不计 calls', () => {
  const storage = createMemoryStorage({
    usage: { [monthKey()]: { total_tokens: 0, calls: 0, members: {},
      reservations: { old: { amount: 999, ts: Date.now() - 31 * 60 * 1000 } } } },
  })
  const r = storage.reserveUsage({ month: monthKey(), amount: 801, limit: 900, memberName: '甲' })
  assert.equal(r.ok, true) // 过期预留已清理，不占额度
  assert.equal(Object.keys(storage.loadUsage().data[monthKey()].reservations).length, 1)
  const s0 = storage.settleUsage({ month: monthKey(), reservationId: r.reservationId, actual: 0, memberName: '甲' })
  assert.equal(s0.used, 0)
  assert.equal(storage.loadUsage().data[monthKey()].calls, 0)
  const r2 = storage.reserveUsage({ month: monthKey(), amount: 10, limit: 900, memberName: '甲' })
  storage.settleUsage({ month: monthKey(), reservationId: r2.reservationId, actual: 5, memberName: '甲' })
  const bucket = storage.loadUsage().data[monthKey()]
  assert.equal(bucket.total_tokens, 5)
  assert.equal(bucket.calls, 1)
  assert.equal(bucket.members['甲'], 5)
  const full = storage.reserveUsage({ month: monthKey(), amount: 1000, limit: 900, memberName: '甲' })
  assert.equal(full.ok, false)
  assert.equal(full.reason, 'insufficient')
  assert.equal(full.used, 5)
})

test('复审 账本损坏：有限额拒绝零调用报未知；无限额带警告继续', async () => {
  const corrupt = () => createMemoryStorage({
    usage: { [monthKey()]: { total_tokens: '坏账', calls: 0, members: {} } },
  })
  const counter = { n: 0 }
  const finite = oneMemberChat({ storage: corrupt(), limit: 900, fetchImpl: delayedUsageFetch(counter, 10, 0) })
  const r = await finite.discuss({ topic: 'x' })
  assert.equal(r.ok, false)
  assert.match(r.ledgerError, /损坏/)
  assert.equal(r.monthlyUsedTokens, null)
  assert.equal(counter.n, 0)
  assert.equal((await finite.monthlyUsage()).monthlyUsedTokens, null)

  const unlimited = oneMemberChat({ storage: corrupt(), limit: 0, fetchImpl: delayedUsageFetch(counter, 10, 0) })
  const r2 = await unlimited.discuss({ topic: 'x' })
  assert.equal(r2.ok, true)
  assert.match(r2.ledgerError, /损坏/)
  assert.match(r2.usageWarning, /损坏/)
  assert.equal(r2.monthlyUsedTokens, null)
  assert.equal(counter.n, 1)
})

test('复审 partial usage：保留厂商值、缺失估计、total 取和', () => {
  const partial = normalizeUsage({ prompt_tokens: 1 }, 'X', 'y'.repeat(200))
  assert.equal(partial.prompt_tokens, 1)
  assert.equal(partial.completion_tokens, 100)
  assert.equal(partial.total_tokens, 101) // 不得为 1
  assert.equal(partial.estimated, true)
  const both = normalizeUsage({ prompt_tokens: 60, completion_tokens: 40 }, 'x', 'y')
  assert.equal(both.total_tokens, 100)
  assert.equal(both.estimated, undefined)
  const smallTotal = normalizeUsage({ prompt_tokens: 6, completion_tokens: 6, total_tokens: 10 }, 'x', 'y')
  assert.equal(smallTotal.total_tokens, 12) // total 小于和时取和
  const completionOnly = normalizeUsage({ completion_tokens: 40 }, 'x'.repeat(20), 'y')
  assert.equal(completionOnly.prompt_tokens, 10)
  assert.equal(completionOnly.total_tokens, 50)
  assert.equal(completionOnly.estimated, true)
  const totalOnly = normalizeUsage({ total_tokens: 50 }, 'x', 'y'.repeat(200))
  assert.equal(totalOnly.total_tokens, 50) // 只给 total 信任厂商总量
  const absent = normalizeUsage(null, 'abcd', 'efgh')
  assert.equal(absent.total_tokens, 4)
  assert.equal(absent.estimated, true)
})

test('复审 stop 落盘失败：本机停止仍生效，persisted=false 如实说明', async () => {
  const inner = createMemoryStorage()
  const storage = { ...inner, saveStop: () => false }
  const { calls, fetchImpl } = mockFetch()
  let chat; let stopResult
  const wrapped = async (url, opts) => {
    const res = await fetchImpl(url, opts)
    stopResult = await chat.stop({ reason: '测试' })
    return res
  }
  chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' },
    ],
    storage, getApiKey: () => 'k', fetchImpl: wrapped, maxTokensPerMember: 100,
  })
  const r = await chat.discuss({ topic: 'x', mode: 'independent' })
  assert.equal(stopResult.persisted, false)
  assert.match(stopResult.note, /本机停止已生效/)
  assert.match(stopResult.note, /其他进程可能未收到/)
  assert.equal(r.stopped, true)
  assert.equal(r.results.length, 1)
  assert.equal(calls.length, 1) // 乙零调用，落盘失败不影响本机停止
})

test('复审 两场并发分别喊停互不误伤；新讨论不清本场本地取消', async () => {
  const counter = { n: 0 }
  const { chat } = setup({ fetchImpl: delayedUsageFetch(counter, 10, 30) })
  const p1 = chat.discuss({ topic: 'x', mode: 'independent', discussionId: 'd1' })
  const p2 = chat.discuss({ topic: 'x', mode: 'independent', discussionId: 'd2' })
  await sleepMs(10)
  const stopResult = await chat.stop({ discussionId: 'd1' })
  assert.deepEqual(stopResult.discussionIds, ['d1'])
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.stopped, true)
  assert.equal(r1.results.length, 1)
  assert.equal(r2.ok, true)
  assert.equal(r2.results.length, 2)
  assert.equal(counter.n, 3)

  // d3 喊停后立刻开 d4：清旧标记不得清掉 d3 本地取消
  const counter2 = { n: 0 }
  const { chat: chat2 } = setup({ fetchImpl: delayedUsageFetch(counter2, 10, 30) })
  const p3 = chat2.discuss({ topic: 'x', mode: 'independent', discussionId: 'd3' })
  await sleepMs(10)
  await chat2.stop({ discussionId: 'd3' })
  const p4 = chat2.discuss({ topic: 'x', mode: 'independent', discussionId: 'd4' })
  const [r3, r4] = await Promise.all([p3, p4])
  assert.equal(r3.stopped, true)
  assert.equal(r3.results.length, 1)
  assert.equal(r4.results.length, 2)
  assert.equal(counter2.n, 3)
})

test('复审 退避期间停用成员：不再重试，标 skipped', async () => {
  let calls = 0
  let chat
  const fetchImpl = async () => {
    calls++
    setTimeout(() => chat.manageMembers({ action: 'disable', name: '甲' }), 50)
    return { ok: false, status: 429, headers: { get: () => '1' }, json: async () => ({}) }
  }
  const setupResult = setup({ fetchImpl })
  chat = setupResult.chat
  const r = await chat.discuss({ topic: 'x', only: ['甲'] })
  assert.equal(calls, 1)
  assert.equal(r.skippedCount, 1)
  assert.match(r.results[0].error, /停用/)
})

test('复审 删除后同名重建（新ID）不接收旧话题', async () => {
  const { calls, fetchImpl } = mockFetch()
  let chat
  const wrapped = async (url, opts) => {
    const res = await fetchImpl(url, opts)
    await chat.manageMembers({ action: 'remove', name: '乙' })
    await chat.manageMembers({ action: 'add', name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' })
    return res
  }
  chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' },
    ],
    storage: createMemoryStorage(), getApiKey: () => 'k', fetchImpl: wrapped, maxTokensPerMember: 100,
  })
  const r = await chat.discuss({ topic: 'x', mode: 'independent' })
  assert.equal(calls.length, 1) // 新乙零调用
  assert.equal(r.skippedCount, 1)
  assert.match(r.results[1].error, /删除|ID/)
})

test('复审 中途改 model/baseUrl 与确认快照不一致：跳过不发送', async () => {
  for (const change of [
    { action: 'update', name: '乙', model: 'mock-c' },
    { action: 'update', name: '乙', baseUrl: 'https://other.example.com/v1', confirmKeyBinding: true },
  ]) {
    const { calls, fetchImpl } = mockFetch()
    let chat
    const wrapped = async (url, opts) => {
      const res = await fetchImpl(url, opts)
      await chat.manageMembers(change)
      return res
    }
    chat = createGroupChat({
      members: [
        { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A' },
        { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B' },
      ],
      storage: createMemoryStorage(), getApiKey: () => 'k', fetchImpl: wrapped, maxTokensPerMember: 100,
    })
    const r = await chat.discuss({ topic: 'x', mode: 'independent' })
    assert.equal(calls.length, 1)
    assert.equal(r.skippedCount, 1)
    assert.match(r.results[1].error, /变更|快照/)
  }
})

test('复审 空回复重试预算拦截：单次/月度上限100首笔已耗100不重试', async () => {
  const emptyFetch = (counter) => async () => {
    counter.n++
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '' } }], usage: { total_tokens: 100 } }) }
  }
  const c1 = { n: 0 }
  const chat1 = oneMemberChat({ storage: createMemoryStorage(), fetchImpl: emptyFetch(c1), maxTokens: 50 })
  const r1 = await chat1.discuss({ topic: 'x', budgetTokens: 100 })
  assert.equal(c1.n, 1) // 首笔结算后预算拦截，不加大上限再请求
  assert.equal(r1.budgetHit, true)
  assert.match(r1.results[0].error, /空回复/)
  assert.match(r1.results[0].error, /单次预算/)
  assert.equal(r1.monthlyUsedTokens, 100)

  const c2 = { n: 0 }
  const chat2 = oneMemberChat({ storage: createMemoryStorage(), limit: 100, fetchImpl: emptyFetch(c2), maxTokens: 50 })
  const r2 = await chat2.discuss({ topic: 'x' })
  assert.equal(c2.n, 1)
  assert.equal(r2.monthlyBudgetHit, true)
  assert.equal(r2.monthlyUsedTokens, 100)
})

test('复审 review 首轮仅A成功：A第二轮跳过不重发原题，B凭A材料审查', async () => {
  const prompts = []
  let bCalls = 0
  const fetchImpl = async (url, opts = {}) => {
    const body = JSON.parse(opts.body)
    prompts.push({ model: body.model, user: body.messages.find((m) => m.role === 'user').content })
    if (body.model === 'mock-b' && bCalls++ === 0) {
      return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) }
    }
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: `${body.model} 的回答` } }],
        usage: { total_tokens: 10 } }) }
  }
  const { chat } = setup({ fetchImpl })
  const r = await chat.discuss({ topic: '审查话题', mode: 'review' })
  assert.equal(prompts.length, 3) // 甲1 + 乙1 + 乙2，甲2 零调用
  assert.deepEqual(r.results.map((x) => [x.member, x.round, x.ok, Boolean(x.skipped)]),
    [['甲', 1, true, false], ['乙', 1, false, false], ['甲', 2, false, true], ['乙', 2, true, false]])
  assert.match(r.results[2].error, /无他人有效回答材料/)
  assert.match(prompts[2].user, /mock-a 的回答/) // 乙凭甲材料审查
})

test('复审 debate 两人小规模未确认零调用，needsConfirmation 带名单/模式/预估', async () => {
  const { chat, calls } = setup()
  const r = await chat.discuss({ topic: 'x', mode: 'debate' })
  assert.equal(r.ok, false)
  assert.equal(r.needsConfirmation, true)
  assert.deepEqual(r.members, ['甲', '乙'])
  assert.equal(r.mode, 'debate')
  assert.equal(r.estimate.calls, 2)
  assert.ok(Array.isArray(r.estimate.tokenRange))
  assert.ok(r.estimate.tokenRange[1] >= r.estimate.tokenRange[0])
  assert.equal(calls.length, 0)
  const r2 = await chat.discuss({ topic: 'x', mode: 'debate', confirmed: true })
  assert.equal(r2.ok, true)
  assert.equal(calls.length, 2)
})

test('复审 provider attemptGate/onAttemptUsage：429重试逐尝试结算恰好一次', async () => {
  const gates = []
  const settles = []
  let fetches = 0
  const member = { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }
  const result = await callMember(member, 'x', {
    getApiKey: () => 'k', maxTokensPerMember: 100, timeoutMs: 5000,
    fetchImpl: async () => {
      fetches++
      if (fetches === 1) {
        return { ok: false, status: 429, headers: { get: () => '0.01' }, json: async () => ({}) }
      }
      return { ok: true, status: 200, headers: { get: () => null },
        json: async () => ({ choices: [{ message: { content: '好' } }], usage: { total_tokens: 10 } }) }
    },
    attemptGate: ({ attempt, isRetry }) => {
      gates.push([attempt, isRetry])
      return { ok: true, reservationId: `r${attempt}` }
    },
    onAttemptUsage: (reservationId, usage) => {
      settles.push([reservationId, usage.total_tokens])
      return { ok: true, used: usage.total_tokens }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(gates, [[1, false], [2, true]])
  assert.deepEqual(settles, [['r1', 0], ['r2', 10]])
})

test('复审 provider 空回复重试 gate 拦截：返回首笔失败、只结算一次', async () => {
  const settles = []
  let fetches = 0
  const member = { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }
  const result = await callMember(member, 'x', {
    getApiKey: () => 'k', maxTokensPerMember: 50, timeoutMs: 5000,
    fetchImpl: async () => {
      fetches++
      return { ok: true, status: 200, headers: { get: () => null },
        json: async () => ({ choices: [{ message: { content: '' } }], usage: { total_tokens: 100 } }) }
    },
    attemptGate: ({ attempt }) => (attempt === 1
      ? { ok: true, reservationId: 'r1' }
      : { ok: false, reason: 'insufficient', monthlyBudgetHit: true, skipped: true,
          error: '月度预算熔断：合计超过月度上限 100 token，已拒绝发送。' }),
    onAttemptUsage: (reservationId, usage) => {
      settles.push([reservationId, usage.total_tokens])
      return { ok: true, used: 100 }
    },
  })
  assert.equal(fetches, 1)
  assert.equal(result.ok, false)
  assert.equal(result.monthlyBudgetHit, true)
  assert.match(result.error, /空回复/)
  assert.match(result.error, /月度预算/)
  assert.equal(result.usage.total_tokens, 100)
  assert.deepEqual(settles, [['r1', 100]])
})

test('复审 文件账本多进程并发预留：锁文件临界区不丢账', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { pathToFileURL } = await import('node:url')
  const dir = mkdtempSync(join(tmpdir(), 'ai-group-chat-mp-'))
  const usageFile = join(dir, 'usage.json')
  const childFile = join(dir, 'child.mjs')
  writeFileSync(childFile, `
const { createFileStorage } = await import(process.argv[2])
const s = createFileStorage({ usageFile: process.argv[3] })
let ok = 0
for (let i = 0; i < 50; i++) {
  if (s.reserveUsage({ month: process.argv[4], amount: 1, limit: 10000, memberName: '甲' }).ok) ok++
}
console.log(ok)
`)
  const storageUrl = pathToFileURL(join(here, '..', 'src', 'storage-file.js')).href
  const run = promisify(execFile)
  const [a, b] = await Promise.all([
    run(process.execPath, [childFile, storageUrl, usageFile, monthKey()]),
    run(process.execPath, [childFile, storageUrl, usageFile, monthKey()]),
  ])
  assert.equal(a.stdout.trim(), '50')
  assert.equal(b.stdout.trim(), '50')
  const bucket = JSON.parse(readFileSync(usageFile, 'utf8'))[monthKey()]
  assert.equal(Object.keys(bucket.reservations).length, 100)
})

// ---------- v0.5.3 回归（GPT v0.5.2 复审 A–E） ----------

test('复审A 长人设统一估算：先确认，确认后月限900仍零请求', async () => {
  const { chat, calls } = setup({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a',
      apiKeyEnv: 'A_KEY', persona: 'a'.repeat(42000) }],
    monthlyBudgetTokens: 900, maxTokensPerMember: 800,
  })
  const r1 = await chat.discuss({ topic: 'X' })
  assert.equal(r1.needsConfirmation, true)
  assert.ok(r1.estimate.estTotalTokensMax > 20000, `estimate=${r1.estimate.estTotalTokensMax}`)
  assert.equal(calls.length, 0)
  const r2 = await chat.discuss({ topic: 'X', confirmed: true })
  assert.equal(calls.length, 0)
  assert.equal(r2.monthlyBudgetHit, true)
  assert.equal(r2.monthlyUsedTokens, 0)
})

test('复审A 长人设无 usage：按完整 messages 估计入账，不只记2', async () => {
  let n = 0
  const chat = createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a',
      apiKeyEnv: 'A_KEY', persona: 'a'.repeat(42000) }],
    storage: createMemoryStorage(), getApiKey: () => 'k',
    fetchImpl: async () => { n++; return { ok: true, status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }) } },
    monthlyBudgetTokens: 100000, maxTokensPerMember: 800,
  })
  const r = await chat.discuss({ topic: 'X', confirmed: true })
  assert.equal(n, 1)
  assert.ok(r.monthlyUsedTokens > 20000, `used=${r.monthlyUsedTokens}`)
  assert.equal(r.results[0].usage.estimated, true)
})

test('复审A 月限字符串"1"与数字1同样拦截，无法解析明确拒绝', async () => {
  for (const limit of ['1', 1]) {
    const { chat, calls } = setup({ monthlyBudgetTokens: limit })
    const r = await chat.discuss({ topic: 'X', only: ['甲'] })
    assert.equal(calls.length, 0, `limit=${limit}`)
    assert.equal(r.monthlyBudgetHit, true)
    assert.equal(r.monthlyBudgetTokens, 1)
  }
  for (const bad of ['abc', -5, NaN, Infinity, true, {}]) {
    const { chat, calls } = setup({ monthlyBudgetTokens: bad })
    const r = await chat.discuss({ topic: 'X', only: ['甲'] })
    assert.equal(calls.length, 0, `bad=${String(bad)}`)
    assert.equal(r.ok, false)
    assert.match(r.error, /月度 token 上限配置无效/)
  }
  // 单次传参字符串同样解析、只能收紧
  const { chat, calls } = setup({ monthlyBudgetTokens: 99999 })
  const r = await chat.discuss({ topic: 'X', only: ['甲'], monthlyBudgetTokens: '1' })
  assert.equal(calls.length, 0)
  assert.equal(r.monthlyBudgetHit, true)
})

test('复审B 异步预留挂起期间 stop/disable：零请求、预留释放', async () => {
  for (const action of ['stop', 'disable']) {
    const base = createMemoryStorage()
    let enteredResolve, goResolve
    const entered = new Promise((r) => { enteredResolve = r })
    const go = new Promise((r) => { goResolve = r })
    const storage = { ...base, async reserveUsage(args) {
      enteredResolve(); await go; return base.reserveUsage(args)
    } }
    const { chat, calls } = setup({ storage, monthlyBudgetTokens: 900,
      members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A_KEY' }] })
    const running = chat.discuss({ topic: 'X' })
    await entered
    if (action === 'stop') await chat.stop()
    else await chat.manageMembers({ action: 'disable', name: '甲' })
    goResolve()
    const r = await running
    assert.equal(calls.length, 0, action)
    assert.equal(r.successCount, 0, action)
    assert.equal(r.monthlyReservedTokens, 0, action)
    const usage = await chat.monthlyUsage()
    assert.equal(usage.monthlyReservedTokens, 0, action)
    assert.equal(usage.monthlyUsedTokens, 0, action)
  }
})

test('复审C 旧适配器 reason 别名 budget 映射为预算不足不误报账本损坏', async () => {
  const base = createMemoryStorage()
  const storage = { ...base,
    reserveUsage: () => ({ ok: false, reason: 'budget', used: 0, reserved: 0,
      error: '月度预算不足（旧别名）' }) }
  const { chat, calls } = setup({ storage, monthlyBudgetTokens: 1 })
  const r = await chat.discuss({ topic: 'X', only: ['甲'] })
  assert.equal(calls.length, 0)
  assert.equal(r.monthlyBudgetHit, true)
  assert.equal(r.monthlyUsedTokens, 0)
  assert.equal(r.ledgerError, undefined)
})

test('复审D 网络异常费用未知：记待核对、有限额暂停后续', async () => {
  let n = 0
  const chat = createGroupChat({
    members: [
      { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'A_KEY' },
      { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'B_KEY' },
    ],
    storage: createMemoryStorage(), getApiKey: () => 'k',
    fetchImpl: async () => { n++; throw new Error('offline') },
    monthlyBudgetTokens: 900, maxTokensPerMember: 800,
  })
  const r = await chat.discuss({ topic: 'X' })
  assert.equal(n, 1) // 有限额：未知费用后暂停后续成员
  assert.equal(r.usageUnknown, true)
  assert.equal(r.results[0].usageUnknown, true)
  assert.equal(r.monthlyUsedTokens, 0)
  assert.ok(r.monthlyUnknownTokens > 0)
  assert.equal(r.monthlyUnknownCalls, 1)
  assert.equal(r.monthlyReservedTokens, 0)
  const usage = await chat.monthlyUsage()
  assert.equal(usage.monthlyUnknownTokens, r.monthlyUnknownTokens)
})

test('复审D 单次预算软上限标注', async () => {
  const { chat } = setup()
  const r = await chat.discuss({ topic: 'X', only: ['甲'], budgetTokens: 10 })
  assert.equal(r.budgetSoftCap, true)
  assert.match(r.budgetNote, /软上限/)
})

test('复审E 旧同步适配器（无 reserve/settle、saveUsage 同步）不抛 .catch 错误', async () => {
  const sync = createMemoryStorage()
  delete sync.reserveUsage
  delete sync.settleUsage
  const { chat, calls } = setup({ storage: sync, monthlyBudgetTokens: 900 })
  const r = await chat.discuss({ topic: 'X', only: ['甲'] })
  assert.equal(r.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(r.monthlyUsedTokens, 50)
  assert.equal(r.monthlyReservedTokens, 0)
})

test('复审C 适配器契约：内存/文件预留拒绝与结算返回结构统一', async () => {
  const { createFileStorage } = await import('../src/storage-file.js')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'ai-group-chat-contract-'))
  const adapters = [
    createMemoryStorage(),
    createFileStorage({ usageFile: join(dir, 'usage.json') }),
  ]
  for (const s of adapters) {
    const month = monthKey()
    const denied = await s.reserveUsage({ month, amount: 801, limit: 1, memberName: '甲' })
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'insufficient')
    assert.equal(denied.used, 0)
    assert.equal(denied.reserved, 0)
    const ok = await s.reserveUsage({ month, amount: 801, limit: 900, memberName: '甲' })
    assert.equal(ok.ok, true)
    assert.equal(ok.reserved, 801)
    const settled = await s.settleUsage({ month, reservationId: ok.reservationId, actual: 800, memberName: '甲' })
    assert.equal(settled.ok, true)
    assert.equal(settled.used, 800)
    assert.equal(settled.reserved, 0)
    const ok2 = await s.reserveUsage({ month, amount: 50, limit: 900, memberName: '甲' })
    const unk = await s.settleUsage({ month, reservationId: ok2.reservationId, actual: 0, memberName: '甲', unknown: 50 })
    assert.equal(unk.reserved, 0)
    assert.equal(unk.unknownTokens, 50)
    assert.equal(unk.unknownCalls, 1)
    assert.equal(unk.used, 800) // 未知不进已结算
  }
})

// ---------- v0.5.3 复审修复回归（GPT v0.5.3 复审 A–D） ----------

test('复审A 未知费用跨场占用：第二场零请求，核销幂等，重建引擎仍生效', async () => {
  const storage = createMemoryStorage()
  let fetches = 0
  const fetchImpl = async () => {
    fetches++
    if (fetches === 1) throw new Error('offline')
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '好' } }],
        usage: { total_tokens: 700 } }) }
  }
  const mk = (maxTokens = 800) => createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
    storage, getApiKey: () => 'k', fetchImpl,
    monthlyBudgetTokens: 900, maxTokensPerMember: maxTokens,
  })
  const r1 = await mk().discuss({ topic: 'X' })
  assert.equal(fetches, 1)
  assert.equal(r1.monthlyUsedTokens, 0)
  assert.equal(r1.monthlyUnknownTokens, 812) // 预留估值占用，不是已扣费
  assert.equal(r1.monthlyUnknownRecords.length, 1)
  const record = r1.monthlyUnknownRecords[0]
  assert.ok(record.id)
  assert.equal(record.tokens, 812)
  assert.equal(record.member, '甲')
  assert.equal(typeof record.at, 'number')
  assert.equal(r1.results[0].unknownId, record.id)
  assert.match(r1.results[0].error, /请求状态未确认/)
  // 重建引擎（模拟刷新）：待核对仍在账本，第二场不得重复使用额度
  const chat2 = mk()
  const listed = await chat2.listUnknown()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.records.map((r) => r.id), [record.id])
  assert.equal(listed.totalUnknownTokens, 812)
  const usage = await chat2.monthlyUsage()
  assert.equal(usage.monthlyUnknownTokens, 812)
  assert.equal(usage.monthlyUnknownRecords.length, 1)
  const r2 = await chat2.discuss({ topic: 'X' })
  assert.equal(fetches, 1, '待核对占用下第二场必须零请求')
  assert.equal(r2.monthlyBudgetHit, true)
  assert.match(r2.results[0].error, /请求状态未确认/)
  // charge 按实际 100 入账，占用释放；重复核销不重复计
  const charged = await chat2.reconcileUnknown(
    { id: record.id, action: 'charge', actualTokens: 100 })
  assert.equal(charged.ok, true)
  assert.equal(charged.status, 'resolved')
  assert.equal(charged.chargedTokens, 100)
  assert.equal(charged.monthlyUsedTokens, 100)
  assert.equal(charged.monthlyUnknownTokens, 0)
  assert.deepEqual(charged.monthlyUnknownRecords, [])
  const again = await chat2.reconcileUnknown(
    { id: record.id, action: 'charge', actualTokens: 999 })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyResolved, true)
  assert.equal(again.chargedTokens, 100)
  assert.equal(again.monthlyUsedTokens, 100, '重复核销不得重复计')
  // 核销后额度恢复可用
  const r3 = await mk(700).discuss({ topic: 'X' })
  assert.equal(fetches, 2)
  assert.equal(r3.ok, true)
  assert.equal(r3.monthlyUsedTokens, 800)
})

test('复审A 待核对 release 释放占用；非法核销不改账', async () => {
  const storage = createMemoryStorage()
  let fetches = 0
  const chat = createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
    storage, getApiKey: () => 'k',
    fetchImpl: async () => {
      fetches++
      if (fetches === 1) throw new Error('offline')
      return okFetch({ total_tokens: 800 })()
    },
    monthlyBudgetTokens: 900, maxTokensPerMember: 800,
  })
  const r1 = await chat.discuss({ topic: 'X' })
  const id = r1.monthlyUnknownRecords[0].id
  for (const bad of [
    { id, action: 'delete' },
    { id, action: 'charge', actualTokens: -1 },
    { id, action: 'charge', actualTokens: '100' },
    { id: 'u-不存在', action: 'release' },
    { action: 'release' },
  ]) {
    const r = await chat.reconcileUnknown(bad)
    assert.equal(r.ok, false, JSON.stringify(bad))
    assert.equal((await chat.monthlyUsage()).monthlyUnknownTokens, 812)
  }
  const released = await chat.reconcileUnknown({ id, action: 'release' })
  assert.equal(released.ok, true)
  assert.equal(released.chargedTokens, 0)
  assert.equal(released.monthlyUsedTokens, 0)
  assert.equal(released.monthlyUnknownTokens, 0)
  const again = await chat.reconcileUnknown({ id, action: 'charge', actualTokens: 812 })
  assert.equal(again.alreadyResolved, true)
  assert.equal(again.monthlyUsedTokens, 0, 'release 后再 charge 不得入账')
  const r2 = await chat.discuss({ topic: 'X' })
  assert.equal(fetches, 2)
  assert.equal(r2.monthlyUsedTokens, 800)
})

test('复审A 旧账本遗留待核对（无明细）同样占用并可整笔核销', async () => {
  const storage = createMemoryStorage({
    usage: { [monthKey()]: { total_tokens: 0, calls: 0, members: {},
      unknown_tokens: 812, unknown_calls: 1, reservations: {} } },
  })
  let fetches = 0
  const chat = oneMemberChat({
    storage, limit: 900,
    fetchImpl: async () => { fetches++; return okFetch({ total_tokens: 10 })() },
  })
  const r1 = await chat.discuss({ topic: 'X' })
  assert.equal(fetches, 0, '遗留待核对占用下零请求')
  assert.equal(r1.monthlyBudgetHit, true)
  const listed = await chat.listUnknown()
  assert.equal(listed.records.length, 1)
  assert.equal(listed.records[0].legacy, true)
  assert.equal(listed.records[0].tokens, 812)
  const released = await chat.reconcileUnknown(
    { id: listed.records[0].id, action: 'release' })
  assert.equal(released.ok, true)
  assert.equal(released.monthlyUnknownTokens, 0)
  assert.equal(released.monthlyUnknownCalls, 0)
  const again = await chat.reconcileUnknown(
    { id: listed.records[0].id, action: 'release' })
  assert.equal(again.alreadyResolved, true)
  const r2 = await chat.discuss({ topic: 'X' })
  assert.equal(fetches, 1)
  assert.equal(r2.ok, true)
})

test('复审A 内存/文件适配器待核对占用与核销口径一致', async () => {
  const { createFileStorage } = await import('../src/storage-file.js')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'ai-group-chat-unknown-'))
  const adapters = [
    createMemoryStorage(),
    createFileStorage({ usageFile: join(dir, 'usage.json') }),
  ]
  for (const s of adapters) {
    const month = monthKey()
    const ok = await s.reserveUsage({ month, amount: 801, limit: 900, memberName: '甲' })
    assert.equal(ok.ok, true)
    const unk = await s.settleUsage({ month, reservationId: ok.reservationId,
      actual: 0, memberName: '甲', unknown: 801 })
    assert.ok(unk.unknownId)
    assert.equal(unk.unknownRecord.tokens, 801)
    assert.equal(unk.unknownRecord.member, '甲')
    // 已结算 0 + 待核对 801 + 新预留 100 > 900：拒绝
    const denied = await s.reserveUsage({ month, amount: 100, limit: 900, memberName: '甲' })
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'insufficient')
    assert.equal(denied.unknownTokens, 801)
    assert.match(denied.error, /请求状态未确认/)
    // 无限额不占用拦截
    const unlimited = await s.reserveUsage({ month, amount: 100, limit: 0, memberName: '甲' })
    assert.equal(unlimited.ok, true)
    await s.settleUsage({ month, reservationId: unlimited.reservationId, actual: 0, memberName: '甲' })
    const charged = await s.reconcileUnknown({ id: unk.unknownId, action: 'charge' })
    assert.equal(charged.chargedTokens, 801, 'charge 缺省按预留估值')
    assert.equal(charged.used, 801)
    const again = await s.reconcileUnknown({ id: unk.unknownId, action: 'charge' })
    assert.equal(again.alreadyResolved, true)
    assert.equal(again.used, 801)
    assert.deepEqual((await s.listUnknown(month)).records, [])
  }
})

test('复审B 最后一次 loadMembers 旧快照挂起期间 stop/disable/删除/换模型/换址：零请求释放预留', async () => {
  const actions = {
    stop: (chat) => chat.stop(),
    disable: (chat) => chat.manageMembers({ action: 'disable', name: '甲' }),
    remove: (chat) => chat.manageMembers({ action: 'remove', name: '甲' }),
    model: (chat) => chat.manageMembers({ action: 'update', name: '甲', model: 'mock-c' }),
    baseUrl: (chat) => chat.manageMembers({ action: 'update', name: '甲',
      baseUrl: 'https://other.example.com/v1', confirmKeyBinding: true }),
  }
  for (const [action, act] of Object.entries(actions)) {
    const member = { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }
    const base = createMemoryStorage()
    const seed = createGroupChat({ members: [member], storage: base,
      getApiKey: () => 'k', fetchImpl: async () => okFetch({ total_tokens: 10 })(),
      maxTokensPerMember: 100 })
    await seed.listMembers()
    let loadCount = 0, hangAt = -1, enteredResolve, goResolve
    const entered = new Promise((r) => { enteredResolve = r })
    const go = new Promise((r) => { goResolve = r })
    const storage = { ...base,
      async loadMembers() {
        loadCount++
        const snapshot = base.loadMembers() // 调用时捕获旧快照
        if (loadCount === hangAt) { enteredResolve(); await go }
        return snapshot
      } }
    let fetches = 0
    const mk = () => createGroupChat({ members: [member], storage,
      getApiKey: () => 'k',
      fetchImpl: async () => { fetches++; return okFetch({ total_tokens: 10 })() },
      maxTokensPerMember: 100, monthlyBudgetTokens: 900 })
    await mk().discuss({ topic: 'X' }) // 数正常流程 loadMembers 次数
    hangAt = loadCount
    loadCount = 0
    fetches = 0
    const chat = mk()
    const running = chat.discuss({ topic: 'X' })
    await entered // 最后一次成员读取挂起中
    await act(chat) // stop/disable 等成功返回
    goResolve() // 放行旧快照
    const r = await running
    assert.equal(fetches, 0, `${action} 后必须零请求`)
    assert.equal(r.successCount, 0, action)
    if (action === 'stop') assert.equal(r.stopped, true)
    else assert.equal(r.skippedCount, 1, action)
    const usage = await chat.monthlyUsage()
    assert.equal(usage.monthlyReservedTokens, 0, `${action} 预留须释放`)
    assert.equal(usage.monthlyUsedTokens, 10, `${action} 仅探针场结算 10，本场零结算`)
  }
})

test('复审B 成员版本：停用/换模型递增并持久化，人设变更不递增', async () => {
  const storage = createMemoryStorage()
  const { chat } = setup({ storage })
  await chat.listMembers()
  const v0 = storage.loadMembers().find((m) => m.name === '甲').version ?? 0
  await chat.manageMembers({ action: 'update', name: '甲', persona: '新人设' })
  assert.equal(storage.loadMembers().find((m) => m.name === '甲').version ?? 0, v0)
  await chat.manageMembers({ action: 'update', name: '甲', model: 'mock-c' })
  assert.equal(storage.loadMembers().find((m) => m.name === '甲').version, v0 + 1)
  await chat.manageMembers({ action: 'disable', name: '甲' })
  const saved = storage.loadMembers().find((m) => m.name === '甲')
  assert.equal(saved.version, v0 + 2)
  assert.equal(saved.enabled, false)
  // 重建引擎读到同一版本
  const { chat: chat2 } = setup({ storage })
  assert.equal((await chat2.listMembers()).find((m) => m.name === '甲').version, v0 + 2)
})

test('复审B 首次空回复/429 结算写入失败：有限月限禁止重试、不留悬空预留、待处理可核销', async () => {
  for (const kind of ['empty', '429']) {
    const base = createMemoryStorage()
    let settleCalls = 0
    const storage = { ...base,
      settleUsage(args) {
        settleCalls++
        if (settleCalls === 1) return { ok: false, used: null, error: '模拟结算写入失败' }
        return base.settleUsage(args)
      } }
    let fetches = 0
    const chat = createGroupChat({
      members: [{ name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }],
      storage, getApiKey: () => 'k',
      fetchImpl: async () => {
        fetches++
        if (kind === '429' && fetches === 1) {
          return { ok: false, status: 429, headers: { get: () => '0.01' }, json: async () => ({}) }
        }
        return { ok: true, status: 200, headers: { get: () => null },
          json: async () => ({ choices: [{ message: { content: fetches === 1 ? '' : '好' } }],
            usage: { total_tokens: 10 } }) }
      },
      maxTokensPerMember: 800, monthlyBudgetTokens: 5000,
    })
    const r = await chat.discuss({ topic: 'X' })
    assert.equal(fetches, 1, `${kind} 结算失败后禁止自动重试`)
    assert.equal(r.ok, false, kind)
    assert.match(r.results[0].error, /禁止自动重试/, kind)
    assert.match(r.ledgerError, /结算写入失败/, kind)
    assert.equal(r.monthlyReservedTokens, 0, `${kind} 不留悬空预留`)
    assert.equal(r.monthlyUnknownTokens, 812, `${kind} 待处理占用预留额`)
    assert.equal(r.monthlyUnknownRecords.length, 1, kind)
    const record = r.monthlyUnknownRecords[0]
    assert.equal(record.reason, 'settle_failed', kind)
    assert.equal(record.actualTokens, kind === 'empty' ? 10 : 0, kind)
    assert.equal(r.results[0].unknownId, record.id, kind)
    // 核销 charge 缺省按记录 actualTokens 入账，重复核销不重复计
    const charged = await chat.reconcileUnknown({ id: record.id, action: 'charge' })
    assert.equal(charged.chargedTokens, kind === 'empty' ? 10 : 0, kind)
    assert.equal(charged.monthlyUsedTokens, kind === 'empty' ? 10 : 0, kind)
    assert.equal(charged.monthlyUnknownTokens, 0, kind)
    const again = await chat.reconcileUnknown({ id: record.id, action: 'charge' })
    assert.equal(again.alreadyResolved, true, kind)
    assert.equal(again.monthlyUsedTokens, kind === 'empty' ? 10 : 0, kind)
  }
})

test('复审C 确认类型：仅布尔 true 放行，字符串/数字/对象/缺失零调用', async () => {
  const { chat, calls } = setup()
  for (const confirmed of ['false', 'true', 1, 0, {}, [], null, undefined]) {
    const r = await chat.discuss({ topic: 'x', mode: 'debate', confirmed })
    assert.equal(r.needsConfirmation, true, `confirmed=${JSON.stringify(confirmed)}`)
    assert.equal(calls.length, 0, `confirmed=${JSON.stringify(confirmed)} 必须零调用`)
  }
  const { chat: chat4, calls: calls4 } = setupN(4)
  const blocked = await chat4.discuss({ topic: 'x', confirmed: 'false' })
  assert.equal(blocked.needsConfirmation, true)
  assert.match(blocked.error, /仅布尔 true/)
  assert.equal(calls4(), 0)
  const ok = await chat.discuss({ topic: 'x', mode: 'debate', confirmed: true })
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 2)
})

test('复审C 预览与执行预估一致：自定义立场/轮数/人设/各模式同一计划', async () => {
  const members = [
    { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K',
      persona: '甲的人设'.repeat(200) },
    { name: '乙', baseUrl: 'https://example.com/v1', model: 'mock-b', apiKeyEnv: 'K',
      persona: '乙的人设'.repeat(200) },
  ]
  const { chat } = setup({ members })
  const stances = { 甲: '正方：' + '长立场'.repeat(600), 乙: '反方：' + '长立场'.repeat(600) }
  for (const args of [
    { topic: 'X', mode: 'debate', rounds: 1, stances },
    { topic: 'X', mode: 'debate', rounds: 3, stances },
    { topic: 'X', mode: 'debate', rounds: 2 },
    { topic: 'X', mode: 'roundtable' },
    { topic: 'X', mode: 'independent' },
    { topic: 'X', mode: 'review' },
    { topic: 'X', mode: 'debate', rounds: 1, stances, only: ['乙', '甲'] },
  ]) {
    const preview = await chat.previewEstimate(args)
    assert.equal(preview.ok, true, JSON.stringify(args.mode))
    const r = await chat.discuss({ ...args, confirmed: true })
    assert.deepEqual(preview.estimate, r.estimate,
      `${args.mode} rounds=${args.rounds} 预览须与执行一致`)
    assert.deepEqual(preview.members, r.members)
  }
  // 未确认的执行确认估算也与预览一致（报告例 2424 vs 6470）
  const preview = await chat.previewEstimate({ topic: 'X', mode: 'debate', stances })
  const gated = await chat.discuss({ topic: 'X', mode: 'debate', stances })
  assert.equal(gated.needsConfirmation, true)
  assert.deepEqual(preview.estimate, gated.estimate)
})

test('复审D 地址校验：伪私网域名拒绝明文 HTTP，真实私网 IP/localhost 放行', async () => {
  for (const u of [
    'http://127.0.0.1.evil.example/v1',
    'http://192.168.1.1.evil.example/v1',
    'http://10.evil.example/v1',
    'http://172.16.evil.example/v1',
    'http://localhost.evil.example/v1',
    'http://172.32.0.1/v1', // 172.16/12 之外
    'http://192.169.0.1/v1',
    'http://8.8.8.8/v1',
    'http://[::ffff:8.8.8.8]/v1',
    'http://[2001:db8::1]/v1',
    'http://example.com/v1',
  ]) {
    assert.ok(validateBaseUrl(u), `${u} 应拒绝明文 HTTP`)
  }
  for (const u of [
    'http://127.0.0.1:11434/v1',
    'http://127.5.0.9/v1',
    'http://10.0.0.5/v1',
    'http://172.16.0.5/v1',
    'http://172.31.255.1/v1',
    'http://192.168.1.10:11434/v1',
    'http://169.254.1.5/v1',
    'http://localhost:11434/v1',
    'http://[::1]:11434/v1',
    'http://[fd00::1]/v1',
    'http://[fc12:3456::1]/v1',
    'http://[fe80::1]/v1',
    'http://[::ffff:127.0.0.1]/v1',
    'http://[::ffff:192.168.0.1]/v1',
    'https://api.example.com/v1',
    'https://127.0.0.1.evil.example/v1', // https 域名本身合法
  ]) {
    assert.equal(validateBaseUrl(u), null, `${u} 应放行`)
  }
  // 手动添加同口径：伪私网拒绝、真实内网放行
  const { chat } = setup()
  const bad = await chat.manageMembers({ action: 'add', name: '丙',
    baseUrl: 'http://127.0.0.1.evil.example/v1', model: 'm', apiKeyEnv: 'K' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /https/)
  const good = await chat.manageMembers({ action: 'add', name: '丙',
    baseUrl: 'http://192.168.1.10:11434/v1', model: 'm', apiKeyEnv: 'K' })
  assert.equal(good.ok, true)
})

test('复审B 跨引擎同步存储：最后一步同步读到停用新版本，零请求', async () => {
  // 同步适配器（内存/文件/localStorage 同类）：另一引擎在授权后、
  // 发送前停用成员并落存储，finalCheckSync 同步读存储版本拦截
  const member = { name: '甲', baseUrl: 'https://example.com/v1', model: 'mock-a', apiKeyEnv: 'K' }
  const base = createMemoryStorage()
  const seed = createGroupChat({ members: [member], storage: base,
    getApiKey: () => 'k', fetchImpl: async () => okFetch({ total_tokens: 10 })(),
    maxTokensPerMember: 100 })
  await seed.listMembers()
  const other = createGroupChat({ members: [member], storage: base,
    getApiKey: () => 'k', fetchImpl: async () => okFetch({ total_tokens: 10 })(),
    maxTokensPerMember: 100 })
  await other.listMembers() // 预加载，停用时同步递增版本+落存储
  let stopLoads = 0, disableAtStopLoad = -1
  const storage = { ...base,
    loadStop() {
      stopLoads++
      if (stopLoads === disableAtStopLoad) {
        // 模拟另一标签页/进程此刻停用：版本递增并写入共享存储
        void other.manageMembers({ action: 'disable', name: '甲' })
      }
      return base.loadStop()
    } }
  let fetches = 0
  const mk = () => createGroupChat({ members: [member], storage,
    getApiKey: () => 'k',
    fetchImpl: async () => { fetches++; return okFetch({ total_tokens: 10 })() },
    maxTokensPerMember: 100, monthlyBudgetTokens: 900 })
  await mk().discuss({ topic: 'X' }) // 数 loadStop 次数，最后一次是 finalCheck 同步读
  disableAtStopLoad = stopLoads
  stopLoads = 0
  fetches = 0
  const r = await mk().discuss({ topic: 'X' })
  assert.equal(fetches, 0, '跨引擎停用后最后一步必须零请求')
  assert.equal(r.skippedCount, 1)
  assert.match(r.results[0].error, /停用|版本/)
  assert.equal(r.monthlyReservedTokens, 0)
})

test('迭代1 共享记忆注入 system 提示，人设可清空', async () => {
  const { buildMessages } = await import('../src/provider.js')
  const msgs = buildMessages({ name: '甲', persona: '爱挑刺' }, '话题', '老大是学生')
  assert.match(msgs[0].content, /爱挑刺/)
  assert.match(msgs[0].content, /群聊共享记忆.*老大是学生/)
  const bare = buildMessages({ name: '甲', persona: '' }, '话题', '')
  assert.ok(!bare[0].content.includes('共享记忆'))
  // 引擎层：sharedMemory 真的发给厂商；人设 update 传空字符串可清空
  let sentSystem = ''
  const chat = createGroupChat({
    members: [{ name: '甲', baseUrl: 'https://api.example.com/v1', model: 'm', apiKeyEnv: 'K', persona: '旧人设' }],
    getApiKey: () => 'k',
    sharedMemory: '记住：老大爱短句',
    fetchImpl: async (url, init) => {
      sentSystem = JSON.parse(init.body).messages[0].content
      return { ok: true, status: 200, json: async () => ({
        choices: [{ message: { content: '好' } }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      }) }
    },
  })
  const r = await chat.discuss({ topic: '聊聊' })
  assert.equal(r.ok, true)
  assert.match(sentSystem, /记住：老大爱短句/)
  await chat.manageMembers({ action: 'update', name: '甲', persona: '' })
  const [m] = await chat.listMembers()
  assert.equal(m.persona, '')
})
