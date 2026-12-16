# 独立外壳（验证用）

证明 `core/` 引擎不依赖 DSH：一个极简 CLI 直接套 core 跑讨论。
这只是验证外壳；正式手机软件外壳见 [../pwa/](../pwa/)，DSH 插件外壳见 [../../plugin/](../../plugin/)。

## 跑法

```bash
# 离线 mock（零网络、零费用，验证流程）
node shells/standalone/cli.mjs --mock "话题"
node shells/standalone/cli.mjs --mock --mode review "话题"
node shells/standalone/cli.mjs --mock --check

# 真实调用（key 只从环境变量读，不写进任何文件）
DEEPSEEK_API_KEY=你的key node shells/standalone/cli.mjs "话题"
```

真实模式下成员/用量/停止标记存 `~/.ai-group-chat/`（成员文件只存环境变量名；
数据目录可用环境变量 `AI_GROUP_CHAT_DATA_DIR` 改）。

待核对（请求状态未确认）核销入口（只读写本机账本、零厂商调用；先核对厂商账单再选 charge/release）：

```bash
node shells/standalone/cli.mjs --list-unknown
node shells/standalone/cli.mjs --reconcile-unknown <id> --reconcile-action charge --actual-tokens 950
node shells/standalone/cli.mjs --reconcile-unknown <id> --reconcile-action release
```

charge 按实际 token 补记入账（可超月限如实记），release 释放占用；
重复核销同一 id 返回 `alreadyResolved`、不重复计。`--mock` 用内存账本，待核对恒为空。

参数纪律：

- `--only 甲,乙` 指定出场名单（顺序即发言顺序），`--check` 也传递指定名单（只检测指定者）。
- `--only`/`--mode`/`--rounds` 缺值（后面无参数或紧跟另一个选项）直接报错非零退出、零调用，绝不把缺值当未指定而全员出场。
- debate 模式任何规模先确认：加 `--yes` 表示已看预估并确认，或在交互终端当场确认；`--mock` 零费用演示同样走确认，非交互环境无 `--yes` 明示后零调用退出。
