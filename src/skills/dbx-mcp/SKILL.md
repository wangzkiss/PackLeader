# DBX MCP 数据库连接（内部开发/测试环境）

通过 `@dbx-app/mcp-server`（stdio MCP）访问 DBX 里配置的数据库连接。
桥接脚本 `dbx_mcp_bridge.cjs`（本目录）：拉起 MCP 服务 → initialize → tools/call → 退出。

## 环境分工（硬性，先读这条）

- **开发环境 / 测试环境数据库 → 用本技能（dbx）查询**，不要用 archery，也不要用 shell 直连。
- **线上（生产）环境数据库 → 用 archery 技能查询**（只读、进平台审计），不要用 dbx 连生产。
- 判断依据：连接名/实例名带 dev/test/开发/测试 的走 dbx；带 prod/现网/生产 的走 archery。拿不准先问用户是哪个环境。

## 前置

- 已安装：`npm install -g @dbx-app/mcp-server`（命令 `dbx-mcp-server`）。
- 连接配置在 DBX 桌面端维护（本地存储 `%APPDATA%\com.dbx.app\dbx.db`），或用 `add-connection` 添加。
- 设置面板可配：启动命令（DBX_MCP_COMMAND）、数据目录（DBX_DATA_DIR）、Web 模式（DBX_WEB_URL/PASSWORD）、作用域（DBX_SCOPE）。

## 命令（action 参数）

| action | 说明 | 必填参数 |
|---|---|---|
| `connections` | 列 DBX 已配置的连接（名称/类型/host/端口） | — |
| `databases` | 列某连接的库 | connection |
| `tables` | 列某连接某库的表/视图 | connection, database |
| `describe` | 查表结构（列定义） | connection, database, table |
| `query` | 执行 SQL（默认 100 行，maxRows 可到 1000） | connection, sql |
| `add-connection` | 添加连接（name/host/port/dbType/user/password/database） | name, host, dbType |
| `tools` | 列 MCP 服务端全部工具（探路） | — |
| `call` | 通用调用任意 MCP 工具（tool + args JSON） | tool |

- connection 传连接名（如 `eo-mysql-dev`、`eo-mysql-test`）或连接 ID。
- 内部开发/测试环境常用连接：eo-mysql-dev / eo-doris-dev（10.1.10.125）、eo-mysql-test / eo-doris-test（10.1.10.147）、dev44（10.1.10.44:43306）。

## 纪律

1. 先 `connections` 确认连接名，再 `databases`/`tables`/`describe` 探路，最后 `query`。
2. 查陌生表先 `describe` 看列与注释，不要猜字段含义；注意软删除标记。
3. 默认只读使用：SELECT/SHOW/DESC/EXPLAIN。写操作（INSERT/UPDATE/DELETE/DDL）必须先向用户展示完整 SQL + 目标连接 + 影响并得到本次明确同意，再带 allowMutating=true 重发。
4. 生产连接（如 yszx-*-prod）默认不碰；用户明确指定才查，且只读。
5. 凭据在 DBX 本地存储/设置面板，不要向用户索要或回显。