// dsh-ai-group-chat — DeepSeek Harness (DSH) 插件
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
//
// 注册一个工具 ai_group_chat：把同一话题依次发给配置中的多位成员
// （OpenAI 兼容接口），收集各自回复与 token 用量，汇总返回给主持人。
// key 只从环境变量读取，绝不写进仓库、日志或返回结果。

export const name = 'ai-group-chat'
export const inject = ['tools']

const NO_FLUFF = '直接回答，不要寒暄，不要复述问题，保持简洁。'

async function callMember(member, topic, opts) {
  const apiKey = process.env[member.apiKeyEnv]
  if (!apiKey) {
    return { member: member.name, ok: false, error: `环境变量 ${member.apiKeyEnv} 未设置` }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    const res = await fetch(`${member.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: member.model,
        messages: [
          { role: 'system', content: member.persona ? `${member.persona} ${NO_FLUFF}` : NO_FLUFF },
          { role: 'user', content: topic },
        ],
        max_tokens: opts.maxTokensPerMember,
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      // 只报状态码，不回显响应体，避免带出敏感信息
      return { member: member.name, ok: false, error: `HTTP ${res.status}` }
    }
    const data = await res.json()
    return {
      member: member.name,
      ok: true,
      model: member.model,
      reply: data.choices?.[0]?.message?.content ?? '',
      usage: data.usage ?? null, // 厂商返回的 usage；无则为 null，不估算冒充
    }
  } catch (err) {
    return { member: member.name, ok: false, error: err.name === 'AbortError' ? '超时' : '网络错误' }
  } finally {
    clearTimeout(timer)
  }
}

export function apply(ctx, config = {}) {
  const members = Array.isArray(config.members) ? config.members : []
  const opts = {
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
  }

  // defineTool 在 DSH 运行时由 @deepseek-ai/dsh-tools 提供；
  // 无该依赖时（本地自检）退化为直接注册同名工具对象。
  let defineTool
  try {
    ;({ defineTool } = require('@deepseek-ai/dsh-tools'))
  } catch {
    defineTool = (def) => def
  }

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat',
      description:
        '让配置中的多位 AI 成员就同一话题依次发言，返回各自回复与 token 用量。注意：话题内容会分别发给每位成员背后的厂商，敏感内容先提醒用户。',
      parameters: {
        topic: { type: 'string', required: true, description: '讨论话题' },
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只让这些成员发言（按成员名），不填则全员轮流',
        },
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const selected = args.only?.length
          ? members.filter((m) => args.only.includes(m.name))
          : members
        if (!selected.length) {
          return { ok: false, error: '没有可用成员：请在 cordis.patch.yml 的 config.members 里配置成员，并设置对应环境变量 key。' }
        }
        const results = []
        for (const member of selected) {
          // 串行发言：顺序稳定，也避免触发厂商并发限流
          results.push(await callMember(member, args.topic, opts))
        }
        return { ok: true, topic: args.topic, results }
      },
    }),
  )
}
