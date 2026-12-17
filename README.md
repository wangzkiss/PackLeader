# PackLeader

轻量单机 Agent：读文件、跑命令、改代码、连外部工具（MCP / 内置技能），带审批 diff 预览、审计、写前快照撤销、断线续跑与跨会话记忆。

- **零构建后端**：Node.js ≥ 22.18 原生运行 TypeScript，无需打包器即可直接跑 CLI 与 Host；唯一的 npm 运行时依赖 `ssh2` 已随 `server-ops` 技能内嵌（`dbx` 技能另需全局安装 `@dbx-app/mcp-server`，见下文）。
- **双前端**：命令行（单次执行 / 交互 REPL / 审计 / 撤销 / 性能报告）+ 原生桌面窗口（C# .NET Framework 4.8 + Edge WebView2 + React，无边框黑曜石主题，冷启动约 0.5s，不监听本地端口）。
- **工具与扩展**：28 个内置工具 + 7 个零 Python 依赖的内置技能插件 + **通用 MCP（Model Context Protocol）多服务支持**（兼容标准 `mcpServers` JSON）。
- **多会话并发与隔离**：支持多个对话同时运行，每个对话独立记住工作目录、模型与思考等级，互不干扰。
- **自包含分发**：`npm run dist` 产出精简自解压安装包（~2.6 MB，安装时自动检测/静默下载 Node.js）；`npm run dist:full` 内置 Node.js 运行时（~33.8 MB，离线环境免装 Node / Python 开箱即用）。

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
git clone -b 2.1 https://github.com/wangzkiss/PackLeader.git
cd PackLeader

# 或使用 SSH 克隆
git clone -b 2.1 git@github.com:wangzkiss/PackLeader.git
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
| `dist/PackLeader-Setup-0.1.4.exe` | ~2.6 MB | 精简版图形自解压安装包（PLGZ 流式 GZip 压缩），支持快捷方式、开机自启、覆盖升级、应用和功能卸载 |
| `dist/PackLeader-0.1.4-portable.zip` | ~2.1 MB | 精简版便携包，解压后双击 `PackLeader.exe` 即可运行（需系统已装 Node.js ≥ 22.18） |
| `dist/PackLeader-Setup-0.1.4-full.exe` | ~33.8 MB | 自包含版安装包（内置 Node.js 运行时），离线环境免装 Node / Python |
| `dist/PackLeader-0.1.4-portable-full.zip` | ~33.7 MB | 自包含版便携包 |

打包脚本会自动剥离 `ssh2` 原生模块的无用编译残留（`obj/`、`*.pdb`、`*.lib`、`*.sln` 等）与临时备份文件，并单独编译轻量化 `Uninstall.exe`（~0.6 MB，不含 payload）。

### 3. 安装与卸载命令

```powershell
dist\PackLeader-Setup-0.1.4.exe                  # 图形界面安装（默认装到 %LOCALAPPDATA%\Programs\PackLeader）
dist\PackLeader-Setup-0.1.4.exe /S               # 静默安装
dist\PackLeader-Setup-0.1.4.exe --uninstall /S   # 静默卸载（默认保留 ~/.packleader 下的会话与配置）
```

卸载时默认保留历史会话与 `config.json`；在卸载界面勾选「同时删除会话记录和配置」（或加 `--purge`）才会清理数据目录。

---

## 四、核心功能

### 1. 工具体系（28 内置 + 7 内置技能 + 无限外部 MCP）

| 类别 | 工具 |
|---|---|
| 文件（12） | `read`（支持 `offset`/`limit`、`ranges` 多段读与读缓存）、`write`、`edit`（唯一命中校验与行/列级报错提示）、`glob`、`grep`（带时间预算）、`list`、`find`、`outline`、`stat`、`hash`、`move`、`remove` |
| 运行时（6） | `shell`、`logtail`（自动识别 UTF-8 / UTF-16 / GBK）、`processlist`、`netprobe`、`sysstat`、`waitfor` |
| 后台作业（3） | `job_output`（按字节游标增量读，支持 `wait_ms` / `until_exit`）、`job_list`（列出本进程的作业）、`job_kill`（杀整棵进程树）。`shell` 传 `background: true` 立刻返回作业号；前台命令超时也不杀进程，自动转后台继续跑 |
| 网络（1） | `web_fetch`（抓取 http(s) 页面并转纯文本，带标题与截断；内置 SSRF 防护，拒绝内网/保留地址，重定向逐跳复检） |
| 视觉（2） | `screenshot`（窗口/整屏截图，支持先点击再截）、`view_image`（将图片交回多模态模型） |
| 协作与记忆（4） | `todo_write`（执行方案进度卡）、`ask`（向用户发起列表选项提问）、`remember`（按工作目录持久化长期记忆，支持撤销）、`subagent`（把独立调研任务委派给子会话，只回结论，不占父会话上下文） |
| 内置技能（7） | `archery`（生产库只读查询）、`jumpserver`（堡垒机命令执行）、`eo`（Jenkins + GitLab 发版部署）、`devops`（Redmine 问题查询流转）、`server-ops`（开发/测试服务器 SSH）、`dbx`（开发/测试库访问）、`knowledge`（本地 Markdown 知识库查阅） |
| 外部 MCP（动态） | 已连接的外部 MCP 服务工具自动注册为 `mcp__<服务名>__<工具名>` |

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

### 3. 三档权限、审批 Diff 预览与危险命令拦截

| 模式 | 读 | 写文件 | 执行命令 | 越界写 |
|---|---|---|---|---|
| `read-only` | ✅ | ❌ 直接拒 | ❌ 直接拒 | ❌ |
| `guarded`（默认） | ✅ | 逐条询问 | 逐条询问 | ❌ 直接拒 |
| `full` | ✅ | ✅ | ✅ | ✅ |

- 写文件（`write` / `edit`）审批前自动计算行级 unified diff 预览，展示增删行数与具体改动。
- 命中危险命令规则（如 `rm -rf`、`git reset --hard`、`git push -f`、`DROP`/`TRUNCATE`、无 `WHERE` 的 `DELETE`、`taskkill /f` 等）时，**即使 `full` 档也强制询问一次**。
- 内置技能与已启用的 MCP 服务默认免审批（审计照常记录）；业务修改类操作需显式 `allowMutating=true` 逐条确认，MCP 标注 `destructiveHint` 的工具在 `guarded` 档仍弹审批。

### 4. 桌面端交互特性

- **会话级模型与思考等级隔离**：在某个对话底部切换模型或思考等级（`跟随模型 / 快速 / 标准 / 深入`）只对当前对话生效（存于 `sessions/<id>/meta.json`），不影响其他对话与全局默认配置；悬停模型胶囊可查看当前生效范围。
- **多会话并发、排队与插话**：可同时在多个会话里运行任务；运行中按 Enter 将消息加入待发送队列，轮次结束后自动发送，也可点击「立即发送」在步骤边界插话。
- **可续跑 / 可撤销 / 可分叉 / 全文检索**：所有事件以 append-only JSONL 落盘；写前自动快照支持按轮次 `pl undo` 回滚；支持从任意历史轮次分叉新会话、侧栏跨会话 FTS5 中英文搜索、拖拽会话移组、托盘常驻与 `Ctrl+滚轮` 缩放（带安全上下限）。
- **长上下文压缩与自动验证闭环**：支持三级上下文压缩（优先压缩工具结果，保护历史助手结论不被截断或污染模型输出）+ `/compact` 持久化摘要；修改代码后自动识别并运行项目测试（`npm`/`pnpm`/`yarn`/`cargo`/`go`/`pytest`），失败结果回灌给模型自修。

---

## 五、CLI 命令与配置参考

### 常用命令

| 命令 | 说明 |
|---|---|
| `pl "任务"` | 单次执行任务，完成后退出 |
| `pl` | 交互模式（支持 `/help` `/compact` `/cost` `/mode` `/model` `/undo` `/sessions` `/exit`） |
| `pl gui [--tray] [--dev]` | 打开桌面窗口（`--tray` 仅进托盘，`--dev` 开 DevTools） |
| `pl doctor` | 环境与模型端点自检 |
| `pl audit [-n N] [--tool X] [--session <id>] [--cost] [--json]` | 查看审计记录与用量成本（`pl audit rebuild` 可从 JSONL 重建） |
| `pl undo [--turn N] [--session <id>] [--force]` | 按轮次撤销文件改动 |
| `pl sessions` | 列出历史会话 |
| `pl perf [--runs N] [--days N] [--dir <d>]` | 查看启动耗时分解、卡顿、首字延迟与慢工具诊断报告 |

常用选项：`--cwd` `--mode` `--yes` `--deny` `--model` `--base-url` `--api-key` `--resume <id>` `--continue` `--data-dir` `--max-steps` `--json` `--repl` `--show-reasoning` `--no-verify` `--verify "<cmd>"` `--perf <off|basic|full>` `--logs-dir <d>`

### 环境变量

`PL_API_KEY`、`PL_BASE_URL`、`PL_MODEL`、`PL_MODE`、`PL_APPROVAL`、`PL_SHELL`、`PACKLEADER_HOME`、`PL_REPL`、`PL_VISION`、`PL_PERF`、`PL_LOGS`（通用别名 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `OPENAI_API_KEY` 仅作最低优先级兜底）。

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
