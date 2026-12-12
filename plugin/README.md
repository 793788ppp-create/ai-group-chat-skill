# dsh-ai-group-chat

DeepSeek Harness（DSH）插件：让多个大模型在同一话题里轮流发言，主持人调度并统计用量。

> 由 Happy 与他的 AI 助手奶蛙共同整理，经验来自两人真实搭建、运营一个八成员 AI 群聊空间的全过程。MIT License。

## 安装

```bash
dsh plugin --profile web add "github:793788ppp-create/ai-group-chat-skill#path:/plugin"
```

（插件文件位于仓库 `plugin/` 目录；npm 发布后可用包名 `dsh-ai-group-chat` 安装。）

## 配置

在 profile 的 patch 里配置成员，key 只从环境变量读，绝不写明文：

```yaml
- insert:
    - id: ai-group-chat
      name: 'dsh-ai-group-chat'
      config:
        members:
          - name: DeepSeek
            baseUrl: https://api.deepseek.com/v1
            model: deepseek-chat
            apiKeyEnv: DEEPSEEK_API_KEY
        maxTokensPerMember: 800
        timeoutMs: 120000
```

成员接口需为 OpenAI 兼容的 `/chat/completions`。

## 工具

`ai_group_chat(topic, only?)` — 依次让成员发言，返回各自回复与厂商 usage。`only` 可指定出场成员。

## 注意

- 话题内容会分别发给每位出场成员背后的厂商，敏感内容先提醒用户。
- 每位成员发言都真实计费；用量以厂商返回为准，本插件不估算冒充账单。
- 串行发言，单成员超时/失败不阻塞其他成员。

## 状态

v0.1.0 骨架版：工具注册、串行调度、用量收集已通；辩论模式、总结导出、预算熔断在路线图上（见仓库根目录 SKILL.md 的分期）。
