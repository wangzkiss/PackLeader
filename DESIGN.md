# PackLeader：轻量单机 Agent 设计方案

> **文档状态（2026-12-10）**：本文已按 `v0.1.0` 的实际实现重写。原版是 v0.1 之前的选型稿（基于 DSH 插件树 / Cordis / Ink 的方案），其中 5 个新包、`cordis.patch.yml`、Ink TUI 等结论**已不成立**。
> 保留原方案的部分作为决策记录，见 §13「与 v0.1 设想的偏差」——那里解释了为什么最后没走插件树路线。
> 本文所有数字取自仓库源码与运行期实测，不取设计预期：`src/` 12707 行 / 29 个工具 / 266 个测试全绿。

---

## 1. 目标与非目标

### 1.1 目标

1. **单机、单进程、可审计**：一个 CLI 进程读完事，不依赖服务端、数据库服务、容器。
2. **零构建**：Node ≥ 22.18 直接跑 TypeScript，没有 bundler、没有编译步骤；核心链路零运行时依赖（唯例外是 `server-ops` 技能的 `ssh2`）。
3. **改代码要能看见**：动文件之前让人看到具体改哪几行，而不是只给一个路径。
4. **出错能收拾**：写前有快照、每步有审计、会话可续跑。
5. **轻**：核心不引入框架，模块之间靠 `interface` 组合，不靠依赖注入容器。

### 1.2 明确不做（边界即轻量）

| 不做 | 理由 |
|---|---|
| 多 agent 编排 / 并行子 agent | 单机个人助手，串行够用；并行会带来审批、审计、撤销的语义纠缠 |
| 常驻 daemon / 服务端模式 | 每次 `pl` 一个进程，退出即结束；GUI 通过子进程 NDJSON 通信 |
| 自己的向量库 / RAG | 检索靠 `grep` + 模型自己读文件；本地向量库是另一个产品 |
| 沙箱（容器/VM 级隔离） | 靠三档权限 + 审批 + 快照撤销，不承诺安全隔离；要在不可信代码上跑，请自己套容器 |
| 多用户 / 权限模型 | 是「一个人在自己电脑上的工具」，没有用户概念 |

---

## 2. 实现现状

| 项 | 实测值 |
|---|---|
| 版本 | `0.1.0`（`package.json`，`private: true`） |
| Node | `>= 22.18`（原生跑 `.ts`，`node:sqlite` 可用） |
| 运行时代码 | `src/` 37 个 `.ts`，12707 行，579 KB |
| 测试 | `test/` 35 个文件，266 个测试，6053 行 |
| 工具 | 29 个（内置 22 + `remember` + 技能 6，§7） |
| 技能 | 6 个（§8） |
| 事件类型 | 18 类（§5） |
| host 协议 | 31 个命令上行 / 39 种事件下行（§11.2） |
| CLI | 25 个参数 + 9 个子命令（§11.1） |
| GUI | `src/host.ts`（2337 行，31 个命令 / 39 种事件）+ `ui-web/`（5909 行 TS/TSX，20 个组件）+ `ui/PackLeader.ps1`（WPF 外壳） |
| 运行时依赖 | **1 个**：`ssh2`（仅 `server-ops` 技能用） |

> 注意：`src/skills/server-ops/node_modules/` 自带上依赖（10.1 MB），这是当前分发体积的主要来源，与「零依赖」的初衷有出入，见 §14.2。

---

## 3. 总体架构

三层，依赖单向向下，没有反转容器：

```
┌────────────────── 前端（可替换） ──────────────────┐
  src/cli.ts        终端行式界面 + REPL
  src/host.ts       NDJSON 网关（给 GUI）
  src/tui/*         渲染与终端审批
└────────────────────────┬───────────────────────────┘
                         │ 事件流 / Approver / QuestionBroker
┌────────────────────────┴───────────────────────────┐
  src/core/*        与界面无关的内核
  loop · session · policy · approval · audit
  checkpoint · compact · verify · diff · memory
  skills · settings · attach · redact
  readmodel · timeline · perf · perfreport
└────────────────────────┬───────────────────────────┘
                         │ Tool 契约（schema + run + previewOf）
┌────────────────────────┴───────────────────────────┐
  src/tools/*       内置工具（fs / shell / runtime /
                    screenshot / todo / memory / ask）
                    skills.ts：把 6 个技能注册成工具
└────────────────────────────────────────────────────┘
```

**关键约束**：`core/` 不 import `tui/`，也不 import `tools/` 的具体实现——它只认 `Tool` 接口。加一个前端（比如将来的编辑器插件）不需要动内核；加一个工具不需要动前端。

### 3.1 目录结构

```
src/
  cli.ts          714 行  参数解析、REPL、流式输出、审批接线
  host.ts        2337 行  GUI 网关：NDJSON over stdio，长驻会话
  core/
    loop.ts       998 行  agent 主循环：调模型 → 执行工具 → 验证 → 收敛
    session.ts    776 行  append-only 事件日志 + deriveMessages 投影
    tools.ts      110 行  Tool / ToolContext / ToolRegistry 契约
    policy.ts     108 行  三档权限与"这条调用要不要问"的判定
    skills.ts     388 行  技能发现、解析、按需注入
    memory.ts      96 行  长期记忆（陈述句一条一件）
    diff.ts       230 行  unified diff（审批预览用）
    verify.ts     107 行  自动识别并运行验证命令
    audit.ts      508 行  审计投影（JSONL 追加 + sqlite 读模型）
    checkpoint.ts        写前快照与撤销
    compact.ts           上下文压缩
    readmodel.ts         会话读模型（sqlite 索引）
    timeline.ts          时间线聚合
    approval.ts    47 行  审批契约与 broker
    redact.ts            密钥脱敏
    attach.ts            @文件 附件解析
    settings.ts          多供应商配置
    guard.ts             重复调用提醒（同一操作反复失败时打断循环）
    events.ts      71 行  18 类事件的定义与类型
    perf.ts / perfreport.ts   耗时统计与报告
  tools/          9 个文件：fs / shell / runtime / screenshot / todo / memory / ask /
                  skills.ts（660 行，把 6 个技能注册成工具）
  skills/         6 个技能：各自的 SKILL.md + 内嵌脚本
  tui/            render.ts（170 行）+ approval.ts（98 行）
ui-web/           Vite + React 前端（20 个组件）
ui/               WPF 外壳（PowerShell + WebView2）
scripts/          打包与演示（build-dist / build-desk / demo / install ...）
test/             35 个测试文件
```

---

## 4. 为什么没有插件树

原方案打算复用 DSH 的 Cordis 插件树（`cordis.patch.yml` 声明式装配、5 个新包挂进去）。实际实现放弃了，理由按重要性排序：

1. **装配复杂度换不来收益**：插件树解决的是「多方扩展、运行时热插拔」。本项目所有工具都是自己写的、都要经过审批与审计——没有第三方扩展需求，插件树只增加一层间接。
2. **审计需要确定性**：审批、审计、撤销都要求「哪一步、哪个参数、谁批的」完全可枚举。声明式装配让调用链变长，排查一次越权要多读两层配置。
3. **零构建是硬约束**：Cordis 需要构建产物与 `cordis.patch.yml`；直接把 `.ts` 丢给 Node 跑，就无法使用需要编译期代码生成的框架。
4. **体积**：DSH 核心 15 个包 + react/ink 约 11 MB 源码，而本项目内核只有 579 KB。

替代物是**两个极小的契约 + 一个目录约定**：

- `Tool`（`core/tools.ts`）：`{ name, schema, permission, run, previewOf? }`
- `Approver` / `QuestionBroker`（`core/approval.ts`）：前端实现这两个接口即可接入任何界面
- 技能三件套（`SKILL_DEFS` 声明 + `SKILL.md` + 脚本）：加目录即在，见 §8

---

## 5. 会话与事件：单一事实来源

会话是**一条只追加的事件流**，不是「消息数组 + 补丁」。落盘为 `~/.packleader/sessions/<id>/session.jsonl`，一行一个事件，首行是 `session/start`：

```json
{"seq":1,"at":1796907375095,"kind":"session/start","id":"s-mxhk988m-xngs","cwd":"…","mode":"guarded","model":"deepseek-chat","baseURL":"…","version":"0.1.0"}
```

同目录还有 `meta.json`（轻量元信息，列表页不用读全量流）与 `index.json`（轮次索引）。

18 类事件（`core/events.ts`），按语义分四组：

| 组 | 事件 | 作用 |
|---|---|---|
| 生命周期 | `session/start`、`turn/start`、`turn/end`、`step/start`、`step/end` | 会话 → 轮次 → 步骤三级骨架 |
| 对话 | `user/message`、`assistant/message`、`context/snapshot`、`llm/usage` | 用户输入、模型回复、上下文快照、token 用量 |
| 工具 | `tool/call`、`tool/result` | 调用与结果（成败都在 result 里，附错误文本） |
| 治理 | `approval/asked`、`approval/decided`、`verify/start`、`verify/end`、`compaction/summary`、`memory/saved`、`memory/undone` | 审批、自动验证、压缩摘要、记忆写入与撤销 |

三条设计约束：

1. **append-only**：任何「修改历史」都是新事件，不改旧行。删会话是删文件，不是打补丁。
2. **投影可重算**：发给模型的 `messages` 由 `session.deriveMessages()` 从事件流算出。压缩（`compact`）、撤销（`checkpoint`）、续跑（`--continue`）都只是改变投影规则，不动原始事件。
3. **回放一致**：GUI 加载历史 = 重放事件流，因此 CLI 与 GUI 看到的是同一份事实。

---

## 6. 权限与审批

### 6.1 三档权限

| 模式 | 读 | 写 / 执行 | 典型用途 |
|---|---|---|---|
| `read-only` | ✅ | ❌ 一律拒绝 | 代码评审、线上排查 |
| `guarded`（默认） | ✅ | 逐条问 | 日常 |
| `full` | ✅ | 不问 | 批处理、CI（配 `--yes` / `--deny`） |

判定在 `core/policy.ts`，输入是工具声明的 `permission`（只有 `read` / `write` 两档）+ 模式 + 已授权的会话级白名单，输出「放行 / 需要问 / 拒绝」。**工具自己不做权限判断**——这样新增工具不会漏判。

危险命令由 `policy.dangerOf()` 与工具可选的 `dangerOf()` 钩子共同识别（`rm -rf`、`git push --force`、`kubectl delete` 等）。两条容易被忽略的规则：

1. **`full` 档遇危险命令仍会问一次**——放开的只是常规写操作，不是"删库不眨眼"。
2. **会话级允许不缓存危险命令**：只对「同工具 + 同目标」的常规操作生效，工具级危险永远一次一确认。

### 6.2 审批前 diff 预览

写类工具（`write` / `edit`）实现 `previewOf(args)`，在弹审批**之前**算出「这次会改成什么」：

```
┌ 需要确认 ──────────────────────────────
│ edit  edit 需要写权限
│ 修改 src/core/loop.ts  +12  −3
│ @@ -476,7 +476,9 @@
│ -        decision = await broker.decide({
│ +        const preview = await this.previewFor(tool, call.args)
│ +        decision = await broker.decide({
│ … 还有 6 行（按 d 看全部）
└────────────────────────────────────────
  [y] 允许一次   [n] 拒绝   [d] 看全部   (默认拒绝)
```

三条自我约束写在 `core/diff.ts` 里：

1. **绝不抛异常**：预览生成失败一律退回「只显示路径」，审批照常进行——预览是锦上添花，不能成为新的失败点。
2. **有上限**：单侧超 20000 行只给行数变化；输出超 120 行截断但仍给完整增删计数；DP 规模超 400 万格降级成整段替换。
3. **预览与执行同源**：`edit` 的 `previewOf` 与 `run` 共用同一份 `planEdit()`，否则卡上显示的位置迟早会和实际改的位置对不上。

`previewOf` 是 `Tool` 的可选成员，没实现的工具自动退回旧样式（只显示参数摘要）。

---

## 7. 工具（29 个）

权限只有 `read` / `write` 两档（`core/types.ts` 的 `Permission`）——"执行命令"归入 `write`，因为它的后果与写文件同级。

| 域 | 工具 | 权限 |
|---|---|---|
| 文件 | `read`（支持 ranges 多段）、`write`、`edit`（唯一命中或 replace_all）、`glob`、`grep`、`list`、`find`、`outline`、`stat`、`hash`、`move`、`remove` | read / write |
| 执行 | `shell`（Windows 走 PowerShell，`PL_SHELL` 可覆盖） | write |
| 系统 | `processlist`、`netprobe`、`sysstat`、`waitfor`、`screenshot`、`view_image` | read |
| 日志 | `logtail`（自动认 UTF-8/UTF-16/GBK） | read |
| 协作 | `todo_write`、`ask`、`remember` | read |
| 技能 | `archery`、`dbx`、`devops`、`eo`、`jumpserver`、`server-ops`（§8） | write |

内置 22 个由 `createDefaultTools` 直接注册（文件 12 + 执行 1 + 系统 6 + 日志 1 + 协作 2）；`remember` 与 6 个技能工具在传入 `dataDir` / `skills` 时追加，运行期实测共 29 个。

设计要点：

- **工具描述即提示词**：`schema` 里的说明会被拼进 system prompt。改描述等于改模型行为，也因此要让描述稳定（改一次 prompt cache 失效一次）。
- **写操作幂等**：`edit` 要求 `old` 唯一命中，多处命中直接报错并列出每处相邻行；不做「猜你想改哪个」。
- **错误要能自纠**：`edit` 找不到原文时给出「最接近的第几行、第几列开始不同」，而不是只说「没找到」——否则模型只会把同一段再抄一遍。
- **业务工具默认只读**：`archery` / `dbx` 在脚本层拒绝非 SELECT，DDL/DML 引导走人工工单；修改类命令要 `allowMutating=true`，且「同意过 A 不代表同意 B」。

---

## 8. 技能（渐进披露）

技能不是插件，是**声明 + 文档 + 脚本**三件套：

```
src/skills/<id>/
  SKILL.md         给模型读的用法说明（UTF-8）
  <name>.mjs       零依赖 Node 脚本，真正的执行者（entry）
```

技能元信息集中在 `core/skills.ts` 的 `SKILL_DEFS` 数组里声明（不是 YAML frontmatter）：`{ id, title, summary, tool, files, entry, fields }`。其中 `fields` 描述凭据表单（key / label / placeholder / defaultValue），设置面板据此渲染——这也是"凭据只在设置面板配置"能落地的原因：UI 与脚本读同一份字段定义。

```
src/skills/
  archery/      生产库只读查询
  dbx-mcp/      开发/测试库访问
  devops/       Redmine 问题管理
  eo-deploy/    能效后端打包发版
  jumpserver/   堡垒机命令执行
  server-ops/   开发/测试环境 SSH 直连
```

> 目录名是技能 id（`dbx-mcp` / `eo-deploy`），注册成工具时是 `dbx` / `eo`——差别来自 `SKILL_DEFS` 里的 `tool` 字段。

加载策略是**渐进披露**：启动时只把每个技能的 `name` + 一句话描述注入 system prompt（几十字），模型需要用时才读完整 `SKILL.md`（几千字）。这样 6 个技能不会一上来就吃掉几万 token 上下文。

**技能怎么变成工具**：`src/tools/skills.ts`（660 行）把每个技能注册成一个工具，工具本身只做三件事——拼子命令、递凭据、把输出带回来（`spawn` 零依赖的 Node 脚本，不经过 shell 拼接）。安全门禁在**脚本层**，不在工具层：

- `archery` / `dbx` 只放行 `SELECT` / `SHOW` / `DESC` / `EXPLAIN`，多语句与写操作直接退出码 3（脚本拒绝，不靠模型自觉）
- 修改类命令（`rm` / `mv` / 重启 / `kubectl delete` …）要求 `allowMutating=true`，「同意过 A 不代表同意 B」
- 生产与测试环境走不同通道（`archery` / `jumpserver` vs `dbx` / `server-ops`），文档里写死，避免混用

加技能就是加目录：`src/skills/<name>/SKILL.md` + 可选脚本，无需改内核。凭据说明只写「在设置面板配置」，仓库里不存任何密钥。

---

## 9. 上下文、记忆与快照

| 机制 | 文件 | 做法 |
|---|---|---|
| 上下文压缩 | `core/compact.ts` | 接近上限时把早期事件压成摘要事件；原始事件不删，投影时以摘要取代旧段 |
| 长期记忆 | `core/memory.ts` | `~/.packleader/memory/`，一条一句话陈述句；跨会话注入，不占会话事件流额度 |
| 写前快照 | `core/checkpoint.ts` | 每次写文件前存原内容到 `~/.packleader/ckpt/`，可 `pl undo --turn N` 按轮次回滚 |
| 会话读模型 | `core/readmodel.ts` | sqlite 索引会话元信息，`--continue` / 列表查询不扫全量 jsonl |
| 时间线 | `core/timeline.ts` | 把事件流聚成「轮次 → 步骤 → 工具」供 UI 展示 |

压缩与记忆的边界很清楚：**压缩是丢掉过程、保留结论；记忆是跨会话的结论**。两者都不改原始事件，因此都能重算。

---

## 10. 自动验证（改完就跑，跑完回灌）

`core/verify.ts` 在文件改动后自动识别并运行验证命令：`npm test` / `pnpm test` / `yarn test` / `cargo test` / `go test` / `pytest`。识别依据是锁文件 + `package.json` 的 `test` script，可用 `--verify <cmd>` 指定、`--no-verify` 关闭。

验证失败时把**输出尾部**回灌给模型继续修，形成「改 → 验 → 修」闭环，而不是等用户自己发现。

一个踩过的坑（已在代码注释里写明原因）：Windows 上命令是在 PowerShell 里跑的，而 PATH 里的 `npm` 会被解析成 `npm.ps1`；执行策略为 `Restricted`（默认）时脚本被拒绝，`npm test` 永远 exit 1。后果不是「少验证一次」，而是**把假的失败输出回灌给模型，让它去改本来对的代码**。修法是执行 `npm.cmd`，显示名仍是 `npm test`：

```ts
interface Verifier {
  label: string      // 展示用：npm test
  command?: string    // 执行用：npm.cmd test（Windows）
  reason: string      // 为什么跑这个
}
```

---

## 11. 双前端

同一内核，两种外壳，契约是 `Approver` / `QuestionBroker` / 事件流。

### 11.1 终端（`src/cli.ts` + `src/tui/`）

行式界面（不是全屏 TUI）：横幅 → `›` 提示符 → 流式回答 → 工具行 `⚙ write x.txt / ✓ 12ms` → 需要写权限时插入审批框。审批默认拒绝（空回车 = 拒），避免手快放行；`d` 展开完整参数与完整 diff。**刻意不提供 allow-always**——一次性授权是这套安全模型的地基。

25 个参数，脚本/CI 友好的部分：

```
--json                 事件流 NDJSON 输出
--repl                 stdin 非终端时也进交互（脚本驱动）
--mode read-only|guarded|full
--yes / --deny         自动放行 / 一律拒绝
--resume <id> / --continue
--verify <cmd> / --no-verify
--show-reasoning
--model / --api-key / --base-url / --max-steps / --root / --cwd / --data-dir
--perf / --cost / --session / --turn / --ps / --runs / --tray / --dev / --force
```

9 个子命令：`run`（默认，单次执行）、`audit`（看审计）、`undo`（按轮次撤销）、`sessions`（列会话）、`doctor`（环境自检）、`perf`（耗时报告）、`gui`（起桌面窗口）、`help` / `version`。

### 11.2 桌面（`src/host.ts` + `ui-web/` + `ui/PackLeader.ps1`）

`host.ts` 是一个长驻子进程，通过 stdio 上的 NDJSON 与 GUI 通信（stdin 命令、stdout 事件，一行一个 JSON）：

- **上行 31 个命令**：`task` / `approve` / `abort` / `mode` / `model` / `use-model` / `list-models` / `config` / `config-active` / `load-config` / `provider-add` / `provider-remove` / `provider-use` / `cwd` / `list-dirs` / `new-session` / `load-session` / `list-sessions` / `delete-session` / `rename-session` / `fork-session` / `group-session` / `history-slice` / `history-turn` / `history-index` / `search-sessions` / `rebuild-readmodel` / `skills-list` / `skills-save` / `undo-memory` / `ping`
- **下行事件**：文件头声明 17 种核心事件（`ready` / `turn-start` / `step` / `text` / `reasoning` / `assistant-end` / `tool-start` / `tool-end` / `approval` / `usage` / `turn-end` / `sessions` / `history-slice` / `config` / `config-loaded` / `notice` / `error`），代码中共 39 种（含细分状态）。

WPF（`ui/PackLeader.ps1`）只做两件事：开窗口、托管 WebView2。界面本体是 `ui-web/` 的 React 应用，20 个组件按职责拆：`Sidebar` / `IndexRail`（会话与轮次导航）、`TurnCard` / `LiveTurnCard` / `TurnTimelineFlow`（轮次与时间线）、`ToolGroup`（工具行聚合）、`Cards`（审批卡 + 提问卡，含 diff 预览）、`Composer` / `QueuedMessagesBar`（输入与排队）、`SettingsPanel` / `SkillsPanel` / `SessionDialog` / `FolderPickerDialog`（设置与选择）、`ThinkingBar`（思考流）。

两前端的差异只允许出现在**表现层**：桌面能「本会话允许」，终端只有「允许一次」——这是有意的，桌面有更长的会话上下文，终端更偏向一次性命令。

---

## 12. 数据目录与审计

```
~/.packleader/
  config.json      供应商、模型、默认模式（多供应商，切 baseURL 不丢 Key）
  sessions/<id>/
    session.jsonl  事件流（唯一事实来源，append-only）
    meta.json      轻量元信息（列表用）
    index.json     轮次索引（跳转用）
  ckpt/            写前快照
  memory/          长期记忆
  files/           @附件与落盘的大输出
  logs/            运行日志
  skills/          用户自装技能
  audit.sqlite     审计读模型（投影，含 -wal/-shm）
  state.sqlite     会话状态（投影）
```

审计双写：**JSONL 追加为事实，sqlite 为查询投影**。sqlite 只是索引，删掉能由 `sessions/*.jsonl` 重建——审计数据不依赖数据库。写入前过 `core/redact.ts` 脱敏（`sk-…`、Bearer token 等），避免 Key 在日志里长期留存。

---

## 13. 与 v0.1 设想的偏差（决策记录）

| v0.1 设想 | 实际做法 | 为什么改 |
|---|---|---|
| 复用 DSH 的 Cordis 插件树 + 5 个新包 | 单包内模块化，`interface` 组合 | §4：无第三方扩展需求；审计要确定性；零构建与代码生成框架冲突 |
| Ink（React for CLI）做 TUI | 手写行式渲染（`tui/render.ts` 171 行） | Ink 需要 React + 构建；行式界面在管道/CI 里更乖 |
| 直接依赖 DSH 的 `user-approval` / `permission-presets` | 自写 `policy.ts` + `approval.ts`（共 155 行） | 权限判定要能被工具清单驱动，且要加 diff 预览与危险命令标注 |
| `audit.sqlite` 作为审计主存储 | JSONL 为事实 + sqlite 为投影 | 数据库损坏/迁移不该让审计丢失；纯文本可 git diff、可 grep |
| 计划 5 个包拆分 | 1 个包（`packleader`），按目录分层 | 拆分是为了多方发布，本项目没有多方 |
| NSIS/SEA 打包为默认发行 | npm 全局包 + 可选 SEA + WPF 桌面壳 | 见 §14：Node 地板 30 MB，先验证产品价值 |

**保留成立的部分**：§14 的体积地板分析（Node vs Rust）在原方案里就是核心结论，现在依然成立，故整节保留。

---

## 14. 发行体积

### 14.1 三种形态

| 形态 | 下载 | 装后磁盘 | 前置依赖 |
|---|---|---|---|
| npm 全局包（不自带 Node） | **≈ 1.2 MB**（`src` 579 KB + `ui-web/dist` 590 KB，不含技能自带依赖） | ≈ 12 MB（含 `server-ops` 的 `node_modules`） | 用户已有 Node ≥ 22.18 |
| SEA 单文件 exe / NSIS | **32–36 MB** | 95–105 MB | 无 |
| 7z SFX（LZMA2 替代 NSIS） | **29–32 MB** | 95–105 MB | 无 |
| Rust 重写（Kite 路线） | **6–10 MB** | 15–25 MB | 无 |

### 14.2 当前体积构成（实测）

| 组成 | 体积 | 说明 |
|---|---|---|
| `src/`（37 个 `.ts`） | 579 KB | 内核 + 29 个工具 |
| `ui-web/dist`（3 个文件） | 590 KB | 打包后的 JS + CSS |
| `src/skills/server-ops/node_modules` | **10.1 MB** | `ssh2` + 传递依赖，体积主要来源 |

**待处理的偏差**：`server-ops` 技能把依赖装进了自己的目录，使「装后磁盘」比设计预期大一个数量级。两条路：把 `ssh2` 提为可选依赖（用到才装），或把该技能降级为「用户自装」而不随包分发。这是当前最该收的一笔技术债。

### 14.3 Node 地板：为什么做不到 9 MB

`node.exe`（Node 24 随附版）单文件 89.2 MB，LZMA 压缩后 ≈ 30.8 MB——这是不可逾越的地板，**Node 永远做不到 9 MB**。

Kite 能到 9 MB 靠三个前提，缺一不可：

1. Rust 静态二进制，无运行时（V8/CLR/JVM 一个都没有）
2. Tauri 用系统 WebView2，不打包 Chromium
3. NSIS LZMA solid：27.45 MB payload → 9.16 MB（2.9:1）

Node 路线只能满足第 3 条。原方案的 105 MB 测算里，`node.exe` 占 89 MB，其余全部加起来不到 16 MB——所以「优化依赖体积」对总包几乎没有意义，唯一有意义的动作是**决定要不要自带 Node**。

> 反向提醒：Kite 的 9 MB 依赖目标机已装 WebView2。Windows 10 1803+ 通常自带，但干净的 Server / LTSC 镜像缺 WebView2 时，实际安装体积要再加 40–100 MB。所以「9 MB」并不完全等于「轻」。

### 14.4 如果 9 MB 是硬指标

只有一条路：**Rust 重写**。参考 Kite 的规模，核心 17.75 MB + 无 WebView 的 TUI ≈ 3–5 MB → 安装包 8–10 MB；代价是 agent loop / 事件日志 / 审批流水线 / 压缩全部自己写，40–55 人日。

折中路线（当前选择）：先以 Node 形态验证产品价值，确认值得再做重写。届时 `core/` 的模块边界（事件流、Tool 契约、三档权限）可以直接映射成 Rust 的 trait 装配——**这也是当初坚持不用插件树的额外收益：边界是显式的，可迁移**。

---

## 15. 测试与验收

```
node --test "test/*.test.ts"     # 266 个测试，35 个文件，当前全绿
npm --prefix ui-web run build    # tsc --noEmit + vite build
```

测试策略：**测行为，不测实现**。关键验收点：

| 领域 | 验收方式 |
|---|---|
| 会话 | append-only 不变式、`deriveMessages` 投影重算、压缩后仍可回放 |
| 审批 | 三档模式下的放行/拒绝矩阵、会话级白名单、`--deny` 下不留副作用 |
| diff | 单行改动只显示一行、CRLF 不误判整篇、超限截断但计数完整、预览绝不落盘、`edit` 预览与执行结果一致 |
| 工具 | `edit` 多处命中/未命中的报错质量、`read` ranges 行号准确、CRLF 与 BOM 处理 |
| 验证 | 失败一次 → 回灌 → 改对后通过（端到端） |
| 审计 | 脱敏生效、JSONL 可重建 sqlite |

`tsc --noEmit` 只在 `ui-web/`（有 `node_modules`）里跑得通；根目录没有 `typescript` 依赖，改根源码只能靠测试与回读校验——这是「零依赖」换来的一处真实代价。

---

## 16. 风险与取舍

| 风险 | 现状 | 缓解 |
|---|---|---|
| 模型误改代码 | 靠审批 + diff 预览 + 快照 | 三档权限；写前快照可撤销；验证回灌 |
| 越权执行 | 危险命令识别 + 业务工具 `allowMutating` | 默认 `guarded`；`read-only` 在 CI/线上强制 |
| 审计缺失 | 事件流 + 审计投影 | append-only + 可重算，sqlite 坏了也不丢 |
| 密钥泄漏 | `redact.ts` 在写入前脱敏 | 上游配置只存本地，文档不存密钥 |
| 上下文爆掉 | 压缩 + 渐进披露技能 | 技能只注入描述；压缩不动原始事件 |
| 分发体积 | 10 MB 来自技能自带依赖 | 见 §14.2，待收 |
| Windows 环境差异 | PowerShell 解析、`.ps1` 策略、CRLF、BOM、路径分隔符 | 均已在代码与测试中显式处理（§10 的坑即一例） |

取舍原则：**安全相关的默认值一律取严**（默认拒绝、默认 `guarded`、只读工具不做写操作、业务工具默认只读），**体验相关的默认值允许后悔**（一次授权即可、预览失败降级、压缩可回放）。

---

## 17. 附：术语

| 词 | 含义 |
|---|---|
| 轮次（turn） | 一次用户输入到模型收敛（`turn/end`） |
| 步骤（step） | 轮次内的一次模型调用 + 其后的工具执行 |
| 技能（skill） | `SKILL.md` + 可选脚本，按需注入的知识包 |
| 快照（checkpoint） | 写文件前的原内容备份，可撤销 |
| 投影（projection） | 由事件流算出、可随时重算的派生数据（messages、sqlite 索引） |
| `previewOf` | 工具给出的「这次改动会发生什么」，用于审批预览 |

---

*本文依据仓库实际源码（`src/` 12707 行、`test/` 35 个文件）重写于 2026-12-10，替代 v0.1 选型稿。文中的行为描述均可在对应文件里找到出处；体积与行数为实测值。*
