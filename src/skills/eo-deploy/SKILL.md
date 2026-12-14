# EO 部署工具（Jenkins + GitLab）

通过 `eo` 工具对能效项目后端服务做打包/发版/分支合并。入口脚本 `eo.mjs`（本目录，零依赖 Node.js，不依赖 Python），
凭据由 PackLeader 设置面板注入环境变量：`JENKINS_URL/JENKINS_USER/JENKINS_TOKEN`、`GITLAB_URL/GITLAB_TOKEN`。

## 命令（action 参数）

| action | 说明 | 必填参数 |
|---|---|---|
| `list` | 列可用服务（kind=services）或环境（kind=envs），只读 | kind |
| `branches` | 列某服务的 GitLab 分支，只读 | service |
| `build` | 只打包不发布 | services, branch |
| `deploy` | 打包 + 发版到环境 | services, branch, envs |
| `redeploy` | 不打包直接重新发版 | services, branch, envs |
| `merge` | GitLab 分支合并（可顺带部署） | services, from, to |

- services 语法：`alarm`、`alarm,workorder`、`alarm:dev,workorder:2.6.0`（多服务不同分支）
- envs：`dev` / `test` / `prod`，逗号分隔多个；**prod 是生产环境，必须用户逐条明确同意**
- 可选：pushswr（推 SWR 私仓）、mergeFrom（部署前预合并）、squash、removeSource（merge 后删源分支）、deploy（merge 后自动部署的环境）、concurrency（多服务并发数，默认 4，1=串行）

## 并发语义

- 多服务 build/deploy/redeploy/merge **默认并发**（每个服务独立线程跑「打包→逐环境发版」流水线，互不等待）；不要为了"稳妥"把多服务拆成多次单服务调用串行跑。
- 同一服务内多环境仍按顺序（dev→test→prod 推进语义不变）；预合并阶段也并发，全部成功才进入打包。
- 单个服务失败不拖累其他服务；结束时汇总失败清单，日志按服务分文件落 logs/。

## 纪律

1. 先 `list`/`branches` 确认服务名与分支存在，再执行写操作。
2. `build/deploy/redeploy/merge` 都是修改类操作：先向用户展示 服务+分支+环境+影响，得到本次明确同意后带 `allowMutating=true` 重发（界面还会弹审批卡再确认一次）。同意过 A 不代表同意 B。
3. 发版到 `prod` 前必须单独确认，不允许「顺手」带上生产。
4. 构建日志自动落在本目录 `logs/`；失败时把日志路径给用户，用 logtail 看尾部定位。
5. 预合并部分失败时脚本默认取消（非交互不等 input）；确认要继续才设 EO_FORCE_CONTINUE=1。
6. 凭据在设置面板配置，不要向用户索要或回显。
7. 发版后验证服务就绪时，优先用 `kubectl rollout status` 或 `waitfor` / 短间隔条件探测，不要用 `Start-Sleep -Seconds 90/150` 盲等。