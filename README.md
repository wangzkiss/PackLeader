# PackLeader

轻量单机 Agent：读文件、跑命令、改代码，带审批、审计、撤销、续跑。

零依赖、零构建：Node ≥ 22.18 直接跑 TypeScript，不需要 `npm install`，不需要打包器。
唯一的第三方库是 `server-ops` 技能要用的 `ssh2`，它以 vendor 形式躺在 `src/skills/server-ops/node_modules/` 里随包入库，所以装机、clone 之后都不用再联网装依赖。

```bash
node src/cli.ts doctor     # 先自检：node / shell / 数据目录 / 端点 / 模型
npm run demo               # 离线 demo，不需要 API Key
```

- 命令行：单次执行 / 交互模式 / 审计 / 撤销 / 会话列表 / 性能报告
- 桌面窗口：`pl gui`，WebView2 + React（C# 壳，系统自带 WebView2 运行时），没有 web 服务、不监听端口；旧 WPF/PowerShell 界面保留为 `pl gui --ps`
- 29 个工具 = 23 个内置 + 6 个技能插件工具（Archery / JumpServer / EO 部署 / DevOps / 服务器运维 SSH / DBX）；技能插件启用即免审批，修改类操作逐条确认
- 跨会话记忆（`remember`，按工作目录分文件，界面上可撤销）、截图验证（`screenshot` / `view_image`）、会话分叉、跨会话全文搜索
- 安装包：12.5 MB 自解压 exe + 3.1 MB 便携版，不含 Node 运行时（大头是 `server-ops` 技能 vendor 的 `ssh2` 及其原生模块的编译中间产物）

---

## 一、功能

### Agent 主循环

turn → step → tool batch，事件全量落盘，`--max-steps` 保护（命令行默认 100）。

- **步数预算**：剩 `min(20, max(5, round(maxSteps × 0.15)))` 步以内时，每次请求末尾都提醒还剩几步；剩 ≤3 步时要求立刻收尾；步数用尽后发一条**不带工具**的强制收尾请求，不会只留一堆工具日志没有结论。
- **重复调用护栏**：同一工具 + 同一参数（参数键排序后算规范化签名）连续重复到第 3 / 5 / 8 次时逐级提醒，`todo_write` 豁免，新用户消息（含插话）到来时计数清零；同一轮里一字不差重复的调用，正文只留头 200 字。
- **插话队列**：运行中发来的消息进队列，在步骤边界插进上下文，不打断正在跑的工具。
- **缓存安全的运行时上下文**：工作目录 / 权限档 / 记忆 / 已启用技能变化时追加一条 `context/snapshot` 事件（带 hash，hash 没变就不追加），不去改 system 提示词前缀，Prompt Cache 不失效。

### 29 个工具

| 类别 | 工具 |
|---|---|
| 文件（12） | `read` `write` `edit` `glob` `grep` `list` `find` `outline` `stat` `hash` `move` `remove` |
| 运行时（6） | `shell` `logtail` `processlist` `netprobe` `sysstat` `waitfor` |
| 界面（2） | `screenshot`（截窗口/整屏，可选先点一下再截）`view_image`（把图片交回给模型看） |
| 便签（1） | `todo_write`（界面画成「执行方案」清单，反复写就原地更新进度） |
| 交互（1） | `ask`（向用户提一个选择题，界面画成选项卡） |
| 记忆（1） | `remember`（写进 `<数据目录>/memory/<cwd 指纹>.jsonl`，下一轮起进系统提示；界面上带「撤销」） |
| 技能插件（6） | `archery` `jumpserver` `eo` `devops` `server-ops` `dbx`（见下节） |

几个值得知道的细节：

- `read` 支持 `offset` / `limit` 分段读，也支持 `ranges` 一次读最多 8 段不相连的代码（改代码前对比上下文，别来回读）；同一文件同一参数重复读会命中读缓存（上限 300 条，按 mtime + size 校验），直接回 `[未变] …` 不再重复正文；单文件超过 2 MB 直接拒绝，要求改用 `offset` / `limit` 或 `grep`。
- `grep` 带 `budget_ms` 时间预算（默认 4000），超时会停下并说明，不会在大仓库里挂死。
- `edit` 多处命中时报错并给出上下文，不猜你要改哪一处。
- 工具结果超长会截断（head 60% / tail 25%，按字节预算算，不把多字节字符切碎），完整输出落到 `spill/` 并给出路径。

**截图验证界面**：`screenshot` 用 Windows 自带的 PowerShell + System.Drawing + `PrintWindow` 截窗口（也可以 `target=screen` 截整屏），PNG 落在 `<数据目录>/shots/`，太宽的图会先等比缩到 1600 宽（`max_width` 可调）；`click:"x,y"` 可以先在窗口内点一下（展开菜单、切标签）再截。图片不进 `session.jsonl`（日志里只有路径，二进制请求前才读成 base64），下一轮请求时作为一条 `user` 消息跟在 `tool` 结果后面交回给模型——tool 消息正文只能放文本，图得单给，但又不能插在 `tool_calls` 与 `tool` 中间。关掉「模型支持看图」时只保留路径、不塞 base64。`view_image` 用来把设计稿、已有的截图交给模型看（`read` 读图片是二进制乱码，别用它）。

只读工具（`permission: 'read'`）在同一批里并行跑，写类工具独占执行；落盘顺序仍按模型给的顺序，保证 `tool` 消息和 `tool_calls` 对齐。

### 技能插件（6 个）

| 技能 id | 工具名 | 干什么 | 权限 |
|---|---|---|---|
| `archery` | `archery` | Archery 平台查生产库：列实例 / 库 / 表、desc 表结构、只读 SELECT / SHOW / DESC / EXPLAIN，写操作一律拒绝 | read |
| `jumpserver` | `jumpserver` | 堡垒机执行命令：默认 koko 网页终端（作业中心被关也能用），备用 AccessKey 作业中心 | write |
| `eo-deploy` | `eo` | EO 部署（Jenkins + GitLab）：`list` / `branches` 只读探路，`build` / `deploy` / `redeploy` / `merge` 需确认，prod 单独确认 | write |
| `devops` | `devops` | DevOps（Redmine）问题查询与流转：指派给我的 / 我报告的 / 搜索 / 详情 / 可选状态 | write |
| `server-ops` | `server-ops` | 开发（10.1.10.125）/ 测试（10.1.10.147）服务器直连 SSH 看后端服务状态与日志：`run` / `services` / `logs` / `disk`；线上生产走 `jumpserver`，绝不直连 | write |
| `dbx-mcp` | `dbx` | 通过 `@dbx-app/mcp-server` 访问 DBX 配置的内部开发 / 测试库：列连接 / 库 / 表、查结构、执行查询、添加连接 | write |

- 每个技能 = 一份 `SKILL.md`（用法与纪律，设置面板可看全文）+ 零依赖 Node.js 脚本；脚本作为独立进程跑，复用 PackLeader 自己的 Node。
- 随包物化到 `<数据目录>/skills/<id>/`。凭据只走环境变量或 `<数据目录>/skills/.cred/*.json`，**绝不出现在命令行参数里**；设置面板与日志只给掩码。
- **启用即授权**：内置技能工具带 `trusted` 标记，调用不弹审批卡（审计照常记录，标 `auto`）。
- **修改类操作另有门禁**：模型必须先向用户展示「目标资产 + 完整命令 / SQL + 影响」并得到本次明确同意，再带 `allowMutating=true` 重发；没带就拒绝执行（退出码 3）。同意过 A 不代表同意 B，逐条确认。
- 未启用时调用直接返回「去 设置 → 技能插件 里打开它」，不启动子进程；缺凭据时给配置指引。工具 schema 始终在清单里，不随启用状态增删（避免改动 system 前缀影响缓存）。
- 入口：标题栏的插件图标打开独立的「技能插件」面板（启停 / 凭据 / `SKILL.md` 全文）。
- 超时：`archery` / `devops` / `server-ops` / `dbx` 120s，`jumpserver` 的 `run` 300s、其余动作 90s，`eo` 600s。`dbx` 的参数经 `--args-file` 临时文件传递（Windows shell 会剥掉 JSON 里的引号）。

### 三档权限 + 审批

| 模式 | 读 | 写文件 | 执行命令 | 越界写 |
|---|---|---|---|---|
| `read-only` | ✅ | ❌ 直接拒 | ❌ 直接拒 | ❌ |
| `guarded`（默认） | ✅ | 逐条询问 | 逐条询问 | ❌ 直接拒 |
| `full` | ✅ | ✅ | ✅ | ✅ |

- 审批结论：`allowed-once`（允许一次）/ `allowed-session`（本会话允许）/ `denied` / `unavailable`（没有审批通道）/ `cancelled`。
- 「本会话允许」按 `工具:目标` 缓存，同一个工具 + 同一个目标不再问，换成别的文件 / 别的命令照旧问；工具自己判危险的调用不吃这个缓存。
- 内置技能插件 `trusted`：启用即视为授权，不再弹卡，审计标 `auto`。
- 没有可用审批通道时一律拒绝（fail-closed；非 TTY 默认拒，CI 用 `--deny`）。
- `--yes` 只跳过询问，突破不了 `read-only`；被 `--yes` 放行的记录在审计里标 `auto`，与人手动批准区分。
- 命中危险清单的命令（`rm -rf`、递归删关键路径、`git reset --hard` / `push -f` / `clean -fd`、`DROP` / `TRUNCATE`、无 `WHERE` 的 `DELETE FROM`、`mkfs` / `diskpart` / `bcdedit` / `format`、`dd if=`、下载内容管道进 shell、关机重启、`taskkill /f`、`chmod -R 777` / `icacls /grant`，共 11 条）**`full` 档也要问一次**。这不是沙箱，只是让「跑测试」和「删库」在审批卡上长得不一样。
- **读不限域**：读类工具不受 workspace 边界约束（刻意取舍——模型要读配置、读日志、读依赖源码才干得动活，拦读只会换来一堆审批卡），写与执行才受边界约束。

### 可续跑 / 可撤销 / 可审账 / 可重建 / 可分叉

- **续跑**：`--resume <id>` / `--continue`，从 JSONL 事件日志重建对话，崩了最多丢最后一条。
- **撤销**：写前快照 + 轮次级回滚（`pl undo --turn N`），manifest 记 `afterSha`，检测外部改动冲突，冲突时拒绝覆盖（`--force` 才强来）；超过 2 MB 的文件与 `node_modules` 里的文件不拍快照，撤销时列进 skipped 并说明。
- **审计**：SQLite 投影（工具调用 / 模型调用 / 审批结论 / 会话）+ 逐行流水 `logs/tool-calls-YYYY-MM-DD.jsonl`（SQLite 不可用时也能查），`pl audit [-n N] [--tool X] [--session <id>] [--cost] [--json]`。
- **重建**：`pl audit rebuild` 从会话日志重放，连工具参数和审批结论都能还原。
- **分叉**：`fork-session` 从某个历史轮次复制出新会话（原会话不动），轮卡上有「分叉」按钮。
- **跨会话搜索**：`search-sessions` —— 标题走 LIKE，正文走 `state.sqlite` 的 FTS5（trigram 分词，中英文子串都行；查询词不足 3 字符退回 LIKE），命中带 snippet；侧栏搜索框直接用。
- **读模型**：`state.sqlite`（`sessions` / `events` / `turns` / `turns_fts`），`turns.segments_json` 存一轮的过程分段（过程 / 正文 / 插话）；界面按轮分页取，可从 JSONL 重建（`rebuild-readmodel`）。

### 长上下文处理

三级压缩 + 持久化摘要：

1. **估算与压缩**：每轮请求前估算历史字符数（图片按 2000 字符/张粗算），超过 `maxContextChars`（默认 240 000 ≈ 60k token）就压缩——工具结果压到 600 字（还不够再压到 200 字）、助手长文 1200 字、用户输入 1500 字，压成「首行 + 已压缩 N 字符」并保留 spill 指针，最近 6 条一律不动；图片先卸载成路径。
2. **边界对齐**：压缩边界保证 `tool_call` / `tool_result` 成对闭合，不会切出半条工具消息。
3. **持久化摘要**：`compactNow('auto' | 'overflow' | 'manual')` 发一次模型调用，把 `seq <= throughSeq` 的早期历史换成结构化摘要，追加一条 `compaction/summary` 事件（记 `throughSeq` / 覆盖轮数 / 前后字符数）；摘要调用失败就回退本地摘要。服务端报上下文溢出（413 / 400 / 422 加文案识别）时自动自救一次。
4. **手动**：`/compact`（界面与交互模式都有）。

### 自动验证闭环

本轮只要有 `write` / `edit` 成功落盘，收尾前自动跑一遍项目测试：认 `package.json` 的 `scripts.test`（按 lockfile 选 npm / pnpm / yarn）、`Cargo.toml`、`go.mod`、`pyproject.toml` / `pytest.ini` / `setup.cfg` / `tox.ini`；认不出就跳过并说明。失败输出回灌给模型让它自己修，默认只重试 1 轮（`maxVerifyRounds`），超时 180s。关掉用 `--no-verify`，指定命令用 `--verify "node --test"`。

两个容易踩的坑已经处理掉了：Windows 上包管理器要写成 `npm.cmd` / `pnpm.cmd` / `yarn.cmd`（PowerShell 会把 `npm` 解析成 `npm.ps1`，Restricted 执行策略下永远 exit 1，`Verifier.command` 存真正执行的命令名，`npm test` 只用于展示）；输出全是绿字但退出码非 0（进程被外部中断）时只发一条提醒、不重试，不把假失败回灌给模型去改本来对的代码。

### 性能日志与卡顿定位

启动慢、用着卡、一轮没反应——光靠界面运行日志（每次启动清空、只有启动打点和异常）没法复盘。所以另有一套结构化的 perf 日志：

- **在哪**：默认 `~/.packleader/logs`（含 `logs/perf`），`PL_LOGS` 环境变量或 `config.json` 的 `logsDir` 可整体改掉。按天分文件、一行一条 JSONL（`launcher-` / `ui-` / `desk-` / `host-` / `node-` 各写各的），保留 7 天、单文件封顶 20 MB。几个进程写同一个 `run` 与同一个 t0，所以按 `mono`（距离双击多少毫秒）能把「双击 → 窗口 → 一轮回答」拼成一条时间轴。
  - 已知偏差：启动器 `PackLeader.exe`（`build/launcher.cs`）仍写 `%LOCALAPPDATA%\PackLeader\perf`，不在 `pl perf` 的默认扫描范围里；要看那几行得 `pl perf --dir "%LOCALAPPDATA%\PackLeader\perf"`。
- **档位**：`config.json` 的 `perf` 字段（`off` / `basic`（默认）/ `full`），也可以 `--perf full`。`basic` 记启动分段、卡顿、帧率（10 秒一条）、事件、首字、慢工具；`full` 连每条事件、每秒帧率、队列深度都记。
- **记了什么**：启动各段（启动器 / 壳进程 / 载入 / 首帧 / host 就绪）、界面主线程断档（一次断档一条，带当时是否在跑）、帧率、输出队列积压、每条事件画了多久、交互动作、从点发送到第一段可见输出、每轮的 delta 数与首字延迟、慢工具（≥5 s）、host 的 event loop 迟到、CPU / 内存采样（空闲时降频到 60 秒一条）。
- **三种「卡」分开记**：主线程心跳断档＝脚本占住了 UI 线程；帧率掉＝画得慢但主线程活着；队列变长＝ host 吐得快、界面消化不掉。只记其中一种会把原因误指到别处。
- **怎么看**：`pl perf`（默认最近 3 次启动）打印启动分解、卡顿/帧率/队列、每轮首字、慢工具和规则化建议；`--runs N` 看更多次，`--days N` 放宽时间窗（默认 7 天），`--dir` 换目录。建议只报「量确实超了」的项，并指向具体那一段（比如「启动到窗口 1.24s（壳进程 165ms · 载入 230ms）」），不写「建议优化性能」这种空话。

### 桌面窗口（`pl gui`）

新壳是 **C#（.NET Framework 4.8）+ WebView2 + React**：窗口进程只做三件事——开 WebView2、把 `ui-web/dist` 挂成虚拟站点、转发 host 的 NDJSON。没有 9501 行 PowerShell 要解释，实测冷启动到界面可用约 0.4s（旧壳 1.25–1.68s）。

界面按原 WPF 版一比一移植：自绘无边框标题栏（logo / 会话标题胶囊 / 技能插件 / 设置 / 最小化 / 最大化 / 关闭）、252px 可拖左栏、用户右侧蓝色气泡、轮时间线（状态行 + 思考条 + 工具聚合卡 + 步骤条 + 结论 + 自动验证 + 截图缩略图）、执行方案卡、提问索引条（悬停预览）、底部模型/权限/上下文菜单、设置面板（多供应商 / 模型表 / 拉取模型 / 看图 / 验证命令 / 日志目录）、附件缩略图与大图预览、代码块复制、会话拖拽移组与后台运行态提示。窗口拖动用 WebView2 的 NonClientRegion，缩放边由壳的 6px 边距处理。

```bash
npm run desk          # 构建 ui-web 并编译壳 → build/out/PackLeaderDesk.exe
npm run web           # 前端 dev server（改样式/交互时用）
node ui-web/scripts/bridge.mjs --session <id>   # dev 时把浏览器接到 host
```

- 界面通过 `history-index` 只拿「每轮摘要」，点开某一轮才用 `history-turn` 取事件正文；数据来自 `state.sqlite` 读模型（可重建），不再回放整份 JSONL。一轮的过程按 `segments` 分段渲染（过程 / 正文 / 插话），思考条与工具组可折叠。
- host 的每条事件带单调 `seq`；界面发现断档会发 `resync` 重新对齐。流式正文在 host 侧按 40ms 合批，IPC 行数降一个数量级。
- **排队消息条**：一轮跑着的时候直接回车，消息进队列而不是打断当前轮；本轮正常结束（不是取消 / 出错）后自动发队首。队列里的每条可以编辑、删除，或点「立即发送」改成插话（直接进当前上下文）。
- **斜杠命令**：`/compact` `/undo [轮次]` `/new` `/cost` `/mode <档位>` `/model <模型名>` `/help`，输入 `/` 出补全菜单。
- **思考等级**：模型名右侧的档位选择器（跟随模型 / 快速 / 标准 / 深入），切完立刻生效并写回 `config.json`；`auto` 表示请求里连 `reasoning_effort` 键都不出现，免得兼容端点遇到不认识的取值直接 400。host 侧命令 `set-reasoning`、回推事件 `reasoning-level`。
- **打开历史会话直接看最新内容**：进会话 / 切轮时先贴底，直到内容高度连续稳定约 300ms；用户自己滚一下、点一下或碰触屏就把滚动权交还，另有 4s 兜底超时，不会把人往上翻的时候硬拽回去。
- 审批卡三个按钮：允许一次 / 本会话允许 / 拒绝；提问卡支持选项 + 自定义补充回答 + 跳过。
- 附件：`＋ 附件`（系统文件框）、拖文件入窗、`Ctrl+V` 贴图；路径由壳拿（WebView2 的 `AdditionalObjects`），界面不碰文件系统。
- 会话：右键或 `⋯` 支持重命名 / 移到分组 / 取消分组 / 删除，也支持把会话直接拖到分组头上移组；侧栏搜索框跨会话全文搜索；后台运行的会话带圆点；轮卡上有「分叉」；记忆卡片可「撤销」。
- 列表与历史卡片做了 memo：流式增量只重画当前轮，不带着会话列表和已完成轮一起重渲染；空闲时不跑 rAF 轮询，空转 CPU 接近 0%。
- `pl gui --tray` 只进托盘不弹窗（开机自启用它），`pl gui --dev` 打开 DevTools；旧界面仍在，`pl gui --ps` 随时可回退。

### 旧界面（WPF / PowerShell，`pl gui --ps`）

- 左侧会话列表：分组（右键重命名 / 移到分组 / 取消分组 / 删除）、悬停露出垃圾桶图标删除（深色界面上 `×` 太像关窗口，所以换掉了）、当前会话删掉会自动新建一个
- 消息流 + Markdown 渲染、代码块卡片（右键复制 / 复制整段对话）、工具行 `⚙ read src/host.ts ✓ 1ms`
- 一轮的「思考 + 工具」画成时间线：顶部状态行、可折叠的思考摘要卡、按工具名聚合的折叠组，点某一行看这次的入参和结果
- 打开历史会话时，每一轮的过程默认收起，只留轮头（状态 + 工具汇总）和最后的结论，点轮头再展开；正在跑的那一轮照旧实时展开；收起的思考条只留一行摘要，正文要等点开那一条时才渲染
- `todo_write` 的结果画成「执行方案」清单卡片，带 `n/m` 进度
- 记忆卡片：本轮记下的事实直接显示，带「撤销」按钮，不用去翻 `memory/*.jsonl`
- 审批卡片（允许一次 / 本会话都允许 / 拒绝 / 看参数）+ 权限三档切换
- 设置面板：端点地址、API Key（端点不校验鉴权时可以留空）、模型名（可点「拉取」走 `GET {baseURL}/models`）、验证命令、模型是否支持看图；保存即生效
- 附件：`+ 附件` 按钮 / `Ctrl+V` 粘贴 / 拖拽入窗；图片可点开看大图。文本（≤120 KB）内联进上下文，图片走 `image_url`，其它只给路径和大小；所有附件先拷进 `<数据目录>/files/<会话id>/`
- 会话进行中可以「插话」：这句话直接落进当前上下文，模型下一步就能看到，不中断正在跑的工具
- 长会话按需分页加载历史（滚到顶部继续拉）、提问缩略索引可直接跳转；单条正文 / 思考超长时先画一段，点「展开」再画剩下的
- 本会话用量与缓存命中率、停止、换目录、新对话、↑↓ 翻输入历史；窗口尺寸与分栏宽度记在 `<数据目录>/ui-layout.json`（新壳不读它）

### 模型与超时配置

OpenAI 兼容流式适配器：`tool_calls` 按 index 分片聚合、`reasoning_content`、缓存命中统计（兼容多种字段名）、图片转 `image_url` parts、prompt token 兜底估算。失败默认重试 2 次，退避 `500ms × 3^(n-1)` 封顶 30s，只重试标了可重试的错误（429 / 5xx / 连不上 / 首字节超时）；401 这类配置错误与用户取消不重试，上下文溢出单独识别（413 / 400 / 422 加文案）并交给主循环压缩自救。

配置写在 `<数据目录>/config.json`（默认 `~/.packleader/config.json`），优先级 **命令行 / `PL_*` 环境变量 > config.json > 通用别名环境变量（`DEEPSEEK_API_KEY`、`OPENAI_API_KEY` 等）> 内置默认**——
别名只做兜底：机器上装着别的工具时它们常有值，压过 config.json 就会「拿别家的 Key 打这里配的端点」，开局一发 401：

```json
{
  "baseURL": "http://127.0.0.1:19790/v1",
  "apiKey": "sk-...",
  "model": "deepseek-flash",
  "reasoningEffort": "auto",
  "vision": true,
  "firstByteSecs": 120,
  "idleSecs": 180,
  "requestSecs": 900
}
```

| 字段 | 含义 | 默认 |
|---|---|---|
| `mode` | 权限档：`read-only` / `guarded` / `full`；界面上切过一次就记下来 | `guarded` |
| `verify` | 验证命令；留空＝自动识别 | 空 |
| `vision` | 模型能不能看图（开了才把图片作为 image part 发过去） | `true` |
| `reasoningEffort` | 思考等级：`auto`（不发 `reasoning_effort`，由服务端默认）/ `low` / `medium` / `high`；界面上在模型名右侧切，命令行从这份配置读 | `auto` |
| `firstByteSecs` | 请求发出到收到第一个字节（取值 5–3600） | 120 秒 |
| `idleSecs` | 流式输出中两段数据之间最长间隔（取值 5–3600） | 180 秒 |
| `requestSecs` | 单次请求整体上限（取值 30–7200） | 900 秒 |
| `perf` | 性能日志档：`off` / `basic` / `full` | `basic` |
| `logsDir` | 日志目录（工具调用流水、性能日志、界面运行日志都落这一处）；`PL_LOGS` 优先 | `~/.packleader/logs` |
| `providers` | 多个模型供应商（每项 `id` / `name` / `baseURL` / `apiKey` / `model` / `models` / `contextWindow` / `modelContextWindows`） | 无（单家时折算成 `p-default`） |
| `activeProvider` | 当前用哪一家 | 最后用的那家 |
| `skills` | 技能插件：`{ <id>: { enabled, config } }`；凭据只存这里，不进日志明文 | 全部未启用 |

超时项在界面上暂不暴露，手改 `config.json` 即可；别的字段在设置面板里都能改。长上下文一轮下来上下文十几万 token 时，服务端 prefill 就可能一两分钟才吐第一个字，所以默认放宽到 120 秒；网关更慢就写 300 / 600。界面上 Key 输入框永远留空，只显示 `sk-p…3456` 这类掩码。端点不校验鉴权（本地 llama.cpp、内网中转之类）时 `apiKey` 可以不填——请求里干脆不带 `authorization` 头，省得发一个空的 `Bearer `。

### 多个供应商：在对话框里换模型

`config.json` 可以写好几家（OpenAI 兼容就行），`activeProvider` 指当前这家；顶层 `baseURL` / `apiKey` / `model` 只是当前生效值的快照，换一家会跟着变：

```json
{
  "providers": [
    { "id": "p-default", "name": "DeepSeek 账号", "baseURL": "https://api.deepseek.com/v1", "apiKey": "sk-...", "model": "deepseek-chat" },
    { "id": "p-gw",      "name": "公司网关",     "baseURL": "http://127.0.0.1:19790/v1", "apiKey": "sk-...", "model": "deepseek-flash",
      "contextWindow": 200000, "modelContextWindows": { "deepseek-flash": 128000 } }
  ],
  "activeProvider": "p-gw"
}
```

对话框右下角的模型按钮点开就是一个菜单：顶上搜索框按名字过滤，下面按供应商分组，当前在用的那一行打 ✓，点任一行就切到「那家的那个模型」——立刻生效并写回 `config.json`，下一句就打到那家，不用重启。

每家拉过一次模型列表（菜单里一个模型都没有时点一下按钮就会去这家端点的 `/models` 拉，一家连不上不影响别家）后，结果记进这家的 `models`，下次打开菜单直接显示、不再等网络；菜单里列的是端点报的模型名，外加这家自己的当前 `model`。设置面板里拖「拉取模型」也走同一套缓存。

上下文窗口按四级回退取：模型表里给这个模型填的值 → 这家的 `modelContextWindows[模型名]` → 这家的 `contextWindow` → 按模型名猜（认 `128k` / `1m` 这类后缀）→ 默认 200k。界面上「已用 / 上限」的百分比就靠它，填错了只会让百分比不准，不影响请求。设置面板的模型表是草稿制：按上下文窗口（k）填值、从上游清单点选秒加、默认模型下拉，保存才落盘。

### 数据目录

默认 `~/.packleader`（`PACKLEADER_HOME` 可改）：

```
~/.packleader/
├─ sessions/<id>/session.jsonl    # 唯一真相：append-only 事件日志
├─ sessions/<id>/index.json       # 会话索引（轮次范围 / 提问位置 / 每条事件字节长度），列表页不必解析整份 JSONL
├─ sessions/<id>/meta.json        # 会话元信息（标题 / 分组 / 分叉来源），不进模型历史投影
├─ audit.sqlite (+ -wal/-shm)     # 投影：tool_calls / llm_calls / approvals / sessions
├─ state.sqlite (+ -wal/-shm)     # 界面读模型：sessions / events / turns / turns_fts（可重建）
├─ logs/tool-calls-YYYY-MM-DD.jsonl  # 工具调用的逐行流水（SQLite 不可用时也能查）
├─ logs/*-YYYYMMDD.jsonl          # 性能日志（launcher / ui / desk / host / node），logs/perf/ 为兼容目录
├─ ckpt/<session>/<turn>-<step>-<call>/   # 写前快照 + manifest
├─ files/<会话id>/                 # 附件副本
├─ memory/<cwd 指纹>.jsonl         # 长期记忆，按工作目录分文件
├─ skills/<id>/                   # 物化后的技能插件（SKILL.md + 脚本；server-ops 还带 vendor 的 ssh2）
├─ skills/.cred/*.json            # 技能凭据（只存本机，不进日志明文）
├─ shots/                          # 截图 PNG
├─ spill/<ts>-<sha>.log           # 被截断的完整输出
├─ ui-layout.json                  # 旧界面的窗口尺寸 / 分栏宽度
└─ config.json                    # 模型配置（含 API Key）
```

### 已知没做

全屏 TUI、内置 ripgrep、SEA 单文件分发；启动器的 perf 日志目录还没跟 `~/.packleader/logs` 统一。

---

## 二、启动方式

### 前提

- **Node ≥ 22.18**（直接用 Node 跑 `.ts`，不需要装依赖、不需要编译）
- Windows 上桌面窗口还要 .NET Framework 4.8 + WebView2 运行时（系统自带）；回退旧界面才需要 Windows PowerShell 5.1
- 用一个 OpenAI 兼容的模型端点

### 从源码启动

```bash
node src/cli.ts doctor          # 1) 自检：node 版本 / shell 解析 / 数据目录可写 / 端点可达 / 模型存在

export PL_API_KEY=sk-...        # 2) 配置模型（Windows cmd 用 set PL_API_KEY=...）
export PL_BASE_URL=https://api.deepseek.com/v1
export PL_MODEL=deepseek-chat

node src/cli.ts --mode read-only "这个仓库用什么构建？"   # 3) 只读试一下
node src/cli.ts --cwd D:/work/myproj "把 config.ts 里重复的校验抽成一个函数"   # 4) 让它改代码
node src/cli.ts gui             # 5) 打开桌面窗口
node src/cli.ts                 # 6) 交互模式

npm test                        # 跑测试（node --test，零依赖）
```

也可以不配环境变量，直接在窗口的设置面板里填端点 / Key / 模型（第一次启动没 Key 会自动弹出设置面板）。

装成全局命令：`npm link`（`bin` 里同时挂了 `pl` 和 `packleader`），之后用 `pl` 代替 `node src/cli.ts`。

### 从安装包启动

装到 `%LOCALAPPDATA%\Programs\PackLeader` 后，开始菜单 / 桌面点 `PackLeader.exe` 开窗口。
启动链路：`PackLeader.exe`（原生启动器，C#）→ 找系统 Node（版本低于 22.18 给中文提示，版本结果缓存）→ `node src/cli.ts gui` → WebView2 窗口；没给 `--cwd` 时用上次的工作目录。安装时勾了「开机自启」会写 `HKCU\...\Run` 的 `PackLeader` = `"<exe>" --tray`，开机只进托盘不弹窗。

### 环境变量

`PL_API_KEY` `PL_BASE_URL` `PL_MODEL` `PL_MODE` `PL_APPROVAL` `PL_SHELL` `PACKLEADER_HOME` `PL_REPL` `PL_VISION` `PL_PERF` `PL_LOGS`

也认这几个通用别名：`DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `OPENAI_API_KEY`（命令行与 config.json 的优先级都高于它们）。

---

## 三、打包方式

```powershell
npm run dist                                   # 构建，产物在 dist/
dist\PackLeader-Setup-0.1.0.exe                # 图形安装
dist\PackLeader-Setup-0.1.0.exe /S             # 静默安装
dist\PackLeader-Setup-0.1.0.exe --uninstall /S # 静默卸载
```

| 产物 | 大小 | 说明 |
|---|---|---|
| `dist/PackLeader-Setup-0.1.0.exe` | 12.47 MB | 安装包：自解压 + 开始菜单 / 桌面快捷方式 + 开机自启选项 + 注册卸载项，带安装界面，支持 `/S` 静默 |
| `dist/PackLeader-0.1.0-portable.zip` | 3.09 MB | 便携版：解压即用，双击 `PackLeader.exe` 开窗口 |

负载（`dist/stage`）134 个文件 / 12.39 MB，**不含 Node 运行时**，复用系统 Node。体积里约 9 MB 是 `server-ops` 技能 vendor 的 `ssh2` 里 node-gyp 留下的编译中间产物（`lib/protocol/crypto/build/` 下的 `.pdb` / `.obj` / `.iobj` / `.lib`），运行时不靠它们，目前还没从负载里剔掉。

- 构建脚本：`scripts/build-dist.ps1`（壳用 `scripts/build-desk.ps1`），只用系统自带的东西——`csc.exe`（.NET Framework 4.8）编译启动器 / WebView2 壳 / 安装包，图标脚本现画，负载用自定义容器（`payload.bin`，不压缩，省一个 Compression 引用）嵌进安装包，**不需要 NSIS / Inno / WiX**。
- 负载只带运行时需要的东西：`package.json` `README.md` `src/`（含 `src/skills/`，连 `server-ops` vendor 的 `node_modules/` 一起）`ui/` `desk/`（壳的 4 个文件）+ 编译好的 `ui-web/dist/`；`*.bak` / `*.orig` / `*.rej` / `*.map` / `*.log` / `*.pyc` / `__pycache__` 这类备份与调试残留会被跳过，不进包。
- 安装包的行为：先关掉正在运行的旧实例（否则覆盖安装 `IOException`）、文件被占用时改名再写、写 `HKCU` 卸载项、建开始菜单 / 桌面快捷方式、勾了自启就写 `--tray` 启动项。
- 卸载：应用和功能、开始菜单右键、或双击安装目录里的 `Uninstall.exe`（按「文件名 + 参数」识别，弹出的是卸载界面）。默认保留会话记录和 `config.json`，勾选「同时删除会话记录和配置」才清 `%USERPROFILE%\.packleader` + `%LOCALAPPDATA%\PackLeader`；自删除交给一个旁观 `Wait-Process` 的进程做。

体积取舍（想免装 Node 就得换方案）：

| 方案 | 安装包 | 前提 |
|---|---|---|
| 启动器 + 系统 Node（当前） | 12.5 MB | 需 Node ≥ 22.18 |
| Node SEA 单文件 | 30–33 MB | 无 |
| Rust / Tauri 重写引擎 | 9–12 MB | 无 |

当前这 12.5 MB 里约 9 MB 是 `ssh2` 的构建残留（`.pdb` / `.obj` 这些），把 `lib/protocol/crypto/build/` 从负载里剔掉就能回到 3 MB 出头的量级——这是后面最容易做的一笔瘦身，还没做。

---

## 四、使用方式

### 命令一览

| 命令 | 说明 |
|---|---|
| `pl "任务"` | 单次执行，完成后退出 |
| `pl` | 交互模式（`/exit`（也可 `/quit`） `/help` `/compact` `/cost` `/mode <m>` `/model <name>` `/undo` `/sessions`） |
| `pl --repl` | 强制交互模式（stdin 不是终端也行，便于脚本驱动） |
| `pl gui` | 打开桌面窗口；`--tray` 只进托盘，`--dev` 开 DevTools，`--ps` 强制旧界面 |
| `pl perf [--runs N] [--days N] [--dir <d>]` | 性能报告：启动分解 / 卡顿 / 帧率 / 首字 / 慢工具 + 规则化建议 |
| `pl doctor` | 自检：node 版本 / shell 解析 / 数据目录可写 / 端点可达 / 模型存在 |
| `pl audit [-n N] [--tool X] [--session <id>] [--cost] [--json]` | 审计账本：工具调用 / 成本 |
| `pl audit rebuild` | 从会话日志重建审计库 |
| `pl undo [--turn N] [--session <id>] [--force]` | 撤销某一轮的全部文件改动；不给 `--session` 就撤最近一次会话 |
| `pl sessions` | 列出历史会话 |
| `pl version` / `pl help` | 版本 / 用法 |

常用选项：`--cwd` `--mode` `--yes` `--deny` `--model` `--base-url` `--api-key` `--resume <id>` `--continue` `--data-dir` `--max-steps` `--json` `--repl` `--show-reasoning` `--no-verify` `--verify "<cmd>"` `--perf <off|basic|full>` `--logs-dir <d>`

输出颜色：非 TTY（管道 / CI）自动关色；交互终端里想关掉就设环境变量 `NO_COLOR=1`（`--no-color` 目前只是被解析，没有真正接进渲染）。

常用 npm 脚本：`npm start`（等价 `node src/cli.ts`）、`npm test`（`node --test test/*.test.ts`）、`npm run demo`、`npm run dist`、`npm run desk`、`npm run web`。`npm run typecheck` 需要 `tsc`，零依赖环境下不可用。

### 典型流程

```bash
pl doctor                                  # 先自检
pl --mode read-only "这个仓库用什么构建？"    # 只读问问，不改任何东西
pl --cwd D:/work/myproj "把 X 抽成函数"      # 改代码，每次写 / 执行都会问你
pl audit -n 10 --cost                      # 查账
pl undo --turn 3                           # 后悔
pl --continue "再确认一次"                  # 接着上次聊
```

### 交互模式的审批

行式界面（不是全屏 TUI）：横幅 → `›` 提示符 → 流式回答 → 工具行 `⚙ write hello.txt / ✓ 12ms`，需要写权限时插入审批框，逐条问 `[y]/[n]/[d]`：

```
┌ 需要确认 ──────────────────────────────
│ edit  edit 需要写权限
│ 修改 src/core/loop.ts  +12  −3
│ @@ -476,7 +476,9 @@
│         await session.append({ kind: 'approval/asked', ... })
│ -        decision = await broker.decide({
│ +        const preview = await this.previewFor(tool, call.args)
│ +        decision = await broker.decide({
│           reqId,
│ … 还有 6 行（按 d 看全部）
└────────────────────────────────────────
  [y] 允许一次   [n] 拒绝   [d] 看完整参数与 diff   (默认拒绝) y
```

写类工具（`write` / `edit`）在审批前会把要改的内容算一遍，卡片上直接给 diff：改几行、加了几行、删了几行。
新建文件标「新建」，改太大只给行数变化。算不出 diff（工具不支持 / 读盘失败 / 这次编辑注定失败比如多处命中）就退回只显示路径——
**预览失败绝不影响审批本身**。桌面窗口里同样的内容显示在审批卡上，默认折叠 18 行，点「展开剩余」看全部。

**Ctrl+C 不会杀进程**：模型跑到一半想停，按一次只中断当前这一轮，已完成的工具结果还在，会话文件是完整的（`--continue` 能续），
审批卡正等你输入时也一样立刻放行。空闲时按一次退出；被打断后再按一次才强退。
理由很直白——误按一次就把整段会话的收尾丢掉，比"多按一次"糟得多。

想自己走一遍：`node scripts/demo-repl.ts`（假模型，秒级，含审批 → `/undo` → `/sessions`）。

### 桌面窗口的日常用法

1. 右上角「设置」填端点 / Key / 模型，点「拉取」可列出端点真实存在的模型；顺手可以填验证命令、勾掉「模型支持看图」。保存立刻生效，不用重启。标题栏的插件图标是「技能插件」面板（启停 / 凭据 / 说明）。
2. 输入区左边 `+ 附件` 与目录按钮（点一下换工作目录），右边依次是模型、权限（只读 / 询问 / 完全）、发送。
3. 需要动文件时会弹审批卡片：卡上直接显示 diff（改哪几行、加删多少），再决定允许一次 / 本会话允许 / 拒绝。
4. 一轮跑着的时候再发消息：直接回车是**排队**（本轮结束后自动发出），队列条上点「立即发送」才是**插话**（直接进当前上下文，不打断正在跑的工具）；想彻底停下点「停止」。
5. 会话行右键可以重命名 / 移到分组；模型这轮写下的记忆会以卡片形式出现，带「撤销」；某一轮结果不对，点轮卡上的「分叉」从那一轮开新会话。
6. 本会话用量与缓存命中率显示在窗口里；新对话随时可用；`/compact` `/undo` `/cost` `/mode` `/model` 直接在输入框里打。

### 安全边界（请读）

- 这是**防手滑**，不是防恶意：越界保护靠路径白名单 + 审批，不是容器隔离。
- 提示注入是真实风险，模型读到的文件内容可能诱导它执行命令；缓解手段就是审批闸门，**不要把模式长期开在 `full`**。技能插件启用即免审批，等于把这类判断交给 `SKILL.md` 里的纪律与 `allowMutating` 门禁，启用前先看一遍它的说明。
- `~/.packleader` 里有会话记录、记忆、技能凭据和 API Key，别把它提交进仓库。
