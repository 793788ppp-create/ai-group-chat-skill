# dsh-ai-group-chat

DeepSeek Harness（DSH）插件外壳：让多个大模型在同一话题里轮流发言、互相反驳，主持人调度、检测 API、统计用量。可以添加任意 OpenAI 兼容接口的模型。

> 由 Happy 与他的 AI 助手奶蛙共同整理，经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。MIT License。
> 已在 DSH 0.2.2-rc.5（Node v24）真机验证：可安装、可加载、三个工具全部注册成功。
> v0.5.0 起本插件是薄适配层，业务逻辑在独立核心 `core/`（仓库根目录）；DSH 只是外壳之一，另有手机 PWA 外壳（`shells/pwa/`）与独立 CLI 外壳（`shells/standalone/`）。

## 安装

需要 Node.js 24.9+。

v0.5.0 起插件依赖仓库根目录的 `core/`，单独装 `plugin/` 子目录会缺核心。先在仓库根目录 `npm run bundle`，把生成的 `dist/dsh-ai-group-chat/`（含 core 副本）作为插件目录安装。v0.4.0 及以前可用：

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

更新已装插件：

```bash
dsh plugin --profile web update dsh-ai-group-chat
```

（npm 发布后可用包名 `dsh-ai-group-chat` 安装。）

## 配置

成员可以写在 profile 的 patch 里，也可以装好后用 `ai_group_chat_members` 工具运行时添加。key 只从环境变量读，绝不写明文：

```yaml
- insert:
    - id: ai-group-chat
      name: 'dsh-ai-group-chat'
      config:
        members:
          - name: DeepSeek
            baseUrl: https://api.deepseek.com/v1
            model: deepseek-flash
            apiKeyEnv: DEEPSEEK_API_KEY
            enabled: true        # 可选，默认 true；false = 停用（发言/检测都跳过）
        maxTokensPerMember: 800
        timeoutMs: 120000
        showThinking: false
        monthlyBudgetTokens: 0   # 月度 token 上限，0/未设 = 不限；超限拒绝新调用
        contextMaxPrior: 6       # 喂给后发言者的历史最多保留最近几条（默认 6）
        contextMaxCharsPerReply: 2000  # 单条历史发言最多喂多少字（默认 2000）
```

成员接口需为 OpenAI 兼容的 `/chat/completions`。

## 页面

装好插件后，DSH 侧边栏出现「AI 群聊设置」入口，点开是现成页面：填名字、接口地址、模型名、API key 添加成员，并行检测连通（页面仅做成员草稿与检测，不直连讨论；正式讨论在主对话用插件工具，确认门/预算/名单规则由核心统一执行）。页面 key 明文存本机浏览器，仅用于浏览器直连测试，不参与服务端工具调用（服务端只读环境变量）；页面成员/预算/开关不影响服务端，「复制同步文本」只是复制文本粘贴到主对话。**页面上每位成员的「启用」开关仅为本页本地标记**（影响本页检测、同步文本会带停用标注），页面无法直接读写服务端成员状态；**服务端启停请在主对话用 `ai_group_chat_members` 工具的 `enable`/`disable`**。报错逐成员提示：key 错、模型不存在、跨域限制分别说明，单成员失败不影响其他人。

仓库里另有独立静态页 `panel.html`（浏览器直连**检测**页）：**它不随插件包发布、DSH 不配信，在 DSH 里打开会 404**；想用就从仓库下载到本地双击打开，不要在 DSH 里找它的入口。本页只检测接口连通/模型存在，**直连讨论入口已移除**（无确认门/预算/名单规则）；正式讨论请用插件工具（主对话）或手机 PWA。

## 工具

- `ai_group_chat(topic, only?, show_thinking?, mode?, rounds?, budget_tokens?, monthly_budget_tokens?, context_max_prior?, context_max_chars_per_reply?, summary?, confirmed?)` — 依次让成员发言，返回各自回复与厂商 usage，并带本次实际发言名单 `members` 与成本预估 `estimate`。`only` 指定出场成员、**数组顺序即发言顺序**；不传 `only` = 全部启用成员；**传空数组直接报错、零调用，绝不变全员；名字写错（查不到）报错并列出查不到谁，不静默丢弃；指定已停用成员报错提示已停用**。`show_thinking` 附带思考过程（厂商接口返回时才有，不返回的如实标注）。模式 `mode`：`roundtable` 圆桌（默认，后发言者看得到前面发言接着聊）、`debate` 辩论（表态反驳，`rounds` 默认 1、上限 3）、`independent` 独立回答（每位成员只看到话题、互不可见）、`review` 交叉审查（第一轮独立回答，第二轮每位成员看其他成员的回答指出错误/补充，返回两轮结果并标注 `round`）；传未知模式报错并列出可用模式。喂给后发言者的历史有上限：只保留话题 + 最近 N 条完整发言（`context_max_prior`，默认 6），更早的省略并插入「[更早的 X 条发言已省略，可查原始记录]」，单条过长截断并标注，返回里 `contextTruncated` 标注是否发生截断。
- `ai_group_chat_stop(reason?)` — 停止正在进行的讨论：写停止标记（内存 + `~/.dsh/ai-group-chat-stop.json`，带讨论 id/时间戳防串话），讨论在下一位成员发言前命中后不再发起新调用，已发言内容正常返回并标注 `stopped=true` 与「已按要求停止」。新讨论开始时自动清除旧标记，不会误停下一次。
- `ai_group_chat_check(only?)` — API 检测：key 是否设置、接口连通性与延迟、模型名是否真实存在；DeepSeek/Kimi 额外查余额，其余厂商如实标注无余额接口。只检测不发言，不产生对话费用。`only` 规则与 `ai_group_chat` 相同：不传 = 全部启用成员（停用成员跳过），空数组/不存在/已停用都报错列名、零检测。
- `ai_group_chat_usage(action, id?, reconcile_action?, actual_tokens?, month?)` — 月度用量与待核对（请求状态未确认：已发出无响应、费用未知，有限月限时跨场次占用额度）：`monthly` 查本月已结算/上限/待核对额与明细；`list_unknown` 列全部月份待核对明细（每笔唯一 id）；`reconcile_unknown` 按 id 核销（`reconcile_action=charge` 按 `actual_tokens` 补记入账、可超月限如实记，`release` 确认未收费后释放；重复核销返回 `alreadyResolved` 不重复计）。核销前须先让用户核对厂商账单。
- `ai_group_chat_members(action, ...)` — 成员管理：`add` 添加任意模型（名字、接口地址、模型名、key 环境变量名、人设可选、`enabled` 可选默认 true）、`remove` 删除、`enable`/`disable` 启用/停用成员、`list` 列出并显示启用状态与 key 是否设置。停用成员发言与检测时都跳过；旧成员数据无 `enabled` 字段视为启用。

## 注意

- 话题内容会分别发给每位出场成员背后的厂商，敏感内容先提醒用户。
- 每位成员发言都真实计费；用量以厂商返回为准，本插件不估算冒充账单（厂商不返回 usage 时估算兜底并标注 `estimated`，仅为保证熔断能触发）。
- **月度预算熔断（预留制）**：跨次累计用量存 `~/.dsh/ai-group-chat-usage.json`（按 `YYYY-MM` 分桶，记录每成员与总 token）。配置 `monthlyBudgetTokens`（或单次参数 `monthly_budget_tokens`，只能收紧）设月度上限，0/未设 = 不限；发送前按「已结算 + 当前预留 + 待核对占用 + 本次预估 ≤ 月限」拦截，调用后按厂商实际 usage 结算。**字符估算预留无法保证厂商实际不超月限**（例：预留 812、厂商回报 950、月限 900，最终按 950 结算），不宣称绝对硬上限。请求状态未确认的待核对额有限额时跨场次占用，用 `ai_group_chat_usage` 逐笔核销。单次 `budget_tokens` 为软上限。用量文件损坏时保留原文件不重建、不回退空账，有限额暂停新调用并在返回中提示 `ledgerError`。首次检查用量时文件不存在会自动落初始文件；查不到文件 = 还没记过账、本月零用量，不代表熔断没生效。
- 串行发言防限流，单成员超时/失败不阻塞其他成员。
- key 只填环境变量名，绝不填原文；报错不回显响应体，避免带出敏感信息。

## 状态

v0.5.5：GPT v0.5.4 独立复审修复版（已发布，免费开源候选版、用户自带 key；0.5.2–0.5.5 攒版一次性发布）。修复集中在 PWA 月限路径（预留锁内读最新月限合并更严格者、设置失效暂停、保存校验防空值/负数清限额、跨页设置同步）与 key 存储文档口径；插件五工具不变。全部 mock 测试，DSH 宿主真机注册与真机验证未做，不宣称通过。

v0.5.4：GPT v0.5.3 独立复审修复版（随 v0.5.5 一并发布）。未知费用待核对跨场次占用+逐笔核销（新增第五工具 `ai_group_chat_usage`）、成员版本发送同步步复查、确认仅布尔 true、预览与执行同一计划、地址校验只认真实私网 IP/localhost、预算软硬边界文档实话。全部 mock 测试，DSH 宿主真机注册与真机验证未做，不宣称通过。

v0.5.3：GPT v0.5.2 独立复审修复版（随 v0.5.5 一并发布）。统一 messages 输入估算、月限字符串规范化、预留后授权复查、未知费用待核对、适配器契约统一、旧同步适配器兼容。全部 mock 测试，未真机验证。

v0.5.2：GPT v0.5.1 独立复审修复版（随 v0.5.5 一并发布）。共享账本原子额度预留/结算（多实例/多适配器不丢账、限额不足不发送）、账本损坏有限额暂停不回退空账、only 显式 null 拒绝、debate 任何规模先确认、停止先本地置位落盘失败如实报告、每次发送前核查成员原 ID/启用/地址/模型快照、空回复重试先结算查预算、review 材料为空跳过、partial usage 估计兜底。全部 mock 测试，未真机验证。

v0.5.1：GPT 审查修复版（已发布）。确认门下沉核心（>3 位成员未确认零调用）、月度预算单次传参只能收紧、usage 归一化+并发记账队列、429 退避喊停、讨论中途停用跳过、空回复判失败、review 最少 2 人、前文署名与辩论立场分配；工具参数文案去误导（monthly_budget_tokens/confirmed），新增 stances 参数。全部 mock 测试，未真机验证。

v0.5.0：抽独立核心 core/，插件改薄适配层；新增手机 PWA 外壳与独立 CLI 外壳；npm run bundle 打包。已发布。dev 实测 v0.4.0 基线（DSH 0.3.0-rc.2）：四工具注册、空名单/不存在/停用/月度上限拒绝、成员持久化跨重启、喊停不误停均通过，服务端日志零报错；实测发现的 bug 已在 v0.5.0 修复——全部成员失败返回 ok:false 并保留明细、设置页显著标注本地草稿不影响服务端、设置页注册失败 console.error 不再静默吞错、月度用量首次检查落初始文件、panel.html 移出插件包（DSH 不配信）。DSH Web 经 instabox 代理打开空白为已知环境现象（v0.3.0 同样空白，非插件引入），排查见 references/troubleshooting.md。

v0.4.0：only 空数组/不存在/已停用成员明确报错零调用、only 顺序即发言顺序、成员启停（enable/disable）、`ai_group_chat_stop` 停止工具、independent/review 新模式、月度预算熔断（~/.dsh/ai-group-chat-usage.json）、圆桌/辩论上下文上限截断、返回带发言名单与成本预估（本地 mock 测试通过，未真机实测；已发布）。

v0.3.0：适配 DeepSeek V4.1-Flash-1214、成员持久化（~/.dsh/ai-group-chat-members.json）、429 退避、预算估算兜底、预估确认、engines.dsh 声明（0.3.0 线未真机实测）。

v0.2.0：三工具 + 侧边栏「AI 群聊设置」页面填 API（讨论在主对话），快捷填入国内三家、同步到对话、余额显示、预算熔断设置已真机验证加载。人设用户自己写，不预设；纪要可开关；预算熔断按 token 上限自动停。

## 风险说明（装前必读）

- **版本**：在 DSH 0.2.2-rc.5 验证；旧版本工具格式可能不同，装前先升级 DSH。
- **key 存储**：页面 key 明文存浏览器 localStorage，只填额度受限的 key，别用主账号 key。服务端工具只读环境变量。
- **数据外发**：话题会分别发给每个成员背后的厂商，敏感内容慎入群聊。
- **费用**：辩论模式调用次数 = 成员数 × 轮数；预算熔断按厂商 usage 估算，口径不一可能低估，请设上限。
- **版本锁定**：生产使用请锁定具体 commit，不要跟 main 分支自动更新。
- **panel.html**：独立静态页，不随插件包发布、DSH 内打不开（404），从仓库下载双击打开；仅供 API 检测，直连讨论入口已移除；浏览器直连检测可能跨域失败，不要关浏览器安全策略绕过；正式讨论用插件工具（服务端代发）或 PWA。
- **多平台兼容（如实）**：本包不含 APK/EXE 产物，也没有 dev 真机记录（历史 dev 实测记录不在本包内）；DSH 宿主、手机真机与各厂商 CORS 待实测，不宣称全平台通过。
