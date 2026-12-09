# 开发说明

面向参与开发 A-tether 本身的人。使用方法见 [README](../../README.md)。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `src/frontends/pi/` | Pi 插件（`extension.ts`：在 `runTurn` 上组装 Pi 的流）和 `a-tether-pi` 启动器（`cli.ts`，含 `login` 子命令）。 |
| `src/frontends/dsh/` | DeepSeek Harness 插件。`index.ts` 是插件入口：注册服务商「a-tether」、链路的启停与「再见」、`/a-tether-status` 和 `/a-tether-login` 命令、浏览器部分用的两个路由。`adapter.ts` 是 DSH 的 `LlmAdapter`，负责模型列表、状态标记、图片和出流。`translate.ts` 是纯函数：DSH 消息与 Pi 消息互译、replay 骨架、错误码对照。`client.ts` 是浏览器部分，包括侧栏状态灯和 Models 页的令牌表单；它写成不含 import 的脚本，构建时去掉 tsc 加的 `export {}`。 |
| `src/client/` | A 端共用的部分：一个回合的完整传输，包括增量上下文、续传、`resync`、大包检测、心跳超时与释放，错误带协议错误码（`turn.ts` 的 `runTurn`）；HTTP 请求与服务认证，自己管理保持打开的连接（`http.ts`）；链接状态与 ping 循环，也是 Pi 状态栏的文案来源（`link.ts`）；`/a-tether-status` 的链路体检（`doctor.ts`）。 |
| `src/server/` | C 端的 HTTP 路由、认证、取消及请求生命周期（`http.ts`）；回合的帧缓冲、续传与保留（`turns.ts`）；增量上下文所依赖的历史（`contexts.ts`）；监控数据（`monitor.ts`：A 端、事件记录、计数，非终端模式下按原格式打印日志）；监控界面（`tui.ts`：纯函数 `render`/`press` 加终端驱动，`text.ts` 处理中文宽度）。C 端入口 `src/server.ts` 负责令牌的生成、`token` 子命令，以及在 stdout、stdin 都是终端且没有 `--plain` 时启用界面。 |
| `src/backends/` | 后端接口（`backend.ts`）；把多个后端组合成一个交给 HTTP 层（`combined.ts`）；各后端共用的进程池与空闲时限（`pool.ts`）、历史整理与消息标识（`history.ts`）、进程组的启动与结束（`spawn.ts`）。 |
| `src/backends/claude-code/` | Claude Code 的模型发现、进程调用、流式转换，以及常驻会话（`live.ts`，设计见 [live-session.md](live-session.md)）。 |
| `src/backends/codex/` | Codex 的隔离与 JSON-RPC 进程、登录检查与模型发现（`process.ts`）、常驻会话（`live.ts`）、回合翻译（`turn.ts`）、历史转原生条目（`transcript.ts`）。设计与实测依据见 [codex-backend.md](codex-backend.md)。 |
| `src/shared/` | 两端共用的 v0.1 协议、事件编码、错误码，以及配置文件 `~/.a-tether/settings.json` 的读写（`settings.ts`）。 |
| `packages/` | 三个 npm 包的清单和说明：`server` 发布为 `@a-tether/server`（C 端，命令 `a-tether-server`），`pi` 发布为 `@a-tether/pi`（A 端，命令 `a-tether-pi`），`dsh` 发布为 `@a-tether/dsh`（DeepSeek Harness 插件，带 `cordis.patch.yml`）。`dist/` 由构建生成。 |
| `scripts/build.mjs` | 用 `tsconfig.build.json` 把 `src` 编译成 JS，并组装三个包。 |

新后端实现 [Backend 接口](../../src/backends/backend.ts)，加进 [C 端入口](../../src/server.ts) 里 `combine([...])` 的列表；排在前面的后端，它的推荐模型就是 C 的推荐模型。模型要带上后端名（`backend`），进程要在 `pool.ts` 登记，才能和其他后端共用 `server.maxSessions`。后端知道自己的额度用完时实现可选的 `limit`，用 `limits.ts` 的 `Limits` 记下全账户或某个模型的限额，`/v1/models` 回答时现取，不进 60 秒的目录缓存；Claude Code 从每次请求的 `rate_limit_event` 得知，Codex 从请求中的 `account/rateLimits/updated`、`usageLimitExceeded` 错误，以及列模型时后台的 `account/rateLimits/read`（最多每 5 分钟一次；请求报告用完而恢复时间未知时，半分钟后再查一次；查询期间请求报告的状态较新，查询结果不覆盖它）。Codex 的推送是稀疏的，没写的窗口表示不变，只认主额度桶（`limitId` 为 `codex` 或空）；一次模型调用成功就说明额度没用完。`processes`、`watch`、`kill` 和 `stream` 的 `lease` 回调可选，实现了监控界面才能显示进程。新前端用 `src/client/turn.ts` 的 `runTurn` 跑回合，只负责把自己的消息翻译成 Pi 的消息、把 C 的事件翻译成自己的流，参照 `src/frontends/dsh/translate.ts`。协议沿用 Pi 的消息结构。C 按消息 JSON 的摘要认出自己的回复，所以前端要能把 C 的回复原样还回去：DSH 插件把回复的骨架存在 DSH 的 replay 信封里。协议细节见 [协议说明](../protocol-v0.1.md)。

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
fnm exec --using=24 npm run test:live-dsh -- --shots /tmp/dsh-shots  # DeepSeek Harness 插件的真实验收，见下文
```

离线测试把 `HOME` 指向临时目录并在里面写 settings.json 来注入配置（见 `tests/helpers.ts`），不会碰你自己的 `~/.a-tether`。新测试请沿用这个写法。Codex 的测试另把 `CODEX_HOME` 指向临时目录里的假 `~/.codex`（放一个空的 auth.json），不会碰你自己的 Codex 登录。

Codex 后端用 `tests/fixtures/codex.mjs` 这个假的 app-server 测试：它按用户消息里的指令行事（`TOOLS a,b` 一次调用几个工具、`DRIP n`、`HANG`、`FAIL <codexErrorInfo>`、`CODE` 输出代码模式、`CREDITS` 报额外额度、`LIMITS <json>` 推送一份限额快照；设了 `TEST_CODEX_LIMITS` 时按它回答 `account/rateLimits/read`，否则像旧版 Codex 一样不认识这个方法），并把收到的参数、环境变量、临时 `CODEX_HOME` 里的文件、注入的历史写进 `$TEST_LOG`。`tests/codex.test.ts` 测后端本身（隔离、模型发现、工具循环、重建、取消、错误与额度），`tests/combined.test.ts` 测两个后端挂在同一个 C 上（模型排序、分发、错误里的后端名、合计的进程上限、监控界面）。

DeepSeek Harness 插件有三组离线测试。`tests/dsh-translate.test.ts` 测纯翻译：C 的回复经过 DSH 真实的 `BlockAssembler` 和 JSON 持久化后，能逐字节还原；信封对不上时降级；system 合成与中途 system；工具结果、图片、错误码；`GenerateOptions` 每个字段都有处置，DSH 新增字段时这条测试会失败。`tests/dsh.test.ts` 用一个最小的 DSH 宿主驱动插件，接进程内的完整 C，测模型列表与状态、工具循环只用一个进程且只传新增、标题与压缩请求、取消、错误码、登录命令与路由、退出时的「再见」。`tests/resilience.test.ts` 里有一条 DSH 的断线续传。开发依赖 `@deepseek-ai/dsh-llm` 和 `@deepseek-ai/schemastery` 只用于类型检查和测试，发布的包把它们列为 peer 依赖，运行时用 DSH 自己的那份。

`tests/live-dsh.mjs` 是 DSH 插件的真实验收，需要 Node 24 和 PATH 里的 pnpm。它把 `npm pack` 打出的插件包装进临时 HOME 里的 DSH（默认 0.2.2-rc.5，`--dsh` 可改），用 `dsh headless` 让 C 的第一个 Claude 模型和第一个 GPT 模型各做一次 read、edit、bash，再用 `--session-id` 续一轮，检查 C 复用了进程。带 `--shots <目录>` 时，它另外启动 `dsh web`，用 Chrome 检查侧栏状态灯和 Models 页卡片：先放一个错误的令牌，再通过卡片改对，并保存截图。

真实验收前，本机要先 `login` 过并连通 C。脚本把本机的 settings.json 复制到临时 HOME，在独立的临时 A 项目中运行真实的 Pi：先检查 Pi 收到文本增量，再随机生成一行内容，让模型调用 read 读取、edit 加前缀、bash 执行 pwd 与 cat。脚本核对工具顺序、文件内容、实际工作目录和模型最终回复，完成后删除临时项目。

0.1.0 的开发验收在同一台 Mac 上用独立进程和目录模拟 A、C，使用 OpenSSH 客户端及服务端、真实 Pi 和真实 Claude 账户，三种工具调用及最终回复均通过。断开正在执行请求的 SSH 隧道后，Pi 显示连接中断，对应的 Claude 进程退出。离线测试另覆盖取消、临时文件清理、日志脱敏和配置文件的各种情况，监控界面（`tests/console.test.ts`：真实请求下记录的 A 端、进程与请求，从界面结束进程和取消请求，多种终端尺寸下每行不超宽，界面上不出现对话内容和令牌），以及 A 对一个按脚本行事的 C 的反应：模型长时间无输出时请求不中断、连接断开或静默后从断点续传、一直连不上时在时限内放弃并引用最后一次心跳、只上传新增的上下文、收到 `resync` 后改发全量、两端版本不一致或对方不是 A-tether 时的报错（`tests/heartbeat.test.ts`）。

弱网行为用 `tests/resilience.test.ts` 验证：进程内启动完整的 C，A 端用真实的 Pi 流函数，中间经过 `tests/chaos.ts` 的故障代理。代理能切断全部连接、拒绝新连接、扣住字节不转发（模拟丢包）、让连接在传过一定字节后停顿（模拟大包被丢弃）。测试用的假 Claude 认识 `DRIP n`（另有 `LIMIT rejected|opus|allowed|overage` 先报一条 `rate_limit_event`，额度测试用），每 100 毫秒输出一段，便于在回复中途制造故障。新增弱网相关的行为时沿用这套写法。
