# 开发说明

面向参与开发 A-tether 本身的人。使用方法见 [README](../../README.md)。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/frontends/pi/` | Pi 插件（`extension.ts`）和 `a-tether-pi` 启动器（`cli.ts`，含 `login` 子命令）。其他前端可放在同级目录。 |
| `src/client/` | A 端共用的部分：HTTP 请求与服务认证，自己管理保持打开的连接（`http.ts`）；链接状态与 ping 循环，也是 Pi 状态栏的文案来源（`link.ts`）；`/a-tether-status` 的链路体检（`doctor.ts`）。 |
| `src/server/` | C 端的 HTTP 路由、认证、取消及请求生命周期（`http.ts`）；回合的帧缓冲、续传与保留（`turns.ts`）；增量上下文所依赖的历史（`contexts.ts`）；监控数据（`monitor.ts`：A 端、事件记录、计数，非终端模式下按原格式打印日志）；监控界面（`tui.ts`：纯函数 `render`/`press` 加终端驱动，`text.ts` 处理中文宽度）。C 端入口 `src/server.ts` 负责令牌的生成、`token` 子命令，以及在 stdout、stdin 都是终端且没有 `--plain` 时启用界面。 |
| `src/backends/` | 后端接口（`backend.ts`）；把多个后端组合成一个交给 HTTP 层（`combined.ts`）；各后端共用的进程池与空闲时限（`pool.ts`）、历史整理与消息标识（`history.ts`）、进程组的启动与结束（`spawn.ts`）。 |
| `src/backends/claude-code/` | Claude Code 的模型发现、进程调用、流式转换，以及常驻会话（`live.ts`，设计见 [live-session.md](live-session.md)）。 |
| `src/backends/codex/` | Codex 的隔离与 JSON-RPC 进程、登录检查与模型发现（`process.ts`）、常驻会话（`live.ts`）、回合翻译（`turn.ts`）、历史转原生条目（`transcript.ts`）。设计与实测依据见 [codex-backend.md](codex-backend.md)。 |
| `src/shared/` | 两端共用的 v0.1 协议、事件编码、错误码，以及配置文件 `~/.a-tether/settings.json` 的读写（`settings.ts`）。 |
| `packages/` | 两个 npm 包的清单和说明：`server` 发布为 `@a-tether/server`（C 端，命令 `a-tether-server`），`pi` 发布为 `@a-tether/pi`（A 端，命令 `a-tether-pi`）。`dist/` 由构建生成。 |
| `scripts/build.mjs` | 用 `tsconfig.build.json` 把 `src` 编译成 JS，并组装两个包。 |

新后端实现 [Backend 接口](../../src/backends/backend.ts)，加进 [C 端入口](../../src/server.ts) 里 `combine([...])` 的列表；排在前面的后端，它的推荐模型就是 C 的推荐模型。模型要带上后端名（`backend`），进程要在 `pool.ts` 登记，才能和其他后端共用 `server.maxSessions`。`processes`、`watch`、`kill` 和 `stream` 的 `lease` 回调可选，实现了监控界面才能显示进程。新前端可复用 HTTP 客户端并映射 v0.1 的消息和事件。当前协议沿用 Pi 的消息结构。协议细节见 [协议说明](../protocol-v0.1.md)。

**配置**　两端只读 `~/.a-tether/settings.json`，不读任何 A-tether 自己的环境变量（Codex 后端照 Codex 的规矩读 `CODEX_HOME`，用来找到用户的 Codex 登录）。配置在用到时读取（C 每次调用模型 CLI、A 每次请求），所以 `login` 后不必重启 Pi。新增配置项时在 `settings.ts` 里加字段和校验，并同步 README 的「配置文件」一节。

## 从源码运行

在源码目录运行 `npm ci`，然后：

- C 端：`npm run server`。和 `npx` 启动一样读写 `~/.a-tether/settings.json`。
- A 端：在项目目录运行 `node --experimental-transform-types "$TETHER_ROOT/src/frontends/pi/cli.ts"`，或 `pi -e "$TETHER_ROOT/src/frontends/pi/extension.ts" --model a-tether/default`。其中 `TETHER_ROOT` 是 A-tether 源码目录。

## 测试与复验

```sh
npm run check      # 类型检查
npm test           # 离线测试，使用测试用的假 Claude CLI 和假 Codex CLI，不需要任何账户
npm run test:live  # 真实验收，使用本机的 settings.json、端口转发和 C 的账户额度，默认用 C 推荐的模型
npm run test:live -- --model gpt-5.6-luna  # 指定 C 上的某个模型，例如验收 Codex
```

离线测试把 `HOME` 指向临时目录并在里面写 settings.json 来注入配置（见 `tests/helpers.ts`），不会碰你自己的 `~/.a-tether`。新测试请沿用这个写法。Codex 的测试另把 `CODEX_HOME` 指向临时目录里的假 `~/.codex`（放一个空的 auth.json），不会碰你自己的 Codex 登录。

Codex 后端用 `tests/fixtures/codex.mjs` 这个假的 app-server 测试：它按用户消息里的指令行事（`TOOLS a,b` 一次调用几个工具、`DRIP n`、`HANG`、`FAIL <codexErrorInfo>`、`CODE` 输出代码模式、`CREDITS` 报额外额度），并把收到的参数、环境变量、临时 `CODEX_HOME` 里的文件、注入的历史写进 `$TEST_LOG`。`tests/codex.test.ts` 测后端本身（隔离、模型发现、工具循环、重建、取消、错误与额度），`tests/combined.test.ts` 测两个后端挂在同一个 C 上（模型排序、分发、错误里的后端名、合计的进程上限、监控界面）。

真实验收前，本机要先 `login` 过并连通 C。脚本把本机的 settings.json 复制到临时 HOME，在独立的临时 A 项目中运行真实的 Pi：先检查 Pi 收到文本增量，再随机生成一行内容，让模型调用 read 读取、edit 加前缀、bash 执行 pwd 与 cat。脚本核对工具顺序、文件内容、实际工作目录和模型最终回复，完成后删除临时项目。

0.1.0 的开发验收在同一台 Mac 上用独立进程和目录模拟 A、C，使用 OpenSSH 客户端及服务端、真实 Pi 和真实 Claude 账户，三种工具调用及最终回复均通过。断开正在执行请求的 SSH 隧道后，Pi 显示连接中断，对应的 Claude 进程退出。离线测试另覆盖取消、临时文件清理、日志脱敏和配置文件的各种情况，监控界面（`tests/console.test.ts`：真实请求下记录的 A 端、进程与请求，从界面结束进程和取消请求，多种终端尺寸下每行不超宽，界面上不出现对话内容和令牌），以及 A 对一个按脚本行事的 C 的反应：模型长时间无输出时请求不中断、连接断开或静默后从断点续传、一直连不上时在时限内放弃并引用最后一次心跳、只上传新增的上下文、收到 `resync` 后改发全量、两端版本不一致或对方不是 A-tether 时的报错（`tests/heartbeat.test.ts`）。

弱网行为用 `tests/resilience.test.ts` 验证：进程内启动完整的 C，A 端用真实的 Pi 流函数，中间经过 `tests/chaos.ts` 的故障代理。代理能切断全部连接、拒绝新连接、扣住字节不转发（模拟丢包）、让连接在传过一定字节后停顿（模拟大包被丢弃）。测试用的假 Claude 认识 `DRIP n`，每 100 毫秒输出一段，便于在回复中途制造故障。新增弱网相关的行为时沿用这套写法。
