# @a-tether/dsh

DeepSeek Harness（`dsh`）插件：通过端口转发，使用另一台电脑（C）上 [`@a-tether/server`](https://www.npmjs.com/package/@a-tether/server) 提供的 Claude Code 和 Codex 模型。支持 DeepSeek Harness 0.2 系列（0.2.2-rc.5 起），需要 Node.js 24.22.3 或更高、PATH 里有 pnpm。

```sh
dsh plugin --profile web add @a-tether/dsh   # 装进 web profile，装完重启 dsh web
```

- 在 DSH 的「设置 → 模型 → A-tether」卡片里填写 C 端给出的令牌和 C 的地址（默认 `http://127.0.0.1:7310`），或在对话里运行 `/a-tether-login <令牌> [地址]`。令牌保存在 `~/.a-tether/settings.json`，与 `npx -y @a-tether/pi login` 写的是同一份；A 和 C 是同一台电脑时不用填。
- 在模型选择器的「A-tether」下选择模型。侧栏左下角显示到 C 的链路状态，`/a-tether-status` 做一次链路体检。C 上的额度用完时，那些模型旁显示「额度已用完」和恢复时间。
- 完整说明见 [README](https://github.com/SandyKidYao/a-tether#readme)。
