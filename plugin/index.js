// dsh-ai-group-chat — DeepSeek Harness (DSH) 插件
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
//
// 注册一个工具 ai_group_chat：把同一话题依次发给配置中的多位成员
// （OpenAI 兼容接口），收集各自回复与 token 用量，汇总返回给主持人。
// key 只从环境变量读取，绝不写进仓库、日志或返回结果。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'ai-group-chat'
export const inject = ['tools']

// defineTool 在 DSH 运行时由 @deepseek-ai/dsh-tools 提供（ESM 动态 import，
// 不能用 require——本包 type:module，require 会被静默吞掉导致导入不到）；
// 无该依赖时（本地自检/mock 测试）退化为直接注册同名工具对象。
let defineTool
try {
  ;({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  defineTool = (def) => def
}

// baseUrl 校验：默认只允许 https；http 仅限本机/内网（本地 Ollama 等）
export function validateBaseUrl(u) {
  let url
  try { url = new URL(u) } catch { return 'base_url 不是合法 URL' }
  if (url.protocol === 'https:') return null
  if (url.protocol !== 'http:') return 'base_url 必须是 https 地址（本机/内网 http 除外）'
  const h = url.hostname
  const local = h === 'localhost' || h === '::1' || /^127\./.test(h) || /^192\.168\./.test(h) ||
    /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  return local ? null : 'base_url 默认只允许 https；http 仅限本机/内网地址'
}

// usage 缺失时的 token 估算兜底（保守：约 2 字符/token），标注 estimated，不冒充账单
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 2))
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
  for (let attempt = 0; ; attempt++) {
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
          { role: 'user', content: userContent },
        ],
        max_tokens: opts.maxTokensPerMember,
      }),
      signal: controller.signal,
    })
    if (res.status === 429 && attempt < 2) {
      // 限流退避重试：优先 Retry-After（上限 10s），否则 1s/2s 指数退避
      const ra = Number(res.headers?.get?.('retry-after'))
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10000) : 1000 * 2 ** attempt
      clearTimeout(timer)
      await new Promise((r) => setTimeout(r, wait))
      continue
    }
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
      usage: data.usage ?? { total_tokens: estimateTokens(userContent) + estimateTokens(msg.content ?? ''), estimated: true }, // 厂商不返回 usage 时估算兜底并标注，保证预算熔断能触发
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
    const bal = BALANCE_ENDPOINTS.find((b) => { try { return new URL(base).hostname === b.match } catch { return false } })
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
  // 成员持久化：运行时增删写入配置文件（只存环境变量名，绝不存 key 原文），重启不丢。
  // 文件存在时以文件为准，否则用配置初始值。config.membersFile 可改路径，设为 null 关闭持久化。
  const membersFile = config.membersFile === null ? null
    : (config.membersFile ?? join(homedir(), '.dsh', 'ai-group-chat-members.json'))
  let members = Array.isArray(config.members) ? [...config.members] : []
  if (membersFile) {
    try {
      const saved = JSON.parse(readFileSync(membersFile, 'utf8'))
      if (Array.isArray(saved)) members = saved
    } catch { /* 文件不存在/损坏：用配置初始值 */ }
  }
  const persist = () => {
    if (!membersFile) return true
    try {
      mkdirSync(dirname(membersFile), { recursive: true })
      writeFileSync(membersFile, JSON.stringify(members, null, 2), { mode: 0o600 })
      return true
    } catch { return false }
  }
  const baseOpts = {
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
    showThinking: config.showThinking ?? false,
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
          description: '预算熔断：本轮累计 token 达到此数立即停止后续发言（厂商返回 usage 优先，缺失时估算兜底；不填不限）',
        },
        confirmed: {
          type: 'boolean',
          description: '预估超过默认上限（9 次调用/20000 token）时，用户已确认才填 true',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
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
        // 发送前预估：辩论模式输入随成员数×轮数超线性增长（带前面所有回复）
        const N = selected.length, M = opts.maxTokensPerMember
        const calls = N * rounds
        const estInput = calls * estimateTokens(args.topic) +
          (mode === 'debate' ? M * (N * (N - 1) / 2) * rounds + M * N * N * (rounds * (rounds - 1) / 2) : 0)
        const estimate = { calls, estInputTokens: estInput, estOutputTokensMax: calls * M, estTotalTokensMax: estInput + calls * M }
        if ((calls > 9 || estimate.estTotalTokensMax > 20000) && !args.confirmed) {
          return { ok: false, needsConfirmation: true, estimate,
            error: `预估 ${calls} 次调用、token 上限约 ${estimate.estTotalTokensMax}，超过默认上限（9 次/20000 token）。请先把预估报给用户确认，确认后带 confirmed=true 再调用。` }
        }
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
        return { ok: true, topic: args.topic, mode, estimate, results, summary: args.summary === false ? undefined : toMarkdown(args.topic, results), summaryNote: '纪要为各成员回复拼接；共识与分歧请主持人读 results 后自行总结' }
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
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const selected = args.only?.length
          ? members.filter((m) => args.only.includes(m.name))
          : members
        if (!selected.length) {
          return { ok: false, error: '没有配置成员：请在 cordis.patch.yml 的 config.members 里配置成员。' }
        }
        // 并行检测：同时查所有成员，总时长约等于最慢的一个
        const results = await Promise.all(selected.map((member) => checkMember(member, baseOpts)))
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
        model: { type: 'string', description: '模型名，如 deepseek-flash（add 时必填）' },
        api_key_env: { type: 'string', description: '存放 key 的环境变量名，如 DEEPSEEK_API_KEY（add 时必填，只填变量名）' },
        persona: { type: 'string', description: '人设（可选）：用户自己写，不预设、不强加' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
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
          return { ok: true, removed: args.name, total: members.length, persisted: persist() }
        }
        if (args.action === 'add') {
          for (const field of ['name', 'base_url', 'model', 'api_key_env']) {
            if (!args[field]) return { ok: false, error: `缺少 ${field}` }
          }
          const urlErr = validateBaseUrl(args.base_url)
          if (urlErr) return { ok: false, error: urlErr }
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
            persisted: persist(),
            hint: '建议用 ai_group_chat_check 检测该成员是否连通',
          }
        }
        return { ok: false, error: 'action 只能是 add / remove / list' }
      },
    }),
  )

}
