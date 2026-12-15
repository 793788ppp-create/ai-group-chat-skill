// mock OpenAI 服务测试：全部离线，不发真实网络请求、不调用真实付费 API。
// 覆盖：2 成员 1 轮、预算熔断、成员增删/启停持久化、429 退避、https 校验、
// 空 only 零调用、不存在成员报错列名、only 顺序、停用跳过/指定报错、
// stop 后不再调用、月度熔断与用量累计（含文件损坏容错）、
// independent 互不可见、review 两轮、上下文截断提示、未知模式报错。
import { test, before, after } from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, validateBaseUrl } from '../index.js'

let server, base, hits429 = 0
let requests = [] // { url, model, user } 记录每次 mock 调用，验证零调用/顺序/上下文
let onChatRequest = null // 测试钩子：如在第一位成员回复前触发 stop
const KNOWN_MODELS = ['mock-a', 'mock-b', 'mock-c', 'flaky', 'usage-a', 'usage-b', 'long']
before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.url.endsWith('/models')) {
        requests.push({ url: req.url, model: null, user: null })
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: KNOWN_MODELS.map((id) => ({ id })) }))
      }
      const parsed = JSON.parse(body || '{}')
      const { model } = parsed
      const user = parsed.messages?.find((m) => m.role === 'user')?.content ?? ''
      requests.push({ url: req.url, model, user })
      if (onChatRequest) onChatRequest(model)
      if (model === 'flaky' && hits429++ === 0) {
        res.writeHead(429, { 'retry-after': '0' }); return res.end('{}')
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      const content = model === 'long'
        ? '长'.repeat(5000)
        : `我是 ${model} 的回复，内容足够长用来估算 token。`
      const payload = { choices: [{ message: { content } }] }
      // usage-* 模型返回真实 usage（每调用 100），其余不返回，验证估算兜底
      if (model.startsWith('usage-')) payload.usage = { total_tokens: 100 }
      res.end(JSON.stringify(payload))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}/v1`
  process.env.MOCK_KEY = 'test-key'
})
after(() => server.close())

function setup(extraConfig = {}) {
  const tools = {}
  const dir = mkdtempSync(join(tmpdir(), 'agc-'))
  const membersFile = join(dir, 'members.json')
  const usageFile = join(dir, 'usage.json')
  const stopFile = join(dir, 'stop.json')
  apply({ tools: { register: (t) => (tools[t.name] = t) } },
    { members: [], membersFile, usageFile, stopFile, maxTokensPerMember: 100, ...extraConfig })
  requests = []
  onChatRequest = null
  return { tools, membersFile, usageFile, stopFile, dir }
}
const add = (tools, name, model) =>
  tools.ai_group_chat_members.execute({ action: 'add', name, base_url: base, model, api_key_env: 'MOCK_KEY' })
const chatHits = () => requests.filter((r) => r.url.endsWith('/chat/completions'))

test('2 成员 1 轮 + 持久化 + 删除', async () => {
  const { tools, membersFile } = setup()
  assert.equal((await add(tools, '甲', 'mock-a')).persisted, true)
  await add(tools, '乙', 'mock-b')
  assert.equal(JSON.parse(readFileSync(membersFile, 'utf8')).length, 2)
  const r = await tools.ai_group_chat.execute({ topic: '测试话题' })
  assert.equal(r.ok, true); assert.equal(r.results.length, 2)
  assert.ok(r.results.every((x) => x.ok && x.usage.estimated))
  // 返回带实际发言名单与成本预估
  assert.deepEqual(r.members, ['甲', '乙'])
  assert.equal(r.estimate.calls, 2)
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
  assert.deepEqual(r.members, ['M0', 'M1', 'M2', 'M3'])
})

test('baseUrl 默认 https、本机 http 放行', () => {
  assert.ok(validateBaseUrl('http://example.com/v1'))
  assert.equal(validateBaseUrl('https://api.deepseek.com/v1'), null)
  assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1'), null)
})

test('only 传空数组报错且零调用（chat 与 check），绝不变全员', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const r = await tools.ai_group_chat.execute({ topic: '测试', only: [] })
  assert.equal(r.ok, false); assert.match(r.error, /空数组/)
  const c = await tools.ai_group_chat_check.execute({ only: [] })
  assert.equal(c.ok, false); assert.match(c.error, /空数组/)
  assert.equal(requests.length, 0) // 零调用
})

test('only 含不存在成员报错并列名，不静默丢弃（chat 与 check）', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const partial = await tools.ai_group_chat.execute({ topic: '测试', only: ['甲', '丙'] })
  assert.equal(partial.ok, false)
  assert.match(partial.error, /丙/)
  assert.deepEqual(partial.unknown, ['丙'])
  // 全部不存在：文案说明名字写错/查不到，不是"请配置成员"
  const all = await tools.ai_group_chat.execute({ topic: '测试', only: ['丙', '丁'] })
  assert.equal(all.ok, false)
  assert.match(all.error, /全部查不到/)
  assert.match(all.error, /丙、丁/)
  assert.doesNotMatch(all.error, /请在 cordis/)
  const c = await tools.ai_group_chat_check.execute({ only: ['不存在'] })
  assert.equal(c.ok, false); assert.match(c.error, /不存在/)
  assert.equal(requests.length, 0)
})

test('only 数组顺序决定发言顺序', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b'); await add(tools, '丙', 'mock-c')
  const r = await tools.ai_group_chat.execute({ topic: '测试', only: ['丙', '甲'], mode: 'independent' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.members, ['丙', '甲'])
  assert.deepEqual(r.results.map((x) => x.member), ['丙', '甲'])
  assert.deepEqual(chatHits().map((x) => x.model), ['mock-c', 'mock-a'])
})

test('停用成员被跳过，指定停用成员明确报错；enable 可恢复', async () => {
  const { tools, membersFile } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const dis = await tools.ai_group_chat_members.execute({ action: 'disable', name: '乙' })
  assert.equal(dis.ok, true); assert.equal(dis.member.enabled, false)
  assert.equal(JSON.parse(readFileSync(membersFile, 'utf8')).find((m) => m.name === '乙').enabled, false)
  const list = await tools.ai_group_chat_members.execute({ action: 'list' })
  assert.equal(list.members.find((m) => m.name === '乙').enabled, false)
  assert.equal(list.members.find((m) => m.name === '甲').enabled, true)
  // 默认全员只跑启用中的
  const r = await tools.ai_group_chat.execute({ topic: '测试' })
  assert.deepEqual(r.members, ['甲']); assert.equal(r.results.length, 1)
  // 检测默认跳过停用成员
  const c = await tools.ai_group_chat_check.execute({})
  assert.deepEqual(c.members, ['甲'])
  // 指定停用成员：报错、零调用
  requests = []
  const bad = await tools.ai_group_chat.execute({ topic: '测试', only: ['乙'] })
  assert.equal(bad.ok, false); assert.match(bad.error, /已停用/); assert.match(bad.error, /乙/)
  const badCheck = await tools.ai_group_chat_check.execute({ only: ['乙'] })
  assert.equal(badCheck.ok, false); assert.match(badCheck.error, /已停用/)
  assert.equal(requests.length, 0)
  // enable 恢复
  await tools.ai_group_chat_members.execute({ action: 'enable', name: '乙' })
  const r2 = await tools.ai_group_chat.execute({ topic: '测试', only: ['乙'] })
  assert.equal(r2.ok, true); assert.equal(r2.results.length, 1)
})

test('stop 后不再调用后续成员，已发言正常返回；下一次讨论不误停', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b'); await add(tools, '丙', 'mock-c')
  // 第一位成员请求到达时触发 stop（模拟讨论进行中主持人喊停）
  let stopped = false
  onChatRequest = () => {
    if (!stopped) { stopped = true; tools.ai_group_chat_stop.execute({ reason: '测试停止' }) }
  }
  const r = await tools.ai_group_chat.execute({ topic: '测试', mode: 'independent' })
  assert.equal(r.ok, true)
  assert.equal(r.stopped, true)
  assert.match(r.stopNote, /已按要求停止/)
  assert.equal(r.results.length, 1)
  assert.equal(chatHits().length, 1) // 后续成员零调用
  // 新讨论开始清除旧标记，不误停
  onChatRequest = null
  const r2 = await tools.ai_group_chat.execute({ topic: '测试', mode: 'independent' })
  assert.equal(r2.ok, true); assert.equal(r2.results.length, 3); assert.equal(r2.stopped, undefined)
})

test('月度熔断：用量文件正确累计，超限拒绝且零调用', async () => {
  const { tools, usageFile } = setup()
  await add(tools, '甲', 'usage-a')
  const r1 = await tools.ai_group_chat.execute({ topic: '测试', monthly_budget_tokens: 100000 })
  assert.equal(r1.ok, true)
  assert.equal(r1.monthlyUsedTokens, 100)
  assert.equal(r1.monthlyBudgetTokens, 100000)
  const saved = JSON.parse(readFileSync(usageFile, 'utf8'))
  const month = r1.usageMonth
  assert.match(month, /^\d{4}-\d{2}$/)
  assert.equal(saved[month].total_tokens, 100)
  assert.equal(saved[month].members['甲'], 100)
  assert.equal(saved[month].calls, 1)
  // 本月已用 100 + 本次预估（>100）超过上限 150：拒绝、零调用、用量不变
  requests = []
  const r2 = await tools.ai_group_chat.execute({ topic: '测试', monthly_budget_tokens: 150 })
  assert.equal(r2.ok, false)
  assert.equal(r2.monthlyBudgetHit, true)
  assert.match(r2.error, /已用 100/)
  assert.match(r2.error, /上限 150/)
  assert.equal(chatHits().length, 0)
  assert.equal(JSON.parse(readFileSync(usageFile, 'utf8'))[month].total_tokens, 100)
  // 再跑一次不限额：累计到 200
  const r3 = await tools.ai_group_chat.execute({ topic: '测试' })
  assert.equal(r3.monthlyUsedTokens, 200)
  assert.equal(JSON.parse(readFileSync(usageFile, 'utf8'))[month].members['甲'], 200)
})

test('月度用量文件损坏：备份重建并提示，不崩', async () => {
  const { tools, usageFile, dir } = setup()
  await add(tools, '甲', 'usage-a')
  writeFileSync(usageFile, '这不是 JSON{{{')
  const r = await tools.ai_group_chat.execute({ topic: '测试' })
  assert.equal(r.ok, true)
  assert.match(r.usageWarning, /损坏/)
  assert.ok(readdirSync(dir).some((f) => f.includes('.corrupt-')))
  assert.equal(JSON.parse(readFileSync(usageFile, 'utf8'))[r.usageMonth].total_tokens, 100)
})

test('independent 互不可见；roundtable 后发言者看得到前面发言', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const r = await tools.ai_group_chat.execute({ topic: '独立话题', mode: 'independent' })
  assert.equal(r.ok, true); assert.equal(r.results.length, 2)
  const hits = chatHits()
  assert.equal(hits[1].user, '独立话题') // 乙只看到话题，看不到甲的回复
  assert.doesNotMatch(hits[1].user, /mock-a/)
  requests = []
  const r2 = await tools.ai_group_chat.execute({ topic: '圆桌话题', mode: 'roundtable' })
  assert.equal(r2.ok, true)
  assert.match(chatHits()[1].user, /我是 mock-a 的回复/)
})

test('review 两轮：第一轮独立，第二轮能看到他人回答', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  const r = await tools.ai_group_chat.execute({ topic: '审查话题', mode: 'review' })
  assert.equal(r.ok, true)
  assert.equal(r.results.length, 4)
  assert.deepEqual(r.results.map((x) => [x.member, x.round]),
    [['甲', 1], ['乙', 1], ['甲', 2], ['乙', 2]])
  const hits = chatHits()
  assert.equal(hits[0].user, '审查话题')
  assert.equal(hits[1].user, '审查话题')
  // 甲第二轮看到乙的回答、看不到自己第一轮的回答
  assert.match(hits[2].user, /我是 mock-b 的回复/)
  assert.doesNotMatch(hits[2].user, /我是 mock-a 的回复/)
  assert.match(hits[3].user, /我是 mock-a 的回复/)
})

test('上下文截断：更早发言省略提示 + 单条过长截断标注', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a'); await add(tools, '乙', 'mock-b')
  await add(tools, '丙', 'mock-c'); await add(tools, '丁', 'mock-a')
  const r = await tools.ai_group_chat.execute({ topic: '测试', mode: 'roundtable', context_max_prior: 2, confirmed: true }) // 4 位成员触发核心确认门
  assert.equal(r.ok, true)
  assert.equal(r.contextTruncated, true)
  const lastPrompt = chatHits().at(-1).user
  assert.match(lastPrompt, /\[更早的 1 条发言已省略，可查原始记录\]/)
  // 单条过长
  const s2 = setup()
  await add(s2.tools, '长', 'long'); await add(s2.tools, '乙', 'mock-b')
  const r2 = await s2.tools.ai_group_chat.execute({
    topic: '测试', mode: 'roundtable', context_max_chars_per_reply: 100,
  })
  assert.equal(r2.contextTruncated, true)
  assert.match(chatHits().at(-1).user, /该发言过长，已截断，原文 5000 字/)
})

test('未知模式明确报错并列出可用模式，零调用', async () => {
  const { tools } = setup()
  await add(tools, '甲', 'mock-a')
  const r = await tools.ai_group_chat.execute({ topic: '测试', mode: '吵架' })
  assert.equal(r.ok, false)
  for (const m of ['roundtable', 'debate', 'independent', 'review']) assert.match(r.error, new RegExp(m))
  assert.equal(requests.length, 0)
})

test('v0.5.1 四人讨论未经确认零调用（确认门下沉核心，插件统一走门）', async () => {
  const { tools } = setup()
  for (let i = 0; i < 4; i++) await add(tools, 'M' + i, 'mock-a')
  const r = await tools.ai_group_chat.execute({ topic: '测试' })
  assert.equal(r.needsConfirmation, true)
  assert.equal(chatHits().length, 0)
  const r2 = await tools.ai_group_chat.execute({ topic: '测试', confirmed: true })
  assert.equal(r2.ok, true)
  assert.equal(chatHits().length, 4)
})

test('v0.5.1 月度上限单次传 0/大数不能绕过插件配置', async () => {
  const { tools } = setup({ monthlyBudgetTokens: 1 })
  await add(tools, '甲', 'usage-a')
  for (const v of [0, 100000]) {
    const r = await tools.ai_group_chat.execute({ topic: '测试', monthly_budget_tokens: v })
    assert.equal(r.monthlyBudgetHit, true)
    assert.equal(r.monthlyBudgetTokens, 1)
  }
  assert.equal(chatHits().length, 0)
})
