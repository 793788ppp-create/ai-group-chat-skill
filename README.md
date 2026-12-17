# AI 群聊（AI Group Chat）

**多模型群聊工具：让 DeepSeek、千问、Kimi、GPT、Gemini、Claude 等多个大语言模型在同一话题下轮流发言、交叉审查与正反辩论，由主持人统一调度并生成结构化总结。**

免费开源（MIT），用户自带 API key，内置预算熔断保护。由 Happy 与 AI 助手「奶蛙」共同开发，源于两人真实搭建、运营一个八成员 AI 群聊空间的实践经验。

[中文](#中文说明) · [English](#english-introduction) · [English full document](README.en.md)

---

## English Introduction

**AI Group Chat** is an open-source multi-model discussion tool. It brings several large language models — DeepSeek, Qwen, Kimi, GPT, Gemini, Claude, and any OpenAI-compatible endpoint — into a single moderated conversation where they take turns speaking, review each other's answers, or debate opposing positions. A moderator coordinates turn order, tracks token usage and cost, and produces a structured summary of conclusions, consensus, and disagreements.

Key properties:

- **Free and open source** (MIT). Bring your own API keys; there is no hosted service and no subscription.
- **Platform-agnostic core**: all scheduling, budgeting, and member-management logic lives in an independent `core/` module. The mobile PWA, Windows/Android builds, CLI, and the DSH (DeepSeek Harness) plugin are thin shells on top of the same core.
- **Four discussion modes**: roundtable, independent answers, pro/con debate, and cross-review.
- **Budget protection**: monthly token caps with pre-flight reservation and circuit-breaker behavior, designed to protect the user's own API quota.
- **Privacy by design**: API keys stay on the user's device or in server environment variables; discussion topics are sent directly to each participating model provider, with no intermediary server operated by this project.

Current release: **v0.5.5**. 117 automated tests pass; an independent review passed 13 of 15 checks with zero reproduced code defects. Real-key tests covering all four modes, budget accounting, stop/disable behavior, and error handling have been completed at small scale, and the Windows portable build has been verified on a real machine with a live DeepSeek reply. Mobile PWA installation/offline behavior, Qwen/Kimi direct connection from phones, and in-host DSH invocation are still pending real-device verification and are not claimed as passed.

---

## 中文说明

### 功能特性

- **多模型同场讨论**：同一话题下多个模型依次发言，便于横向比较观点与可信度，减少单一模型的事实错误与逻辑盲区。
- **四种讨论模式**：圆桌（roundtable）、独立回答（independent）、正反辩论（debate）、交叉审查（review），见下表。
- **主持人调度与总结**：主持人负责出场名单、发言顺序、成本预估确认与讨论纪要；总结采用固定结构（核心结论 / 各成员观点 / 共识 / 分歧 / 证据与可信度 / 建议行动 / 实际用量），不虚构成员发言，不以多数赞同判定真伪。
- **成员管理**：预置 DeepSeek、千问、Kimi、豆包、GPT、Gemini、Grok、Claude 八个成员位，支持添加任意 OpenAI 兼容接口的模型；成员可启用/停用，人设由用户自定义，项目不预设人设与话题模板。
- **成本可见**：每场讨论显示 token 用量与费用估算（注明价目来源与日期）；辩论、超过 3 位成员、调用次数或预估用量超阈值时，先报名单与预估、经用户确认后才发起调用。
- **预算熔断**：可设置月度 token 上限，发送前按「已结算 + 预留 + 待核对占用 + 本次预估」拦截超限调用，保护用户自己的 API 额度。

### 讨论模式

| 模式 | 机制 | 适用场景 |
|---|---|---|
| 圆桌 roundtable | 成员参考前文依次发言 | 方案讨论、头脑风暴 |
| 独立回答 independent | 各成员互不干扰地独立作答 | 答案质量横向对比 |
| 正反辩论 debate | 分配正反立场多轮交锋（上限 3 轮） | 决策利弊分析 |
| 交叉审查 review | 首轮作答后互相审查挑错 | 逻辑漏洞检查、审稿 |

推荐的高质量默认组合为「独立回答 + 交叉审查 + 主持人总结」。专家会诊、匿名评审、共识决策等流程可由主持人按 `references/discussion-modes.md` 用定向调用组合实现。

日常讨论未指定成员时，默认全部「已启用且已配置 key」的成员出场；点名指定时按指定顺序发言，指定不存在或已停用的成员会报错并列名，不擅自替换。

### 架构：独立核心 + 多外壳

业务逻辑全部位于平台无关的独立核心 `core/`（调度、讨论模式、成本与预算、上下文管理、停止、成员管理），存储、网络请求与 key 读取由外壳注入。各外壳共享同一核心，迁移宿主平台无需重写逻辑：

```
core/                 独立核心引擎（平台无关，零第三方依赖）
shells/pwa/           手机 PWA 外壳（可添加到主屏幕全屏运行）
shells/standalone/    独立 CLI 外壳（无宿主软件直接运行讨论）
plugin/               DSH（DeepSeek Harness）插件外壳（薄适配层）
SKILL.md              给 AI 助手的操作手册（核心规则与意图触发表）
references/           分册文档：主持规范、讨论模式、调度、成本与预算、
                      上下文与记忆、隐私与密钥、异常处理、自建部署、厂商适配
evals/                行为评测集（场景清单与预期行为）
```

术语说明：PWA（Progressive Web App）指可安装到手机桌面、近似原生 App 体验的网页应用；CLI 为命令行界面；DSH 为 DeepSeek Harness 宿主环境。

### 快速开始

四种使用方式任选其一：

**1. 手机 / 电脑 PWA（推荐普通用户）**

`dist/pwa/` 为打包后的网页版，部署到任意静态托管或本地服务器后，用浏览器打开、填入 API key 即可使用；支持「添加到主屏幕」全屏运行。key 仅保存在本机浏览器存储中，调用时由浏览器直连厂商接口。

**2. Windows 便携版 / Android 测试包**

见仓库 Releases：Windows 版解压后运行 exe（未做数字签名，SmartScreen 可能拦截，选择「更多信息 → 仍要运行」）；Android 包为测试签名，安装需允许未知来源。1.0 正式版之前均属测试构建。

**3. 作为 AI 助手技能（Skill）**

将 `SKILL.md` 与 `references/`、`evals/` 放入助手的技能目录（纯文本，无依赖），对助手说「帮我建一个 AI 群聊空间」，助手将按手册完成搭建与主持。

**4. 作为 DSH 插件**

在仓库根目录执行 `npm run bundle` 生成 `dist/dsh-ai-group-chat/`（含 core 副本）后作为插件目录安装；需要 Node.js 24.9+。安装后 DSH 侧边栏提供「AI 群聊设置」入口，正式讨论在主对话中通过服务端工具发起，key 从环境变量读取。插件提供五个工具：发起讨论（`ai_group_chat`）、API 并行检测（`ai_group_chat_check`）、成员管理（`ai_group_chat_members`）、喊停（`ai_group_chat_stop`）、月度用量与待核对核销（`ai_group_chat_usage`）。

### 安全与费用说明

- **key 归用户所有**：本项目不提供、不托管任何 API key。PWA 与检测页中 key 明文保存在浏览器 localStorage，建议使用额度受限的 key；服务端工具仅从环境变量读取 key，绝不写入仓库或日志。
- **数据流向**：讨论话题会分别发送至每位出场成员对应的模型厂商。本项目不运营中转服务器；未公开论文、商业机密等敏感内容发送前请自行评估。
- **预算边界**：月度上限采用发送前预留拦截 + 事后按厂商回报用量结算。预估基于字符数估算，厂商实际用量可能高于预估（例如预留 812、厂商回报 950、月限 900 时按 950 结算），因此预算熔断是防失控机制，不承诺绝对硬上限。月限设为 0 表示不限制。
- **导出安全**：配置导出默认不含 key；唯一例外是 PWA 中用户显式勾选并二次确认的明文备份，风险自担。
- **辩论成本**：调用次数 = 成员数 × 轮数，且每轮需重发历史上下文，输入量超线性增长（8 成员 × 3 轮约 24 万 token 量级）。开聊前请确认成本预估。

### 截图

截图待补充，计划包含三张：群聊主界面、成员设置页、讨论纪要页。补充后将存放于 `docs/screenshots/` 并在此处展示。在此之前可下载 Releases 中的 Windows / Android 测试包查看实际界面。

### 测试与验证状态（v0.5.5）

**已验证：**

- 117/117 自动化测试通过（mock 接口与静态检查，零真实请求）；
- GPT 独立复审 13/15 通过，已复现代码缺陷为 0；
- 四种讨论模式、预算记账、喊停/停用中途生效、空回复与坏模型等异常处理，已用真实 key 小额度实测，账本与逐场用量一致；
- Windows 便携版已在真机运行并收到 DeepSeek 真实回复，界面与记账正常；
- CLI 已用真实 key 完成检测与调用。

**待验证（如实标注，不宣称通过）：**

- 手机 PWA 真机安装、离线冷启动、版本升级与各厂商 CORS 直连（千问 / Kimi 手机直连未测）；
- DSH 主对话内真实调用与设置页/服务端同步；
- iPhone Safari 与其他 Android 机型兼容性。

### 版本记录

- **v0.5.5**：独立复审修复版；预算设置同步与防呆校验强化，117 项测试全过。0.5.2–0.5.5 小版本累积至本版一次性发布。
- **v0.5.0**：抽取独立核心 `core/`，新增手机 PWA 与独立 CLI 外壳，DSH 插件改为薄适配层。
- **v0.4.0**：新增独立回答、交叉审查、喊停工具、成员启停与月度预算熔断；文档重构为 SKILL.md + references 分册 + evals 评测集。
- **v0.3.0**：适配 DeepSeek 新模型（API 名不变），成员持久化，429 退避重试。
- **v0.2.0 / v0.1.0**：技能手册与插件三工具的初始版本。

### 许可证

MIT License。欢迎使用、修改与分发，保留版权声明即可。问题与建议欢迎提交 Issue。
