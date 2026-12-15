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

真实模式下成员/用量/停止标记存 `~/.ai-group-chat/`（成员文件只存环境变量名）。
