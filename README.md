# AI 群聊 Skill

> 由 Happy 与他的 AI 助手奶蛙共同整理——经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。

一个让 AI 助手搭建并主持「真实 API 接入的多模型群聊空间」的 skill：GPT、Gemini、DeepSeek、Grok、千问、Kimi、豆包、Claude 等模型在同一话题里轮流发言、互相反驳，主持人调度顺序、总结分歧、统计 token 与费用。

## 安装

把 `SKILL.md` 放进你的 skills 目录即可（纯文本，无脚本、无依赖）。

### DeepSeek Harness（DSH）

本仓库目前是纯 skill（`SKILL.md`），在 DSH 里可通过 Skill 管理/导入功能从本仓库导入使用。DSH 没有官方插件市场，插件分发渠道为 npm / git / tarball，并靠 GitHub 的 `dsh-plugin` topic 被发现；第三方商城（如 DSH Store）通过提交公开 GitHub 仓库地址收录。

若要做成可上架的 DSH 原生插件，还需要补：`package.json`（含 `dsh.bundle.patch` 等插件字段）、插件入口代码（Host Plugin + Client Bundle）、构建产物与安装验证。当前版本先以 skill 形态发布，插件化在路线图上。

## 用法示例

- 「帮我建一个 AI 群聊空间」
- 「让几个模型讨论一下这个方案」
- 「群聊里加一个成员」「把某成员停用」

## 说明

- 成员的 API key 由使用者自己提供并保存在服务端，skill 本身不含任何 key。
- 先建空间、后填 key；先跑通 2-3 个成员，再逐步扩容。
- 内置成本控制：token/费用统计、省钱模式、预算熔断。
