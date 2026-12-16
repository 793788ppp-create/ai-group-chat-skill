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
| `discuss({topic, only, mode, rounds, summary, budgetTokens, monthlyBudgetTokens, contextMaxPrior, contextMaxCharsPerReply, confirmed, stances, showThinking, onResult})` | 发起讨论。`only` 不传 = 全部启用成员；空数组/不存在/已停用报错零调用；顺序即发言顺序。模式 roundtable/independent/debate/review（review 最少 2 人）。**确认门**：debate 任何规模、>3 位成员/>9 次/>20000 token 未确认零调用拒绝；确认仅认布尔 `true`，字符串/数字/对象按未确认。debate 立场：`stances` 传参优先，否则自动正反交替 |
| `check({only})` | 检测接口连通/模型存在/余额（只检测不发言） |
| `manageMembers({action, name, baseUrl, model, apiKeyEnv, persona, enabled, confirmKeyBinding})` | add/remove/list/enable/disable/update。成员带唯一 `id`；update 改 baseUrl 须 `confirmKeyBinding=true` 重新确认 key 绑定，否则拒绝 |
| `stop({reason})` | 喊停：后续成员零新调用 |
| `listMembers()` | 成员列表（含 enabled/keySet，不含 key） |
| `monthlyUsage()` | 本月用量与上限，含待核对 `monthlyUnknownTokens`/`monthlyUnknownCalls`/`monthlyUnknownRecords`（请求状态未确认占用与明细）；账本异常时用量为 `null` 表示未知 |
| `listUnknown({month?})` | 待核对明细（默认全部月份，跨月遗留也列；每笔含唯一 `id`/占用估值/成员/时间） |
| `reconcileUnknown({id, action:'charge'\|'release', actualTokens?, month?})` | 逐笔核销待核对：charge 按实际 token 补记入账（缺省记录已知实际值/预留估值，可超月限如实记）、release 释放占用；重复核销返回 `alreadyResolved` 不重复计 |
| `previewEstimate({topic, only, mode, rounds, stances})` | 发送前预估（不调用）；与 `discuss` 共用同一计划（立场/轮数/人设/名单一致），预览数即确认门/预留用的数 |

纯函数导出：`MODES`、`resolveOnly`、`validateBaseUrl`、`normalizeBaseUrl`、`ensureMemberIds`、`buildPriorContext`、
`toMarkdown`、`estimateTokens`、`estimateDiscussion`、`monthKey`、
`callMember`、`checkMember`、`createMemoryStorage`、`CORE_VERSION`。

## 存储适配器接口

核心只依赖这组方法（可同步可 Promise，引擎统一 await，同步返回值
不会被调 `.catch`，旧同步适配器可直接用）：

```
loadMembers() -> 成员数组 | null
saveMembers(members) -> boolean
loadUsage() -> { data, warning?, error? }   // 损坏时 data=null、error 非空，不回退空账
saveUsage(data) -> { ok, warning?, error? }
reserveUsage({ month, amount, limit, memberName })
  -> { ok:true, reservationId, used, reserved, warning? }
   | { ok:false, reason:'insufficient'|'ledger_error', used, reserved, error }
settleUsage({ month, reservationId, actual, memberName, unknown?, unknownId?, unknownActualTokens?, unknownReason? })
  -> { ok, used, reserved, unknownTokens, unknownCalls, unknownRecord?, error? }
reconcileUnknown({ id, action:'charge'|'release', actualTokens?, month? })   // 可选，缺省引擎串行队列兜底
  -> { ok, status:'resolved'|'already_resolved', chargedTokens, used, unknownTokens, ... }
listUnknown(month?) -> { ok, records }                                        // 可选，缺省引擎读账本兜底
loadStop() -> 停止标记 | null
saveStop(mark) -> boolean
clearStop()
```

契约要点：

- 预留拒绝 `reason` 只用 `insufficient`（额度不足，带 `used`/`reserved`）
  或 `ledger_error`（账本损坏/写失败）；不要自创别名，额度不足会被
  误报成账本损坏（引擎对旧别名 `budget` 做防御性映射，但新适配器
  必须按契约返回）。
- 结算必须返回结算后的 `reserved`（未结算预留总量，归零报 0）；
  `unknown > 0` 表示请求状态未确认（已发送但费用未知），按预留估值记一笔
  带唯一 id 的待核对明细（`unknown_records` + 聚合
  `unknown_tokens`/`unknown_calls`），不进已结算总量；有限月限时
  预留占用口径含待核对额，跨场次一直占用直到逐笔核销/释放。
- 月限是发送前预留拦截 + 事后按实际结算：字符估算无法保证厂商实际
  不超（预留 812、实际 950、月限 900 按 950 入账），适配器/外壳
  不得宣称绝对硬上限。charge 核销入账同样可超月限，如实记。
- 跨实例一致性条件：`reserveUsage`/`settleUsage` 的读-改-写临界区
  必须在适配器内部串行完成（同步临界区、文件锁、Web Locks 等），
  不能把读-改-写拆到 `await` 两侧。没有 `reserveUsage`/`settleUsage`
  的旧适配器，引擎按 storage 对象串行队列兜底——只保证同一 storage
  对象；多个适配器共享同一底层存储时必须自己实现预留/结算，
  否则跨实例不保证不丢账。
- PWA localStorage 版用 Web Locks 做跨标签页互斥；浏览器不支持时
  退回同步临界区并在有限额预留时带 `warning`，跨页强一致不保证。

已有实现：内存版（`src/storage-memory.js`，默认）、文件系统版
（`src/storage-file.js`，Node 专用，不从 index 导出以免浏览器拉入 node:fs）、
localStorage 版（`shells/pwa/storage-local.js`）。以后换 IndexedDB 只需再写
一个同接口适配器，核心不改。

## 测试

```bash
npm test   # 仓库根目录：core + plugin + pwa 静态自查 + 文档自查
```

状态：v0.5.5 已发布（免费开源候选版，用户自带 key）；全部 mock/静态测试，真机/CORS/多平台证据不足，未真机验证。
