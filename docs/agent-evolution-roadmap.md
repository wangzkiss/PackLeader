# PackLeader Agent 能力演进与架构加强设计文档

> **基线版本**：分支 `2.2` · 提交 `269bda2`（2026-12-24）  
> **文档目标**：基于当前最新源码的深度审计，识别 PackLeader 在 Agent 认知推理、工具与生态、安全与成本治理、多执行器融合以及工程可维护性上的关键短板，给出可落地的系统设计与分阶段演进规划。  
> **架构前提**：严格延续 PackLeader 的核心基因——**Node.js ≥ 22.18 原生 TS、零重型运行时依赖、单进程低开销、Prompt Cache 友好、append-only 事件溯源、本地优先**。

---

## 一、现状评估：已具备的坚实底座

截至 `269bda2`，PackLeader 已从早期「文件 + Shell」轻量助手演进为功能相当完整的单机桌面 Agent，以下底座已较成熟，后续规划将直接复用而非推倒重来：

| 维度 | 当前已落地能力 | 核心代码落点 |
|---|---|---|
| **事件溯源与存储** | append-only `session.jsonl` 唯一真相 + SQLite 读模型/审计模型 + FTS5 中英文会话检索 | `src/core/session.ts`、`src/core/readmodel.ts`、`src/core/audit.ts` |
| **主循环与护栏** | 只读并发/写串行分批执行、步数预算提前预警、`RepeatToolGuard` 连续/周期打转提醒、空参数熔断、插话边界安全落盘 | `src/core/loop.ts`、`src/core/guard.ts` |
| **缓存友好上下文压缩** | `context/snapshot` 哈希去重保静态 `systemPrompt`；80% 窗口水位 pre-step 两阶段压缩（无模型 `compaction/prune` + 复用前缀 8 段式 `compaction/summary`） | `src/core/compact.ts`、`src/core/loop.ts` |
| **验证闭环与撤销** | 改文件后自动探测 `npm/cargo/go/pytest/novel` 测试并识别假失败；写前 `Checkpoints` 快照与冲突检测 | `src/core/verify.ts`、`src/core/checkpoint.ts` |
| **多模型与 CLI 执行器** | HTTP 三协议适配（OpenAI Chat / Responses / Anthropic）+ 可插拔 `ExternalTurnRunner`（Codex CLI、Antigravity ACP 双向审批/实时插话/历史回放） | `src/llm/openai.ts`、`src/llm/adapters.ts`、`src/llm/runner.ts`、`src/llm/agy-acp.ts` |
| **工具与扩展生态** | 35+ 内置工具、10 个零 Python 依赖内置技能、通用 MCP（Stdio + Streamable HTTP）、后台作业 `JobManager`、SSRF 防护（含 pinned lookup 防 DNS rebinding） | `src/tools/*`、`src/core/mcp.ts`、`src/core/skills.ts`、`src/tools/jobs.ts` |
| **双端体验与可观测性** | CLI + C# WebView2 深曜黑桌面壳、多会话并发隔离、用量统计看板、三层进程性能遥测 `perf` | `src/host.ts`、`src/core/usage.ts`、`src/core/perf.ts`、`ui-web/` |

---

## 二、核心短板深度诊断（基于最新代码证据）

按对 Agent 实战效果、安全性、成本与长期演进的影响，梳理出 **8 大核心短板**：

### 1. 缺少项目级规范自动发现与「计划-执行」分离模式
- **代码证据**：`src/host.ts:1034-1040` 中 `runtimeContext` 仅拼接了 `MemoryStore`、`skillsContext` 与 `mcpManager.describeForContext()`，未自动发现项目仓库内的 `AGENTS.md` / `CLAUDE.md` / `.packleader/rules/*.md` 或项目自定义命令；权限档位只有 `read-only / guarded / full`（`src/core/policy.ts`），无独立的 **Plan Mode**。
- **实际痛点**：
  - 每次进入新仓库都要靠人重复口述编码规范、目录约定、构建与发布禁忌；
  - 面对大型重构任务时，模型容易边看边改，缺少「只读调研 → 输出结构化方案 → 人工评审批注 → 一键切换执行」的安全闸门。

### 2. 工具全量静态注入导致严重的 Token 税与选型噪声
- **代码证据**：
  - `src/tools/index.ts:55-64` 将 35+ 内置工具、全部内置技能工具（**即使技能未启用也注册进 `ToolRegistry`**）以及全部已连接 MCP 工具统一注册；
  - `src/core/loop.ts:288`（`tools.describe()`）和 `src/core/loop.ts:986`（`tools.schemas()`）每次 LLM 请求都会把**全部工具定义完整塞入请求体**。
- **实际痛点**：当用户挂载 3~5 个 MCP 服务（50~100 个工具）时，单次请求光工具定义就消耗 **8k~25k tokens**，既推高首字节延迟与账单，又显著降低模型的工具选择准确率。

### 3. 子代理能力停留在「同步阻塞 + 强制只读 + 黑盒等待」
- **代码证据**：`src/tools/subagent.ts` 与 `src/host.ts:340-366` 当前仅支持同步 `await subAgent.runTurn(task)`，硬编码强制 `read-only` + `noApproval: true`，跑完即删临时会话，且不向 UI 推送任何中间进度。
- **实际痛点**：
  - 无法派发**并行异步调研/开发任务**，父会话被长时间卡死且前端无进度反馈；
  - 无法让子代理在独立 `git worktree` 中安全执行代码修改与测试，也无法中途向子代理补充指令或提前打断；
  - 缺乏内置角色预设（如 `explorer` / `reviewer` / `coder` / `debugger`）与分角色工具集裁剪。

### 4. 长期记忆停留在「纯文本全量截取」，缺少相关性检索与生命周期治理
- **代码证据**：`src/core/memory.ts` 采用纯 JSONL 行存储，仅支持归一化/子串包含去重（`isDuplicateMemory`）；`src/host.ts:905-925` 仅将全部记忆截取尾部直接拼进 `runtimeContext`，超长即静默截断丢弃。
- **实际痛点**：
  - 项目长期使用积累上百条记忆后，早期关键架构决策会被挤出截断窗口，而与当前任务无关的旧偏好仍在每轮白白消耗 token；
  - 仓库内明明已在 `src/core/novel-search.ts` 和 `src/core/readmodel.ts` 中成熟落地了 Node 22 原生 `node:sqlite` FTS5 中文 bi-gram 检索，却未复用到 `MemoryStore`；
  - 缺少记忆分类、关联路径、失效 TTL 与冲突更新机制。

### 5. 代码理解、联网搜索、交互终端与事件自动化存在明显工具缺口
- **代码证据**：
  - **无语义代码导航**：`src/tools/fs.ts:896-980` 的 `outline` 仅靠行级正则匹配，无法获取精准类型报错（Diagnostics）、跳转定义（Definition）或全仓引用查找（References）；
  - **缺联网搜索与动态网页交互**：`src/tools/web.ts` 仅有静态 HTTP `web_fetch` + 正则 `htmlToText`，缺少 `web_search`，且遇到 SPA/JS 渲染页面几乎无法读取；
  - **无交互式终端输入**：`src/tools/shell.ts` 与 `src/tools/jobs.ts` 支持后台输出读取，但不支持向运行中的作业写入 `stdin`（无法操作交互式 CLI / 调试会话）；
  - **缺结构化 Git 工具与 Hooks / 定时触发器**：Agent 操作 Git 仍需手拼 PowerShell 命令（易踩引号与 stderr 假失败）；也缺少生命周期钩子（`PreToolUse`/`PostToolUse`/`Stop`）和基于托盘常驻的定时巡检任务（Schedule）。

### 6. 安全边界、撤销完备性、Prompt Caching 与成本熔断存在盲区
- **代码证据**：
  - **审批粒度过粗且无法持久化规则**：`src/core/loop.ts:703` 的 `allowKey` 为 `${tool.name}:${targets[0] ?? cmdText.slice(0, 120)}`——同意了 `git status` 不能放行 `git diff`，且仅存于内存 `Set`，不支持细粒度前缀/glob 白名单与敏感文件黑名单（如禁止读取 `.env` / 私钥）；
  - **路径检查未防符号链接逃逸 & 危险命令可被变形绕过**：`src/core/policy.ts:71-75` 的 `inside()` 未解析 `realpath`（符号链接/Junction 指向工作区外可绕过写边界）；`DANGERS`（`policy.ts:22-45`）未覆盖 PowerShell 别名/编码绕过（如 `ri`、`-EncodedCommand` / `iex`、管道重定向覆写）；
  - **Shell 改动是撤销盲区**：`src/core/loop.ts:787` 仅对声明了 `targets` 的 `write` 工具建 `Checkpoints`，通过 `shell` 工具修改或删除的文件**完全无法 `pl undo` 恢复**；
  - **Anthropic 未显式启用 Prompt Caching**：`src/llm/adapters.ts` 的 Anthropic 适配器未注入 `cache_control: { type: "ephemeral" }`，导致 Claude 系列模型无法命中 90% 缓存折扣；
  - **无费用预算熔断与模型路由/降级**：`src/core/usage.ts` 仅作被动事后统计（单价硬编码在 `MODEL_PRICES`），缺乏单轮/单日预算提醒与熔断、缺乏任务分级模型路由（摘要/标题/轻检索走廉价快模型）及供应商故障自动 Fallback。

### 7. 外部 CLI 执行器能力割裂 & MCP / Skills 扩展深度不足
- **代码证据**：
  - **双引擎体验不一致**：使用 `codex-cli` 或 `agy-cli`（`src/llm/runner.ts`）时，完全绕过了 PackLeader 原生的 `MemoryStore`、`Checkpoints` 撤销、`verify.ts` 验证闭环与统一成本模型，且 `codex-cli` 尚无双向审批与实时插话；
  - **MCP 仅实现协议子集**：`src/core/mcp.ts` 只支持 `tools/list` 与 `tools/call`，缺失 **MCP Resources**、**MCP Prompts**、`notifications/tools/list_changed` 动态同步、远程 HTTP OAuth 鉴权以及异常服务连续失败熔断；
  - **Skills 硬编码不可用户扩展**：`src/core/skills.ts:81` 的 `SKILL_DEFS` 为源码静态数组，用户无法自行在项目或数据目录放入自定义 `SKILL.md` + 脚本进行零代码扩展。

### 8. 工程架构债务与缺少自动化评测基准（Eval Harness）
- **代码证据**：
  - **巨型单文件耦合**：`src/host.ts` 达 **3,284 行（146 KB）**（承载 70+ 命令分支与全部领域状态）、`ui-web/src/styles.css` 达 **11,932 行**、`src/core/novel.ts` 达 **80 KB**、`src/core/loop.ts` 达 **1,463 行**；
  - **协议弱类型双写**：`src/host.ts` 的入站命令与出站事件大量使用 `Record<string, unknown>`，与 `ui-web/src/types.ts` 人工同步，极易产生字段漂移；
  - **缺少 Agent 质量评测回归（Eval Harness）**：虽有 55 个单测文件保障基础逻辑，但修改 Prompt、压缩算法或切换模型时无法自动量化「任务完成率 / 平均步数 / 缓存命中率 / 安全拦截率」；
  - **跨平台与远程访问受限**：桌面端强绑定 Windows WebView2，缺少内置鉴权的独立 Web 服务模式（`pl serve`）来无痛覆盖 macOS / Linux / 远程开发机场景。

---

## 三、目标架构与重点子系统设计

### 3.1 演进后目标分层架构

```mermaid
flowchart TD
    subgraph UI["交互层（CLI / WebView2 桌面端 / 独立 Web Server）"]
        PlanUI["Plan 审批 & Diff 视图"]
        SubUI["子代理 & 后台作业实时面板"]
        RuleUI["权限规则 / 预算护栏 / 记忆管理"]
    end

    subgraph Protocol["共享强类型协议契约（src/shared/protocol.ts）"]
        Bus["模块化 Host Router（按域拆分 Handlers）"]
    end

    subgraph Brain["Agent 核心引擎"]
        Rules["项目指令分层（AGENTS.md / .packleader/rules）"]
        Plan["Plan Mode / Todo 编排"]
        Loop["核心 Loop（缓存友好 + 预算熔断 + Hooks）"]
        ToolHub["两级工具发现（Core 常驻 + Deferred 按需加载）"]
        SubMgr["异步子代理调度器（角色预设 + Worktree 隔离）"]
        Mem["结构化混合检索记忆（SQLite FTS5 + 生命周期）"]
    end

    subgraph Cap["能力与执行底座"]
        LSP["LSP 语义桥接 & 原生 Git"]
        Web["web_search + CDP 浏览器 + PTY/stdin"]
        Ext["开放式用户 Skills + 完整 MCP（Tools/Resources/Prompts）"]
        Safety["规则化权限引擎 + realpath 防逃逸 + Shadow Git 快照"]
        LLM["统一模型路由器（Anthropic Cache + 分级路由 + Fallback）"]
        CLI["外部执行器融合层（Codex / Antigravity ACP 桥接记忆/快照/验证）"]
    end

    UI --> Protocol
    Protocol --> Brain
    Brain --> Cap
```

---

### 3.2 子系统详细设计方案

#### 模块 A：项目级规范发现（`AGENTS.md`）与 Plan Mode
- **新增文件**：`src/core/project-rules.ts`、`src/core/plan.ts`
- **规范发现机制**：
  1. 启动/切换 `cwd` 时，沿目录树从工作区根向上（截至 Git 根目录）及向下按需发现：
     - 全局用户指令：`~/.packleader/AGENTS.md`
     - 项目级指令：`<root>/AGENTS.md`、`<root>/CLAUDE.md`（兼容主流规范）
     - 条件规则目录：`<root>/.packleader/rules/*.md`（支持 YAML Frontmatter `globs: ["ui-web/**"]`，仅当本轮读写路径命中 glob 时动态注入，避免污染无关任务上下文）
     - 自定义斜杠命令：`<root>/.packleader/commands/<name>.md` 与 `~/.packleader/commands/<name>.md`，在 CLI 与桌面端 Composer 自动补全触发。
  2. 所有规则经哈希聚合写入 `context/snapshot`（不破坏静态 `systemPrompt` 的 Prompt Cache 命中）。
- **Plan Mode 设计**：
  - 在 `Mode` 中新增 `'plan'` 档位（或独立会话态 `planning: boolean`）：
    - 强制仅放行只读工具（`read/glob/grep/outline/lsp_*/git_diff/web_*`）+ 唯一写工具 `plan_write`（仅允许写入 `<dataDir>/plans/<sessionId>.md`）；
    - 模型调研完毕后输出结构化计划（目标、影响文件清单、步骤、风险与验证方案），UI 弹出专属「审阅计划」卡片；
    - 用户点击「批准并执行」后自动切回 `guarded`/`full`，将计划步骤同步为初始 `todo_write`，进入执行阶段。

#### 模块 B：两级工具发现与按需加载（Deferred Tool Loading）
- **改动文件**：`src/core/tools.ts`、`src/tools/index.ts`、`src/core/loop.ts`
- **设计要点**：
  1. **未启用技能零占位**：`src/tools/index.ts` 仅注册已启用的技能工具，彻底消除未启用技能的 Schema 浪费。
  2. **工具分层标记**：为 `Tool` 接口新增 `tier?: 'core' | 'deferred'` 与 `keywords?: string[]`：
     - `core`（常驻，~12~15 个）：`read`、`write`、`edit`、`glob`、`grep`、`shell`、`todo_write`、`ask`、`remember`、`subagent`、`tool_search` 等；
     - `deferred`（按需加载）：大型 MCP 服务工具（单服务 > 5 个工具时自动归入）、低频运维/专用技能工具（如 `pc_cleanup`、`novel_*`、`logtail`/`netprobe` 等）。
  3. **`tool_search` 元工具**：
     - 系统提示仅给出一行极简索引（如 `延迟工具目录：mcp:kite (18个), mcp:github (24个), runtime-ops (4个)`）；
     - 模型调用 `tool_search(query="github issue")` 时，返回匹配工具摘要并将其**单调追加**进当前会话的 `activeDeferredTools` 集合（后续步骤稳定留在 `tools.schemas()` 尾部，不反复增删，保障 Prompt Cache 稳定命中）。
  4. **预期收益**：多 MCP 场景下每步输入 token 降低 **40%~70%**，工具幻觉与误选率显著下降。

#### 模块 C：异步多子代理编排、角色预设与 Worktree 隔离
- **改动/新增文件**：`src/tools/subagent.ts`、`src/core/subagent-manager.ts`、`src/core/worktree.ts`、`ui-web/src/components/SubagentsBar.tsx`
- **核心能力升级**：
  1. **异步句柄与控制面**：
     - 保留同步简写模式（向后兼容简单调研），新增 `async: true` 返回 `agentId`，并配套 `subagent_status`、`subagent_send`（续话/纠偏）、`subagent_cancel`；
     - 完成时复用现有 `notifyJobDone` 通道：父会话忙碌则在安全步骤边界插话注入结果，空闲则推提醒/可选自动唤醒。
  2. **内置角色预设（Agent Presets）**：
     | 预设角色 | 默认权限 | 工具子集 | 推荐模型路由 |
     |---|---|---|---|
     | `explorer` | `read-only` | 文件/搜索/LSP/Git 只读 | 轻量快模型 |
     | `reviewer` | `read-only` | `read/grep/git_diff/lsp_diagnostics` | 推理模型 |
     | `coder` | `guarded`（Worktree 隔离） | 全量开发工具 + 测试验证 | 主力编码模型 |
     | `researcher` | `read-only` | `web_search/web_fetch/knowledge` | 轻量快模型 |
  3. **Git Worktree 隔离写**：`coder` 子代理在独立 `git worktree add` 临时分支工作，互不抢锁；完成后向父代理返回 `diff summary` 与分支名，由父代理或用户在桌面端预览 Diff 后决定合并或丢弃。
  4. **UI 过程可视化**：推送 `{ type: 'subagent-event', parentSession, childId, label, step, lastTool, status, tokens }`，前端以可折叠进度卡片展示子代理实时状态与开销。

#### 模块 D：结构化混合检索长期记忆（SQLite FTS5 + 生命周期治理）
- **改动文件**：`src/core/memory.ts`、`src/tools/memory.ts`、`src/host.ts`
- **数据模型演进**（向后兼容现有 `.jsonl` 自动迁移）：
  ```ts
  export interface MemoryItemV2 {
    id: string
    scope: 'global' | 'project'
    category: 'preference' | 'architecture' | 'gotcha' | 'workflow' | 'fact'
    text: string
    tags?: string[]
    relatedPaths?: string[]   // 关联目录/文件前缀，用于路径命中加权
    confidence?: number       // 0~1，用户手动写入=1.0，模型自动提炼=0.8
    hitCount?: number         // 被召回命中次数
    lastUsedAt?: number
    expiresAt?: number        // 可选临时记忆过期时间（如“当前冲刺冻结主干”）
    cwd: string
    at: number
  }
  ```
- **混合召回策略**：
  - 复用 `src/core/novel-search.ts` 已验证的 `node:sqlite` + FTS5 中文 bi-gram 分词建索引（`<dataDir>/memory/index.sqlite`，可随时由 JSONL 全量重建）；
  - 每轮 `runtimeContext` 注入拆为两段：
    1. **常驻高优记忆**（Top 8 条 `global` 偏好 + 置顶项目约束，保持前缀稳定）；
    2. **按需相关记忆**（用当前用户提问 + 最近涉及文件路径做 FTS5 + 路径前缀 + 时间衰减打分，召回 Top 6~10 条注入）；
  - 新增 `memory_search` 工具供模型主动按关键词检索全量历史经验。

#### 模块 E：代码语义层（LSP）、联网搜索、交互式作业与 Hooks/Schedule
1. **零依赖 LSP 轻量化桥接（`src/core/lsp.ts` + `src/tools/lsp.ts`）**：
   - 自动探测本机已安装 Language Server（`typescript-language-server`、`pyright-langserver`、`gopls`、`rust-analyzer`、`clangd`），按项目语言懒启动、空闲 10 分钟自动回收；
   - 暴露 4 个高价值工具：`lsp_diagnostics`（毫秒级拉取改后文件的编译/类型错误）、`lsp_definition`、`lsp_references`、`lsp_hover`；
   - 与 `edit`/`write` 联动：写完代码后可选自动附带该文件新增的 Error 级诊断，大幅减少模型来回跑全量构建的轮次。
2. **联网搜索与本机 Edge CDP 浏览器工具（`src/tools/web.ts`、`src/tools/browser.ts`）**：
   - 补齐 `web_search`：支持在设置中配置多后端（Tavily / Exa / Brave / 自建 SearXNG / OpenAI 兼容搜索端点），返回结构化 `{ title, url, snippet, publishedAt }`；
   - 针对 SPA 动态页面，提供可选 `browser_open / browser_snapshot / browser_action`（通过 WebSocket 直连本机 Edge/Chrome `--remote-debugging-port` 的 CDP 协议，**零 Playwright/Puppeteer 重依赖**，复刻 PackLeader 轻量风格）。
3. **原生 Git 只读工具与 `job_input` 交互能力**：
   - 抽出 `git_status / git_diff / git_log / git_blame` 作为 `permission: 'read'` 的结构化工具（直接 `execFile('git', ...)`，彻底绕开 PowerShell 引号转义和 stderr 假失败）；
   - 给 `JobManager` 补 `writeStdin(jobId, text)` 与 `job_input` 工具，满足简单交互式命令输入需求。
4. **Hooks 生命周期钩子与定时任务（`src/core/hooks.ts`、`src/core/scheduler.ts`）**：
   - 在 `~/.packleader/config.json` 与 `<root>/.packleader/hooks.json` 支持声明式钩子：`PreToolUse`（可返回 block 拦截）、`PostToolUse`（如写 `.ts` 后自动跑格式化/lint）、`TurnEnd`（完成后发系统通知或企微/飞书 Webhook）；
   - 轻量 Cron 调度器（绑定现有桌面托盘常驻进程）：支持配置定期只读巡检/日报/服务监控任务，产物落盘为独立会话并弹托盘提醒。

#### 模块 F：安全规则引擎、Shadow Git 撤销与成本/路由治理
1. **细粒度权限规则与符号链接防逃逸（`src/core/policy.ts`、`src/core/approval.ts`）**：
   - `inside()` 升级为先 `realpathSync`（对新建文件逐级向上定位最近已存在父目录做 `realpath`），彻底堵死符号链接/Windows Junction 越界写入；
   - 扩展 `DANGERS` 覆盖 PowerShell 危险别名（`ri`/`rd`/`del`/`mi`）、`-EncodedCommand`/`-enc`、`iex`/`Invoke-Expression`、写系统关键目录等；
   - 新增持久化权限规则配置（`settings.permissionRules` + 项目级 `.packleader/permissions.json`）：
     ```json
     {
       "allow": ["shell(git status*)", "shell(git diff*)", "shell(npm test*)"],
       "deny": ["read(**/.env*)", "read(**/*.pem)", "shell(*curl*|*sh*)"],
       "ask": ["shell(git push*)"]
     }
     ```
   - 审批卡新增「按前缀永久加入本工作区白名单」选项，兼顾安全与流畅度。
2. **Shadow Git 快照补齐 Shell 撤销盲区（`src/core/checkpoint.ts`）**：
   - 当工作区处于 Git 仓库中且即将执行 `shell` 命令（或外部 CLI 执行器）时，利用独立临时 `GIT_INDEX_FILE` 执行 `git add -A && git write-tree` 生成轻量树 SHA 记入 checkpoint manifest（**不触碰用户真实 `.git/index`、不污染 `git stash` 与提交历史**）；
   - `pl undo` 时既可恢复文件级快照，也可对比树对象精准还原 `shell` 修改或误删的文件。
3. **Anthropic Prompt Caching + 成本护栏 + 模型分级路由（`src/llm/adapters.ts`、`src/llm/router.ts`、`src/core/usage.ts`）**：
   - **Anthropic 显式缓存打标**：在 `adapters.ts` 中自动为 `system` 块、最后一个 `tool` 定义以及历史消息倒数第 2 个断点注入 `cache_control: { type: "ephemeral" }`，并支持 `anthropic-beta: prompt-caching-2024-07-31`（如需）；
   - **费用预算熔断**：在 `Settings` 增加 `budget: { perTurnRmb?: number; dailyRmb?: number; action: 'warn' | 'pause' }`，每步 `onUsage` 实时累加校验，触发阈值自动暂停并询问是否继续；支持用户自定义模型单价表覆盖内置 `MODEL_PRICES`；
   - **模型分级路由与自动 Fallback**：
     - `routes.fastModel`：自动用于上下文压缩摘要、会话自动标题、记忆提炼、`explorer` 子代理；
     - `routes.fallbackProviders`：主供应商连续遇到 429/5xx/超时时，按顺序无感切换备用供应商重试当前步骤（附 UI 提示）。

#### 模块 G：开放式用户 Skills、完整 MCP 与外部执行器融合
1. **开放式用户 Skills（`src/core/skills.ts`）**：
   - 保留现有 10 个内置技能，新增自动扫描 `<root>/.packleader/skills/*/SKILL.md` 与 `<dataDir>/user-skills/*/SKILL.md`；
   - 遵循渐进式披露：启动时仅解析 YAML Frontmatter（`name`、`description`、`triggers`）注入极简索引，命中场景时由模型按需读取完整 `SKILL.md` 与附属脚本，无需改 PackLeader 源码即可沉淀团队内部工作流。
2. **MCP 协议完备化（`src/core/mcp.ts`）**：
   - 补齐 `resources/list` + `resources/read`（前端 Composer 支持 `@mcp:<server>:<uri>` 直接引用资源）；
   - 补齐 `prompts/list` + `prompts/get`（自动映射为斜杠命令）；
   - 监听服务端 `notifications/tools/list_changed` 自动热刷新工具清单；
   - 增加单服务连续失败熔断器（例如连续 3 次连接/调用失败进入冷却，避免拖慢每轮步骤）及远程 Streamable HTTP OAuth 2.1 Token 刷新支持。
3. **外部 CLI 执行器（Codex CLI / Antigravity ACP）深度融合（`src/llm/runner.ts`）**：
   - **统一上下文桥接**：新会话首轮自动将 PackLeader 的项目规则（`AGENTS.md`）与高优 `MemoryStore` 摘要封装进引导上下文，并支持把 PackLeader 的 Memory / 内置 Skills 经一个极简本地 Stdio MCP Bridge 反向暴露给 Codex/AGY；
   - **统一撤销与验证**：外部执行器运行前后接入 Shadow Git 快照与 `verify.ts` 可选验证闭环；
   - **Codex CLI 能力对齐**：跟进 Codex App-Server / JSON-RPC 协议补齐双向审批与运行中插话，拉齐与 Antigravity ACP 的交互体验。

#### 模块 H：工程架构治理、Eval Harness 与独立 Web 服务模式
1. **`src/host.ts` 领域模块化拆分 + 共享强类型契约**：
   - 新增 `src/shared/protocol.ts` 定义全部 `ClientCommand` 与 `HostEvent` 判别联合类型（Host 与 `ui-web` 直接引用同一份类型定义，编译期杜绝协议漂移）；
   - 将 `src/host.ts`（3,284 行）拆分为薄入口（< 500 行）+ 领域 Handler：`src/host/handlers/{session,turn,config,mcp,skills,novel,books,cli-agents,fs-git}.ts`；
   - 将 `ui-web/src/styles.css`（11,932 行）按组件/主题拆分为模块化 CSS（Vite 原生零开销合并）。
2. **内置 Agent 评测基准（`evals/`）**：
   - 基于现有零依赖 `node:test` 构建 25~30 个标准化评测任务集，覆盖 5 类核心能力：
     1. 多文件代码修复与单测通过（Coding）；
     2. 大仓库精准定位与根因分析（Retrieval）；
     3. 超长上下文压缩后关键约束保真（Compaction）；
     4. MCP / 多工具组合调用与错误恢复（Tool Use）；
     5. 越界写/危险命令/提示注入拦截（Safety Red-team）。
   - 每次修改 `loop.ts`、`compact.ts` 或更换模型时运行 `npm run eval`，输出 JSON + Markdown 对比基线（通过率、平均步数、总 Token、缓存命中率、耗时）。
3. **跨平台独立 Web 服务模式（`pl serve`）**：
   - 复用现有 `ui-web/dist` 静态产物与 `Host` WebSocket 桥接，新增 `pl serve --port 4399 --token <auto>`（支持仅绑定 `127.0.0.1` 或局域网配 Token 鉴权），让 macOS / Linux / 远程开发机免桌面壳直接享受完整 Web UI。

---

## 四、分阶段演进规划（Roadmap）

按照 **「投入产出比（ROI）× 风险依赖」** 划分为 4 个阶段，每阶段均可独立交付、独立验证：

| 阶段 | 主题 | 核心交付物 | 预计工作量 | 关键验收指标（KPI） |
|---|---|---|---|---|
| **P0（1~2 周）** | **高 ROI 立竿见影：省钱、安全与规范** | 1. Anthropic `cache_control` 显式打标<br>2. 未启用技能不注册 Schema + 工具分级 `tool_search`<br>3. `AGENTS.md` / `.packleader/rules` 自动发现<br>4. `policy.inside()` `realpath` 防符号链接逃逸 + 危险规则补全 + 权限规则白/黑名单<br>5. 费用预算提醒/熔断与自定义单价 | 中 | • 多 MCP 场景单步输入 token 降 ≥40%<br>• Claude 缓存命中率 ≥75%<br>• 安全红队测试 100% 拦截 |
| **P1（2~3 周）** | **核心智能体跃升：计划、记忆、语义与撤销** | 1. 独立 **Plan Mode** 与计划审阅流<br>2. 结构化记忆 + SQLite FTS5 混合检索<br>3. 轻量 **LSP 桥接**（diagnostics/definition/references）+ 原生 `git` 只读工具<br>4. **Shadow Git 快照**补齐 Shell 撤销盲区<br>5. 模型分级路由（fastModel）与供应商自动 Fallback | 中偏高 | • 改代码后类型错误首轮捕获率显著提升<br>• 100+ 记忆库下相关记忆召回准确率 >90%<br>• `shell` 误删文件可通过 `pl undo` 100% 还原 |
| **P2（3~4 周）** | **多代理编排、开放生态与自动化** | 1. **异步子代理** + 角色预设 + Git Worktree 隔离 + UI 进度卡片<br>2. **开放式用户 Skills**（自动发现 `.packleader/skills/*/SKILL.md`）<br>3. **MCP 协议补全**（Resources / Prompts / `list_changed` / 熔断）<br>4. `web_search` + 本机 Edge CDP 动态网页抓取 + `job_input`<br>5. 生命周期 **Hooks** 与托盘定时任务 **Schedule** | 高 | • 支持 ≥3 个子代理并行调研/Worktree 编码互不冲突<br>• 用户零改源码即可新增自定义 Skill<br>• 支持自动化定时巡检与 Webhook 通知 |
| **P3（2~3 周）** | **架构瘦身、双引擎融合与质量护城河** | 1. `src/host.ts` 按域拆分 + `src/shared/protocol.ts` 强类型契约 + CSS 模块化<br>2. **外部执行器融合**（Codex/AGY 桥接记忆/规则/Shadow Git/Verify，Codex 补双向审批）<br>3. **Eval Harness** 25+ 基准任务与自动化对比报告<br>4. **`pl serve`** 独立 Web 服务模式（跨平台支持） | 中偏高 | • `src/host.ts` 瘦身至 <500 行，前后端协议 100% 编译期校验<br>• 每次核心改动可一键跑通 Eval 基线<br>• macOS/Linux 浏览器可完整使用桌面端功能 |

---

## 五、实施护栏与架构约束

在推进上述规划时，必须守住 PackLeader 区别于重型框架的核心优势：

1. **零重型依赖纪律**：LSP、MCP、CDP、SQLite FTS5、Shadow Git、Cron 调度均优先基于 Node.js 22 原生 API（`node:sqlite`、`child_process`、`WebSocket`/HTTP、`git` 子进程）实现，不引入 LangChain / Playwright / Electron 等臃肿依赖。
2. **Prompt Cache 第一原则**：任何新注入的动态上下文（`AGENTS.md`、FTS5 召回记忆、延迟激活工具）必须遵循「静态前缀不动、动态上下文哈希去重放尾部、激活工具单调追加」原则，避免无意击穿缓存导致成本飙升。
3. **向后兼容与可降级**：旧版 `config.json`、`memory/*.jsonl`、`session.jsonl` 必须 100% 无损兼容；本机未装 Language Server、未处于 Git 仓库或未配置搜索 Key 时，对应增强能力应静默优雅降级，不阻断基础功能。
4. **测试先行与 Eval 护航**：每个子模块沿用 `node:test` 补齐单测与 E2E 测试；P3 完成后将核心回归指标固化进 Eval 基线，防止「修一处退三处」。
