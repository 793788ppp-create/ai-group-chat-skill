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

test('core 版本号', () => assert.equal(CORE_VERSION, '0.5.1'))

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
  const r = await chat.discuss({ topic: '该不该上线', mode: 'debate' })
  assert.equal(r.ok, true)
  assert.match(prompts[0], /你的立场：正方/)
  assert.match(prompts[1], /你的立场：反方/)
  assert.match(prompts[1], /【甲 · 第 1 轮】/)
  assert.equal(r.results[0].stance.startsWith('正方'), true)
  // 调用方指定立场优先
  prompts.length = 0
  await chat.discuss({ topic: 'x', mode: 'debate', stances: { 甲: '中立主持', 乙: '正方' } })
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
