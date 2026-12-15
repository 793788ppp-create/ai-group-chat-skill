# AI群聊独立核心（core）

平台无关的群聊引擎：调度、成本预估与预算（单次 + 月度熔断）、上下文上限、
停止标记、成员管理、厂商调用（OpenAI 兼容）。**零宿主依赖**——不依赖 DSH、
不读环境变量、不假设文件系统。DSH 插件、独立 CLI、手机 PWA 都是套在它
上面的外壳，业务逻辑只有这一份。

## 用法

```js
import { createGroupChat, createMemoryStorage } from './src/index.js'

const chat = createGroupChat({
  members: [{ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' }],
  storage: createMemoryStorage(),          // 或文件/localStorage 适配器
  getApiKey: (m) => process.env[m.apiKeyEnv], // key 由外壳注入，核心不经手存储
  // fetchImpl: fetch,                     // 可注入 mock（测试/手机端）
  monthlyBudgetTokens: 0,                  // 配置上限，0 = 不限；单次传参只能收紧不能放宽
})

const result = await chat.discuss({ topic: '话题', mode: 'review' })
```

## 公开 API

| 方法 | 作用 |
|---|---|
| `discuss({topic, only, mode, rounds, summary, budgetTokens, monthlyBudgetTokens, contextMaxPrior, contextMaxCharsPerReply, confirmed, stances, showThinking, onResult})` | 发起讨论。`only` 不传 = 全部启用成员；空数组/不存在/已停用报错零调用；顺序即发言顺序。模式 roundtable/independent/debate/review（review 最少 2 人）。**确认门**：>3 位成员/>9 次/>20000 token 未带 `confirmed` 零调用拒绝。debate 立场：`stances` 传参优先，否则自动正反交替 |
| `check({only})` | 检测接口连通/模型存在/余额（只检测不发言） |
| `manageMembers({action, name, baseUrl, model, apiKeyEnv, persona, enabled, confirmKeyBinding})` | add/remove/list/enable/disable/update。成员带唯一 `id`；update 改 baseUrl 须 `confirmKeyBinding=true` 重新确认 key 绑定，否则拒绝 |
| `stop({reason})` | 喊停：后续成员零新调用 |
| `listMembers()` | 成员列表（含 enabled/keySet，不含 key） |
| `monthlyUsage()` | 本月用量与上限 |
| `previewEstimate({topic, only, mode, rounds})` | 发送前预估（不调用） |

纯函数导出：`MODES`、`resolveOnly`、`validateBaseUrl`、`normalizeBaseUrl`、`ensureMemberIds`、`buildPriorContext`、
`toMarkdown`、`estimateTokens`、`estimateDiscussion`、`monthKey`、
`callMember`、`checkMember`、`createMemoryStorage`、`CORE_VERSION`。

## 存储适配器接口

核心只依赖这组方法（可同步可 Promise，引擎统一 await）：

```
loadMembers() -> 成员数组 | null
saveMembers(members) -> boolean
loadUsage() -> { data, warning? }
saveUsage(data) -> { ok, warning? }
loadStop() -> 停止标记 | null
saveStop(mark) -> boolean
clearStop()
```

已有实现：内存版（`src/storage-memory.js`，默认）、文件系统版
（`src/storage-file.js`，Node 专用，不从 index 导出以免浏览器拉入 node:fs）、
localStorage 版（`shells/pwa/storage-local.js`）。以后换 IndexedDB 只需再写
一个同接口适配器，核心不改。

## 测试

```bash
npm test   # 仓库根目录：core + plugin + pwa 静态自查 + 文档自查
```
