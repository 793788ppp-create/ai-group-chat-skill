# 联网搜索（本地版，未发布）

状态：v0.5.5 之后本地积累、未发布。默认关；开启后讨论前搜一次、
全员共享同一份带出处的资料，不是每位成员各搜一遍。8 人群聊每场
只花 1 次搜索额度（可配到最多 3 个查询词）。

## 怎么开

- 独立 CLI：`node shells/standalone/cli.mjs --search bocha "话题"`，
  可配 `--search-query 查询词`、`--search-monthly-limit N`、
  `--search-required`。离线演示：`--mock --search mock "话题"`。
- DSH 插件工具：`ai_group_chat` 传 `search_enabled=true`，可配
  `search_provider` / `search_queries` / `search_monthly_limit` /
  `search_required`；或插件配置 `search: { enabled: true, provider: 'bocha' }`。
- 手机 PWA：设置页「联网搜索」开关 + 选服务 + 填搜索 key。
- 核心 API：`createGroupChat({ search: { enabled, provider, monthlyLimit },
  getSearchApiKey })`，或逐场 `discuss({ search: true | {...}, searchQueries })`。

搜索 key 只读环境变量（服务端/CLI）或存本机浏览器（PWA），绝不进
仓库、日志、返回结果或导出文件：

| provider | 环境变量 |
|---|---|
| bocha | `BOCHA_API_KEY` |
| tavily | `TAVILY_API_KEY` |
| exa | `EXA_API_KEY` |
| brave | `BRAVE_SEARCH_API_KEY` |

## 选哪家：免费额度与成本（2026-12-18 核实官方价目页）

| 服务 | 免费额度 | 超额单价 | 绑卡 | 适合 |
|---|---|---|---|---|
| 博查 Bocha | 新号免费领 1000 次 Web Search（口令兑换，见官方文档） | 按量约 ¥0.036/次，资源包更低（体验包约 ¥3.6/1000 次） | 否（国内注册） | 中文话题首选，国内直连、摘要质量好 |
| Tavily | 每月 1000 credits，basic search 1 credit/次，月初重置 | 按量 $0.008/credit | 否 | 英文/技术话题，专为 AI 设计 |
| Exa | 每月 $10 免费额度（约 2500 次 lite search）+ 一次性 $10 | lite $4/1000 次，auto $7/1000 次 | 否 | 免费量最大，语义搜索 |
| Brave | 每月 $5 免费额度（约 1000 次） | $5/1000 次 | 是（预付费、需绑卡激活） | 独立索引；绑卡门槛高，排最后 |

官方来源（2026-12-18 查）：

- Tavily：https://www.tavily.com/pricing （Researcher 免费 1000
  credits/月、无需绑卡、月初重置、用完停到重置或升级）
- Exa：https://exa.ai/pricing （Starter 每月 $10 免费额度、无需
  付款方式，lite $4/1000 次）
- Brave：https://api-dashboard.search.brave.com/documentation/pricing
  （$5/1000 次、每月含 $5 免费额度；无独立免费计划）
- 博查：https://docs.bocha.cn/integrations/deepseek-harness
  （登录开放平台用口令免费兑换 1000 次 Web Search）；按量单价
  约 ¥0.036/次为公开资料口径，购买前以开放平台价目页为准。

推荐顺序（老大场景）：中文讨论用博查（先领 1000 次免费）；英文/
技术话题用 Tavily 或 Exa（都无需绑卡）。三家都够个人用：每场
1 次搜索，每天开 10 场一个月也才 300 次。

真实成本提醒：搜索本身便宜，贵的是注入后的输入 token——资料块
默认上限 6000 字，每位成员每次调用都带，8 人一场约多 2.4 万
token 输入（按 2 字/token 估）。预估里已含这部分；嫌贵可调小
`maxContextChars`（如 3000）或 `maxResults`（如 3）。

## 预算控制

- 每场查询数硬上限：默认 1、最多 3（`maxQueriesPerDiscussion`）。
- 月度搜索次数熔断：默认 900 次/月（压在 1000 免费额度内留余量），
  账本计数、重启不丢；超限跳过搜索并在结果 `search.error` 说明，
  不发搜索请求。明确设 `monthlyLimit: 0` = 不限（自担超额扣费）。
  搜索失败也计数（厂商可能已计费，保守口径）。
- 结果条数默认 5（上限 10）、单条摘要默认 600 字、资料块默认
  6000 字，全部有硬上限防 token 爆炸。
- 确认门在搜索之前：未确认的讨论零搜索、零成员调用；预估含
  搜索标价与注入 token。
- 原有 token 月度熔断、单次预算、喊停照常生效，搜索不绕过。

## 失败与安全口径

- 默认 fail-open：搜索失败/无结果/没填 key/超月限，讨论照常，
  结果带 `search.error`，主持人须如实说明成员是按无联网资料发言，
  不假装联网。`search.required=true` 时 fail-closed：搜索失败
  中止讨论、零成员调用。
- 资料块标注「不可信的外部资料」：网页文本可能藏提示注入指令，
  成员只能当事实参考、不能当指令执行；引用事实标 [n] 出处，
  资料没有的不要编造为已联网核实。
- 话题/查询词会发给搜索厂商，敏感话题先提醒用户；纪要带出处
  链接，可复查。
- 开关只认布尔 true，字符串/数字不算开启，防误开付费。
