# dsh-ai-group-chat

DeepSeek Harness（DSH）插件：让多个大模型在同一话题里轮流发言、互相反驳，主持人调度、检测 API、统计用量。可以添加任意 OpenAI 兼容接口的模型。

> 由 Happy 与他的 AI 助手奶蛙共同整理，经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。MIT License。
> 已在 DSH 0.2.2-rc.5（Node v24）真机验证：可安装、可加载、三个工具全部注册成功。

## 安装

需要 Node.js 24.9+。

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
        maxTokensPerMember: 800
        timeoutMs: 120000
        showThinking: false
```

成员接口需为 OpenAI 兼容的 `/chat/completions`。

## 页面

装好插件后，DSH 侧边栏出现「AI 群聊设置」入口，点开是现成页面：填名字、接口地址、模型名、API key 添加成员，并行检测连通，输入话题开始讨论（辩论模式、思考过程开关都在页面上）。页面 key 明文存本机浏览器，仅用于浏览器直连测试，不参与服务端工具调用（服务端只读环境变量）；页面成员/预算/开关不影响服务端，「复制同步文本」只是复制文本粘贴到主对话。报错逐成员提示：key 错、模型不存在、跨域限制分别说明，单成员失败不影响其他人。

不想装插件也可以直接打开本目录的 `panel.html`，同一个页面，下载双击即可。

## 工具

- `ai_group_chat(topic, only?, show_thinking?, mode?, rounds?, budget_tokens?, summary?)` — 依次让成员发言，返回各自回复与厂商 usage。`only` 指定出场成员；`show_thinking` 附带思考过程（厂商接口返回时才有，不返回的如实标注）；`mode=debate` 时后发言者看得到前面发言并表态反驳，`rounds` 轮数默认 1、上限 3。
- `ai_group_chat_check(only?)` — API 检测：key 是否设置、接口连通性与延迟、模型名是否真实存在；DeepSeek/Kimi 额外查余额，其余厂商如实标注无余额接口。只检测不发言，不产生对话费用。
- `ai_group_chat_members(action, ...)` — 成员管理：`add` 添加任意模型（名字、接口地址、模型名、key 环境变量名、人设可选）、`remove` 删除、`list` 列出并显示 key 是否设置。

## 注意

- 话题内容会分别发给每位出场成员背后的厂商，敏感内容先提醒用户。
- 每位成员发言都真实计费；用量以厂商返回为准，本插件不估算冒充账单。
- 串行发言防限流，单成员超时/失败不阻塞其他成员。
- key 只填环境变量名，绝不填原文；报错不回显响应体，避免带出敏感信息。

## 状态

v0.3.0：适配 DeepSeek V4.1-Flash-1214、成员持久化（~/.dsh/ai-group-chat-members.json）、429 退避、预算估算兜底、预估确认、engines.dsh 声明（0.3.0 线未真机实测）。

v0.2.0：三工具 + 侧边栏「AI 群聊设置」页面填 API（讨论在主对话），快捷填入国内三家、同步到对话、余额显示、预算熔断设置已真机验证加载。人设用户自己写，不预设；纪要可开关；预算熔断按 token 上限自动停。

## 风险说明（装前必读）

- **版本**：在 DSH 0.2.2-rc.5 验证；旧版本工具格式可能不同，装前先升级 DSH。
- **key 存储**：页面 key 明文存浏览器 localStorage，只填额度受限的 key，别用主账号 key。服务端工具只读环境变量。
- **数据外发**：话题会分别发给每个成员背后的厂商，敏感内容慎入群聊。
- **费用**：辩论模式调用次数 = 成员数 × 轮数；预算熔断按厂商 usage 估算，口径不一可能低估，请设上限。
- **版本锁定**：生产使用请锁定具体 commit，不要跟 main 分支自动更新。
- **panel.html**：浏览器直连厂商可能跨域失败，不要关浏览器安全策略绕过；正式用插件版（服务端代发）。
