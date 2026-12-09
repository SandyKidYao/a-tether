# 设计：Codex 后端

状态：已实现，随协议 5 发布（[process.ts](../../src/backends/codex/process.ts)、[live.ts](../../src/backends/codex/live.ts)、[turn.ts](../../src/backends/codex/turn.ts)、[transcript.ts](../../src/backends/codex/transcript.ts)），与 Claude Code 后端一起由 [combined.ts](../../src/backends/combined.ts) 挂在同一个 C 上。

## 目标

- C 上登录了 Codex（ChatGPT 或 API key）的人，在 A 的 Pi 里能用 GPT 模型，体验与 Claude Code 后端一致：流式输出、工具在 A 上执行、取消、断线续传、监控界面。
- Codex 只负责生成：C 上不执行 Codex 自带的任何工具，不加载用户在 C 上的 Codex 个人配置，模型只看到 Pi 的系统提示、Pi 的历史和 Pi 的工具。
- 不碰登录凭据：只用 Codex CLI 已有的登录，不读、不复制令牌。
- 数据边界不变：对话内容不写进 C 的磁盘（日志库见「风险」）。

## 方案依据：已验证的 CLI 行为

在 Codex CLI 0.162.1 上实测（2026-12-02）。「假服务」指把 Codex 的模型地址指向本机假的 Responses API（`-c model_providers.<名>={base_url=...}`），不耗额度；「真实」用 ChatGPT 账户和 gpt-5.6-luna。实验脚本没有放进仓库。

| # | 行为 | 来源 |
|---|---|---|
| 1 | `codex app-server` 是 stdio 上一行一条的 JSON-RPC：`initialize`（`capabilities.experimentalApi: true` 才能用下面的实验字段）→ `initialized` → `thread/start` → `turn/start`。`model/list`、`account/read` 不耗额度 | 实测 |
| 2 | `thread/start` 的 `dynamicTools` 定义宿主工具；模型调用时 Codex 向宿主发 `item/tool/call`（`callId`、`tool`、`arguments`），宿主回 `{contentItems: [{type: "inputText" \| "inputImage"}], success}` | 假服务、真实 |
| 3 | `item/tool/call` 可以一直不回：挂 15 秒后再回，Codex 照常接着生成 | 假服务 |
| 4 | 同一条回复里的多个工具调用**串行**交给宿主：上一个回了才发下一个 | 假服务 |
| 5 | `thread/start` 带 `experimentalRawEvents: true` 后，每个输出条目发 `rawResponseItem/completed`，每次模型调用结束发 `rawResponse/completed`（`responseId` 和这一次调用的用量）。它们都在第一个 `item/tool/call` 之前到达 | 假服务、真实 |
| 6 | `thread/inject_items` 把原始 Responses 条目（消息、`function_call`、`function_call_output`、带 `encrypted_content` 的 `reasoning`、data URL 图片）注入线程历史，下一次模型请求里原样出现。注入的条目会以另一个 turn ID（如 `auto-compact-0`）回显成 `rawResponseItem/completed` | 假服务 |
| 7 | 注入以 `function_call_output` 结尾的历史后，`turn/start` 带空的 `input` 也被接受，模型直接接着生成 | 假服务 |
| 8 | 默认带大量自带能力：shell（exec_command）、view_image、web_search、子代理、goals、MCP（用户配置的服务）、插件、skills 说明、权限与环境说明；用户的 hooks 和 `notify` 照常运行；加载全局与项目 AGENTS.md | 假服务 |
| 9 | `--disable` 这些功能：shell_tool、unified_exec、view_image、multi_agent、goals、apps、plugins、hooks、skill_search、tool_suggest、image_generation、computer_use、browser_use、memories、shell_snapshot、workspace_dependencies、code_mode_host；再 `-c` web_search="disabled"、include_permissions_instructions=false、include_environment_context=false、include_apps_instructions=false、skills.include_instructions=false、project_doc_max_bytes=0。空的 `CODEX_HOME` 下之后只剩 `request_user_input` 和宿主工具 | 假服务 |
| 10 | 用户级 `~/.codex/AGENTS.md` 没有开关可关；只有换一个空的 `CODEX_HOME` 才不加载。app-server 没有 `--ignore-user-config` | 假服务 |
| 11 | 服务端模型目录里所有模型都是 `tool_mode: "code_mode_only"`：模型只拿到一个 `exec` 工具，写 JavaScript 调 `tools.<名>(...)`，脚本在 C 上的 code-mode host 里运行，再逐个调用宿主工具。工具调用不出现在模型回复里 | 真实 |
| 12 | 只关 `code_mode_host` 时模型照样写脚本，执行失败 | 真实 |
| 13 | `-c model_catalog_json="<文件>"` 提供一份把 `tool_mode` 改成 `"direct"` 的目录后，模型直接输出 `function_call`，结果正确，输入 token 从 2594 降到 1039 | 真实 |
| 14 | 空的 `CODEX_HOME` 冷启动时先下载模型目录到 `models_cache.json`，`thread/start` 就绪约 5 秒；带 `model_catalog_json` 后不下载，约 1.5 秒（其中 `account/read` 约 1.4 秒） | 真实 |
| 15 | 临时 `CODEX_HOME` 里放指向另一目录 auth.json 的软链接：用假的过期令牌和假的刷新服务（`CODEX_REFRESH_TOKEN_URL_OVERRIDE`）触发刷新后，软链接还在，新令牌写进了原文件 | 假服务 |
| 16 | ephemeral 线程不写会话文件，但 Codex 在 `CODEX_HOME`（或 `CODEX_SQLITE_HOME`）下建 state、logs 等 sqlite 库。真实模型的几轮把宿主工具的返回内容以 INFO 级别写进了 `logs_2.sqlite`；假服务下这个库是空的 | 真实、假服务 |
| 17 | `codex login status`：已登录打印 `Logged in using ChatGPT`、退出码 0；未登录打印 `Not logged in`、退出码 1 | 实测 |
| 18 | `account/rateLimits/updated` 带 `primary` / `secondary` 窗口（`usedPercent`）和 `credits`（`hasCredits`、`unlimited`、`balance`） | 协议定义 |
| 19 | `account/rateLimits/read`（0.162.1）返回 `ordinaryUsageAllowed`、`rateLimits`（`primary` / `secondary` 的 `usedPercent`、`windowDurationMins`、`resetsAt` 秒级时间戳，`credits`、`rateLimitReachedType`）和按 `limitId` 分组的 `rateLimitsByLimitId`；带 `model_catalog_json` 启动时一秒左右答完 | 真实 |

和 Pi 有关（pi-coding-agent 1.5.2）：Pi 启动时只用上次存下的模型列表解析 `--model`，不联网刷新插件的动态模型；插件工厂可以是 async。所以插件在加载时先向 C 取一次模型列表（最多等 3 秒）作为静态模型。

## 设计

形状照搬 Claude Code 的常驻会话（[live-session.md](live-session.md)），差别在下面几处。

### 隔离

每个 Codex 进程新建一个私有临时目录当 `CODEX_HOME` 和 `CODEX_SQLITE_HOME`，里面只放一个指向用户 `$CODEX_HOME/auth.json`（默认 `~/.codex`）的软链接（第 10、15 条）。环境里去掉 `OPENAI_API_KEY`、`CODEX_API_KEY`、`CODEX_ACCESS_TOKEN`，免得绕过订阅按 API 计费；设 `RUST_LOG=error`。参数是第 9 条那组开关，加上直接模式的模型目录（第 13 条）。进程结束时删除整个目录。

凭据保存在系统钥匙串里（没有 auth.json）的用户不支持，登录检查报未登录并写明原因。

### 模型发现

冷启动一个 Codex 做 `model/list`，读它下载到临时目录里的 `models_cache.json`，把每个模型的 `tool_mode` 改成 `direct`，写进 C 的私有临时目录，之后的对话进程都从这份目录启动（第 14 条）。结果缓存 30 分钟：HTTP 层的模型缓存每 60 秒刷新一次，不能每次都冷启动。模型条目：ID 和名字取 Codex 的，上下文窗口取目录里的 `context_window`，`input` 按 Codex 报告的模态，默认模型排第一，隐藏模型不列。

### 一次请求

- **新进程**：`thread/start`（模型、Pi 的系统提示加一段说明、动态工具、`ephemeral`、`experimentalRawEvents`），`thread/inject_items` 注入除末尾用户消息外的整理后历史，`turn/start` 带末尾用户消息（没有就空，第 7 条）。
- **复用**：前缀匹配规则与 Claude Code 相同。等工具的进程用 Pi 的结果回复挂起的 `item/tool/call`，结果先到、调用后到时先存着（第 4 条）；空闲的进程用新的用户消息 `turn/start`。Codex 只在建线程时接受工具，工具集变了就重建。推理强度每轮随 `turn/start` 传，不需要重建。
- **结束**：在当前 turn 的 `rawResponse/completed` 处结束（第 5 条），有工具调用就是 `toolUse`、进程等工具，否则是 `stop`、进程等 `turn/completed` 后空闲。用量取这一次调用的，`input` 扣掉缓存命中的部分。注入回显的条目（第 6 条）turn ID 不同，忽略。
- **翻译**：`item/agentMessage/delta` → 文本增量；`item/reasoning/summaryTextDelta` → 思考增量；`rawResponseItem/completed` 的 `message` 补齐文本，`reasoning` 把整个条目（含加密内容）存进思考块的签名，`function_call` → 工具调用。重建时只注入同一模型产生的推理条目。
- **Codex 自己动手**：输出 `custom_tool_call`（代码模式）、`local_shell_call`、`web_search_call` 等条目时，这一回合报错、进程结束（第 11 条）。模型调用了没声明的工具名时，Codex 会自己回错误并接着生成，按 Claude Code 后端的做法把调用交给 Pi、用完结束进程。
- **额外额度**：`server.allowUsageCredits` 为 `false` 时，某个额度窗口用满且账户有 credits 可扣，就中止回合并报 `quota`（第 18 条）。
- **错误码**：先看 Codex 的 `codexErrorInfo`（`contextWindowExceeded` → `context`，`usageLimitExceeded` / `rateLimitExceeded` → `quota`，`unauthorized` → `login`，`serverOverloaded` 等 → `overloaded`），再按两个 CLI 共用的关键词。

### 两个后端并存

`combine([claudeCode, codex])` 实现同一个 `Backend` 接口：状态汇总（任一可用即可用，带各后端明细）；模型按后端顺序拼接，刷新失败时保留那个后端上次的目录；请求按模型所属后端分发；记住每个模型上一次属于哪个后端，模型所属后端此刻不可用时报那个后端的 `login` / `unavailable`。进程池（[pool.ts](../../src/backends/pool.ts)）两个后端共用，`server.maxSessions` 是合计上限。

## 风险

- **实验接口**：`dynamicTools`、`experimentalRawEvents`、`thread/inject_items`、`model_catalog_json` 都是实验性的，Codex 升级后可能变。任何不认识的事件、失败的请求都按出错处理并结束进程，下一回合重建；代码模式一律报错不执行。升级 Codex 后先跑 `npm run test:live -- --model <GPT 模型>`。
- **令牌刷新撞车**：用户自己的 Codex 和 C 的 Codex 恰好同时刷新令牌时，可能有一边的登录失效。概率低，重新 `codex login` 即可。
- **日志库**：第 16 条。Codex 的 sqlite 日志层不受 `RUST_LOG` 控制（TRACE、DEBUG 也写），INFO 级别记录宿主工具的返回内容；日志库目录不可写时 Codex 拒绝启动。所以对话内容会在会话期间留在这个进程的私有临时目录（权限 700）里，进程结束时随目录删除。Linux 上可以考虑把临时目录放进 `/dev/shm`（内存文件系统），这次没有做。

## 验证记录

2026-12-02，Codex CLI 0.162.1，本机同时充当 A 和 C：

- `npm run test:live -- --model gpt-5.6-luna`：Pi 收到文本增量；read → edit → bash 三种工具与最终回复正确；整段工具循环 4 次请求只启动 1 个 Codex 进程（复用 3 次）；第二条用户消息复用同一个进程，模型记得上文。`npm run test:live`（Claude Code）同样通过。
- 落盘：验收后 `~/.codex` 里找不到这轮对话的内容；做工具循环的 Codex 进程的临时日志库里有 2 行工具返回内容（INFO，`codex_app_server::outgoing_message`）。服务停止后所有 Codex 临时目录都已删除。
- 内存：刚用完的 Codex 进程组约 99 MB（同时的 Claude Code 进程 237 MB），空闲一段时间后约 14 MB。
- 耗时：新进程的第一轮从 `turn/start` 到第一个文本增量约 4.4–5.6 秒（启动与建线程只占约 0.3–0.4 秒，其余在 Codex 首次请求模型之前），同一进程之后每轮约 1.6 秒。经 C 测得的新会话首个 token：GPT 5.2–5.5 秒，Claude Code 1.2–2.0 秒。
