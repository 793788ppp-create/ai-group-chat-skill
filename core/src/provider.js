// 厂商调用抽象：OpenAI 兼容接口的发言与检测。
// fetch 与 key 都由调用方注入（fetchImpl / getApiKey），核心不读环境变量、
// 不假设运行环境——Node、浏览器（手机 PWA）、mock 测试共用同一份代码。
// key 只出现在 Authorization 请求头里，绝不进日志与返回结果。

import { NO_FLUFF } from './context.js'
import { estimateTokens } from './estimate.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function keyMissing(member) {
  return member.apiKeyEnv
    ? `环境变量 ${member.apiKeyEnv} 未设置`
    : `成员 ${member.name} 的 key 未设置`
}

export async function callMember(member, userContent, opts) {
  const apiKey = await opts.getApiKey(member)
  if (!apiKey) return { member: member.name, ok: false, error: keyMissing(member) }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
    try {
      const res = await fetchImpl(`${member.baseUrl.replace(/\/$/, '')}/chat/completions`, {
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
        await sleep(wait)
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
        // 厂商不返回 usage 时估算兜底并标注，保证预算熔断能触发
        usage: data.usage ?? {
          total_tokens: estimateTokens(userContent) + estimateTokens(msg.content ?? ''),
          estimated: true,
        },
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

export async function checkMember(member, opts) {
  const started = Date.now()
  const apiKey = await opts.getApiKey(member)
  if (!apiKey) {
    return { member: member.name, ok: false, stage: 'key', error: keyMissing(member) }
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const base = member.baseUrl.replace(/\/$/, '')
  const headers = { Authorization: `Bearer ${apiKey}` }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    // 1) 拉模型列表：验证 key 有效 + 配置的模型名真实存在
    const res = await fetchImpl(`${base}/models`, { headers, signal: controller.signal })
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
    const bal = BALANCE_ENDPOINTS.find((b) => {
      try { return new URL(base).hostname === b.match } catch { return false }
    })
    if (bal) {
      try {
        const bres = await fetchImpl(`${base}${bal.path}`, { headers, signal: controller.signal })
        result.balance = bres.ok ? await bres.json() : { error: `HTTP ${bres.status}` }
      } catch {
        result.balance = { error: '余额查询失败' }
      }
    } else {
      result.balanceNote = '该厂商普通 key 无余额查询接口，请到厂商控制台看'
    }
    return result
  } catch (err) {
    return {
      member: member.name, ok: false, stage: 'network',
      error: err.name === 'AbortError' ? '超时' : '网络错误',
      latencyMs: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
  }
}
