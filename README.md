# PackLeader (`v0.1.8`)

轻量单机 Agent：读文件、跑命令、改代码、联网搜索、连外部工具（MCP / 内置技能 / Antigravity CLI），带四档权限（含 Plan Mode）、审批 Diff 预览、声明式 Hooks、Cron 定时巡检、独立 Web 服务（`pl serve`）、审计、写前快照撤销、断线续跑与跨会话记忆。

- **零构建后端**：Node.js ≥ 22.18 原生运行 TypeScript，无需打包器即可直接跑 CLI 与 Host；唯一的 npm 运行时依赖 `ssh2` 已随 `server-ops` 技能内嵌（`dbx` 技能另需全局安装 `@dbx-app/mcp-server`，见下文）。
- **双前端**：命令行（单次执行 / 交互 REPL / 审计 / 撤销 / 性能报告）+ 原生桌面窗口（C# .NET Framework 4.8 + Edge WebView2 + React，无边框黑曜石主题，冷启动约 0.5s，不监听本地端口）。
- **工具与扩展**：40+ 个内置工具（启用技能插件 / 子代理 / 定时任务 / 代理后最多 58+）+ 10 个零 Python 依赖的内置技能插件 + **通用 MCP（Model Context Protocol）多服务支持**（兼容标准 `mcpServers` JSON），低频工具走 `tool_search` 按需激活不占上下文。
- **多会话并发与隔离**：支持多个对话同时运行，每个对话独立记住工作目录、模型与思考等级，互不干扰。
- **自包含分发**：`npm run dist` 产出精简自解压安装包（~3.2 MB，安装时自动检测/静默下载 Node.js）；`npm run dist:full` 内置 Node.js 运行时（离线环境免装 Node / Python 开箱即用）。

---

## 一、代码下载与环境准备

### 1. 环境要求

| 场景 | 要求 |
|---|---|
| 运行源码（CLI / Host） | **Node.js ≥ 22.18**（支持原生运行 `.ts` 与 `node:sqlite`） |
| 开发 / 编译桌面端与前端 | Windows 10/11、**.NET Framework 4.8**（系统自带 `csc.exe`）、**Edge WebView2 运行时**（系统自带）、Node.js ≥ 22.18 |
| 使用最终安装包（精简版，默认） | Windows 10/11 + WebView2 运行时；Node.js ≥ 22.18（缺失时安装器自动静默下载） |
| 使用最终安装包（自包含版 `-full`） | 仅需 Windows 10/11 + WebView2 运行时（**免装 Node.js / Python**） |

### 2. 下载代码

```bash
# HTTPS 克隆
git clone -b 2.4 https://github.com/wangzkiss/PackLeader.git
cd PackLeader

# 或使用 SSH 克隆
git clone -b 2.4 git@github.com:wangzkiss/PackLeader.git
cd PackLeader
```

### 3. 安装依赖

- **根目录（后端 / CLI / 单元测试）**：**无需执行 `npm install`**，clone 后直接可用（`server-ops` 所需的 `ssh2` 已内嵌在 `src/skills/server-ops/node_modules/`）。
- **前端（`ui-web/`）**：仅在需要开发、编译前端或重新打包安装包时安装一次：

```bash
npm --prefix ui-web install
```

- **`dbx` 技能（可选）**：需全局安装 DBX MCP 服务，连接配置在 DBX 桌面端维护：

```bash
npm install -g @dbx-app/mcp-server
```

---

## 二、编译、运行与测试

### 1. 常用脚本一览

```bash
# 环境自检（Node 版本 / Shell / 数据目录 / 模型端点）
node src/cli.ts doctor

# 离线演示（无需 API Key）
npm run demo

# 运行全量单元测试（Node 原生 node:test，零依赖）
npm test

# 运行零依赖 Agent 评测基准（Eval：coding / retrieval / compaction / tool-use / safety）
npm run eval
# 按类别过滤或对比基线：
node evals/runner.ts --category coding --save-baseline baseline.json
node evals/runner.ts --compare baseline.json --out-md eval-report.md

# 编译前端（TypeScript 类型检查 + Vite 生产构建 → ui-web/dist/）
npm run web:build

# 编译桌面壳（自动先构建 ui-web，再用 csc.exe 编译 → build/out/PackLeaderDesk.exe）
npm run desk

# 前端热更新开发：一键起「Vite 前端 + Host 开发桥」并自动打开浏览器
npm run web
# 启动后终端会打印访问地址（形如）：
#   http://localhost:5173/?bridge=ws://127.0.0.1:4399

# 需要分开控制时也可以各自启动（前端不带 ?bridge= 会显示「没有连上 host」）
npm run web:ui
node ui-web/scripts/bridge.mjs --cwd . --data-dir <dir> --session <id>
```

### 2. 从源码启动

```bash
# 方式 A：通过环境变量配置模型端点（OpenAI 兼容接口均可）
# PowerShell:
$env:PL_API_KEY="sk-..."
$env:PL_BASE_URL="https://api.deepseek.com/v1"
$env:PL_MODEL="deepseek-chat"

# 只读提问（不改文件、不跑写命令）
node src/cli.ts --mode read-only "这个仓库的入口在哪里？"

# 指定工作目录执行任务（默认 guarded 档，写操作逐条审批并展示 diff）
node src/cli.ts --cwd D:/work/myproj "把重复的校验逻辑抽成公共函数"

# 进入交互模式（REPL）
node src/cli.ts

# 打开桌面窗口（需先执行过一次 npm run desk）
node src/cli.ts gui
```

也可以不配环境变量，直接打开桌面窗口，在右上角 **设置** 中添加模型供应商与 API Key（支持多供应商、拉取 `/models` 列表、免鉴权内网端点留空 Key）。

若想在任意目录直接使用 `pl` 或 `packleader` 命令：

```bash
npm link
pl doctor
```

---

## 三、打包与安装分发

PackLeader 全部使用 Windows 系统自带的 `.NET Framework 4.8`（`csc.exe`）编译原生启动器、WebView2 桌面壳和图形安装包，**不需要安装 NSIS / Inno Setup / WiX / Visual Studio**。

### 1. 构建安装包

打包前确保已安装前端依赖（`npm --prefix ui-web install`）：

```powershell
# 精简打包（默认，不内置 Node.js；安装时自动检测系统 Node.js 22.18+，缺失则静默下载官方最新版）
npm run dist

# 自包含打包（内置当前机器的 Node.js 到 runtime\node.exe，离线环境目标机免装 Node / Python）
npm run dist:full
```

`scripts/build-dist.ps1` 支持以下进阶参数：

```powershell
# 跳过前端与桌面壳重编译（仅改了后端 .ts 时快速重打包）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-dist.ps1 -SkipDesk

# 指定要内置的 node.exe 路径（配 -BundleNode 使用）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-dist.ps1 -BundleNode -NodePath "C:\Program Files\nodejs\node.exe"

# 一并附带 WebView2 引导安装器（离线/精简版 Windows 环境可选）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-dist.ps1 -IncludeWebView2
```

### 2. 打包产物（位于 `dist/`）

| 产物 | 典型大小 | 说明 |
|---|---|---|
| `PackLeader-Setup-<版本>.exe` | ~3.2 MB | 精简自解压安装包（payload 为 gzip 压缩的全部源码与资源） |
| `PackLeader-Setup-<版本>-full.exe` | 较大 | 自包含版，内置 Node.js 运行时，目标机免装 Node / Python |
| `PackLeader-<版本>-portable.zip` | ~2.7 MB | 便携版（解压即用，不写注册表） |

打包脚本会自动剥离 `ssh2` 原生模块的无用编译残留（`obj/`、`*.pdb`、`*.lib`、`*.sln` 等）与临时备份文件，并单独编译轻量化 `Uninstall.exe`（约 30 KB，不含 payload）。

### 3. 安装与卸载命令

```powershell
# 安装（静默安装加 /S）
.\PackLeader-Setup-0.1.8.exe

# 卸载（安装目录下的 Uninstall.exe，也可从「设置 → 应用」进入）
& "$env:LOCALAPPDATA\PackLeader\Uninstall.exe" --uninstall
& "$env:LOCALAPPDATA\PackLeader\Uninstall.exe" --uninstall /S --purge   # 静默卸载并删除数据目录
```

卸载时默认保留历史会话与 `config.json`；在卸载界面勾选「同时删除会话记录和配置」（或加 `--purge`）才会清理数据目录。

---

## 四、核心功能

### 1. 执行模型与工具输出治理

- 只读工具同批并发执行，写类工具串行独占执行，结果按模型调用顺序落盘。
- 超长工具输出按字节预算保留头尾（不切碎多字节字符），完整内容落盘至 `spill/` 并附路径。
- 后台作业的完整输出落盘到 `<dataDir>/jobs/<作业号>.log`；作业结束时桌面端会插一条提醒进正在跑的会话，命令行直接打一行提示。

### 2. 通用 MCP（Model Context Protocol）支持

点击桌面窗口标题栏右上角插头图标（**插件与 MCP**）→ 切换到 **「MCP 服务」** Tab，可直接粘贴标准的 `mcpServers` JSON 配置（兼容 Claude Desktop / Cursor / Claude Code 格式），支持同时配置多个服务：

```json
{
  "mcpServers": {
    "kite": {
      "command": "C:\\Users\\2025\\AppData\\Local\\Kite\\kite-mcp.exe",
      "args": ["--client", "claude-code"]
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "E:\\Desktop\\ai"]
    },
    "remote-demo": {
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer your-token"
      },
      "enabled": false
    }
  }
}
```

- **双传输协议**：同时支持 **Stdio**（双兼容 NDJSON 与 `Content-Length` 帧格式）和 **Streamable HTTP**（兼容 JSON 与 SSE 响应）。
- **零启动开销**：启动时在首屏渲染完成后于后台异步连接各 MCP 服务，不阻塞窗口打开；单个服务失败不影响其他服务。
- **实时管理**：面板内可查看各服务连接状态、失败 stderr 详情、展开已暴露工具列表，以及一键单点/全部重连。

### 3. 四档权限（含 Plan Mode）、审批 Diff 预览与危险命令拦截

| 模式 | 读 | 写文件 | 执行命令 | 越界写 |
|---|---|---|---|---|
| `read-only` | ✅ | ❌ 直接拒 | ❌ 直接拒 | ❌ |
| `plan`（Plan Mode） | ✅ | 仅允许生成计划（`plan_write`） | ❌ 直接拒 | ❌ |
| `guarded`（默认） | ✅ | 逐条询问 | 逐条询问 | ❌ 直接拒 |
| `full` | ✅ | ✅ | ✅ | ✅ |

- **Plan Mode（计划模式）**：切到 `--mode plan`（或桌面底栏切「计划模式」）时，模型仅允许只读调研并调用 `plan_write` 输出结构化改动计划（目标、涉及文件、步骤、风险与验证方案）；用户审阅后点击 **「批准计划并执行」**，自动切回 `guarded` / `full` 继续落地。
- 写文件（`write` / `edit`）审批前自动计算行级 unified diff 预览，展示增删行数与具体改动。
- 命中危险命令规则（如 `rm -rf`、`git reset --hard`、`git push -f`、`DROP`/`TRUNCATE`、无 `WHERE` 的 `DELETE`、`taskkill /f` 等）时，**即使 `full` 档也强制询问一次**。
- 内置技能与已启用的 MCP 服务默认免审批（审计照常记录）；业务修改类操作需显式 `allowMutating=true` 逐条确认，MCP 标注 `destructiveHint` 的工具在 `guarded` 档仍弹审批。

### 4. 联网搜索（`web_search` / `web_fetch`）

- `web_fetch` 开箱即用，无需 API Key，自动剥离脚本/样式并返回纯文本。
- `web_search` 支持 **Tavily**、**Exa** 或自建 **SearXNG / 自定义 JSON 搜索端点**，提供两种配置方式（环境变量优先）：
  - **桌面端界面**：左下角 **通用设置 → 联网搜索（web_search）** 直接填写并持久化到 `<dataDir>/config.json`（Key 自动脱敏不回显）。
  - **环境变量**：`TAVILY_API_KEY`、`EXA_API_KEY` 或 `PL_SEARCH_URL`（可选 `PL_SEARCH_API_KEY`）。

### 5. 声明式生命周期 Hooks（`hooks.json`）

在 `<dataDir>/hooks.json`（全局）或 `<root>/.packleader/hooks.json`（项目级）中声明钩子，支持 `PreToolUse`（可拦截工具调用）、`PostToolUse` 与 `TurnEnd` 三个事件，动作支持本机 `command`（通过 `PL_HOOK_PAYLOAD` 环境变量读取 JSON 上下文）或 HTTP `webhook`：

```json
{
  "PreToolUse": [
    {
      "tool": "shell",
      "command": "node scripts/check-shell-policy.mjs",
      "timeoutMs": 10000
    }
  ],
  "PostToolUse": [
    {
      "tool": "edit*",
      "command": "npx prettier --write"
    }
  ],
  "TurnEnd": [
    {
      "webhook": "https://hooks.example.com/packleader-notify"
    }
  ]
}
```

- `tool` 支持精确名称或 `*` 通配（留空默认匹配全部工具）；`PreToolUse` 的 `command` 返回非 0 退出码时拦截本次工具执行并将 stdout/stderr 回传给模型。

### 6. Cron 定时任务调度器（Scheduler）

任务持久化在 `<dataDir>/schedules.json`，由常驻桌面端 / Host 自动按分钟触发（独立创建带 `[定时]` 前缀的会话并推送至侧栏）：

- **管理入口**：桌面端 **通用设置 → 定时任务（Cron）** 可直接查看、启停、新建或删除任务；也可让模型调用 `schedule_list` / `schedule_add` / `schedule_remove`。
- **标准 5 字段 Cron 写法**：`分 时 日 月 周`（支持 `*`、`*/n`、`a-b`、`a,b,c`，周日支持 `0` 或 `7`）。遵循标准 POSIX/Vixie Cron 语义——**当「日」与「周」同时限定（均非 `*`）时按 OR 触发**（如 `0 9 1 * 1` 表示每月 1 号或每周一 09:00）。
- **权限模式**：每条定时任务可独立指定 `mode`（默认 `read-only` 安全巡检，避免后台任务卡在 `guarded` 人工审批；信任的自动化任务可显式设为 `full`）。

### 7. 独立 Web 服务模式（`pl serve`）

零第三方依赖内置 RFC 6455 WebSocket 服务端，单端口同时托管 `ui-web/dist` 与 `/ws` 双向桥接，方便在 macOS / Linux 或远程开发机通过浏览器使用完整桌面端 UI：

```bash
# 先构建一次前端静态资源
npm run web:build

# 启动 Web 服务（默认监听 127.0.0.1:4399，自动生成一次性随机 Token）
pl serve --port 4399 --cwd /path/to/repo

# 自定义监听地址与固定 Token（或使用环境变量 PL_SERVE_TOKEN）
pl serve --host 0.0.0.0 --port 4399 --token my-secret-token
```

### 8. 桌面端交互特性与 Antigravity CLI 集成

- **Antigravity CLI 无缝衔接**：模型设置 → **CLI 管理** 支持检测本机 `agy`、登录账号与实时额度查看、共享常驻加速服务管理、续接历史会话、120k 上下文自动压缩与手动一键压缩。

- **会话级模型与思考等级隔离**：在某个对话底部切换模型或思考等级（`跟随模型 / 快速 / 标准 / 深入`）只对当前对话生效（存于 `sessions/<id>/meta.json`），不影响其他对话与全局默认配置；悬停模型胶囊可查看当前生效范围。
- **多会话并发、排队与插话**：可同时在多个会话里运行任务；运行中按 Enter 将消息加入待发送队列，轮次结束后自动发送，也可点击「立即发送」在步骤边界插话。
- **可续跑 / 可撤销 / 可分叉 / 全文检索**：所有事件以 append-only JSONL 落盘；写前自动快照支持按轮次 `pl undo` 回滚；支持从任意历史轮次分叉新会话、侧栏跨会话 FTS5 中英文搜索、拖拽会话移组、托盘常驻与 `Ctrl+滚轮` 缩放（带安全上下限）。


---

## 五、CLI 命令与配置参考

### 常用命令

| 命令 | 说明 |
|---|---|
| `pl "任务"` | 单次执行任务，完成后退出 |
| `pl` | 交互模式（支持 `/help` `/compact` `/cost` `/mode` `/model` `/undo` `/sessions` `/exit`） |
| `pl gui [--tray] [--dev]` | 打开桌面窗口（`--tray` 仅进托盘，`--dev` 开 DevTools） |
| `pl serve [--host H] [--port P] [--token T]` | 启动独立 Web 服务模式（托管完整桌面 UI + Token 鉴权） |
| `npm run eval` | 运行零依赖 Agent 评测基准（支持 `--category` / `--compare` / `--out-md`） |
| `pl doctor` | 环境与模型端点自检 |
| `pl audit [-n N] [--tool X] [--session <id>] [--cost] [--json]` | 查看审计记录与用量成本（`pl audit rebuild` 可从 JSONL 重建） |
| `pl undo [--turn N] [--session <id>] [--force]` | 按轮次撤销文件改动 |
| `pl sessions` | 列出历史会话 |
| `pl perf [--runs N] [--days N] [--dir <d>]` | 查看启动耗时分解、卡顿、首字延迟与慢工具诊断报告 |

常用选项：`--cwd` `--mode` `--yes` `--deny` `--model` `--base-url` `--api-key` `--resume <id>` `--continue` `--data-dir` `--max-steps` `--json` `--repl` `--show-reasoning` `--no-verify` `--verify "<cmd>"` `--perf <off|basic|full>` `--logs-dir <d>`

### 环境变量

`PL_API_KEY`、`PL_BASE_URL`、`PL_MODEL`、`PL_MODE`、`PL_APPROVAL`、`PL_SHELL`、`PACKLEADER_HOME`、`PL_REPL`、`PL_VISION`、`PL_PERF`、`PL_LOGS`、`PL_SERVE_TOKEN`、`TAVILY_API_KEY`、`EXA_API_KEY`、`PL_SEARCH_URL`、`PL_SEARCH_API_KEY`（通用别名 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `OPENAI_API_KEY` 仅作最低优先级兜底）。

### 数据目录（默认 `~/.packleader`，`PACKLEADER_HOME` 可改）

```text
~/.packleader/
├─ config.json                      # 供应商列表、默认模型、权限、技能插件、mcpServers 配置
├─ sessions/<id>/
│  ├─ session.jsonl                 # append-only 完整事件日志（唯一真相）
│  ├─ index.json                    # 轮次范围与提问索引
│  └─ meta.json                     # 会话标题、分组、工作目录、会话级模型与思考等级
├─ audit.sqlite                     # 审计读模型（可由 JSONL 重建）
├─ state.sqlite                     # 界面读模型与 FTS5 全文索引（可重建）
├─ ckpt/                            # 写前文件快照
├─ memory/                          # 按工作目录隔离的长期记忆
├─ skills/                          # 物化的内置技能脚本与本地凭据
├─ knowledge/                       # 知识库导入的 Markdown 文档
├─ jobs/                            # 后台作业的完整输出日志
├─ files/ & shots/ & mcp-images/    # 对话附件、截图与 MCP 返回图片
├─ spill/                           # 被截断的超长工具输出原文
└─ logs/                            # 工具调用流水与性能诊断日志
```

---

## 六、安全边界

- 本项目定位为**防手滑**而非容器级安全沙箱：路径边界与审批用于防止误操作，如需在不可信代码仓库中运行，请自行套用容器或虚拟机隔离。
- 网页、仓库文件或外部工具返回的内容可能包含提示注入风险，建议日常保持 `guarded` 模式，不要长期停留在 `full` 模式。
- `~/.packleader` 包含会话记录、API Key、技能凭据与 MCP 配置，切勿将其提交到代码仓库。
