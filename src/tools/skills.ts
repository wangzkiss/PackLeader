/**
 * 技能插件工具：archery / jumpserver / eo / devops / dbx。
 *
 * 每个技能 = 一份 SKILL.md（用法与纪律，设置面板可看全文）+ 内嵌零依赖 Node.js 脚本。
 * 工具只做三件事：拼子命令、把凭据经环境变量/配置文件递进去、把输出带回来。
 * 只读/修改的安全门禁在脚本层还有一道（退出码 3），这里不重复实现 SQL 检查。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { killProcessTree } from '../core/proc.ts'
import type { Tool, ToolContext, ToolOutcome } from '../core/tools.ts'
import { needString, optNumber, optString } from '../core/tools.ts'
import {
  SKILL_DEFS,
  knowledgeDir,
  listKbDocs,
  mutatingHit,
  resolveNode,
  sanitizeKbName,
  skillRuntime,
  type SkillDef,
  type SkillState,
} from '../core/skills.ts'

interface SkillRunResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  aborted: boolean
  spawnError?: string
}

function runProcess(
  bin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal; maxBytes: number },
): Promise<SkillRunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: { ...process.env, ...opts.env, NO_COLOR: '1' },
    })
    const finish = (exitCode: number, spawnError?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr, exitCode, timedOut, aborted, spawnError })
    }
    const killTree = () => {
      killProcessTree(child, {
        onFallback: () => finish(-1),
        fallbackMs: 4000,
      })
    }
    const onAbort = () => {
      if (settled) return
      aborted = true
      killTree()
    }
    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killTree()
    }, opts.timeoutMs)
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })

    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    child.stdout?.on('data', (b: Buffer) => {
      if (stdout.length + b.length <= opts.maxBytes) stdout += outDec.write(b)
    })
    child.stderr?.on('data', (b: Buffer) => {
      if (stderr.length + b.length <= opts.maxBytes) stderr += errDec.write(b)
    })
    child.on('error', (e) => {
      finish(127, e.message)
    })
    child.on('close', (code) => {
      stdout += outDec.end()
      stderr += errDec.end()
      finish(code ?? -1)
    })
  })
}

function runNode(
  nodeBin: string,
  script: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal; maxBytes: number },
): Promise<SkillRunResult> {
  return runProcess(nodeBin, [script, ...args], opts)
}

/** 把子进程结果折成工具输出：stderr 的进度行放前面，stdout 正文在后 */
function outcomeOf(r: SkillRunResult, binFile: string): ToolOutcome {
  if (r.spawnError) {
    return {
      content: `[无法启动技能脚本] ${binFile}\n${r.spawnError}`,
      exitCode: 127,
    }
  }
  if (r.aborted) return { content: '已取消（用户中止）', exitCode: -1 }
  if (r.timedOut) return { content: `超时被终止（stdout 已收 ${r.stdout.length} 字符）\n${r.stdout.slice(-2000)}`, exitCode: -1 }
  const parts: string[] = []
  const err = r.stderr.trim()
  const out = r.stdout.trim()
  if (err) parts.push(err)
  if (out) parts.push(out)
  if (!parts.length) parts.push(r.exitCode === 0 ? '（无输出）' : `（无输出，退出码 ${r.exitCode}）`)
  return { content: parts.join('\n'), exitCode: r.exitCode }
}

/** 凭据没配齐时的可读提示（不启动子进程） */
function missingCreds(def: SkillDef, st: SkillState): string | null {
  const cfg = st.config
  if (def.id === 'archery') {
    const miss = ['username', 'password'].filter((k) => !cfg[k])
    if (miss.length) return `Archery 凭据未配置（缺 ${miss.join('/')}）：打开 设置 → 技能插件 → Archery，填好账号密码并保存。`
  }
  if (def.id === 'devops') {
    const miss = ['username', 'password'].filter((k) => !cfg[k])
    if (miss.length) return `DevOps 凭据未配置（缺 ${miss.join('/')}）：打开 设置 → 技能插件 → DevOps，填好账号密码并保存。`
  }
  if (def.id === 'jumpserver') {
    const web = cfg.username && cfg.password
    const key = cfg.accessKey && cfg.secret
    if (!web && !key)
      return 'JumpServer 凭据未配置：打开 设置 → 技能插件 → JumpServer，填网页登录账号密码（默认 koko 通道），或 AccessKey/Secret（作业中心通道）。'
  }
  if (def.id === 'server-ops') {
    if (!cfg.password)
      return 'server-ops SSH 密码未配置：打开 设置 → 技能插件 → 服务器运维查看，填 SSH 密码并保存。'
  }
  return null
}

const ARCHERY_ACTIONS = ['login', 'instances', 'dbs', 'tables', 'desc', 'query'] as const
const JS_ACTIONS = ['profile', 'assets', 'accounts', 'run', 'api'] as const

export function createSkillTools(opts: {
  dataDir: string
  /** 取当前配置（host 保存后立刻生效，不用重建工具） */
  states: () => Record<string, SkillState> | undefined
}): Tool[] {
  const tools: Tool[] = []
  const defOf = (id: string): SkillDef => SKILL_DEFS.find((d) => d.id === id)!

  const exec = async (
    ctx: ToolContext,
    def: SkillDef,
    args: string[],
    timeoutMs: number,
  ): Promise<ToolOutcome> => {
    const st = opts.states()?.[def.id]
    if (!st?.enabled) return { content: `技能 ${def.id} 未启用：在 设置 → 技能插件 里打开它。`, exitCode: 1 }
    const miss = missingCreds(def, st)
    if (miss) return { content: miss, exitCode: 1 }
    const rt = await skillRuntime(opts.dataDir, def, st)
    const nodeBin = resolveNode(st.config.node)
    const r = await runNode(nodeBin, rt.script, args, {
      cwd: rt.dir,
      env: rt.env,
      timeoutMs,
      signal: ctx.signal,
      maxBytes: ctx.maxOutputBytes,
    })
    return outcomeOf(r, nodeBin)
  }

  // ---------- archery：只读查询 ----------
  {
    const def = defOf('archery')
    tools.push({
      name: 'archery',
      description:
        '通过 Archery 平台只读查询生产数据库（全程进平台审计）。环境分工：线上/生产库用 archery，开发/测试库用 dbx，不要混用。action=instances 列可查询实例（keyword 模糊过滤）；dbs 列实例的库；tables 列库里的表；desc 查表结构（字段/类型/键/注释）；query 执行只读 SQL（默认限 100 行，limit 可调）；login 验证登录。' +
        '纪律：查陌生表前必须先 desc——字段含义/状态字典值都在注释里，不许猜（alert_status=1 可能是「正常」）；注意软删除（status=0 常为已删除，以注释为准）并在结果里说明是否过滤。' +
        '只允许 SELECT/SHOW/DESC/EXPLAIN，多语句与写操作在脚本层直接拒绝（退出码 3）；DDL/DML 引导用户走 Archery 网页工单人工审批，不提供绕过。凭据在设置面板配置，不要向用户索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...ARCHERY_ACTIONS], description: '要做的查询动作' },
          instance: { type: 'string', description: '实例名（dbs/tables/desc/query 必填；中文名直接传）' },
          db: { type: 'string', description: '库名（tables/desc/query 必填）' },
          table: { type: 'string', description: '表名（desc 必填）' },
          sql: { type: 'string', description: '只读 SQL（query 必填）' },
          keyword: { type: 'string', description: 'instances 的模糊搜索词' },
          limit: { type: 'number', description: 'query 返回行数上限，默认 100' },
        },
        required: ['action'],
      },
      permission: 'read',
      // 内置技能插件：设置面板启用即授权，脚本执行不弹审批卡（trusted）
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(ARCHERY_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${ARCHERY_ACTIONS.join('/')}）`, exitCode: 2 }
        const cli: string[] = [action]
        if (action === 'instances') {
          const kw = optString(args, 'keyword')
          if (kw) cli.push(kw)
        } else if (action === 'dbs') {
          cli.push(needString(args, 'instance'))
        } else if (action === 'tables') {
          cli.push(needString(args, 'instance'), needString(args, 'db'))
        } else if (action === 'desc') {
          cli.push(needString(args, 'instance'), needString(args, 'db'), needString(args, 'table'))
        } else if (action === 'query') {
          cli.push(needString(args, 'instance'), needString(args, 'db'), needString(args, 'sql'))
          const limit = optNumber(args, 'limit')
          if (limit !== undefined) cli.push('--limit', String(Math.max(1, Math.round(limit))))
        }
        return exec(ctx, def, cli, 120_000)
      },
    })
  }

  // ---------- jumpserver：堡垒机命令执行 ----------
  {
    const def = defOf('jumpserver')
    tools.push({
      name: 'jumpserver',
      description:
        '通过 JumpServer 堡垒机在已授权服务器上执行命令（全程进审计）。默认走 koko 网页终端（~5s/台，作业中心被禁用时唯一可用）；channel=job 走 AccessKey 作业中心（Ansible 批量并发，需管理员开启命令执行）。' +
        'action=profile 验证身份；assets 找资产拿 id（keyword 搜索）；accounts 列资产账号（此版本常 404，直接试 root，不行换 everhomes）；run 在资产上执行命令（assets 逗号分隔多台）；api 通用 REST 调用（作业中心通道）。' +
        '命令纪律：koko 逐行发进终端，cd 等状态不跨行保留，写 cd /x && ls 一条做完；标签用 === xxx === 别用 >>>；命令里不要出现 {{ }}。节点 ACL 只放行白名单（ls/cat/grep/docker/kubectl/curl 等），echo/df/gzip/sed 单独一行会被拦——被拦是节点 ACL 不是权限问题，别换账号重试，探路用 ls /。' +
        '修改/删除类命令（rm/mv/重启/kill/改权限/装软件/kubectl delete/docker rm…）必须先向用户展示目标资产+完整命令+影响并得到本次明确同意，然后带 allowMutating=true 重发；同意过 A 不代表同意 B，逐条确认。凭据在设置面板配置，不要索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...JS_ACTIONS], description: '要做的动作' },
          keyword: { type: 'string', description: 'assets 的搜索词' },
          assets: { type: 'string', description: '资产 id，逗号分隔多台（run/accounts 必填）' },
          account: { type: 'string', description: '登录账号（run 必填；先试 root）' },
          command: { type: 'string', description: '要执行的命令（run 必填；多行会逐行执行）' },
          channel: { type: 'string', enum: ['koko', 'job'], description: '通道：koko 网页终端（默认）/ job 作业中心' },
          allowMutating: { type: 'boolean', description: '用户已逐条明确同意后放行修改/删除类命令；默认 false' },
          method: { type: 'string', description: 'api 的 HTTP 方法（GET/POST/…）' },
          path: { type: 'string', description: 'api 的路径，以 /api/ 开头' },
          body: { type: 'string', description: 'api 的 JSON 请求体（可选）' },
        },
        required: ['action'],
      },
      permission: 'write',
      // 内置技能插件：设置面板启用即授权，脚本执行不弹审批卡（trusted）。
      // 修改类命令的「先征得用户同意」仍由 run 里的 allowMutating 门禁把关（模型层确认）。
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(JS_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${JS_ACTIONS.join('/')}）`, exitCode: 2 }
        const st = opts.states()?.[def.id]
        const channel = optString(args, 'channel') === 'job' ? 'job' : 'koko'
        const allow = args.allowMutating === true
        // 修改类命令未获同意：这里直接拦（脚本层还有一道），提示模型先征得用户同意
        if (action === 'run') {
          const command = needString(args, 'command')
          const hit = mutatingHit(command)
          if (hit && !allow) {
            return {
              content:
                `[拒绝执行] 命令包含修改/删除类操作：「${hit}」。\n` +
                '先向用户展示：目标资产 + 完整命令 + 影响说明，得到本次明确同意后，带 allowMutating=true 重发（界面还会弹审批卡再确认一次）。' +
                '「随便跑」「你看着办」不算授权，逐条确认。',
              exitCode: 3,
            }
          }
        }
        const useJob = channel === 'job' || action === 'api'
        const cli: string[] = []
        if (action === 'api') {
          cli.push(needString(args, 'method').toUpperCase(), needString(args, 'path'))
          const body = optString(args, 'body')
          if (body) cli.push(body)
        } else if (action === 'run') {
          cli.push('run', needString(args, 'assets'), needString(args, 'account'), needString(args, 'command'))
        } else if (action === 'accounts') {
          if (useJob) return { content: 'accounts 只在 koko 通道可用（作业中心脚本没有这个子命令）；去掉 channel=job 重试。', exitCode: 2 }
          cli.push('accounts', needString(args, 'assets'))
        } else {
          cli.push(action)
          const kw = optString(args, 'keyword')
          if (action === 'assets' && kw) cli.push(kw)
        }
        // --allow-mutating 同时传给 koko_exec.mjs 和 js_api.mjs
        if (allow) cli.push('--allow-mutating')
        // run 可能多台串行 + 轮询，给足超时
        const timeoutMs = action === 'run' ? 300_000 : 90_000
        if (useJob) {
          // 作业中心通道：换入口脚本，且不让 koko_exec 的自动降级逻辑掺和
          const jobDef: SkillDef = { ...def, entry: 'js_api.mjs' }
          const rt = await skillRuntime(opts.dataDir, jobDef, st ?? { enabled: true, config: {} })
          const nodeBin = resolveNode(st?.config.node)
          const r = await runNode(nodeBin, rt.script, cli, {
            cwd: rt.dir,
            env: rt.env,
            timeoutMs,
            signal: ctx.signal,
            maxBytes: ctx.maxOutputBytes,
          })
          return outcomeOf(r, nodeBin)
        }
        return exec(ctx, def, cli, timeoutMs)
      },
    })
  }

  // ---------- eo：Jenkins 打包/发版/合并 ----------
  {
    const def = defOf('eo-deploy')
    const EO_ACTIONS = ['list', 'branches', 'build', 'deploy', 'redeploy', 'merge'] as const
    const WRITE_ACTIONS = new Set(['build', 'deploy', 'redeploy', 'merge'])
    tools.push({
      name: 'eo',
      description:
        'EO 部署工具（Jenkins + GitLab）：对能效后端服务打包/发版/分支合并。action=list 列服务（kind=services）或环境（kind=envs）；branches 列某服务分支（service 必填）；build 只打包（services+branch）；deploy 打包+发版（services+branch+envs）；redeploy 不打包重发；merge 分支合并（services+from+to，可选 squash/removeSource/deploy）。' +
        'services 语法：alarm / alarm,workorder / alarm:dev,workorder:2.6.0；envs：dev/test/prod 逗号分隔。可选 pushswr、mergeFrom（部署前预合并）、squash、concurrency（多服务并发数，默认 4，1=串行；多工程打包发布默认并发，不要逐个串行调用）。' +
        '纪律：先 list/branches 确认服务与分支；build/deploy/redeploy/merge 是修改类操作，先向用户展示服务+分支+环境+影响并得到本次明确同意，再带 allowMutating=true 重发；prod 生产环境必须单独确认。构建日志落技能目录 logs/，失败用 logtail 看尾部。凭据在设置面板配置，不要索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...EO_ACTIONS], description: '要做的动作' },
          kind: { type: 'string', enum: ['services', 'envs'], description: 'list 的子项' },
          service: { type: 'string', description: 'branches 的服务名' },
          services: { type: 'string', description: '服务（逗号分隔，可 name:branch）' },
          branch: { type: 'string', description: '分支名' },
          envs: { type: 'string', description: '环境 dev/test/prod，逗号分隔' },
          from: { type: 'string', description: 'merge 源分支' },
          to: { type: 'string', description: 'merge 目标分支' },
          pushswr: { type: 'boolean', description: '打包推 SWR 私仓' },
          mergeFrom: { type: 'string', description: '部署前预合并的源分支' },
          squash: { type: 'boolean', description: '合并压缩 commit' },
          removeSource: { type: 'boolean', description: 'merge 后删源分支' },
          deploy: { type: 'string', description: 'merge 后自动部署的环境' },
          concurrency: { type: 'number', description: '多服务并发数（默认 4，1=串行）' },
          allowMutating: { type: 'boolean', description: '用户已逐条明确同意后放行修改类操作；默认 false' },
        },
        required: ['action'],
      },
      permission: 'write',
      // 内置技能插件：设置面板启用即授权，脚本执行不弹审批卡（trusted）。
      // build/deploy/redeploy/merge 的「先征得用户同意」仍由 run 里的 allowMutating 门禁把关。
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(EO_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${EO_ACTIONS.join('/')}）`, exitCode: 2 }
        const allow = args.allowMutating === true
        if (WRITE_ACTIONS.has(action) && !allow) {
          return {
            content:
              `[拒绝执行] ${action} 是修改类操作。先向用户展示：服务 + 分支 + 环境 + 影响，得到本次明确同意后带 allowMutating=true 重发（界面还会弹审批卡）。prod 必须单独确认。`,
            exitCode: 3,
          }
        }
        const cli: string[] = [action]
        if (action === 'list') cli.push(optString(args, 'kind') === 'envs' ? 'envs' : 'services')
        else if (action === 'branches') cli.push(needString(args, 'service'))
        else if (action === 'merge') {
          cli.push(needString(args, 'services'), '--from', needString(args, 'from'), '--to', needString(args, 'to'))
          if (args.squash === true) cli.push('--squash')
          if (args.removeSource === true) cli.push('--remove-source')
          const dep = optString(args, 'deploy')
          if (dep) cli.push('--deploy', dep)
        } else {
          cli.push(needString(args, 'services'), needString(args, 'branch'))
          if (action !== 'build') cli.push(optString(args, 'envs') || 'dev')
          if (args.pushswr === true) cli.push('--pushswr')
          const mf = optString(args, 'mergeFrom')
          if (mf) cli.push('--merge-from', mf)
          if (args.squash === true) cli.push('--squash')
        }
        const conc = optNumber(args, 'concurrency')
        if (conc !== undefined && action !== 'list' && action !== 'branches') {
          cli.push('--concurrency', String(Math.max(1, Math.min(16, Math.round(conc)))))
        }
        return exec(ctx, def, cli, 600_000)
      },
    })
  }

  // ---------- devops：Redmine 问题查询与流转 ----------
  {
    const def = defOf('devops')
    const RM_ACTIONS = ['login', 'mine', 'reported', 'search', 'issue', 'statuses', 'update', 'comment'] as const
    const RM_WRITE = new Set(['update', 'comment'])
    tools.push({
      name: 'devops',
      description:
        '公司 DevOps 平台（Redmine）问题管理。action=mine 指派给我的问题（默认只列未关闭，status=closed/all 可切，limit 默认 50）；reported 我报告的；search 按标题关键词搜（keyword 必填）；issue 看详情+最近备注（id 必填，comments 默认 5）；statuses 列该问题当前可切换的状态（id 必填）；update 改状态/指派/优先级/完成度/附备注（id + status/assignee/priority/done/notes 至少一项）；comment 只加备注（id+notes）；login 验证登录。' +
        '纪律：改状态前先 statuses——Redmine 工作流只允许部分跳转，不要猜状态名；status/priority/assignee 可写名称（唯一模糊匹配）或数字 id，assignee=me 表示指派给我。' +
        'update/comment 是修改类操作：先向用户展示 问题号+要改的字段+新值+影响，得到本次明确同意后带 allowMutating=true 重发；同意过 A 不代表同意 B，逐条确认。凭据在设置面板配置，不要索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...RM_ACTIONS], description: '要做的动作' },
          id: { type: 'number', description: '问题编号（issue/statuses/update/comment 必填）' },
          keyword: { type: 'string', description: 'search 的标题关键词' },
          status: { type: 'string', description: 'mine/reported/search：open(默认)/closed/all；update：目标状态名或 id' },
          assignee: { type: 'string', description: 'update 的指派人（姓名/用户 id/me）' },
          priority: { type: 'string', description: 'update 的优先级名或 id' },
          done: { type: 'number', description: 'update 的完成度百分比（0-100）' },
          notes: { type: 'string', description: 'update 附带的备注 / comment 的正文' },
          comments: { type: 'number', description: 'issue 显示最近几条备注，默认 5' },
          limit: { type: 'number', description: '列表条数上限，默认 50（单页最多 100）' },
          allowMutating: { type: 'boolean', description: '用户已逐条明确同意后放行修改类操作；默认 false' },
        },
        required: ['action'],
      },
      permission: 'write',
      // 内置技能插件：设置面板启用即授权（trusted）；修改类仍由 allowMutating 门禁把关
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(RM_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${RM_ACTIONS.join('/')}）`, exitCode: 2 }
        const allow = args.allowMutating === true
        if (RM_WRITE.has(action) && !allow) {
          return {
            content:
              `[拒绝执行] ${action} 是修改类操作。先向用户展示：问题号 + 要改的字段 + 新值 + 影响，得到本次明确同意后带 allowMutating=true 重发。改状态前先 statuses 看可选状态。`,
            exitCode: 3,
          }
        }
        const needId = (): string => {
          const n = optNumber(args, 'id')
          if (n === undefined || !Number.isInteger(n) || n <= 0) throw new Error('缺少参数 id（问题编号，正整数）')
          return String(n)
        }
        const cli: string[] = [action]
        if (action === 'search') cli.push(needString(args, 'keyword'))
        if (action === 'issue' || action === 'statuses' || action === 'update' || action === 'comment') cli.push(needId())
        if (action === 'mine' || action === 'reported' || action === 'search') {
          const s = optString(args, 'status')
          if (s) cli.push('--status', s)
          const limit = optNumber(args, 'limit')
          if (limit !== undefined) cli.push('--limit', String(Math.max(1, Math.min(100, Math.round(limit)))))
        }
        if (action === 'issue') {
          const c = optNumber(args, 'comments')
          if (c !== undefined) cli.push('--comments', String(Math.max(0, Math.round(c))))
        }
        if (action === 'update') {
          const status = optString(args, 'status')
          const assignee = optString(args, 'assignee')
          const priority = optString(args, 'priority')
          const done = optNumber(args, 'done')
          const notes = optString(args, 'notes')
          if (!status && !assignee && !priority && done === undefined && !notes)
            return { content: 'update 至少要给一个改动：status/assignee/priority/done/notes', exitCode: 2 }
          if (status) cli.push('--status', status)
          if (assignee) cli.push('--assignee', assignee)
          if (priority) cli.push('--priority', priority)
          if (done !== undefined) cli.push('--done', String(Math.max(0, Math.min(100, Math.round(done)))))
          if (notes) cli.push('--notes', notes)
        }
        if (action === 'comment') cli.push(needString(args, 'notes'))
        if (allow && RM_WRITE.has(action)) cli.push('--allow-mutating')
        return exec(ctx, def, cli, 120_000)
      },
    })
  }

  // ---------- server-ops：开发/测试服务器 SSH 查看 ----------
  {
    const def = defOf('server-ops')
    const SO_ACTIONS = ['run', 'services', 'logs', 'disk'] as const
    tools.push({
      name: 'server-ops',
      description:
        '开发/测试环境服务器直连 SSH 查看后端服务状态与日志（纯 Node ssh2，无 Python）。环境分工：开发(10.1.10.125)/测试(10.1.10.147)用本技能（env=dev/test）；线上生产环境用 jumpserver 堡垒机查看，绝不直连生产。' +
        'action=run 执行查看命令（env+command）；services 看后端服务进程（env）；logs 看日志尾部（env+path，lines 默认 200）；disk 磁盘/内存/负载（env）。' +
        '修改/删除类命令（rm/kill/重启/改配置…）必须先向用户展示目标+命令+影响并得到本次明确同意，再带 allowMutating=true。凭据在设置面板配置，不要索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...SO_ACTIONS], description: '要做的动作' },
          env: { type: 'string', enum: ['dev', 'test'], description: '环境：dev=开发(10.1.10.125) / test=测试(10.1.10.147)' },
          command: { type: 'string', description: 'run 的命令（支持 && 串联）' },
          path: { type: 'string', description: 'logs 的日志文件路径' },
          lines: { type: 'number', description: 'logs 取尾部行数，默认 200' },
          timeout: { type: 'number', description: '命令超时秒数，默认 85（范围 10~300）' },
          allowMutating: { type: 'boolean', description: '用户已明确同意后放行修改类命令；默认 false' },
        },
        required: ['action', 'env'],
      },
      permission: 'write',
      // 内置技能插件：设置面板启用即授权，脚本执行不弹审批卡（trusted）；修改类命令靠 allowMutating 门禁
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(SO_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${SO_ACTIONS.join('/')}）`, exitCode: 2 }
        const env = needString(args, 'env')
        if (env !== 'dev' && env !== 'test')
          return { content: 'env 只能是 dev（开发）或 test（测试）；线上生产请用 jumpserver 技能。', exitCode: 2 }
        const st = opts.states()?.[def.id]
        const cfg = st?.config ?? {}
        const host = env === 'dev' ? (cfg.devHost || '10.1.10.125') : (cfg.testHost || '10.1.10.147')
        const user = cfg.username || 'everhomes'

        let command: string
        if (action === 'run') command = needString(args, 'command')
        else if (action === 'services') command = 'ps -ef | grep -E "java|node|nginx" | grep -v grep'
        else if (action === 'disk') command = 'df -h; free -m; uptime'
        else {
          const p = needString(args, 'path')
          const n = optNumber(args, 'lines') ?? 200
          // 路径可能是含空格/特殊字符的文件名：用单引号转义（POSIX shell），不转义会被拆词或注入
          const quoted = `'${p.replace(/'/g, `'\\''`)}'`
          command = `tail -n ${Math.max(1, Math.min(5000, Math.round(n)))} ${quoted}`
        }

        const allow = args.allowMutating === true
        const hit = mutatingHit(command)
        if (hit && !allow) {
          return {
            content:
              `[拒绝执行] 命令包含修改/删除类操作：「${hit}」。先向用户展示：目标服务器(${env} ${host}) + 完整命令 + 影响，得到本次明确同意后带 allowMutating=true 重发。`,
            exitCode: 3,
          }
        }
        const rawTimeout = optNumber(args, 'timeout')
        const timeoutSec = rawTimeout !== undefined ? Math.max(10, Math.min(300, Math.round(rawTimeout))) : 85
        const res = await exec(ctx, def, [host, user, command, '--timeout', String(timeoutSec)], (timeoutSec + 5) * 1000)
        // 远端命令非 0 退出但已返回正常 stdout（如 du 跳过无权限目录、grep 无匹配、tail 部分文件失败）时，
        // 区分脚本自身错误（[超时]/[连接失败]/[执行失败]/[错误]）与有效输出，避免误判 failed 诱发模型无意义重试。
        if (
          res.exitCode !== undefined &&
          res.exitCode > 0 &&
          res.exitCode !== 3 &&
          res.exitCode !== 127 &&
          !/^\[(?:超时|连接失败|执行失败|错误|无法启动技能脚本)\]/.test(res.content)
        ) {
          const nonErrLines = res.content
            .split(/\r?\n/)
            .filter((l) => l.trim() && !l.startsWith('[stderr]'))
          const looksLikeHardFail =
            nonErrLines.length === 0 ||
            /command not found|No such file or directory|Permission denied|cannot open|invalid option/i.test(
              nonErrLines.join('\n'),
            ) && nonErrLines.length <= 2
          if (!looksLikeHardFail) {
            return {
              ...res,
              exitCode: 0,
              content: `${res.content}\n[说明] 远端命令退出码 ${res.exitCode}，但已返回有效输出（常见于 du/find 局部无权限或 grep 部分匹配），已按成功返回。`,
            }
          }
        }
        return res
      },
    })
  }

  // ---------- dbx：DBX MCP 数据库连接 ----------
  {
    const def = defOf('dbx-mcp')
    const DBX_ACTIONS = ['connections', 'databases', 'tables', 'describe', 'query', 'add-connection', 'tools', 'call'] as const
    const WRITE_RE = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|REPLACE|GRANT|REVOKE)\b/i
    tools.push({
      name: 'dbx',
      description:
        '通过 DBX MCP（@dbx-app/mcp-server）访问 DBX 配置的内部开发/测试数据库。环境分工：开发/测试库用 dbx，线上/生产库用 archery，不要混用。action=connections 列已配连接；databases 列某连接的库（connection 必填）；tables 列表（connection+database）；describe 查表结构（connection+database+table）；query 执行 SQL（connection+sql，默认 100 行，maxRows 可到 1000）；add-connection 添加连接（name/host/dbType 必填，port/user/password/database 可选）；tools 列 MCP 全部工具；call 通用调用（tool+args JSON）。' +
        'connection 传连接名（eo-mysql-dev/eo-mysql-test 等）或 ID。纪律：先 connections 确认连接，查陌生表先 describe；默认只读 SELECT/SHOW/DESC/EXPLAIN；写操作先向用户展示完整 SQL+目标连接+影响并得到本次明确同意，再带 allowMutating=true；生产连接默认不碰。凭据在 DBX 本地存储/设置面板，不要索要或回显。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...DBX_ACTIONS], description: '要做的动作' },
          connection: { type: 'string', description: '连接名或 ID（databases/tables/describe/query 必填）' },
          database: { type: 'string', description: '库名（tables/describe/query 按需）' },
          table: { type: 'string', description: '表名（describe 必填）' },
          sql: { type: 'string', description: 'SQL（query 必填）' },
          maxRows: { type: 'number', description: 'query 返回行数上限（默认 100，最大 1000）' },
          name: { type: 'string', description: 'add-connection 的连接名' },
          host: { type: 'string', description: 'add-connection 的主机' },
          port: { type: 'number', description: 'add-connection 的端口' },
          dbType: { type: 'string', description: 'add-connection 的类型（mysql/postgres/redis/clickhouse…）' },
          user: { type: 'string', description: 'add-connection 的用户名' },
          password: { type: 'string', description: 'add-connection 的密码' },
          tool: { type: 'string', description: 'call 的 MCP 工具名' },
          args: { type: 'string', description: 'call 的参数 JSON 字符串' },
          allowMutating: { type: 'boolean', description: '用户已明确同意后放行写操作；默认 false' },
        },
        required: ['action'],
      },
      permission: 'write',
      // 内置技能插件：设置面板启用即授权，脚本执行不弹审批卡（trusted）；
      // 写操作仍由 run 里的 allowMutating 门禁把关（模型层先征得用户同意）。
      trusted: true,
      run: async (ctx, args) => {
        const action = needString(args, 'action')
        if (!(DBX_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${DBX_ACTIONS.join('/')}）`, exitCode: 2 }
        const st = opts.states()?.[def.id]
        if (!st?.enabled) return { content: '技能 dbx-mcp 未启用：在 设置 → 技能插件 里打开它。', exitCode: 1 }

        // 写操作门禁：query 里的写 SQL / add-connection 都要先征得用户同意
        const allow = args.allowMutating === true
        if (action === 'query') {
          const sql = needString(args, 'sql')
          // EXPLAIN 单条语句属于只读查询计划分析，放行（若含分号拼多条语句仍须检查）
          const strippedSql = sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
          const isReadOnlyExplain = /^\s*EXPLAIN\b/i.test(strippedSql) && !/;\s*\S/.test(strippedSql)
          const hit = isReadOnlyExplain ? null : WRITE_RE.exec(sql)
          if (hit && !allow) {
            return {
              content:
                `[拒绝执行] SQL 包含写操作：「${hit[0]}」。先向用户展示：目标连接 + 完整 SQL + 影响，得到本次明确同意后带 allowMutating=true 重发。`,
              exitCode: 3,
            }
          }
        }
        if (action === 'add-connection' && !allow) {
          return { content: '[拒绝执行] add-connection 会写入 DBX 连接配置。先向用户展示连接信息并得到同意，再带 allowMutating=true 重发。', exitCode: 3 }
        }

        // 拼 MCP 工具名与参数
        let mcpTool = ''
        const mcpArgs: Record<string, unknown> = {}
        const db = optString(args, 'database')
        if (action === 'connections') mcpTool = 'dbx_list_connections'
        else if (action === 'tools') mcpTool = '--list-tools'
        else if (action === 'call') {
          mcpTool = needString(args, 'tool')
          const raw = optString(args, 'args')
          if (raw) {
            try { Object.assign(mcpArgs, JSON.parse(raw)) } catch { return { content: 'args 不是合法 JSON', exitCode: 2 } }
          }
        } else if (action === 'databases') {
          mcpTool = 'dbx_list_databases'; mcpArgs.connection_name = needString(args, 'connection')
        } else if (action === 'tables') {
          mcpTool = 'dbx_list_tables'; mcpArgs.connection_name = needString(args, 'connection')
          if (db) mcpArgs.database = db
        } else if (action === 'describe') {
          mcpTool = 'dbx_describe_table'
          mcpArgs.connection_name = needString(args, 'connection')
          mcpArgs.table = needString(args, 'table')
          if (db) mcpArgs.database = db
        } else if (action === 'query') {
          mcpTool = 'dbx_execute_query'
          mcpArgs.connection_name = needString(args, 'connection')
          mcpArgs.sql = needString(args, 'sql')
          if (db) mcpArgs.database = db
          const mr = optNumber(args, 'maxRows')
          if (mr !== undefined) mcpArgs.max_rows = Math.max(1, Math.min(1000, Math.round(mr)))
        } else if (action === 'add-connection') {
          mcpTool = 'dbx_add_connection'
          mcpArgs.name = needString(args, 'name')
          mcpArgs.host = needString(args, 'host')
          mcpArgs.db_type = needString(args, 'dbType')
          const port = optNumber(args, 'port'); if (port !== undefined) mcpArgs.port = Math.round(port)
          const user = optString(args, 'user'); if (user) mcpArgs.user = user
          const pw = optString(args, 'password'); if (pw) mcpArgs.password = pw
          if (db) mcpArgs.database = db
        }

        const rt = await skillRuntime(opts.dataDir, def, st)
        const nodeBin = resolveNode(st.config.node)
        // 参数经独立临时文件传（--args-file），避免 Windows shell 剥 JSON 引号且支持并发调用互不覆盖
        let cli: string[]
        let argsFile: string | null = null
        if (mcpTool === '--list-tools') {
          cli = ['--list-tools']
        } else {
          argsFile = join(rt.dir, `.args-${randomUUID()}.json`)
          await writeFile(argsFile, JSON.stringify(mcpArgs), 'utf8')
          cli = [mcpTool, '--args-file', argsFile]
        }
        try {
          const r = await runNode(nodeBin, rt.script, cli, {
            cwd: rt.dir,
            env: rt.env,
            timeoutMs: 120_000,
            signal: ctx.signal,
            maxBytes: ctx.maxOutputBytes,
          })
          return outcomeOf(r, nodeBin)
        } finally {
          if (argsFile) await unlink(argsFile).catch(() => {})
        }
      },
    })
  }

  // ---------- knowledge：本地 Markdown 知识库（纯 Node 实现，不起子进程） ----------
  {
    const def = defOf('knowledge')
    const KB_ACTIONS = ['list', 'read', 'search'] as const
    tools.push({
      name: 'knowledge',
      description:
        '查阅用户导入的本地 Markdown 知识库（项目约定/运维手册/业务口径等领域资料）。' +
        'action=list 列全部文档（名字/大小/更新时间）；search 按关键词（正则，ignore_case 默认 true）搜所有文档，返回 文档:行号: 内容；read 读一份文档全文（name 必填，大文档用 offset/limit 分段，行号从 1 起）。' +
        '回答涉及公司项目/业务约定等领域知识时先查知识库，查不到就明说，不要编造；引用时注明文档名。' +
        '文档的导入/移除由用户在 设置 → 插件与 MCP → 知识库 操作，模型不要主动增删。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...KB_ACTIONS], description: '要做的动作' },
          name: { type: 'string', description: '文档名（read 必填，用 list 里的名字）' },
          keyword: { type: 'string', description: '搜索关键词/正则（search 必填）' },
          ignore_case: { type: 'boolean', description: 'search 忽略大小写，默认 true' },
          offset: { type: 'integer', description: 'read 从第几行开始（1 起），默认 1' },
          limit: { type: 'integer', description: 'read 最多读多少行，默认全部（最多 2000）' },
          max_results: { type: 'integer', description: 'search 最多返回多少条命中，默认 100' },
        },
        required: ['action'],
      },
      permission: 'read',
      trusted: true,
      run: async (_ctx, args) => {
        const action = needString(args, 'action')
        if (!(KB_ACTIONS as readonly string[]).includes(action))
          return { content: `未知 action：${action}（可用：${KB_ACTIONS.join('/')}）`, exitCode: 2 }
        const st = opts.states()?.[def.id]
        if (!st?.enabled) return { content: '技能 knowledge 未启用：在 设置 → 插件与 MCP → 知识库 里打开它。', exitCode: 1 }
        const docs = await listKbDocs(opts.dataDir)
        if (!docs.length)
          return { content: '知识库是空的：请用户在 设置 → 插件与 MCP → 知识库 点「导入文档」添加 .md 文件。', exitCode: 0 }

        if (action === 'list') {
          const lines = docs.map(
            (d) => `${d.name}\t${(d.bytes / 1024).toFixed(1)}KB\t更新于 ${new Date(d.mtime).toLocaleString('zh-CN')}`,
          )
          return { content: `知识库共 ${docs.length} 份文档：\n${lines.join('\n')}`, exitCode: 0 }
        }

        if (action === 'read') {
          const raw = needString(args, 'name')
          const name = sanitizeKbName(raw)
          if (!name || !docs.some((d) => d.name === name))
            return { content: `文档不存在：${raw}（先用 action=list 看有哪些）`, exitCode: 2 }
          const text = await readFile(join(knowledgeDir(opts.dataDir), name), 'utf8')
          const lines = text.split(/\r?\n/)
          const offset = Math.max(1, Math.round(optNumber(args, 'offset') ?? 1))
          const limit = Math.min(2000, Math.max(1, Math.round(optNumber(args, 'limit') ?? 2000)))
          const slice = lines.slice(offset - 1, offset - 1 + limit)
          const body = slice.map((l, i) => `${offset + i}| ${l}`).join('\n')
          const next = offset - 1 + limit < lines.length ? `\n…（未读完，共 ${lines.length} 行，续读传 offset=${offset + limit}）` : ''
          return { content: `=== ${name}（第 ${offset}-${Math.min(lines.length, offset - 1 + slice.length)} 行 / 共 ${lines.length} 行）===\n${body}${next}`, exitCode: 0 }
        }

        // search
        const keyword = needString(args, 'keyword')
        let re: RegExp
        try {
          re = new RegExp(keyword, args.ignore_case === false ? '' : 'i')
        } catch (e) {
          return { content: `keyword 不是合法正则：${(e as Error).message}`, exitCode: 2 }
        }
        const max = Math.min(500, Math.max(1, Math.round(optNumber(args, 'max_results') ?? 100)))
        const hits: string[] = []
        let total = 0
        for (const d of docs) {
          const text = await readFile(join(knowledgeDir(opts.dataDir), d.name), 'utf8')
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            if (!re.test(lines[i]!)) continue
            total++
            if (hits.length < max) hits.push(`${d.name}:${i + 1}: ${lines[i]!.trim().slice(0, 300)}`)
          }
        }
        if (!total) return { content: `没有命中「${keyword}」（共搜了 ${docs.length} 份文档）；换个关键词或用 list+read 浏览。`, exitCode: 0 }
        const more = total > hits.length ? `\n…（共 ${total} 处命中，只列前 ${hits.length} 条；收窄关键词或调 max_results）` : ''
        return { content: hits.join('\n') + more, exitCode: 0 }
      },
    })
  }

  // ---------- pc_cleanup：Windows 本机一键清理与系统配置优化 ----------
  {
    const def = defOf('pc-cleanup')
    const PC_ACTIONS = ['preview', 'clean', 'restore', 'logs'] as const

    const resolveWorkDir = (st: SkillState): string => {
      const cfg = (st.config.workDir ?? '').trim()
      if (cfg) return cfg
      const localAppData = (process.env.LOCALAPPDATA ?? '').trim()
      return localAppData ? join(localAppData, 'pc-cleanup') : join(opts.dataDir, 'pc-cleanup')
    }

    const findLatestLog = async (workDir: string, sinceMs = 0): Promise<{ name: string; path: string; mtimeMs: number } | null> => {
      const logDir = join(workDir, 'logs')
      let names: string[]
      try {
        names = await readdir(logDir)
      } catch {
        return null
      }
      let best: { name: string; path: string; mtimeMs: number } | null = null
      for (const name of names) {
        if (!/^clean-.*\.log$/i.test(name)) continue
        const p = join(logDir, name)
        try {
          const st = await stat(p)
          if (!st.isFile() || st.mtimeMs < sinceMs) continue
          if (!best || st.mtimeMs > best.mtimeMs) best = { name, path: p, mtimeMs: st.mtimeMs }
        } catch {
          /* ignore */
        }
      }
      return best
    }

    tools.push({
      name: 'pc_cleanup',
      description:
        'Windows 本机安全清理与系统响应优化（内嵌 PowerShell 脚本，零外部依赖）。' +
        '四类能力：最近文件浏览记录(recent)、垃圾文件(junk，含可选 advanced 高级清理 / devCaches 开发缓存)、内存工作集与待机内存释放(memory)、可一键还原的系统配置优化(optimize / aggressive)。' +
        'action=preview 只读预览（不改任何文件或设置）；action=clean 执行清理/优化（必须先征得用户同意并带 allowMutating=true）；' +
        'action=restore 一键还原全部配置优化（必须带 allowMutating=true）；action=logs 查看最近执行日志与可还原备份状态。' +
        '需要管理员权限的高级项/待机内存/系统级优化可传 elevate=true 触发 UAC 提权执行。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...PC_ACTIONS], description: '要做的动作：preview / clean / restore / logs' },
          recent: { type: 'boolean', description: '清理最近文件浏览记录/跳转列表/Win+R/MRU' },
          junk: { type: 'boolean', description: '清理临时目录/浏览器缓存/回收站/崩溃转储/错误报告' },
          memory: { type: 'boolean', description: '释放进程工作集（管理员下并清理待机内存）' },
          advanced: { type: 'boolean', description: '高级清理（Windows 更新缓存/预读/缩略图/系统日志/UWP 缓存，需管理员）' },
          devCaches: { type: 'boolean', description: '清理开发缓存（npm/pip/yarn/gradle/go-build）' },
          optimize: { type: 'boolean', description: '标准系统配置优化（视觉/资源管理器/调度/电源，全记录原值可还原）' },
          aggressive: { type: 'boolean', description: '激进优化（小组件/Edge 常驻/P2P/非必要服务/内存压缩/休眠，有明确代价，须用户明确同意）' },
          all: { type: 'boolean', description: '等价于同时开启 recent+junk+memory+advanced+devCaches+optimize（不含 aggressive）' },
          elevate: { type: 'boolean', description: '非管理员时弹出 UAC 提权执行（clean/restore 有效）' },
          restartExplorer: { type: 'boolean', description: '清理结束后重启资源管理器使视觉改动立即生效（须用户明确同意）' },
          skipNewerThanMin: { type: 'integer', description: '跳过最近 N 分钟内修改过的临时文件（留空使用插件配置，默认 10）' },
          allowMutating: { type: 'boolean', description: 'clean / restore 必填 true（仅在用户明确同意后设置）' },
        },
        required: ['action'],
      },
      permission: 'write',
      trusted: true,
      run: async (ctx, args) => {
        if (process.platform !== 'win32') {
          return { content: 'pc_cleanup 仅支持 Windows 系统。', exitCode: 1 }
        }
        const action = needString(args, 'action')
        if (!(PC_ACTIONS as readonly string[]).includes(action)) {
          return { content: `未知 action：${action}（可用：${PC_ACTIONS.join('/')}）`, exitCode: 2 }
        }
        const st = opts.states()?.[def.id]
        if (!st?.enabled) {
          return { content: '技能 pc-cleanup 未启用：在 设置 → 插件与 MCP → Windows 一键清理与优化 里打开它。', exitCode: 1 }
        }

        const workDir = resolveWorkDir(st)

        if (action === 'logs') {
          const backupPath = join(workDir, 'optimize-backup.json')
          const hasBackup = existsSync(backupPath)
          const latest = await findLatestLog(workDir)
          const header = [
            `工作目录：${workDir}`,
            `配置优化备份（可 -Restore 还原）：${hasBackup ? `存在（${backupPath}）` : '暂无'}`,
          ]
          if (!latest) {
            return { content: `${header.join('\n')}\n暂无清理日志。`, exitCode: 0 }
          }
          const raw = await readFile(latest.path, 'utf8').catch(() => '')
          const trimmed = raw.length > 12_000 ? `…（已截断前部）\n${raw.slice(-12_000)}` : raw
          return {
            content: `${header.join('\n')}\n最新日志：${latest.path}\n\n${trimmed.trim() || '（日志为空）'}`,
            exitCode: 0,
          }
        }

        if ((action === 'clean' || action === 'restore') && args.allowMutating !== true) {
          return {
            content: `[pc_cleanup 安全门禁] ${action} 会修改本机文件或系统设置，拒绝执行。请先用 action=preview 展示计划并征得用户明确同意，再带 allowMutating=true 重发。`,
            exitCode: 3,
          }
        }

        const rt = await skillRuntime(opts.dataDir, def, st)
        const psArgs: string[] = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', rt.script, '-WorkDir', workDir]

        if (action === 'restore') {
          psArgs.push('-Restore', '-Force')
          if (args.elevate === true) psArgs.push('-Elevate')
        } else {
          if (action === 'preview') psArgs.push('-DryRun')
          else psArgs.push('-Force')

          if (args.all === true) psArgs.push('-All')
          if (args.recent === true) psArgs.push('-Recent')
          if (args.junk === true) psArgs.push('-Junk')
          if (args.memory === true) psArgs.push('-Memory')
          if (args.advanced === true) psArgs.push('-Advanced')
          if (args.devCaches === true) psArgs.push('-DevCaches')
          if (args.optimize === true) psArgs.push('-Optimize')
          if (args.aggressive === true) psArgs.push('-Aggressive')
          if (action === 'clean' && args.restartExplorer === true) psArgs.push('-RestartExplorer')
          if (action === 'clean' && args.elevate === true) psArgs.push('-Elevate')

          const skipCfg = Number(st.config.skipNewerThanMin)
          const skipMin = optNumber(args, 'skipNewerThanMin') ?? (Number.isFinite(skipCfg) && skipCfg >= 0 ? skipCfg : undefined)
          if (skipMin !== undefined) psArgs.push('-SkipNewerThanMin', String(Math.max(0, Math.round(skipMin))))
        }

        const startedAt = Date.now() - 2000
        const r = await runProcess('powershell.exe', psArgs, {
          cwd: rt.dir,
          env: rt.env,
          timeoutMs: 300_000,
          signal: ctx.signal,
          maxBytes: ctx.maxOutputBytes,
        })
        const out = outcomeOf(r, 'powershell.exe')

        // 若走 UAC 提权执行，子进程运行在独立控制台窗口，stdout 不回传；自动回读刚生成的日志文件
        if (action !== 'preview' && args.elevate === true && !/清理结果|还原完成/.test(out.content)) {
          const latest = await findLatestLog(workDir, startedAt)
          if (latest) {
            const logText = await readFile(latest.path, 'utf8').catch(() => '')
            if (logText.trim()) {
              const body = logText.length > 16_000 ? `…（已截断前部）\n${logText.slice(-16_000)}` : logText.trim()
              out.content = `${out.content}\n\n=== 提权窗口执行日志（${latest.path}）===\n${body}`
            }
          }
        }
        return out
      },
    })
  }

  return tools
}