# AI 群聊 Skill

> 由 Happy 与他的 AI 助手奶蛙共同整理——经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。

一个让 AI 助手搭建并主持「真实 API 接入的多模型群聊空间」的 skill：GPT、Gemini、DeepSeek、Grok、千问、Kimi、豆包、Claude 等模型在同一话题里轮流发言、互相反驳，主持人调度顺序、总结分歧、统计 token 与费用。也可以添加任意 OpenAI 兼容接口的模型。

本仓库包含两部分：

- **SKILL.md**：给 AI 助手看的工作手册（隐私告知、搭建流程、调度算法、成本口径、API 检测、失败分级、分期路线）。
- **plugin/**：DeepSeek Harness（DSH）原生插件 `dsh-ai-group-chat`，已在 DSH 0.2.2-rc.5 真机验证可安装、可加载。装好后 DSH 侧边栏有「AI 群聊」入口，点开页面填 API 就能用，不用打字指挥；另有独立页面 `plugin/panel.html`，下载双击打开即可。页面为 DSH 风格、无头像图，报错逐成员提示不崩页。

## 插件工具

| 工具 | 作用 |
|---|---|
| `ai_group_chat` | 多成员轮流发言；辩论模式、思考过程开关、指定出场成员、预算熔断（token 上限自动停）、Markdown 纪要（可开关） |
| `ai_group_chat_check` | API 检测：key 是否设置、接口连通性与延迟、模型名是否真实存在、DeepSeek/Kimi 余额查询 |
| `ai_group_chat_members` | 成员管理：添加任意模型、删除成员、列出成员（key 只填环境变量名）；人设可套预设或自定义填写 |
| `ai_group_chat_presets` | 人设预设：理性派 / 毒舌派 / 和事佬 / 实干派 / 学者派 |

## 安装

### 作为 skill

把 `SKILL.md` 放进你的 skills 目录即可（纯文本，无脚本、无依赖），然后对你的 AI 助手说「帮我建一个 AI 群聊空间」。

### 作为 DSH 插件

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

需要 Node.js 24.9+。成员与 API key 由使用者自己配置（见 `plugin/README.md`），本仓库不含任何 key。

DSH 目前处于开发者预览阶段，没有官方插件市场；分发渠道为 npm / git / tarball，靠 GitHub 的 `dsh-plugin` topic 被发现，第三方商城（如 DSH Store）通过提交公开仓库地址收录。本插件等成熟后再上架。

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

v0.1.0：skill 手册 v2 + 插件四工具 + 侧边栏页面，已真机验证加载。差异化：工作手册、API 检测与余额、思考过程、人设预设、预算熔断、纪要导出，轻量无依赖。
