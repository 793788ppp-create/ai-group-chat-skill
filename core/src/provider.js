// 厂商调用抽象：OpenAI 兼容接口的发言与检测。
// fetch 与 key 都由调用方注入（fetchImpl / getApiKey），核心不读环境变量、
// 不假设运行环境——Node、浏览器（手机 PWA）、mock 测试共用同一份代码。
// key 只出现在 Authorization 请求头里，绝不进日志与返回结果。

import { NO_FLUFF } from './context.js'
import { estimateTokens, estimateInputTokens } from './estimate.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 退避等待期间感知喊停/授权失效：分片睡，每片查 shouldStop，
// 命中立即返回拦截结果不再重试。shouldStop 可返回 false（继续）、
// true（喊停）或 { stopped?, skipped?, error, reason }（授权失效）。
async function sleepUnlessBlocked(ms, shouldStop) {
  const end = Date.now() + ms
  for (;;) {
    const block = await checkBlocked(shouldStop)
    if (block) return block
    const remain = end - Date.now()
    if (remain <= 0) return null
    await sleep(Math.min(remain, 100))
  }
}

async function checkBlocked(shouldStop) {
  if (!shouldStop) return null
  const r = await shouldStop()
  if (!r) return null
  if (r === true) return { stopped: true, error: '已喊停，未再发起调用' }
  return {
    stopped: Boolean(r.stopped),
    skipped: Boolean(r.skipped),
    ...(r.reason ? { reason: r.reason } : {}),
    error: r.error ?? '已喊停，未再发起调用',
  }
}

// 实际发送的 messages：system（人设+固定提示）+ user（话题/上下文）。
// 预览/确认/预留/usage 兜底都必须按这份完整输入估算，只估 user
// 正文会漏掉长人设（GPT v0.5.2 复审 A 项）。
export function buildMessages(member, userContent, sharedMemory) {
  const memory = typeof sharedMemory === 'string' ? sharedMemory.trim() : ''
  const system = [
    member.persona,
    memory ? `群聊共享记忆（用户维护，全员可见）：${memory}` : '',
    NO_FLUFF,
  ].filter(Boolean).join(' ')
  return [
    { role: 'system', content: system },
    { role: 'user', content: userContent },
  ]
}

// usage 归一化：保留厂商已给值，缺失项按正文估计并标 estimated。
// - prompt/completion 都给：total 取 max(厂商 total, 两者之和)
// - 只给一项：另一项按正文估计，total 取 max(厂商 total, 估计后之和)，
//   标 estimated（如只给 prompt_tokens=1、正文 200 字，总量不得为 1）
// - 只给 total：信任厂商总量，不拿估计去抬高
// - 全缺失：输入输出都估计，标 estimated，保证月账/熔断不漏记
export function normalizeUsage(usage, input, reply) {
  const num = (v) => {
    const n = typeof v === 'number' ? v
      : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  if (usage && typeof usage === 'object') {
    const prompt = num(usage.prompt_tokens)
    const completion = num(usage.completion_tokens)
    const total = num(usage.total_tokens)
    if (prompt !== null && completion !== null) {
      return { ...usage, prompt_tokens: prompt, completion_tokens: completion,
        total_tokens: Math.max(total ?? 0, prompt + completion) }
    }
    if (prompt !== null || completion !== null) {
      const p = prompt ?? estimateInputTokens(input)
      const c = completion ?? estimateTokens(reply ?? '')
      return { ...usage, prompt_tokens: p, completion_tokens: c,
        total_tokens: Math.max(total ?? 0, p + c), estimated: true }
    }
    if (total !== null && total > 0) return { ...usage, total_tokens: total }
  }
  return {
    total_tokens: estimateInputTokens(input) + estimateTokens(reply ?? ''),
    estimated: true,
  }
}

const sumUsage = (a, b) => {
  if (!a) return b
  if (!b) return a
  const out = { total_tokens: (a.total_tokens ?? 0) + (b.total_tokens ?? 0) }
  if (a.prompt_tokens !== undefined || b.prompt_tokens !== undefined) {
    out.prompt_tokens = (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0)
  }
  if (a.completion_tokens !== undefined || b.completion_tokens !== undefined) {
    out.completion_tokens = (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0)
  }
  if (a.estimated || b.estimated) out.estimated = true
  return out
}

function keyMissing(member) {
  return member.apiKeyEnv
    ? `环境变量 ${member.apiKeyEnv} 未设置`
    : `成员 ${member.name} 的 key 未设置`
}

// 发言调用。opts.attemptGate / opts.onAttemptUsage 为预算与授权的
// 每次发送前/后钩子（引擎注入）：
// - attemptGate({ attempt, maxTokens, promptText, isRetry })：每次
//   fetch 前调用（含 429 重试、空回复重试），返回 { ok:true,
//   reservationId } 放行，或 { ok:false, reason, error, skipped?,
//   stopped?, monthlyBudgetHit?, budgetHit?, ledgerError? } 拦截
//   （不发送；已有首笔失败结果时返回首笔结果并附拦截原因）。
// - onAttemptUsage(reservationId, usage)：每次尝试结束结算，含
//   429/失败/空回复，恰好一次。空回复重试前先结算首笔，再过
//   attemptGate，预算不足不重试。每次尝试后检查结算结果再进入
//   下一次请求：结算失败且结果未明确 blockRetry=false 时禁止
//   自动重试（空回复/429 两条路径都查），不留悬空预留——引擎
//   把失败结算转成待核对记录保留（有限月限时 blockRetry=true）。
// - shouldStop()：退避期间与每次发送前反复核查授权（讨论未取消、
//   成员仍存在/启用/地址模型未变由引擎判定）。
// - finalCheckSync()：同步核对（取消标记+成员版本，由引擎判定），
//   在发出 fetch 的同一同步步骤调用，中间不再 await——授权后
//   任何异步等待期间发生的 stop/disable/删除/换址/换模型，
//   都在真正发送前最后一刻被拦下，零请求、释放预留。
export async function callMember(member, userContent, opts) {
  const preBlock = await checkBlocked(opts.shouldStop)
  if (preBlock) return { member: member.name, ok: false, ...preBlock }
  const apiKey = await opts.getApiKey(member)
  if (!apiKey) return { member: member.name, ok: false, error: keyMissing(member) }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  let rateLimitRetries = 0
  let emptyRetried = false
  let attempt = 0
  let spentUsage = null // 已结算的前序尝试用量（空回复首笔等）
  let lastFailure = null // 可在重试被拦截时返回的首笔失败结果（429/空回复）
  let settleError = null
  let settleBlockRetry = false // 上一尝试结算失败且禁止自动重试
  let unknownId = null // 请求状态未确认的待核对记录 id（引擎记账返回）
  let settledAttempt = 0
  const settle = async (reservationId, usage, meta) => {
    if (settledAttempt === attempt) return null // 每尝试恰好结算一次
    settledAttempt = attempt
    if (!opts.onAttemptUsage) return null
    try {
      const r = await opts.onAttemptUsage(reservationId, usage, meta)
      if (r && r.ok === false && r.error) settleError = r.error
      // 结算失败默认禁止自动重试；引擎在无限额时明确传
      // blockRetry=false 才允许带警告继续重试
      settleBlockRetry = Boolean(r && r.ok === false && r.blockRetry !== false)
      if (r?.unknownId) unknownId = r.unknownId
      return r
    } catch (err) {
      settleError = err?.message ?? '用量结算失败'
      settleBlockRetry = true
      return { ok: false, error: settleError }
    }
  }
  const withSettleError = (result) => ({
    ...result,
    ...(settleError
      ? { ledgerError: settleError, usageWarning: settleError } : {}),
    ...(unknownId ? { unknownId } : {}),
  })

  for (;;) {
    const block = await checkBlocked(opts.shouldStop)
    if (block) {
      return withSettleError({
        member: member.name, ok: false, ...block,
        ...(spentUsage ? { usage: spentUsage } : {}),
      })
    }
    attempt++
    // 空回复重试时加大输出上限（文档失败分级口径），重试用量照常计费
    const maxTokens = emptyRetried
      ? Math.min(opts.maxTokensPerMember * 2, 8000)
      : opts.maxTokensPerMember
    const messages = buildMessages(member, userContent, opts.sharedMemory)
    let reservationId = null
    if (opts.attemptGate) {
      const gate = await opts.attemptGate({
        attempt, maxTokens, messages, promptText: userContent, isRetry: attempt > 1,
      })
      if (!gate?.ok) {
        const flags = {
          ...(gate?.reason ? { reason: gate.reason } : {}),
          ...(gate?.monthlyBudgetHit ? { monthlyBudgetHit: true } : {}),
          ...(gate?.budgetHit ? { budgetHit: true } : {}),
          ...(gate?.ledgerError ? { ledgerError: gate.ledgerError } : {}),
        }
        if (lastFailure) {
          // 重试被预算/授权拦截：不发送，返回首笔失败结果并说明
          return withSettleError({
            ...lastFailure, ...flags,
            error: `${lastFailure.error}；${gate?.error ?? '重试已被拦截，未再发送。'}`,
          })
        }
        return withSettleError({
          member: member.name, ok: false,
          skipped: gate?.skipped ?? !gate?.stopped,
          ...(gate?.stopped ? { stopped: true } : {}),
          error: gate?.error ?? '发送前检查未通过，未发起调用。',
          ...flags,
        })
      }
      reservationId = gate.reservationId ?? null
      if (gate.ledgerError) settleError = gate.ledgerError // 无限额账本异常：带警告继续
    }
    // 预留完成到真正发送之间授权可能已失效（异步预留挂起期间
    // stop/disable 已成功）：发送前最后复查一次，失效释放预留、
    // 零请求返回，不误停其他讨论（GPT v0.5.2 复审 B 项）。
    const postGateBlock = await checkBlocked(opts.shouldStop)
    if (postGateBlock) {
      await settle(reservationId, { total_tokens: 0 }, { released: true })
      return withSettleError({
        member: member.name, ok: false, ...postGateBlock,
        ...(spentUsage ? { usage: spentUsage } : {}),
      })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
    // key 由外壳注入（DSH 环境变量 / PWA 本机浏览器存储），在此
    // 直接发给成员配置的厂商接口，不经本项目应用服务器中转
    const requestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: member.model,
        messages,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    }
    // 发送最后一步：同步核对取消标记+成员版本，核对与发出 fetch
    // 在同一同步步骤内完成，中间不再 await。最后一次异步读成员
    // 快照挂起期间 stop/disable/删除/换址/换模型已成功时，这里
    // 必然拦下（版本/取消标记已变），零请求、释放预留。
    const finalBlock = opts.finalCheckSync ? opts.finalCheckSync() : null
    if (finalBlock) {
      clearTimeout(timer)
      await settle(reservationId, { total_tokens: 0 }, { released: true })
      const block = finalBlock === true
        ? { stopped: true, error: '已喊停，未再发起调用' }
        : {
          stopped: Boolean(finalBlock.stopped),
          skipped: Boolean(finalBlock.skipped),
          ...(finalBlock.reason ? { reason: finalBlock.reason } : {}),
          error: finalBlock.error ?? '已喊停，未再发起调用',
        }
      return withSettleError({
        member: member.name, ok: false, ...block,
        ...(spentUsage ? { usage: spentUsage } : {}),
      })
    }
    let fetchPromise
    try {
      fetchPromise = fetchImpl(
        `${member.baseUrl.replace(/\/$/, '')}/chat/completions`, requestInit)
    } catch (err) {
      fetchPromise = Promise.reject(err) // 同步抛错与异步网络错误同口径
    }
    try {
      const res = await fetchPromise
      if (res.status === 429) {
        await settle(reservationId, { total_tokens: 0 })
        // 本次尝试结算写入失败（有限月限）：禁止自动重试，先把
        // 待处理记录核对清楚，不叠加新请求、不留悬空预留
        if (settleBlockRetry) {
          return withSettleError({
            member: member.name, ok: false,
            error: 'HTTP 429（限流）；本次结算写入失败，有限月度上限下已禁止自动重试，待处理记录已保留待核对，未再发送。',
            ...(spentUsage ? { usage: spentUsage } : {}),
          })
        }
        if (rateLimitRetries < 2) {
          // 限流退避重试：优先 Retry-After（上限 10s），否则 1s/2s 指数退避；
          // 退避期间分片核查授权（喊停/停用/删除/改址），命中不再重试
          const ra = Number(res.headers?.get?.('retry-after'))
          const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10000) : 1000 * 2 ** rateLimitRetries
          rateLimitRetries++
          lastFailure = {
            member: member.name, ok: false, error: 'HTTP 429（限流）',
            ...(spentUsage ? { usage: spentUsage } : {}),
          }
          clearTimeout(timer)
          const backoffBlock = await sleepUnlessBlocked(wait, opts.shouldStop)
          if (backoffBlock) {
            return withSettleError({
              member: member.name, ok: false, ...backoffBlock,
              error: backoffBlock.stopped
                ? '已喊停：限流退避期间停止，未再重试'
                : backoffBlock.error,
              ...(spentUsage ? { usage: spentUsage } : {}),
            })
          }
          continue
        }
        return withSettleError({
          member: member.name, ok: false, error: 'HTTP 429',
          ...(spentUsage ? { usage: spentUsage } : {}),
        })
      }
      if (!res.ok) {
        await settle(reservationId, { total_tokens: 0 })
        // 只报状态码，不回显响应体，避免带出敏感信息
        return withSettleError({
          member: member.name, ok: false, error: `HTTP ${res.status}`,
          ...(spentUsage ? { usage: spentUsage } : {}),
        })
      }
      const data = await res.json()
      const msg = data.choices?.[0]?.message ?? {}
      const reply = msg.content ?? ''
      const attemptUsage = normalizeUsage(data.usage, messages, reply)
      await settle(reservationId, attemptUsage)
      const usage = sumUsage(spentUsage, attemptUsage)
      if (!String(reply).trim()) {
        // 首次空回复已收到厂商用量但结算写入失败（有限月限）：
        // 检查结算结果后再决定重试——禁止自动重试，待处理记录
        // 已由引擎保留待核对，不留悬空预留、不叠加新请求
        if (settleBlockRetry && !emptyRetried) {
          return withSettleError({
            member: member.name, ok: false, model: member.model, usage,
            error: '空回复；首次结算写入失败，有限月度上限下已禁止自动重试，待处理记录已保留待核对，未再发送。',
          })
        }
        // 空正文不算成功：首笔已结算，加大上限重试一次（重试前再过
        // attemptGate 预算/授权检查），仍空判失败
        if (!emptyRetried) {
          emptyRetried = true
          spentUsage = usage
          lastFailure = {
            member: member.name, ok: false, model: member.model,
            error: '空回复', usage,
          }
          clearTimeout(timer)
          continue
        }
        const failed = {
          member: member.name, ok: false, model: member.model,
          error: '空回复（加大上限重试一次仍为空）', usage,
        }
        if (opts.showThinking) {
          failed.thinking = msg.reasoning_content ?? msg.reasoning ?? msg.thinking ?? null
        }
        return withSettleError(failed)
      }
      const result = {
        member: member.name,
        ok: true,
        model: member.model,
        reply,
        usage,
        ...(emptyRetried ? { retriedEmpty: true } : {}),
      }
      if (opts.showThinking) {
        // 各厂商字段不一：reasoning_content（DeepSeek/千问等）、reasoning、thinking
        // 厂商不返回思考过程时如实标注，不编造
        result.thinking = msg.reasoning_content ?? msg.reasoning ?? msg.thinking ?? null
        if (result.thinking === null) result.thinkingNote = '该模型接口未返回思考过程'
      }
      return withSettleError(result)
    } catch (err) {
      // 请求已发出但无响应（网络异常/超时/响应解析失败）：请求状态
      // 未确认，不能按 0 结算冒充免费，也不证明厂商已收费。按
      // 预留额记一笔待核对（unknown），结果标注 usageUnknown；
      // 有限月限时引擎暂停后续调用，待核对额跨场次占用额度，
      // 核对厂商账单后按 id 核销/释放。
      await settle(reservationId, { total_tokens: 0 },
        { unknown: true, unknownReason: err.name === 'AbortError' ? 'timeout' : 'network' })
      return withSettleError({
        member: member.name, ok: false, usageUnknown: true,
        error: (err.name === 'AbortError' ? '超时' : '网络错误')
          + '（请求状态未确认：已发出但未收到响应，本次费用未知、已记待核对占用额度，不按 0 结算；请到厂商控制台核对实际账单后核销/释放）',
        ...(spentUsage ? { usage: spentUsage } : {}),
      })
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
  // 同上：检测请求直连厂商接口，key 不经本项目应用服务器中转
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
