// dsh-ai-group-chat — DeepSeek Harness (DSH) 插件外壳
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
//
// v0.5.1 起本文件只是薄适配层：业务逻辑全部在独立核心 core/ 里
// （调度/成本/预算/上下文/停止/成员管理，平台无关），这里只负责
// 把 DSH 工具注册接到 core 上，并注入 DSH 环境的存储路径与环境变量 key。
// DSH 只是外壳之一；独立 CLI（shells/standalone）与手机 PWA（shells/pwa）
// 套的是同一个 core。
// key 只从环境变量读取，绝不写进仓库、日志或返回结果。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { createGroupChat } from '../core/src/index.js'
import { createFileStorage } from '../core/src/storage-file.js'

// 兼容旧引用：这些纯函数已迁入 core，这里转发导出
export { validateBaseUrl, resolveOnly, buildPriorContext, estimateTokens, MODES } from '../core/src/index.js'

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

const toolOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

export function apply(ctx, config = {}) {
  // 成员持久化：运行时增删/启停写入配置文件（只存环境变量名，绝不存 key 原文），重启不丢。
  // 文件存在时以文件为准，否则用配置初始值。config.membersFile 可改路径，设为 null 关闭持久化。
  const membersFile = config.membersFile === null ? null
    : (config.membersFile ?? join(homedir(), '.dsh', 'ai-group-chat-members.json'))
  // 月度用量累计：~/.dsh/ai-group-chat-usage.json，按 YYYY-MM 分桶。
  // config.usageFile 可改路径，设为 null 则只记内存（重启清零）。
  const usageFile = config.usageFile === null ? null
    : (config.usageFile ?? join(homedir(), '.dsh', 'ai-group-chat-usage.json'))
  // 停止标记文件：~/.dsh/ai-group-chat-stop.json（带讨论 id/时间戳防串话）。
  // config.stopFile 可改路径，设为 null 则只用内存标记。
  const stopFile = config.stopFile === null ? null
    : (config.stopFile ?? join(homedir(), '.dsh', 'ai-group-chat-stop.json'))

  const chat = createGroupChat({
    members: Array.isArray(config.members) ? config.members : [],
    storage: createFileStorage({ membersFile, usageFile, stopFile }),
    // 服务端只读环境变量 key，绝不接收明文 key
    getApiKey: (member) => process.env[member.apiKeyEnv],
    maxTokensPerMember: config.maxTokensPerMember ?? 800,
    timeoutMs: config.timeoutMs ?? 120000,
    showThinking: config.showThinking ?? false,
    // 月度 token 上限：0/未设 = 不限。config.monthlyBudgetTokens 或 monthly_budget_tokens 均可。
    monthlyBudgetTokens: config.monthlyBudgetTokens ?? config.monthly_budget_tokens ?? 0,
    // 上下文上限：喂给后发言者的历史最多保留最近 N 条、单条最多多少字
    contextMaxPrior: config.contextMaxPrior ?? config.context_max_prior ?? 6,
    contextMaxCharsPerReply: config.contextMaxCharsPerReply ?? config.context_max_chars_per_reply ?? 2000,
  })

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat',
      description:
        '让配置中的多位 AI 成员就同一话题依次发言，返回各自回复与 token 用量。only 不传=全部启用成员，传空数组会报错零调用，传不存在/已停用成员会报错列名；only 顺序即发言顺序。mode：roundtable 圆桌（看前面发言接着聊，默认）/ debate 辩论（表态反驳）/ independent 独立回答（互不可见）/ review 交叉审查（第一轮独立、第二轮看他人回答挑错补充）。注意：话题内容会分别发给每位成员背后的厂商，敏感内容先提醒用户。',
      parameters: {
        topic: { type: 'string', required: true, description: '讨论话题' },
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只让这些成员发言（按成员名，数组顺序即发言顺序）；不传则全部启用成员轮流。传空数组会报错（零调用），不会变全员；名字写错或指定已停用成员会报错列名',
        },
        show_thinking: {
          type: 'boolean',
          description: '是否附带每位成员的思考过程（厂商接口返回时才有），默认按插件配置',
        },
        mode: {
          type: 'string',
          description: 'roundtable=圆桌，后发言者看得到前面发言接着聊（默认）；debate=辩论，后发言者表态反驳；independent=独立回答，互不可见；review=交叉审查，第一轮独立、第二轮看他人回答挑错补充',
        },
        rounds: {
          type: 'number',
          description: 'debate 模式轮数，默认 1，上限 3（防费用失控）；review 固定 2 轮',
        },
        summary: {
          type: 'boolean',
          description: '是否附带 Markdown 纪要，默认 true；不想要纪要填 false',
        },
        budget_tokens: {
          type: 'number',
          description: '单次预算熔断：本轮累计 token 达到此数立即停止后续发言（厂商返回 usage 优先，缺失时估算兜底；不填不限）',
        },
        monthly_budget_tokens: {
          type: 'number',
          description: '本次月度 token 上限（只能比插件配置 monthlyBudgetTokens 更严，不能放宽已配置上限；传 0/不传 = 按插件配置，配置为 0 才是不限）：本月已用量+本次预估超限则拒绝新调用',
        },
        context_max_prior: {
          type: 'number',
          description: '喂给后发言者的历史最多保留最近几条完整发言（默认按配置，6），更早的省略并插入提示',
        },
        context_max_chars_per_reply: {
          type: 'number',
          description: '单条历史发言最多喂多少字（默认按配置，2000），过长截断并标注',
        },
        stances: {
          type: 'object',
          description: 'debate 模式可选：成员名 -> 立场（如 {"甲":"正方：支持上线","乙":"反方：反对上线"}）；不传则核心按出场顺序自动正反交替分配并写进 prompt',
        },
        confirmed: {
          type: 'boolean',
          description: '触发确认门（出场 >3 位成员 / 预估 >9 次调用 / >20000 token）时，用户已确认出场名单与预估才填 true；未确认核心会零调用拒绝并返回预估',
        },
      },
      output: toolOutput,
      async execute(args) {
        return chat.discuss({
          topic: args.topic,
          only: args.only,
          mode: args.mode,
          rounds: args.rounds,
          summary: args.summary,
          showThinking: args.show_thinking,
          budgetTokens: args.budget_tokens,
          monthlyBudgetTokens: args.monthly_budget_tokens,
          contextMaxPrior: args.context_max_prior,
          contextMaxCharsPerReply: args.context_max_chars_per_reply,
          confirmed: args.confirmed,
          stances: args.stances,
        })
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_stop',
      description:
        '停止正在进行的群聊讨论：写入停止标记，讨论在下一位成员发言前命中后不再发起新调用，已发言内容正常返回并标注 stopped=true。当前没有进行中的讨论时标记会在下次讨论开始时自动清除，不会误停下一次。',
      parameters: {
        reason: { type: 'string', description: '停止原因（可选，记入标记）' },
      },
      output: toolOutput,
      async execute(args) {
        return chat.stop({ reason: args.reason })
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_check',
      description:
        '检测每位成员的 API：key 是否已设置、接口是否连通、配置的模型名是否真实存在、延迟多少；DeepSeek/Kimi 额外查余额。只检测不发言，不产生对话费用。only 不传=全部启用成员（停用成员跳过），传空数组/不存在/已停用成员会报错列名。',
      parameters: {
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只检测这些成员（按成员名，数组顺序即检测顺序）；不传则检测全部启用成员。传空数组会报错（零检测），名字写错或指定已停用成员会报错列名',
        },
      },
      output: toolOutput,
      async execute(args) {
        return chat.check({ only: args.only })
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_members',
      description:
        '管理群聊成员：添加任意 OpenAI 兼容接口的模型（名字、接口地址、模型名、key 的环境变量名、人设可选）、删除、启用/停用、列出成员。key 只填环境变量名，绝不填 key 原文。停用成员发言与检测时都会跳过。添加后建议用 ai_group_chat_check 检测一遍。',
      parameters: {
        action: { type: 'string', required: true, description: 'add=添加成员；remove=删除成员；list=列出成员；enable=启用成员；disable=停用成员' },
        name: { type: 'string', description: '成员名（add/remove/enable/disable 时必填）' },
        base_url: { type: 'string', description: '接口地址，如 https://api.deepseek.com/v1（add 时必填）' },
        model: { type: 'string', description: '模型名，如 deepseek-flash（add 时必填）' },
        api_key_env: { type: 'string', description: '存放 key 的环境变量名，如 DEEPSEEK_API_KEY（add 时必填，只填变量名）' },
        persona: { type: 'string', description: '人设（可选）：用户自己写，不预设、不强加' },
        enabled: { type: 'boolean', description: 'add 时可选：是否启用，默认 true' },
      },
      output: toolOutput,
      async execute(args) {
        const result = await chat.manageMembers({
          action: args.action,
          name: args.name,
          baseUrl: args.base_url,
          model: args.model,
          apiKeyEnv: args.api_key_env,
          persona: args.persona,
          enabled: args.enabled,
        })
        // 保持 v0.4.0 工具返回口径：list 不带 persona、add 的 hint 指向检测工具
        if (args.action === 'list' && result.ok) {
          result.members = result.members.map(({ persona, ...m }) => m)
        }
        if (args.action === 'add' && result.ok) {
          result.hint = '建议用 ai_group_chat_check 检测该成员是否连通'
        }
        return result
      },
    }),
  )
}
