// dsh-ai-group-chat — DeepSeek Harness (DSH) 插件
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
//
// 注册一个工具 ai_group_chat：把同一话题依次发给配置中的多位成员
// （OpenAI 兼容接口），收集各自回复与 token 用量，汇总返回给主持人。
// key 只从环境变量读取，绝不写进仓库、日志或返回结果。

export const name = 'ai-group-chat'
export const inject = ['tools']


  // 人设预设
  const PERSONA_PRESETS = {
    '理性派': '你是理性派：重证据、重逻辑，先摆事实再下结论，不确定的事明说不确定。',
    '毒舌派': '你是毒舌派：说话犀利、专挑毛病，但每句批评都带具体理由，不人身攻击。',
    '和事佬': '你是和事佬：擅长找共识、化解分歧，把对立观点翻译成可执行的折中方案。',
    '实干派': '你是实干派：不谈空话，只给步骤、成本、时间，关心能不能落地。',
    '学者派': '你是学者派：引经据典、追溯源流，讲清概念的来历和边界。',
  }

  
const NO_FLUFF = '直接回答，不要寒暄，不要复述问题，保持简洁。'

function toMarkdown(topic, results) {
  const lines = [`# 群聊纪要：${topic}`, '']
  for (const r of results) {
    lines.push(`## ${r.member}${r.round ? `（第 ${r.round} 轮）` : ''}`)
    lines.push(r.ok ? r.reply : `（发言失败：${r.error}）`)
    if (r.usage) lines.push(`> 用量 ${r.usage.total_tokens ?? '?'} tokens`)
    lines.push('')
  }
  return lines.join('\n')
}

async function callMember(member, topic, opts, priorReplies = []) {
  const userContent = priorReplies.length
    ? `话题：${topic}\n\n前面成员的发言：\n${priorReplies
        .map((r) => `【${r.member}】${r.reply}`)
        .join('\n\n')}\n\n请针对上面的发言表明你的立场：同意哪点、反驳哪点，并给出你的论据。`
    : topic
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
          { role: 'system', content: (PERSONA_PRESETS[member.persona] || member.persona) ? `${PERSONA_PRESETS[member.persona] || member.persona} ${NO_FLUFF}` : NO_FLUFF },
          { role: 'user', content: userContent },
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
    const msg = data.choices?.[0]?.message ?? {}
    const result = {
      member: member.name,
      ok: true,
      model: member.model,
      reply: msg.content ?? '',
      usage: data.usage ?? null, // 厂商返回的 usage；无则为 null，不估算冒充
    }
    if (opts.showThinking) {
      // 各厂商字段不一：reasoning_content（DeepSeek/千问等）、reasoning、thinking
      // 厂商不返回思考过程时如实标注，不编造
      result.thinking = msg.reasoning_content ?? msg.reasoning ?? msg.thinking ?? null
      if (result.thinking === null) result.thinkingNote = '该模型接口未返回思考过程'
    }
    return result
  } catch (err) {
    return { member: member.name, ok: false, error: err.name === 'AbortError' ? '超时' : '网络错误' }
  } finally {
    clearTimeout(timer)
  }
}

// 已知支持余额查询的厂商（OpenAI 兼容基址 -> 余额接口路径）
// 其余厂商普通 key 无余额 API，如实标注，不编造数字
const BALANCE_ENDPOINTS = [
  { match: 'api.deepseek.com', path: '/user/balance' },
  { match: 'api.moonshot.cn', path: '/users/me/balance' },
  { match: 'api.moonshot.ai', path: '/users/me/balance' },
]

async function checkMember(member, opts) {
  const started = Date.now()
  const apiKey = process.env[member.apiKeyEnv]
  if (!apiKey) {
    return { member: member.name, ok: false, stage: 'key', error: `环境变量 ${member.apiKeyEnv} 未设置` }
  }
  const base = member.baseUrl.replace(/\/$/, '')
  const headers = { Authorization: `Bearer ${apiKey}` }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    // 1) 拉模型列表：验证 key 有效 + 配置的模型名真实存在
    const res = await fetch(`${base}/models`, { headers, signal: controller.signal })
    if (!res.ok) {
      return { member: member.name, ok: false, stage: 'models', error: `HTTP ${res.status}`, latencyMs: Date.now() - started }
    }
    const data = await res.json()
    const ids = (data.data ?? []).map((m) => m.id)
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
    const bal = BALANCE_ENDPOINTS.find((b) => base.includes(b.match))
    if (bal) {
      try {
        const bres = await fetch(`${base}${bal.path}`, { headers, signal: controller.signal })
        result.balance = bres.ok ? await bres.json() : { error: `HTTP ${bres.status}` }
      } catch {
        result.balance = { error: '余额查询失败' }
      }
    } else {
      result.balanceNote = '该厂商普通 key 无余额查询接口，请到厂商控制台看'
    }
    return result
  } catch (err) {
    return { member: member.name, ok: false, stage: 'network', error: err.name === 'AbortError' ? '超时' : '网络错误', latencyMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

export function apply(ctx, config = {}) {
  // 成员表运行时可增删（ai_group_chat_members 工具），初始值来自配置
  const members = Array.isArray(config.members) ? [...config.members] : []
  const baseOpts = {
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
    showThinking: config.showThinking ?? false,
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
        show_thinking: {
          type: 'boolean',
          description: '是否附带每位成员的思考过程（厂商接口返回时才有），默认按插件配置',
        },
        mode: {
          type: 'string',
          description: 'roundtable=各自答同一题（默认）；debate=后发言者看得到前面发言并表态反驳',
        },
        rounds: {
          type: 'number',
          description: 'debate 模式轮数，默认 1，上限 3（防费用失控）',
        },
        summary: {
          type: 'boolean',
          description: '是否附带 Markdown 纪要，默认 true；不想要纪要填 false',
        },
        budget_tokens: {
          type: 'number',
          description: '预算熔断：本轮累计 token 达到此数立即停止后续发言（按厂商返回 usage 计；不填不限）',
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
        const opts = { ...baseOpts, showThinking: args.show_thinking ?? baseOpts.showThinking }
        const mode = args.mode === 'debate' ? 'debate' : 'roundtable'
        const rounds = mode === 'debate' ? Math.min(Math.max(args.rounds ?? 1, 1), 3) : 1
        const results = []
        for (let round = 1; round <= rounds; round++) {
          for (const member of selected) {
            // 串行发言：顺序稳定，也避免触发厂商并发限流
            // debate 模式把此前所有成功发言喂给后发言者，形成交锋
            const prior = mode === 'debate' ? results.filter((r) => r.ok) : []
            const result = await callMember(member, args.topic, opts, prior)
            if (mode === 'debate') result.round = round
            results.push(result)
            const used = results.reduce((s, r) => s + (r.usage?.total_tokens ?? 0), 0)
            if (args.budget_tokens && used >= args.budget_tokens) {
              return { ok: true, topic: args.topic, mode, results, budgetHit: true, usedTokens: used,
                summary: args.summary === false ? undefined : toMarkdown(args.topic, results) }
            }
          }
        }
        return { ok: true, topic: args.topic, mode, results, summary: args.summary === false ? undefined : toMarkdown(args.topic, results) }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_check',
      description:
        '检测每位成员的 API：key 是否已设置、接口是否连通、配置的模型名是否真实存在、延迟多少；DeepSeek/Kimi 额外查余额。只检测不发言，不产生对话费用。',
      parameters: {
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只检测这些成员（按成员名），不填则全部检测',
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
          return { ok: false, error: '没有配置成员：请在 cordis.patch.yml 的 config.members 里配置成员。' }
        }
        const results = []
        for (const member of selected) {
          results.push(await checkMember(member, baseOpts))
        }
        return { ok: results.every((r) => r.ok), results }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_members',
      description:
        '管理群聊成员：添加任意 OpenAI 兼容接口的模型（名字、接口地址、模型名、key 的环境变量名、人设可选）、删除成员、列出成员。key 只填环境变量名，绝不填 key 原文。添加后建议用 ai_group_chat_check 检测一遍。',
      parameters: {
        action: { type: 'string', required: true, description: 'add=添加成员；remove=删除成员；list=列出成员' },
        name: { type: 'string', description: '成员名（add/remove 时必填）' },
        base_url: { type: 'string', description: '接口地址，如 https://api.deepseek.com/v1（add 时必填）' },
        model: { type: 'string', description: '模型名，如 deepseek-chat（add 时必填）' },
        api_key_env: { type: 'string', description: '存放 key 的环境变量名，如 DEEPSEEK_API_KEY（add 时必填，只填变量名）' },
        persona: { type: 'string', description: '人设（可选）：填预设名（理性派/毒舌派/和事佬/实干派/学者派）套用预设，或直接写自定义人设文本，用户自己填' },
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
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
              keySet: Boolean(process.env[m.apiKeyEnv]),
            })),
          }
        }
        if (args.action === 'remove') {
          const i = members.findIndex((m) => m.name === args.name)
          if (i < 0) return { ok: false, error: `没有成员 ${args.name}` }
          members.splice(i, 1)
          return { ok: true, removed: args.name, total: members.length }
        }
        if (args.action === 'add') {
          for (const field of ['name', 'base_url', 'model', 'api_key_env']) {
            if (!args[field]) return { ok: false, error: `缺少 ${field}` }
          }
          if (!/^https?:\/\//.test(args.base_url)) return { ok: false, error: 'base_url 必须是 http(s) 地址' }
          if (members.some((m) => m.name === args.name)) return { ok: false, error: `成员 ${args.name} 已存在，先 remove 再 add` }
          members.push({
            name: args.name,
            baseUrl: args.base_url,
            model: args.model,
            apiKeyEnv: args.api_key_env,
            persona: args.persona,
          })
          return {
            ok: true,
            added: args.name,
            total: members.length,
            keySet: Boolean(process.env[args.api_key_env]),
            hint: '建议用 ai_group_chat_check 检测该成员是否连通',
          }
        }
        return { ok: false, error: 'action 只能是 add / remove / list' }
      },
    }),
  )

  // 人设预设：开箱即用的成员性格，添加成员时 persona 填预设名即可

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_presets',
      description: '列出人设预设（理性派/毒舌派/和事佬/实干派/学者派）。添加成员时 persona 填预设名即可套用，也可以填自定义人设。',
      parameters: {},
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute() {
        return { ok: true, presets: PERSONA_PRESETS }
      },
    }),
  )
}
