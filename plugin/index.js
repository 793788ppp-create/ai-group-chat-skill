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
import { createGroupChat, SEARCH_KEY_ENV } from '../core/src/index.js'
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
    // 联网搜索（本地版，默认关）：config.search 同 core 形状；
    // 搜索 key 只读环境变量（BOCHA_API_KEY 等），绝不接收明文。
    search: config.search ?? {},
    getSearchApiKey: (provider) => process.env[SEARCH_KEY_ENV[provider]],
  })

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat',
      description:
        '让配置中的多位 AI 成员就同一话题依次发言，返回各自回复与 token 用量。only 不传（undefined）=全部启用成员，显式传 null/空数组会报错零调用，传不存在/已停用成员会报错列名；only 顺序即发言顺序。mode：roundtable 圆桌（看前面发言接着聊，默认）/ debate 辩论（表态反驳，任何规模都须先确认名单与预估、带 confirmed=true 才调用）/ independent 独立回答（互不可见）/ review 交叉审查（第一轮独立、第二轮看他人回答挑错补充）。结果透传核心字段：needsConfirmation/monthlyBudgetHit/budgetHit/ledgerError/monthlyUsedTokens（账本异常时为 null 表示未知）/monthlyUnknownTokens+monthlyUnknownRecords（请求状态未确认的待核对占用与明细，有限月限时跨场次占额度）/stopped/skippedCount 等，不吞错。注意：话题内容会分别发给每位成员背后的厂商，敏感内容先提醒用户。',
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
        discussion_id: {
          type: 'string',
          description: '可选：调用方指定本场讨论 id（结果 discussionId 回显），便于用 ai_group_chat_stop 的 discussion_id 只停这一场；不填核心自动生成',
        },
        stances: {
          type: 'object',
          description: 'debate 模式可选：成员名 -> 立场（如 {"甲":"正方：支持上线","乙":"反方：反对上线"}）；不传则核心按出场顺序自动正反交替分配并写进 prompt',
        },
        search_enabled: {
          type: 'boolean',
          description: '联网搜索开关（本地版，默认关）：true=讨论前搜一次、全员共享同一份带出处资料；搜索 key 须预先设在服务端环境变量（BOCHA_API_KEY/TAVILY_API_KEY/EXA_API_KEY/BRAVE_SEARCH_API_KEY），不要把 key 原文填进参数。话题/查询词会发给搜索厂商，敏感话题先提醒用户',
        },
        search_provider: {
          type: 'string',
          description: '搜索 provider：bocha（博查，中文优先，默认）/ tavily / exa / brave / mock（离线假结果）',
        },
        search_queries: {
          type: 'array',
          items: { type: 'string' },
          description: '可选精简查询词（最多 3 个，每场查询数硬上限）；不传用话题本身搜索',
        },
        search_monthly_limit: {
          type: 'number',
          description: '搜索月度次数上限（未设默认 900，压在免费额度 1000 内；0=不限）；超限跳过搜索并在结果 search.error 说明',
        },
        search_required: {
          type: 'boolean',
          description: 'true=搜索失败中止讨论（零成员调用）；默认 false=搜索失败带警告继续讨论',
        },
        confirmed: {
          type: 'boolean',
          description: '付费确认：debate 模式任何规模都必须先确认；其他模式出场 >3 位成员 / 预估 >9 次调用 / >20000 token 时触发确认门。用户已确认出场名单、模式与预估（calls 与 token 范围）才填布尔 true；字符串/数字/对象不算确认，核心会零调用返回 needsConfirmation 与预估',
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
          // 确认类型同步校验、透传不放宽：仅布尔 true 是已确认，
          // 字符串 "false"/"true"、数字、对象一律按未确认传核心
          // （核心再独立检查一遍，不依赖宿主参数类型校验）
          confirmed: args.confirmed === true,
          ...(args.search_enabled !== undefined || args.search_provider !== undefined
            ? { search: {
                enabled: args.search_enabled === true,
                ...(args.search_provider !== undefined ? { provider: args.search_provider } : {}),
                ...(args.search_monthly_limit !== undefined ? { monthlyLimit: args.search_monthly_limit } : {}),
                ...(args.search_required !== undefined ? { required: args.search_required === true } : {}),
              },
              ...(args.search_queries !== undefined ? { searchQueries: args.search_queries } : {}) }
            : {}),
          stances: args.stances,
          discussionId: args.discussion_id,
        })
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_stop',
      description:
        '停止正在进行的群聊讨论：先置位本机取消状态立即生效（后续发送含重试不再发起），再落盘停止标记通知其他进程；返回 persisted 为落盘真实状态，落盘失败时 note 会说明本机已生效、其他进程可能未收到。传 discussion_id 只停该场，不传停全部活动场。已发言内容正常返回并标注 stopped=true。',
      parameters: {
        reason: { type: 'string', description: '停止原因（可选，记入标记）' },
        discussion_id: { type: 'string', description: '只停这一场讨论（discuss 时指定或结果回显的 discussionId）；不传停全部活动场' },
      },
      output: toolOutput,
      async execute(args) {
        return chat.stop({ reason: args.reason, discussionId: args.discussion_id })
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_check',
      description:
        '检测每位成员的 API：key 是否已设置、接口是否连通、配置的模型名是否真实存在、延迟多少；DeepSeek/Kimi 额外查余额。只检测不发言，不产生对话费用。only 不传=全部启用成员（停用成员跳过），显式传 null/空数组/不存在/已停用成员会报错列名、零检测。',
      parameters: {
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只检测这些成员（按成员名，数组顺序即检测顺序）；不传则检测全部启用成员。显式传 null/空数组会报错（零检测），名字写错或指定已停用成员会报错列名',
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

  ctx.tools.register(
    defineTool({
      name: 'ai_group_chat_usage',
      description:
        '查月度用量与待核对（请求状态未确认：已发出但未收到响应、费用未知，按预留估值占用额度，有限月限时跨场次一直占用、核销/释放前不放行）。action：monthly=本月已结算/上限/待核对额与明细；list_unknown=列全部月份待核对明细（每笔含唯一 id）；reconcile_unknown=按 id 核销一笔（reconcile_action=charge 按 actual_tokens 补记入账，缺省用记录已知实际值/预留估值，入账可超月限如实记；release 确认厂商未收费后释放占用）。重复核销同一 id 返回 alreadyResolved、不重复计。核销前须先让用户到厂商控制台核对实际账单，不要替用户猜 charge/release。',
      parameters: {
        action: { type: 'string', required: true, description: 'monthly=查本月用量；list_unknown=列待核对明细；reconcile_unknown=核销一笔待核对' },
        id: { type: 'string', description: 'reconcile_unknown 时必填：待核对记录 id（list_unknown 明细里的 id）' },
        reconcile_action: { type: 'string', description: 'reconcile_unknown 时必填：charge=按实际用量补记入账；release=释放占用不入账' },
        actual_tokens: { type: 'number', description: 'charge 时可选：厂商账单实际 token（非负数）；不传用记录已知实际值，再缺省用预留估值' },
        month: { type: 'string', description: '可选 YYYY-MM：list_unknown 只列该月（不传列全部月份）；reconcile_unknown 限定在该月查找' },
      },
      output: toolOutput,
      async execute(args) {
        if (args.action === 'monthly') return chat.monthlyUsage()
        if (args.action === 'list_unknown') {
          return chat.listUnknown(
            typeof args.month === 'string' && args.month ? { month: args.month } : {})
        }
        if (args.action === 'reconcile_unknown') {
          return chat.reconcileUnknown({
            id: args.id,
            action: args.reconcile_action,
            ...(args.actual_tokens !== undefined
              ? { actualTokens: args.actual_tokens } : {}),
            ...(typeof args.month === 'string' && args.month
              ? { month: args.month } : {}),
          })
        }
        return {
          ok: false,
          error: `未知 action ${JSON.stringify(args.action) ?? String(args.action)}：` +
            '可用 monthly / list_unknown / reconcile_unknown，未做任何改动。',
        }
      },
    }),
  )
}
