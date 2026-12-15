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

test('core 版本号', () => assert.equal(CORE_VERSION, '0.5.0'))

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
