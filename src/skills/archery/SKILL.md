---
name: archery
description: Query production databases read-only through Archery (v1.8.5) with the bundled archery_api.py helper — list instances/databases/tables, inspect a table with `desc`, and run SELECT/SHOW/DESC/EXPLAIN queries. Use when the user asks to 查数据库 / 查数 / SQL查询 / 查询数据 or mentions "archery". Always `desc` an unfamiliar table before querying it; all write operations are rejected and must go through the Archery web ticket flow.
---

# Archery 只读数据库查询

通过 Archery（v1.8.5，`http://10.1.10.129`）执行**只读** SQL 查询。Session 认证模拟网页内部接口调用（REST API 白名单管理员未批，本技能走 `/query/` 等网页内部接口），查询全程进 Archery 审计。写操作在脚本层直接拒绝，须走网页工单人工审批。

## 环境与文件

| 项 | 值 |
|----|-----|
| 配置 | `C:\Users\2025\archery_config.txt`（JSON: url/username/password；可用环境变量 `ARCHERY_CONFIG` 覆盖） |
| 会话 | cookie 缓存在 `%TEMP%\archery_session.pkl`，过期自动重登 |
| 助手脚本 | `<skill-directory>\archery_api.py`（纯标准库，Python 3 直接运行） |
| 可查询实例 | 310 个（mysql/clickhouse/redis），含 `数智能效saas现网` |

`<skill-directory>` 指本技能目录，加载时资源提示给出实际路径；脚本路径按它解析。

## 运行（DSH / Windows PowerShell）

脚本是纯标准库，用 `load_workspace_dependencies` 返回的 Python 路径执行即可。中文输出先设 UTF-8（每个 pwsh 命令是独立进程，须在同一命令内设置）：

```powershell
$env:PYTHONIOENCODING = "utf-8"
$py = "<load_workspace_dependencies 返回的 python.exe>"
$S  = "<skill-directory>\archery_api.py"

# 1. 模糊搜索实例
& $py $S instances saas
# 2. 实例下有哪些库
& $py $S dbs "数智能效saas现网"
# 3. 库里有哪些表
& $py $S tables "数智能效saas现网" energyOperation
# 4. 查表结构（字段/类型/键/注释）——查陌生表之前必须先跑这个
& $py $S desc "实例名" 库名 表名
# 5. 只读查询（默认限 100 行）
& $py $S query "实例名" 库名 "SELECT ... LIMIT 10"
& $py $S query "实例名" 库名 "SELECT ..." --limit 500
```

中文实例名/库名/表名直接当参数传即可（Python urlencode 原生 UTF-8）。路径含空格时给该参数整体加引号；`&` 是 PowerShell 调用运算符。

查询输出为 JSON `{"columns": [...], "rows": [[...]]}`；行数/耗时/脱敏命中在 stderr。

## 查询纪律（硬性）

1. **查陌生表前先 `desc`**——字段含义、状态字典值都在 COLUMN_COMMENT 里，不许凭字段名猜语义（教训：`alert_status=1` 是「正常」不是「告警」，猜反会误导用户）。
2. **注意软删除**——很多表 `status=0` 是「已删除」（以 `desc` 注释为准），查业务数据默认加状态过滤（如 `WHERE status=1` 或 `status!=0`，以注释为准），并在结果里说明是否已过滤。
3. **字典值以注释为准**——数据里出现注释外的取值时，如实说明「注释未覆盖该值」，不编造含义。

## 安全边界（硬性）

1. 只允许 `SELECT/SHOW/DESC/EXPLAIN`；多语句（`;`）与写操作在脚本层直接拒绝（退出码 3），不会发到 Archery。
2. DDL/DML 一律引导用户走 Archery 网页工单（人工审批是平台本意），不自动执行、不提供绕过。
3. 查询全程进 Archery 审计，与网页手查同等留痕。
4. Archery 数据脱敏对 API 调用同样生效，输出中 `mask_rule_hit` 会标注。
5. 凭据只从配置读，不打印、不回显；结果含密码/密钥/身份证等敏感数据时，展示前先扫一眼。

## 常用内部接口（session 认证，脚本已封装）

| 用途 | 路径 |
|------|------|
| 登录 | `POST /authenticate/`（先 GET /login/ 拿 csrftoken，请求头带 X-CSRFToken） |
| 可查询实例 | `GET /group/user_all_instances/?type=master` |
| 库/表/字段 | `GET /instance/instance_resource/?instance_name=X&resource_type=database\|table\|column&db_name=Y` |
| 执行查询 | `POST /query/`（instance_name, db_name, sql_content, limit_num） |

## 排错速查

| 症状 | 处理 |
|------|------|
| 登录失败 status!=0 | 检查密码是否改了、账号是否被锁 |
| 接口返回 HTML / 跳登录 | session 过期，脚本自动重登；反复出现则删 `%TEMP%\archery_session.pkl` 重来 |
| 「你所在组未关联该实例」 | 实例不在用户资源组，换实例或找管理员加关联 |
| 「没有查询权限」 | 该库未申请查询权限，走网页「权限申请」工单 |
| status=1 bad_query | SQL 被 Archery 引擎判为非查询语句，检查是否写了非 SELECT |
| REST API `/api/v1/` 全 403 | 正常现象（管理员未批白名单），改用上面的网页内部接口 |
