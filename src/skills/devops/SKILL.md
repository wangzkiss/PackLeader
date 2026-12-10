# DevOps（Redmine）问题管理

公司 DevOps 平台 devops.lab.everhomes.com 是 Redmine（中文界面）。本技能通过表单登录 + HTML 解析操作它（REST JSON API 未开放，返回 401，不要尝试）。

## 能做什么

| 子命令 | 说明 |
|---|---|
| `login` | 验证登录，session 缓存到 TEMP，后续调用免重复登录 |
| `mine` | 指派给我的问题（默认只列未关闭；`--status closed/all`、`--limit N`） |
| `reported` | 我报告的问题（同 mine 的参数） |
| `search <关键词>` | 按标题模糊搜问题（`--status`、`--limit`） |
| `issue <id>` | 详情：标题/状态/优先级/指派/完成度/描述 + 最近备注（`--comments N`，默认 5） |
| `statuses <id>` | 该问题当前可切换的状态列表（工作流限制，随当前状态/角色变化） |
| `update <id>` | 改状态/指派/优先级/完成度、附备注（`--status`、`--assignee`、`--priority`、`--done`、`--notes`） |
| `comment <id> <备注>` | 只加一条备注 |

## 纪律

1. **修改类操作（update/comment）必须先征得用户同意**：向用户展示 问题号 + 要改的字段 + 新值 + 影响，得到本次明确同意后带 `allowMutating=true` 重发；脚本层还有一道门禁（未带 `--allow-mutating` 退出码 3）。同意过 A 不代表同意 B，逐条确认。
2. **改状态前先 `statuses <id>`**：Redmine 工作流只允许部分状态跳转，可选列表随当前状态与角色变化，不要猜状态名。状态/优先级/指派人可以写名称（支持唯一模糊匹配）或数字 id。
3. `--assignee me` 表示指派给当前登录用户。
4. 列表默认按 优先级降序 + 更新时间降序，`--limit` 默认 50（单页上限 100）。
5. 凭据（地址/账号/密码）在设置面板配置，经环境变量注入脚本，不要向用户索要或在回复里回显。

## 输出约定

- 列表每行 `#id | 列名:值 | …`，第二行是问题直达链接。
- update 成功后回读并打印当前状态，便于确认改动生效。
- 退出码：0 成功 / 1 失败 / 2 用法错误 / 3 门禁拒绝。

## 实现要点（排障用）

- 登录：GET `/login` 取 `authenticity_token` → POST username/password；失败页含 `errorExplanation`。
- 列表：`/issues?set_filter=1&assigned_to_id=me&status_id=o`（`o`=未关闭 `c`=已关闭 `*`=全部），解析表格并按表头对齐列。
- 修改：GET `/issues/<id>/edit` 取 token 与下拉选项 → POST `/issues/<id>`（`issue[status_id]` 等字段，带 `issue[lock_version]` 防并发冲突）。
- session cookie 缓存在 `%TEMP%\packleader_devops_session.json`，过期自动重登。