// mock OpenAI 服务冒烟测试：2 成员 1 轮、预算熔断、成员增删持久化、429 退避、https 校验
import { test, before, after } from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, validateBaseUrl } from '../index.js'

let server, base, hits429 = 0
before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { model } = JSON.parse(body || '{}')
      if (model === 'flaky' && hits429++ === 0) {
        res.writeHead(429, { 'retry-after': '0' }); return res.end('{}')
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      // 不返回 usage，验证估算兜底
      res.end(JSON.stringify({ choices: [{ message: { content: `我是 ${model} 的回复，内容足够长用来估算 token。` } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}/v1`
  process.env.MOCK_KEY = 'test-key'
})
after(() => server.close())

function setup() {
  const tools = {}
  const membersFile = join(mkdtempSync(join(tmpdir(), 'agc-')), 'members.json')
  apply({ tools: { register: (t) => (tools[t.name] = t) } }, { members: [], membersFile, maxTokensPerMember: 100 })
  return { tools, membersFile }
}
const add = (tools, name, model) =>
  tools.ai_group_chat_members.execute({ action: 'add', name, base_url: base, model, api_key_env: 'MOCK_KEY' })

test('2 成员 1 轮 + 持久化 + 删除', async () => {
  const { tools, membersFile } = setup()
  assert.equal((await add(tools, '甲', 'mock-a')).persisted, true)
  await add(tools, '乙', 'mock-b')
  assert.equal(JSON.parse(readFileSync(membersFile, 'utf8')).length, 2)
  const r = await tools.ai_group_chat.execute({ topic: '测试话题' })
  assert.equal(r.ok, true); assert.equal(r.results.length, 2)
  assert.ok(r.results.every((x) => x.ok && x.usage.estimated))
  assert.equal((await tools.ai_group_chat_members.execute({ action: 'remove', name: '乙' })).total, 1)
  assert.equal(JSON.parse(readFileSync(membersFile, 'utf8')).length, 1)
})

test('预算熔断靠估算兜底触发', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const r = await tools.ai_group_chat.execute({ topic: '测试', budget_tokens: 1 })
  assert.equal(r.budgetHit, true); assert.equal(r.results.length, 1)
})

test('429 退避重试后成功', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'flaky')
  const r = await tools.ai_group_chat.execute({ topic: '测试' })
  assert.equal(r.results[0].ok, true)
})

test('预估超限先确认', async () => {
  const { tools } = setup()
  for (let i = 0; i < 4; i++) await add(tools, 'M' + i, 'mock-a')
  const r = await tools.ai_group_chat.execute({ topic: '辩论', mode: 'debate', rounds: 3 })
  assert.equal(r.needsConfirmation, true); assert.equal(r.estimate.calls, 12)
})

test('baseUrl 默认 https、本机 http 放行', () => {
  assert.ok(validateBaseUrl('http://example.com/v1'))
  assert.equal(validateBaseUrl('https://api.deepseek.com/v1'), null)
  assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1'), null)
})
