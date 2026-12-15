# PackLeader 新增 Agent 能力设计文档

> 说明本轮补齐的三项 agent 能力——**后台作业管理**、**web_fetch 网页抓取**、**subagent 子代理**——各自的设计取舍、与参考实现的对应关系、代码落点与验证方式。
>
> 写作时间：2026-12；对应分支 `2.1`；参考仓库：`E:\Desktop\ai\deepseek-harness-master`（下称 DSH）。

---

## 1. 背景

PackLeader 是轻量单机 Agent（Node + 原生 `node:test`、零运行时依赖 Web 前端、C# WinForms 桌面壳）。早期工具集偏「文件 + shell + 技能插件」，做长任务时有两个硬伤：

1. **长命令会卡住整轮**：`shell` 只能同步等结果，构建/测试/大扫描要么超时被杀、要么白等几分钟，期间模型什么也干不了。
2. **查资料只能 `shell` 跑 `curl`**：Windows PowerShell 5.1 的引号/编码坑多，模型容易写错；且模型没有「把一件独立调研任务外包出去」的手段，翻一堆文件就会把父会话上下文撑爆。

DSH 里对应有三块成熟设计：`packages/jobs/*`（后台作业）、`packages/web/*`（网页抓取/搜索）、`packages/subagent/*`（子代理）。本轮把这三块的**最小可用形态**移植过来，保持 PackLeader 自身「零依赖、单进程、NDJSON host 协议」的架构约束，不引入 DSH 的 cordis 插件体系、多后端 provider 抽象和持久化作业档案。

---

## 2. 参考设计来源对照

| PackLeader 能力 | DSH 参考包 | 借鉴了什么 | 有意省略了什么 |
|---|---|---|---|
| 作业生命周期与注册表 `src/tools/jobs.ts` | `packages/jobs/jobs`（契约 + `view.ts` 快照投影）<br>`packages/jobs/jobs-local`（进程内注册表、有界输出环 `ring.ts`、`admission` 并发/留存上限） | 作业带 id/kind/label/status/startedAt/finishedAt；**对外只暴露可 JSON 序列化的快照**（不含子进程句柄、写流）；终态集合 `running / exited / killed / error`；取消是「请求」、真正落定等进程停下；输出按字节偏移保留/读取 | 权限 owner 化（`JobRegisteredData.owner`）、并发上限与留存配额、`archive-admission` 归档准入 |
| 增量读 + 游标 `JobManager.read()` / `job_output` | `packages/jobs/jobs-local/src/ring.ts`（绝对字节偏移、非消费式读取、UTF-8 安全切尾） | **按绝对字节游标读，读不消费**（同一个 cursor 可重读）；切分点回退到 UTF-8 字符边界，中文/emoji 不被拦腰截断（`trimIncompleteUtf8Tail`） | 环形缓冲的 head eviction（PackLeader 直接全量落盘 `dataDir/jobs/<id>.log`，内存只留 4000 字符尾部预览） |
| 面向模型的三个工具 `src/tools/jobtools.ts` | `packages/jobs/tool-jobs`（`job_output(job_id, wait?, timeout_ms?)` / `job_list()` / `job_kill(job_id, reason?)`；回执末尾带 `[status: ...]`；等待有上限、超时不杀作业） | 三件套划分与语义：`job_output` 支持等（`wait_ms` / `until_exit`，上限 4 分钟，超时保持作业存活）；`job_list` 列出本会话作业；`job_kill` 有确认语义、等进程真停 | `wait` 的配置化上限、`awaited` 结算标记、kill 的 `reason` 参数 |
| 完成通知 `notifyJobDone`（`src/host.ts` / `src/cli.ts`） | `packages/jobs/tool-jobs` README「Completion notices」：忙时注入下一步、空闲时另起一轮唤醒；模型已经取过结果的不再通知 | **忙时作为插话进队列（下一步就能看到，一轮内多个作业落定只花一步）；空闲时走一侧提示**；通知里直接带 `job_output(job="…")` 调用提示；通知文案带上终态与 `exit=` 便于模型判断；前台临时命令不通知 | `awaited` 精确判定、连续唤醒次数上限、owner 销毁时丢弃待发通知；`job_kill` 主动终止的作业目前也会走 `onDone` 回调再补一条提醒 |
| `shell background` / 前台超时转后台 `src/tools/shell.ts` | `packages/shell`（后台运行、超时转后台、description、提权理由）+ `packages/jobs/jobs-local` 的 producer 接入方式 | **前台命令也进同一个 JobManager**：未超时前是 `foreground: true`（不进作业条、不触发通知、跑完即清日志），一旦超时 `promoteToBackground()` 转为正式作业并挂上完成通知——超时不再杀进程，长构建能继续跑完 | 持久 PTY（`packages/terminal`）、提权理由字段 |
| 界面作业条 `ui-web/src/components/JobsBar.tsx` + host 协议 | `packages/jobs/jobs/src/view.ts` 的 `JobView` 投影思路（客户端只吃视图，不吃内部句柄） | host 推 `{type:'jobs', jobs}` 事件 + `ready` 快照；`JobSummary` 显式挑字段；界面按会话过滤、可折叠、运行中有「终止」、已结束可单条 ×/整条「清除」 | DSH 的通用 UI 卡片（read/execute 两种卡片）——PackLeader 前端是自绘的，按自己「深曜黑」风格做了一条作业条 |
| `web_fetch`（`src/tools/web.ts`） | `packages/web/tool-web/src/fetch.ts`（模型侧 schema/校验/呈现、HTML→Markdown、外部内容信任前缀 `trust.ts`）+ `packages/web/web-fetch-http/src/policy.ts`（仅 http/https、禁 URL 内嵌凭据、长度上限、内容类型分类、字节上限） | 工具形态：`url` 必填 + `max_chars` 上限截断并在末尾说明；只允许 http(s)、禁止内嵌凭据；**返回标题 + 正文纯文本**；超时由工具自身按参数控制并尊重 `ctx.signal`；状态码 ≥400 明确标为错误响应 | turndown + GFM 的 HTML→Markdown 转换（PackLeader 用正则版 `htmlToText`，零依赖）、SSRF/私网地址策略、重定向链校验、`EXTERNAL_WEB_CONTENT_NOTICE` 信任前缀 |
| `subagent`（`src/tools/subagent.ts`） | `packages/subagent/subagent`（depth 上限 `maxDepth`、子上下文独立）+ `packages/subagent/tool-subagent`（每实例一 provider、达到深度上限仍可见但调用被拒）+ `packages/subagent/subagent-spawn-in-process`（进程内同宿主搭建子会话） | **子会话独立上下文、只回结论文本**；prompt 必须自包含（工具描述里明确要求）；`max_steps` 默认 12 上限 40；达到 `maxDepth` 时工具仍可见、调用返回错误结果（可读拒绝，不是崩溃）；子会话继承父会话的取消信号；子会话跑完即删除 | DSH 的 provider 抽象（spawn/fork/acp/codex/claude-code）、`startActivation` 异步句柄 + `send_message` / `interrupt_agent` 控制面、`agent_preset`、子代理选模型（`modelSelectionSettings`） |
| subagent 深度控制 `depthStore` | `packages/subagent/tool-subagent`「The tool stays visible at the cap; each attempted start checks the calling agent's current depth and rejects with an errored result」 | 选用**调用链级**深度：`AsyncLocalStorage<number>`，并发子代理互不干扰（模块级计数器会让并发调用互相抬高计数而误拒） | 深度来自 Host setting 的可配置性（PackLeader 是常量 `SUBAGENT_MAX_DEPTH = 2`） |

---

## 3. 能力一：后台作业管理

### 3.1 组成与职责

```
shell 工具 ──(background:true)──────────────┐
   └─(前台命令执行, 未超时 foreground:true) ─┤
   └─(超时 → promoteToBackground) ──────────┴─▶ JobManager (src/tools/jobs.ts)
                                                     │  onChange(summaries) → host.ts → WS `{type:'jobs'}`
                                                     │  onDone(job)         → notifyJobDone（插话/提示）
                                                     │  read(job, cursor)   → job_output / shell 前台
                                                     │  kill(id)            → job_kill 工具 / 界面 job-kill
                                                     ▼
                                           <dataDir>/jobs/<jobId>.log
```

- `JobManager(dataDir, onChange?)`：进程内注册表。`start()` 创建作业并异步 spawn（Windows 走 PowerShell，POSIX 走 `sh`），stdout/stderr 用 `StringDecoder` 解码后追加写日志文件，同时累计字节数、维护 4000 字符尾部预览、8000 字符 stderr 尾部（假失败判断用）。
- `read(job, cursor, maxBytes)`：**按绝对字节游标读，读不消费**；需要读超过 `maxBytes` 时回退到 UTF-8 完整字符边界；`done` 只在「进程已结束且 cursor ≥ 已刷盘字节数」时为真，因此结束瞬间不会有半截内容。
- `kill(id)`：Windows 用 `taskkill /pid <pid> /T /F` 杀整棵进程树，POSIX 杀进程组（`process.kill(-pid)`）。先把 `status` 置 `killed` 再真正杀，界面立即反馈。
- `finish()` 幂等守卫用 `job.endedAt`（不是 `status`）——因为 `kill()` 会先把 status 改成 `killed`，按 status 判断会让 `close` 回调和 `kill` 互相把对方的收口跳掉，写流永远关不掉（写日志时踩过的坑）。
- `promoteToBackground(id, onDone)`：把超时的前台命令「转正」——清掉 `foreground` 标记、挂上完成通知，作业条立刻出现这条作业。

### 3.2 会话归属（多会话隔离）

`Job.sessionId` 在 `shell` 启动作业时取自 `ToolContext.sessionId`（`loop.ts` 注入）。由此派生出：

- `JobManager.summaries(sessionId)` / `job_list` 只返回该会话的作业（没记 sessionId 的老作业算「公共」，只在没传 sessionId 时出现）。
- `host.ts` 的 `ready` 快照与 `jobs` 事件都用 `jobManager.summaries(session.id)` 过滤——一个 host 进程里多会话并发时，切到新对话不会看到旧对话的作业条。
- 删除会话时 `jobManager.killSession(id)`：先把它还在跑的作业全 terminate，再摘记录、删日志，避免留下界面看不到、点不到「终止」的孤儿进程。
- `job-clear` 命令/`clear(sessionId, ids?)`：只摘已结束作业（运行中的必须先终止），日志一并删除。

### 3.3 host 协议扩展

| 方向 | 消息 | 说明 |
|---|---|---|
| host → 前端 | `ready.jobs: JobSummary[]` | 启动/重连时的全量快照 |
| host → 前端 | `{type:'jobs', jobs: JobSummary[]}` | 作业起、停、清除时推送 |
| 前端 → host | `{cmd:'job-kill', job:id}` | 作业条「终止」按钮，语义同 `job_kill` 工具 |
| 前端 → host | `{cmd:'job-clear', ids?: string[]}` | 作业条「清除」/ 单条 × |

`JobSummary` 显式挑字段（`id/sessionId/command/description/startedAt/endedAt/exitCode/status/bytes/last`），**不含 `child`、`stream`、`tail` 全长**，保证可直接 JSON 序列化进 NDJSON 通道（测试断言 `JSON.stringify` 结果里不含 `stdout` 且长度 < 4000）。

### 3.4 界面（`ui-web`）

- `JobsBar.tsx` 放在 Composer 的 dock 内、`QueuedMessagesBar` 之上；用 `.jobs-bar:has(+ .queued-bar)` 补间距（纯 CSS）。
- 头部：标题 + 数量徽标 + 「N 个在运行 / 全部已结束」+ 「清除」（有已结束时）
- 每条：状态点（running/exited/killed/error 四色）、`description || id`、`状态 · exit N · 时长 · 大小`、命令行（超长省略 + title）、行尾按钮（running → 「终止」，已结束 → ×）。
- 图标用内联 SVG chevron，不引第三方图标库。
- `store.ts` 新增 `state.jobs`，`ready` 分支兼容老 host（没有 `jobs` 字段时沿用旧值），避免协议版本错位时清空列表。

---

## 4. 能力二：`web_fetch`

- 落点：`src/tools/web.ts`（`createWebTools()`），唯一一个新工具；`permission: 'read'`。
- 参数：`url`（必填）、`max_chars`（默认 20000，夹在 500–200000）、`timeout_ms`（默认 30000，夹在 1000–120000）。
- 校验（对齐 DSH `web-fetch-http/policy.ts` 的纯校验部分）：非 `http(s)` 直接拒、回 `exitCode 2`。
- 抓取：`fetch` 跟随重定向、30 秒超时（自身 `AbortController` + 透传 `ctx.signal`）、200KB 字节上限。
- 解析：`content-type` 含 html 或正文以 `<!doctype|html` 开头 → `pickTitle()` + `htmlToText()`（去注释、去 `script/style/noscript/svg/template`、块级标签换行、实体解码、压空白）；否则按纯文本返回。
- 回执：`HTTP <status> · <url>`、`标题：…`、状态码 ≥400 时加提示；超 `max_chars` 截断并说明可加大 `max_chars`；失败时回 `[抓取失败] <url>：<原因>`。
- 与 DSH 的差异：不转 Markdown（保留纯文本）、不做私网/SSRF 过滤（本机单用户场景，DSH 那种受控多租户才需要）、不拼 `EXTERNAL_WEB_CONTENT_NOTICE` 前缀。

---

## 5. 能力三：`subagent`

- 落点：`src/tools/subagent.ts`（工具定义 + 深度控制），runner 由 host/cli 注入：
  - `src/host.ts`：`Session.create(dataDir, meta)` 建临时会话 → `buildAgent(sub, { signal, noApproval: true })`（复用同一套工具/模型/提示，不弹审批卡、不推界面事件）→ `runTurn()` → `finally` 里 `Session.remove(dataDir, sub.id)`。
  - `src/cli.ts`：直接 `new Agent({...})`（同一 `llm`/`tools`/`policy`/`checkpoints`/`audit` 实例，`ApprovalBroker('allow')`，`maxSteps` 取 `min(max_steps, cfg.maxSteps)`）。
- 参数：`prompt`（必填）、`label`、`max_steps`（默认 12，夹 1–40）。两端都把 `max_steps` 夹到宿主上限：CLI 用 `Math.min(maxSteps, cfg.maxSteps)`，桌面端给 `buildAgent` 的 `overrides` 传 `maxSteps: Math.min(maxSteps ?? 12, opts.maxSteps)`（本轮顺带修掉的缺口——此前桌面端子会话没透传 `max_steps`，一直按 host 的 `opts.maxSteps` 跑）。
- 深度控制：`AsyncLocalStorage<number>` 按调用链记录，`SUBAGENT_MAX_DEPTH = 2`。达到上限时**工具仍可见**，调用返回「子代理嵌套已达上限」的失败结果（DSH 的同一取舍：让模型看到工具存在但在超限时明确被拒）。用调用链级计数而不是模块级计数器，是因为多个子代理并发时模块级计数会互相抬高而误拒。
- 超时/取消与失败：父会话 `ctx.signal` 透传给子会话；异常兜成 `{ ok: false, error }` 回执并保持计数不泄漏（`depthStore.run` 的作用域自然结束）。
- 回执格式：`[subagent <label>] 完成/失败 N 步 X.Xs` + 结论正文；空结论回「（子代理没有给出结论）」。

---

## 6. 与 DSH 的已知差距（有意未做）

| 能力 | DSH 对应包 | 现状说明 |
|---|---|---|
| `web_search` | `packages/web/tool-web/src/search.ts` + `web-search-deepseek/exa/perplexity` | 需要搜索服务 API key，暂缺；`web_fetch` 已覆盖「知道 URL」的场景 |
| 持久 PTY 终端 | `packages/terminal` | 当前每个命令一次性 shell；后台作业可读输出但不可交互输入 |
| 子代理控制面 | `packages/subagent/tool-subagent-control`（`send_message` / `interrupt_agent` / `list-agents`） | 当前子代理是同步返回结论的「一次性委派」；中途插话/打断未实现 |
| 子代理选模型/预设 | `tool-subagent` 的 `modelSelectionSettings` / `agentPreset` | 当前子代理固定用父会话同一模型配置 |
| LSP 诊断 | `packages/lsp` | 未做 |
| worktree / schedule / agent-team / session-query / plan / goal | `packages/workspace`、`packages/schedule`、`packages/goal`、`packages/plan`、`packages/session-query` | 未做 |

---

## 7. 测试与验证

| 测试文件 | 覆盖点 |
|---|---|
| `test/jobs.test.ts` | 后台启动 → 完成回调 → 游标增量读完整输出；`summaries` 与 `onChange` 通知（可 JSON 序列化）；按会话归属过滤与 `clear`；`killSession`；`job_list` 按 `sessionId` 过滤；三件套工具可用与 kill 后状态；UTF-8 小 `maxBytes` 分块不乱码；`start` 后立刻 kill 不留僵尸进程；`job_output(until_exit=true)` 真的等到结束；前台命令不触发 `onJobDone`、不污染作业条、>60KB 输出不丢尾；前台超时转后台并触发 `onJobDone` |
| `test/web.test.ts` | `htmlToText` 去标签去脚本保正文；`web_fetch` 抓本地 http 页面返回标题正文、非 http 地址被拒 |
| `test/subagent.test.ts` | 透传 `prompt/label/maxSteps`；空 prompt/失败结果可读回执；异常兜底且不泄漏计数；自递归到上限被拒 |
| `test/host.e2e.test.ts` | `ready.jobs` 快照 + 起停推 `jobs` 事件 + `job-kill` 终止 + `job-clear`；作业条按会话隔离（旧对话在跑的作业不出现在新对话） |

前端类型检查与构建：`cd ui-web; npm run build`（仓库根没有全局 `tsc`，类型检查跑在 `ui-web` 的 devDependencies 里）。全量测试：`npm test`（`node --test`，**335 个用例全过**）。

界面自检记录：用假 bridge（发一条带 2 条作业的 `ready`）＋静态站 + 无头 Edge 截图核对，确认运行中作业有「终止」按钮、已结束作业显示 `exit 0 · 31s · 5.1KB`、折叠头计数与提示正确。

---

## 8. 后续演进建议

1. **`web_search`**：接入一个搜索 provider（DeepSeek/Exa/Perplexity 任一），schema 与 `web_fetch` 同形，返回 `{title, url, snippet}` 列表并提示模型用 `web_fetch` 读正文。
2. **子代理异步化**：把 subagent 的同步 runner 改成「立即返回 childId + 完成通知」，补 `send_message` / `interrupt_agent`，可复用现有 `JobManager` 的作业条与通知通道。
3. **作业上限与留存**：给 `JobManager` 加并发上限与已完成作业条数上限（对齐 DSH `archive-admission` 的配额思路），防止长期运行会话里日志文件无限堆积。
4. **PTY**：需要交互式命令（如 `npm run dev` 的输入、ssh 会话）时，补一个真正 pty 的作业类型。
