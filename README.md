# AI 群聊 Skill

> 由 Happy 与他的 AI 助手奶蛙共同整理——经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。

一个让 AI 助手搭建并主持「真实 API 接入的多模型群聊空间」的 skill：GPT、Gemini、DeepSeek、Grok、千问、Kimi、豆包、Claude 等模型在同一话题里轮流发言、互相反驳，主持人调度顺序、总结分歧、统计 token 与费用。也可以添加任意 OpenAI 兼容接口的模型。

本仓库包含两部分：

- **SKILL.md**：给 AI 助手看的工作手册（隐私告知、搭建流程、调度算法、成本口径、API 检测、失败分级、分期路线）。
- **plugin/**：DeepSeek Harness（DSH）原生插件 `dsh-ai-group-chat`，已在 DSH 0.2.2-rc.5 真机验证可安装、可加载。装好后 DSH 侧边栏有「AI 群聊设置」入口，点开页面可填成员做浏览器直连测试；正式群聊在主对话用服务端工具（key 走环境变量），页面成员/预算/开关不影响服务端，「复制同步文本」只是复制一段文本粘贴到主对话；另有独立页面 `plugin/panel.html`，下载双击打开即可。页面为 DSH 风格、无头像图，报错逐成员提示不崩页。

## 插件工具

| 工具 | 作用 |
|---|---|
| `ai_group_chat` | 多成员轮流发言；辩论模式、思考过程开关、指定出场成员、预算熔断（token 上限自动停）、Markdown 纪要（可开关） |
| `ai_group_chat_check` | API 并行检测：同时查所有成员的 key、连通延迟、模型名是否真实存在、DeepSeek/Kimi 余额 |
| `ai_group_chat_members` | 成员管理：添加任意模型、删除成员、列出成员（key 只填环境变量名）；人设用户自己写，不预设 |

## 安装

### 作为 skill

把 `SKILL.md` 放进你的 skills 目录即可（纯文本，无脚本、无依赖），然后对你的 AI 助手说「帮我建一个 AI 群聊空间」。

### 作为 DSH 插件

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
# 桌面端把 web 换成 desktop；生产使用锁定具体 commit，不要跟 main 漂移：
# dsh plugin --profile desktop add "github:793788ppp-create/ai-group-chat-skill@<commit>#path:/plugin"
```

需要 Node.js 24.9+。成员与 API key 由使用者自己配置（见 `plugin/README.md`），本仓库不含任何 key。

DSH 仍在快速迭代；已有第三方插件商店（如 dshmarket / DSH 插件商店）可发现插件，分发渠道还有 npm / git / tarball 与 GitHub `dsh-plugin` topic。本插件尚未上架商店。

## 用法示例

- 「帮我建一个 AI 群聊空间」
- 「让几个模型讨论一下这个方案」
- 「检测一下各成员的 API 通不通」
- 「把这个模型加进群聊」

## 说明

- 成员的 API key 由使用者自己提供，只从环境变量读取，绝不写进仓库、日志或导出文件。
- 先建空间、后填 key；先跑通 2-3 个成员，再逐步扩容。
- 话题内容会分别发给每位出场成员背后的厂商，敏感内容先提醒用户。
- 成本控制：用量以厂商返回为准，费用估算必须带价目来源与日期，不做假保险。

## 状态

v0.3.0：适配 DeepSeek V4.1-Flash-1214（deepseek-flash 名不变）、engines.dsh/manifestVersion 声明、成员持久化、429 退避、预算估算兜底、发送前预估确认。已在 DSH 0.2.2-rc.5 真机验证加载；0.3.0 线已声明兼容范围但尚未真机实测。

v0.2.0：skill 手册 v2 + 插件三工具 + 侧边栏「AI 群聊设置」页面填 API（讨论在主对话），快捷填入国内三家、同步到对话、余额显示、预算熔断设置，已真机验证加载。差异化：工作手册、API 检测与余额、思考过程、流式发言、语音输入、群聊开关（仅页面标记，不影响服务端）、预算熔断、纪要导出，轻量无依赖。人设与话题模板不预设，用户自己定。

## 风险说明（装前必读）

- **版本**：在 DSH 0.2.2-rc.5 验证；旧版本工具格式可能不同，装前先升级 DSH。
- **key 存储**：页面 key 明文存浏览器 localStorage，只填额度受限的 key，别用主账号 key。服务端工具只读环境变量。
- **数据外发**：话题会分别发给每个成员背后的厂商，敏感内容慎入群聊。
- **费用**：辩论模式调用次数 = 成员数 × 轮数；预算熔断按厂商 usage 估算，口径不一可能低估，请设上限。
- **版本锁定**：生产使用请锁定具体 commit，不要跟 main 分支自动更新。
- **panel.html**：浏览器直连厂商可能跨域失败，不要关浏览器安全策略绕过；正式用插件版（服务端代发）。
