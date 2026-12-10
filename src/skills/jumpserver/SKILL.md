---
name: jumpserver
description: Execute commands on authorized servers through the JumpServer bastion with bundled Node.js helpers — default channel is the koko web terminal (koko_exec.mjs, web-form login + connection token + WebSocket, ~5s, works even when the job center is disabled); fallback is the REST adhoc job center (js_api.mjs, AccessKey HMAC). Use when the user asks to 堡垒机 / jumpserver / 连服务器 / 在服务器上跑命令. Read-only commands run directly; mutating commands (rm/mv/restart/kill/kubectl delete/docker rm…) require per-command user consent plus --allow-mutating.
---

# JumpServer 堡垒机命令执行

## 环境分工（硬性，先读这条）

查看服务器中后端服务是否正常、看日志时：
- **线上生产环境 → 用本技能（jumpserver 堡垒机）查看**，先 assets 找资产再 run。
- **开发环境(10.1.10.125) / 测试环境(10.1.10.147) → 用 server-ops 技能直连 SSH 查看**，不走堡垒机。
- 拿不准是哪个环境先问用户。

通过 JumpServer 堡垒机（`http://js.everhomes.com`）在目标服务器上执行命令。两条通道，都能直达目标机、都进审计：

| 通道 | 脚本 | 前提 | 耗时 | 用在哪 |
|------|------|------|------|--------|
| **koko 网页终端**（默认） | `koko_exec.mjs` | 网页账号口令 + 「连接」权限 | ~5s | 九成场景，作业中心被关时唯一可用 |
| 作业中心 adhoc | `js_api.mjs` | AccessKey + 资产带「命令执行」动作 | 15~25s | 只在需要 Ansible 批量并发、且开关已开时 |

⛔ 现网 `SECURITY_COMMAND_EXECUTION=false`（2026-12 起）：作业中心 `POST /api/v1/ops/jobs/` 一律 403 `Command execution disabled`。
**遇到这个 403 不要换账号、换参数重试，直接切 `koko_exec.mjs`。**

## 环境与文件

| 项 | 值 |
|----|-----|
| JS_URL | `http://js.everhomes.com`（环境变量 `JS_URL` 可覆盖） |
| 网页登录凭据 | 环境变量 `JS_USERNAME`/`JS_PASSWORD` → `C:\Users\2025\bastion_login.json` → Kite 配置（`config.toml` + `secrets.json` 里插件卡片那份） |
| AccessKey | `C:\Users\2025\bastion_apikey.txt`（JSON: host/accessKey/secret；`JS_KEY_FILE` 可覆盖） |
| 用户 | `wangzhaowen`（以 `profile` 为准） |
| 资产 | ~224 台已授权 |
| 助手脚本 | `<skill-directory>\koko_exec.mjs`、`<skill-directory>\js_api.mjs`（零依赖 Node.js，不依赖 Python） |

`<skill-directory>` 指本技能目录，加载时资源提示给出实际路径。

## 运行（Windows PowerShell）

脚本零依赖，复用 PackLeader 自带的 Node.js 执行即可：

```powershell
$K = "<skill-directory>\koko_exec.mjs"

node $K profile                              # 验证网页登录
node $K assets <搜索词>                       # 找资产，拿 asset id
node $K run <asset_id[,asset_id...]> <account> "<命令>"
node $K run <asset_id> root "<命令>" --allow-mutating   # 仅用户逐条同意后
```

账号怎么来：`accounts` 子命令在这版堡垒机返回 404（接口不存在），**直接试 `root`**；连不上再换 `everhomes`。
koko 通道是「一台资产一个 ws 会话」，多台用逗号分隔会串行跑（每台 +3~5s）。

## 命令怎么写

koko 是**逐行**发进终端的：多行命令会被拆开逐条执行，`cd` 这类状态不跨命令保留，写 `cd /x && ls` 或 `bash -lc '…'` 一条里做完。

```powershell
& $K run 0c942554-7ffa-4839-9f36-3a04645cac69 root @'
echo "=== 1.disk ==="; df -h /
echo "=== 2.mem ===";  free -h
echo "=== 3.docker ==="; docker ps
'@
```

标签用 `=== xxx ===`，别用 `>>>`（`>` 会被门禁当写文件误伤）；比较用 `!=0`。命令里不要出现 `{{ }}`/`{% %}`（Ansible 通道会被 Jinja2 吃掉，koko 通道虽不受影响，但统一避开）。

## ⚠️ 节点命令 ACL（交互通道的硬边界）

`数智能效saas-app1` 等节点挂了命令过滤器，**交互通道（koko）按白名单放行**，实测：

| 放行 | 被拦（koko 回「命令 `xxx` 是被禁止的」） |
|------|------|
| `ls` `cat` `grep` `head` `docker` `kubectl` `base64` `curl` | `echo` `date` `df` `hostname` `gzip` `sed` `bash` `( )` 子 shell |

- 判定只看**行首命令**：`ls / ; date` 能整行放行，`date` 单独一行就被拦。
- 多行脚本在交互通道会被逐行拦，别在 koko 通道发多行命令（作业中心不受此限）。
- 被拦时别换账号重试，**是节点 ACL，不是权限问题**。

## 作业中心自动降级

`js_api.cmd_run()` 已内置：探测到作业中心 403 `Command execution disabled` 时自动切 koko 通道，
stdout 只打命令输出，所以 `nacos` / `xxljob` 这类按行解析 base64 的调用方无需改动。
`JS_CHANNEL=koko` 可强制走 koko；`koko_exec.mjs` 的静默阈值可用 `KOKO_SETTLE`（秒）调。

## 作业中心（备用，js_api.mjs）

仅当 `koko_exec.mjs` 不可用、且确认 `SECURITY_COMMAND_EXECUTION` 已开时：

```powershell
$S = "<skill-directory>\js_api.mjs"
node $S profile
node $S assets <搜索词>
node $S run <asset_id[,id...]> root "命令"     # 建 job → 触发 → 轮询 → 打 full stdout
node $S GET /api/v1/<path>                     # 通用查询
```

AccessKey 签名认证（不是 Token），HMAC-SHA256 + 时间戳（时钟不准 401）。`run_immediately` 不生效，脚本已内置手动触发。

## 交互 shell / SSH 直连的现状

- 交互 shell：**用网页终端（Luna）**；脚本这边用 `koko_exec.mjs` 一条条跑，等价。
- SSH 直连 koko（`ssh -p 2222 wangzhaowen@js.everhomes.com`，公钥已注册）：能登录、能进资产菜单，但选完资产停在 Host 列表页，拿不到 shell——别再在这上面耗时间。

## 🔒 操作分级（硬性规则）

| 级别 | 例子 | 流程 |
|------|------|------|
| **只读** | 查状态/日志/配置、ls、ps、df、curl GET | 可直接执行 |
| **修改/删除** | rm/mv/cp/写文件、重启/停止服务、kill、改权限、装/卸软件、改防火墙、SQL 写操作、kubectl delete/restart、docker rm/stop、scp/rsync 上传 | **先向用户展示：目标资产 + 完整命令 + 影响说明，得到本次明确同意后才执行** |

执行细则：

1. **每次单独确认**——同意过 A 命令不代表同意 B 命令，不批量打包请求同意。
2. **技术门禁**：两个脚本共用 `MUTATING_PATTERNS`，命中删除/修改模式直接拒绝（退出码 3）；用户确认后加 `--allow-mutating`。
3. 门禁看不穿脚本文件内容，**行为规范是第一道防线**：拿不准是否算修改类时，按修改类处理，先问。
4. 用户说「随便跑」「你看着办」不等于授权修改类操作——仍需逐条确认。

## 踩坑清单（必读）

1. **koko 通道**：每条命令前必须发 `\x15`（Ctrl+U）清行——koko 拿「提示符 + 命令」整行做命令过滤，提示符不在白名单里，不清行会被判禁止（脚本已内置）。
2. **koko 通道**：连接令牌一次一用、不能跨资产复用（脚本每台单独签）。
3. **koko 通道**：ws 子协议必须是 `JMS-KOKO`，且必须带网页会话 Cookie；用 `/api/v1/authentication/auth/` 的 JWT 不行，要 `/core/auth/login/` 表单换的 cookie。
4. **koko 通道**：输出是二进制帧，控制消息（CONNECT/PING/TERMINAL_DATA）是 JSON；PING 必须回 PONG，不回掉线（脚本已处理）。
5. **作业中心**：认证是 AccessKey 签名不是 Token，一律走 `js_api.mjs`。
6. **作业中心**：`run_immediately` 不生效，建完 job 要再 POST `/ops/job-executions/ {"job": id}`（脚本已内置）。
7. **作业中心**：stdout 不在 execution 详情里，在 `GET /ops/ansible/job-execution/<id>/log/`。
8. 资产查不到——可能在别的组织，`js_api.api()` 支持 org 参数（`X-JMS-ORG`），组织列表 `/api/v1/orgs/orgs/`。
9. 报 `无可用账号` 时 `is_success` 仍是 `True`——Ansible 把「跳过主机」当成功；**必须看日志里 `跳过以下主机` 那行**。
10. 命令 ACL 黑名单按节点/资产组不同——同一命令可能一个放行一个被拒。**探路命令用 `ls /`**，别用 `hostname`/`echo`。
11. 所有命令都进审计，与网页终端同等留痕，这是正常行为。

## 排错速查

| 症状 | 处理 |
|------|------|
| `Command execution disabled`（403） | 作业中心总开关已关 → `js_api` 会自动切 koko；nacos/xxljob 需管理员开回开关 |
| koko 回「命令 `xxx` 是被禁止的」 | 节点命令 ACL 白名单拦截（echo/df/gzip/sed/多行脚本），换等价的白名单命令或走作业中心 |
| koko 登录 `没拿到会话 cookie` | 口令不对，或账号被锁；先 `profile` 验证 |
| koko `换连接令牌失败 HTTP 400/403` | 资产没授权给该账号 / account 名不对（先试 `root`） |
| koko 超时且无输出 | 目标机网络不通，或该资产 koko 侧连不上 |
| `accounts` 接口 404 | 这版堡垒机没有该接口，正常，直接试 `root` |
| 401（作业中心） | 时钟偏差过大；key 文件 JSON 是否完整 |
| 403 建 job | 若 `settings/public` 里 `SECURITY_COMMAND_EXECUTION=false`，就是总开关关了 |
| 日志报 `无可用账号` | 资产级问题，换账号名无用 → 改用 koko 通道 |
| 作业一直 pending | 堡垒机 celery/worker 异常，找管理员 |

## 安全规范

- 凭据（登录口令、accessKey/secret）只从文件/环境变量读，**任何时候不打印、不写日志、不贴给用户**。
- 命令输出里的敏感信息（密码、密钥、token）展示前先扫一眼。
- 所有操作与网页操作同等留痕，不尝试绕过审计。
