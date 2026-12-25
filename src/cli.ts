#!/usr/bin/env node
/**
 * PackLeader CLI
 *
 *   pl "把 README 的 TODO 补上"      单次执行
 *   pl                               交互模式
 *   pl audit [-n 20] [--tool bash] [--cost] [--json]
 *   pl undo [--turn 3] [--session s-…] [--force]
 *   pl sessions
 */

// audit 模块（node:sqlite）按需加载；顺手过滤掉它的实验性警告，否则每次启动都往 stderr 打一行
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return
  console.warn(w.stack ?? `${w.name}: ${w.message}`)
})

import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { ApprovalBroker } from './core/approval.ts'
import { Checkpoints } from './core/checkpoint.ts'
import { Agent } from './core/loop.ts'
import { Policy } from './core/policy.ts'
import { Session } from './core/session.ts'
import { contextWindowOf, llmTimeoutsOf, loadSettingsSync, providersOf, reasoningFrom, reasoningExtraBody } from './core/settings.ts'
import { registerSkillSecrets } from './core/skills.ts'
import { PERF_MODES } from './core/settings.ts'
import type { PerfMode } from './core/settings.ts'
import { newRunId, resolveLogsDir, perfDir } from './core/perf.ts'
import { analyze, loadPerfRecords, renderPerfReport } from './core/perfreport.ts'
import type { Mode } from './core/types.ts'
import { OpenAiClient } from './llm/openai.ts'
import { createDefaultTools } from './tools/index.ts'
import { createSubagentTool } from './tools/subagent.ts'
import { resolveShell, runShell } from './tools/shell.ts'
import { TerminalApprover } from './tui/approval.ts'
import { decideInterrupt } from './core/interrupt.ts'
import { CliRenderer, bold, cyan, dim, gray, green, red, yellow } from './tui/render.ts'

import { APP_VERSION } from './core/version.ts'
const VERSION = APP_VERSION
const BOOL_FLAGS = new Set([
  'yes', 'deny', 'json', 'continue', 'no-color', 'force', 'cost', 'help', 'version', 'show-reasoning', 'repl', 'tray', 'dev', 'no-auth',
])

interface Parsed {
  command: 'run' | 'audit' | 'undo' | 'sessions' | 'help' | 'version' | 'doctor' | 'gui' | 'perf' | 'serve'
  flags: Record<string, string | boolean>
  positional: string[]
}

function parse(argv: string[]): Parsed {
  const flags: Record<string, string | boolean> = {}
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
        continue
      }
      const key = a.slice(2)
      if (BOOL_FLAGS.has(key)) flags[key] = true
      else {
        const next = argv[i + 1]
        if (next && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else flags[key] = true
      }
    } else positional.push(a)
  }
  const known = ['audit', 'undo', 'sessions', 'help', 'version', 'doctor', 'gui', 'perf', 'serve']
  const head = positional[0]
  const command = (head && known.includes(head) ? positional.shift()! : 'run') as Parsed['command']
  return { command, flags, positional }
}

function str(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' ? v : undefined
}

function num(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flags[key]
  const n = typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

interface Config {
  dataDir: string
  root: string
  mode: Mode
  apiKey: string
  baseURL: string
  /** 端点是不是用户显式给的（命令行 / 环境变量 / config.json 里那家）；false ＝ 还在内置的 DeepSeek 官方端点 */
  baseExplicit: boolean
  model: string
  approval: 'ask' | 'allow' | 'deny'
  maxSteps: number
  verify: string
  /** LLM 三层超时（毫秒）：来自 config.json 的 *Secs；不带的字段由客户端自己兜默认 */
  llmTimeouts: { firstByteMs?: number; idleMs?: number; timeoutMs?: number }
  /** 性能日志档（off / basic / full），启动时传给界面进程 */
  perf: PerfMode
  /** 日志目录：命令行 > PL_LOGS > config.json > ~/.packleader/logs */
  logsDir: string
}

function resolveConfig(flags: Record<string, string | boolean>): Config {
  // 环境变量按「空串＝没设」处理：脚本里 `PL_API_KEY=` 这种写法很常见，
  // 用 ?? 判的话空串会占住位置，config.json 里存的 Key 就再也轮不到（真机上是 401）。
  const env = (k: string): string | undefined => process.env[k]?.trim() || undefined
  const dataDir = resolve(str(flags, 'data-dir') ?? env('PACKLEADER_HOME') ?? join(homedir(), '.packleader'))
  // 优先级：命令行 > 环境变量 > <data>/config.json > 内置默认。
  // 界面里填的端点/Key 也写这个文件，所以装完之后不设任何环境变量也能用。
  const saved = loadSettingsSync(dataDir)
  // 供应商列表：界面里配了多家时，命令行/环境变量没指定就用「当前选中的那家」。
  // 列表是空的话 cur 为 undefined，后面自然回落到旧字段与内置默认端点。
  const { list: savedProviders, active: savedActive } = providersOf(saved)
  const cur = savedProviders.find((p) => p.id === savedActive)
  const providerKey = cur?.apiKey ?? saved.apiKey
  const providerUrl = cur?.baseURL ?? saved.baseURL
  const providerModel = cur?.model || saved.model
  // 权限档：命令行 > 环境变量 > config.json（界面上切过的档）> guarded
  const mode = (str(flags, 'mode') ?? process.env.PL_MODE ?? saved.mode ?? 'guarded') as Mode
  if (!['read-only', 'plan', 'guarded', 'full'].includes(mode)) throw new Error(`--mode 只能是 read-only / plan / guarded / full，收到 ${mode}`)
  const approval = flags.deny ? 'deny' : flags.yes ? 'allow' : ((process.env.PL_APPROVAL as Config['approval']) ?? 'ask')
  return {
    dataDir,
    root: resolve(str(flags, 'cwd') ?? process.cwd()),
    mode,
    // 优先级：命令行 / PL_API_KEY（显式）> config.json（界面里存过的）> 第三方环境变量。
    // DEEPSEEK_API_KEY / OPENAI_API_KEY 压到 providerKey 前面的话，开发机上装了别家工具时
    // 就会拿别家的 Key 去打这里配的端点（401），host 那条路同理。
    apiKey:
      str(flags, 'api-key') ??
      env('PL_API_KEY') ??
      providerKey ??
      env('DEEPSEEK_API_KEY') ??
      env('OPENAI_API_KEY') ??
      '',
    // 优先级与 apiKey 对齐：显式参数 > config.json 里配过的端点 > 第三方环境变量。
    // 否则机器上装了别家工具设了 DEEPSEEK_BASE_URL 时，Key 取的是 config.json、端点却取环境变量，直接错配。
    baseURL:
      str(flags, 'base-url') ??
      env('PL_BASE_URL') ??
      providerUrl ??
      env('DEEPSEEK_BASE_URL') ??
      'https://api.deepseek.com/v1',
    baseExplicit: Boolean(str(flags, 'base-url') || env('PL_BASE_URL') || env('DEEPSEEK_BASE_URL') || providerUrl),
    model: str(flags, 'model') ?? env('PL_MODEL') ?? providerModel ?? 'deepseek-chat',
    approval,
    maxSteps: num(flags, 'max-steps') ?? 100,
    // 空串 = 自动识别（detectVerifier）
    verify: flags['no-verify'] === true ? '' : (str(flags, 'verify') ?? saved.verify ?? ''),
    // 长上下文首次出字很慢，超时能在 config.json 里调（首字节 / 块间空闲 / 整体）
    llmTimeouts: llmTimeoutsOf(saved),
    // 性能日得：命令行 > PL_PERF > config.json > basic（写坏了当没写）
    perf: ((): PerfMode => {
      const raw = str(flags, 'perf') ?? process.env.PL_PERF ?? saved.perf ?? 'basic'
      return (PERF_MODES as readonly string[]).includes(raw) ? (raw as PerfMode) : 'basic'
    })(),
    // 日志目录：命令行 > PL_LOGS > config.json > ~/.packleader/logs
    logsDir: str(flags, 'logs-dir') ?? resolveLogsDir(saved),
  }
}

function help(): void {
  process.stdout.write(`${bold('PackLeader')} v${VERSION} — 轻量单机 Agent

${bold('用法')}
  pl [选项] "任务描述"        单次执行，输出结果后退出
  pl                         交互模式（/exit 退出，/undo 撤销，/sessions 列表）
  pl audit [选项]            审计账本（工具调用 / 成本）；pl audit rebuild 从日志重建
  pl undo [--turn N]         撤销某一轮的所有文件改动
  pl sessions                列出历史会话
  pl doctor                  自检（node / shell / 数据目录 / 端点 / 模型）
  pl gui                     打开桌面窗口（里面可以填端点/Key；关窗收进托盘，右键托盘退出）
  pl gui --tray              只进托盘，不弹窗口（开机自启用它）
  pl serve [--port 4399]     启动跨平台独立 Web 服务（浏览器访问完整界面，内置 Token 鉴权）
  pl perf [--runs N]         启动 / 卡顿 / 慢工具的性能报告（默认看最近 3 次启动）

${bold('选项')}
  --cwd <dir>          工作目录（默认当前目录）
  --mode <m>           read-only | guarded | full（默认 guarded）
  --yes                自动放行所有审批（仍受 read-only 约束）
  --deny               一律拒绝审批（CI 用）
  --model <name>       模型名（默认 deepseek-chat）
  --base-url <url>     OpenAI 兼容端点（默认 https://api.deepseek.com/v1）
  --api-key <key>      API Key（或用 PL_API_KEY / DEEPSEEK_API_KEY）
  --resume <id>        恢复指定会话
  --continue           恢复最近一次会话
  --data-dir <dir>     数据目录（默认 ~/.packleader）
  --max-steps <n>      单轮最多几步（默认 100）
  --verify <cmd>       改完文件后跑这条验证命令（默认自动识别 npm test / cargo test / go test / pytest）
  --no-verify          关掉自动验证
  --json               以 NDJSON 输出事件（给脚本/CI 用）
  --repl               强制进入交互模式（stdin 不是终端时也可用，便于脚本驱动）
  --show-reasoning     打印模型的思考流

${bold('示例')}
  pl --mode read-only "这个仓库用什么构建？"
  pl "把 src/config.ts 里重复的校验抽成一个函数"
  pl --yes "跑测试并修掉失败的用例"
  pl audit -n 10 --cost
  pl undo --turn 3

${dim('环境变量：PL_API_KEY / PL_BASE_URL / PL_MODEL / PL_MODE / PL_APPROVAL / PL_SHELL / PACKLEADER_HOME')}
${dim('配置文件：<数据目录>/config.json（界面里填的端点/Key 存在这里，环境变量优先级更高）')}
`)
}

/** 桌面窗口：启动 WebView2 + React 桌面壳（PackLeaderDesk.exe） */
async function cmdGui(cfg: Config, flags: Record<string, string | boolean>): Promise<void> {
  const repoRoot = join(import.meta.dirname, '..')

  // 一次启动 = 一个 run：run / t0 从这里往下传（启动器 exe 已经给过就沿用它的，
  // 这样「双击 → 窗口出现」是一条完整时间轴，而不是两边各算各的）
  if (!process.env.PL_PERF_RUN) process.env.PL_PERF_RUN = newRunId()
  if (!process.env.PL_PERF_T0) process.env.PL_PERF_T0 = String(Date.now())

  const deskCandidates = [
    join(repoRoot, 'desk', 'PackLeaderDesk.exe'),
    join(repoRoot, 'build', 'out', 'PackLeaderDesk.exe'),
  ]
  const desk = deskCandidates.find((p) => existsSync(p))
  if (!desk) {
    process.stderr.write(`${red('找不到桌面壳')}：PackLeaderDesk.exe（请先运行 scripts/build-desk.ps1 构建）\n`)
    process.exitCode = 1
    return
  }

  const args = ['--root', repoRoot, '--cwd', cfg.root, '--data-dir', cfg.dataDir]
  if (typeof flags.resume === 'string') args.push('--resume', flags.resume)
  if (flags.tray) args.push('--tray')
  if (flags.dev) args.push('--dev')
  const child = spawn(desk, args, {
    env: {
      ...process.env,
      PL_NODE: process.execPath,
      PL_PERF: cfg.perf,
      PL_PERF_RUN: process.env.PL_PERF_RUN ?? '',
      PL_PERF_T0: process.env.PL_PERF_T0 ?? '',
      PL_LOGS: cfg.logsDir,
    },
    stdio: 'inherit',
    windowsHide: false,
  })
  process.stdout.write(`${dim('已打开窗口（WebView2）；关闭窗口后收进托盘，右键托盘图标可以退出。')}\n`)
  await new Promise<void>((r) => child.on('close', () => r()))
}

/**
 * 性能报告：读 %LOCALAPPDATA%\PackLeader\perf 下的 JSONL，按「一次启动」聚合成报告。
 * 只读，不改任何东西；数据不在就给怎么开、怎么看。
 */
async function cmdPerf(cfg: Config, flags: Record<string, string | boolean>): Promise<void> {
  const dir = str(flags, 'dir') ?? perfDir()
  const runs = num(flags, 'runs') ?? 3
  const days = num(flags, 'days') ?? 7
  const records = await loadPerfRecords(dir, { days })
  if (!records.length) {
    process.stdout.write(
      `${yellow('还没有性能日志')}\n` +
        `  当前档位 ${bold(cfg.perf)}（config.json 里的 perf 字段，或 --perf off / basic / full）\n` +
        `  目录：${dir}\n  用一次界面（pl gui）之后再来，关窗时会把缓冲落盘。\n`,
    )
    return
  }
  for (const line of renderPerfReport(analyze(records), { runs, dir })) process.stdout.write(`${line}\n`)
}

async function cmdDoctor(cfg: Config, flags: Record<string, string | boolean>): Promise<void> {
  const rows: Array<{ name: string; ok: boolean | 'skip'; detail: string }> = []
  const mark = (ok: boolean | 'skip') => (ok === 'skip' ? yellow('–') : ok ? green('✓') : red('✗'))

  const [maj = 0, min = 0] = process.versions.node.split('.').map(Number)
  rows.push({
    name: 'node',
    ok: maj > 22 || (maj === 22 && min >= 18),
    detail: `v${process.versions.node}（需要 ≥ 22.18：靠原生类型剥离直接跑 TS）`,
  })

  const shell = resolveShell()
  const probe = await runShell('echo packleader-ok', { cwd: cfg.root, timeoutMs: 15_000 })
  const shellOk = probe.stdout.includes('packleader-ok') && probe.exitCode === 0
  rows.push({
    name: 'shell',
    ok: shellOk,
    detail: shellOk
      ? `${shell.label}  ${shell.file}${shell.legacy ? '  (无 && ，用 ;)' : ''}`
      : `${shell.label}  ${shell.file} — ${probe.stderr.split('\n')[0] ?? '启动失败'}（可用 PL_SHELL 指定）`,
  })

  let dataOk = false
  let dataDetail = cfg.dataDir
  try {
    await mkdir(cfg.dataDir, { recursive: true })
    const file = join(cfg.dataDir, '.probe')
    await writeFile(file, 'ok', 'utf8')
    await rm(file, { force: true })
    dataOk = true
  } catch (e) {
    dataDetail = `${cfg.dataDir} — ${(e as Error).message}`
  }
  rows.push({ name: 'data-dir', ok: dataOk, detail: dataDetail })

  // 审计库：只是投影，坏了不挡路，但要让人看见（open 会执行建表 DDL，等于验证了可写）
  let auditOk = false
  let auditDetail = join(cfg.dataDir, 'audit.sqlite')
  try {
    const { Audit } = await import('./core/audit.ts')
    const audit = await Audit.open(join(cfg.dataDir, 'audit.sqlite'), { logsDir: cfg.logsDir })
    auditOk = audit.enabled
    auditDetail = audit.enabled ? `${audit.path}（写失败不影响会话）` : `${audit.path} 不可用，仍靠 JSONL 日志`
    audit.close()
  } catch (e) {
    auditDetail = `${auditDetail} — ${(e as Error).message}`
  }
  rows.push({ name: 'audit', ok: auditOk, detail: auditDetail })

  const rootOk = existsSync(cfg.root)
  rows.push({ name: 'workspace', ok: rootOk, detail: `${cfg.root}${rootOk ? '' : '（不存在）'}` })

  let modelOk: boolean | 'skip' = 'skip'
  let endpointDetail = cfg.baseURL
  try {
    const res = await fetch(`${cfg.baseURL.replace(/\/+$/, '')}/models`, {
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      modelOk = false
      endpointDetail = `${cfg.baseURL} → HTTP ${res.status}`
    } else {
      const json = (await res.json()) as { data?: Array<{ id?: string }> }
      const ids = (json.data ?? []).map((d) => d.id).filter((x): x is string => Boolean(x))
      modelOk = ids.includes(cfg.model)
      endpointDetail = ids.includes(cfg.model)
        ? `${cfg.baseURL} → ${ids.length} 个模型，包含 ${cfg.model}`
        : `${cfg.baseURL} → ${ids.length} 个模型，但没有 ${cfg.model}（有 ${ids.slice(0, 5).join(', ')}）`
    }
  } catch (e) {
    modelOk = false
    endpointDetail = `${cfg.baseURL} 不可达：${(e as Error).message}`
  }
  rows.push({ name: 'model', ok: modelOk, detail: endpointDetail })
  if (!cfg.apiKey) {
    // 免鉴权的端点（本地 llama.cpp / 内部网关）本来就没有 Key：只要端点是自己指定的，
    // 这里就只当提示（–），不算没通过
    rows.push(
      cfg.baseExplicit
        ? { name: 'api-key', ok: 'skip', detail: `未设置（${cfg.baseURL} 不校验鉴权时可以没有）` }
        : { name: 'api-key', ok: false, detail: '未设置（PL_API_KEY / DEEPSEEK_API_KEY / --api-key）' },
    )
  }

  process.stdout.write(`${bold('PackLeader doctor')}\n`)
  for (const r of rows) {
    process.stdout.write(`  ${mark(r.ok)} ${r.name.padEnd(10)} ${dim(r.detail)}\n`)
  }
  const failed = rows.filter((r) => r.ok === false).length
  process.stdout.write(
    failed ? `\n${red(`${failed} 项没通过`)}\n` : `\n${green('全部通过')}，可以开跑\n`,
  )
  if (failed) process.exitCode = 1
  void flags
}

async function cmdSessions(cfg: Config): Promise<void> {
  const list = await Session.list(cfg.dataDir)
  if (!list.length) {
    process.stdout.write(dim('还没有任何会话\n'))
    return
  }
  process.stdout.write(`${bold('会话')}  (${cfg.dataDir})\n`)
  for (const s of list) {
    const when = new Date(s.updatedAt).toLocaleString('zh-CN')
    process.stdout.write(`  ${cyan(s.id)}  ${String(s.turns).padStart(2)} 轮  ${gray(when)}  ${s.title}\n`)
  }
}

async function cmdAudit(cfg: Config, flags: Record<string, string | boolean>, positional: string[]): Promise<void> {
  const { Audit } = await import('./core/audit.ts')
  const audit = await Audit.open(join(cfg.dataDir, 'audit.sqlite'), { logsDir: cfg.logsDir })
  const sessionId = str(flags, 'session')
  const limit = num(flags, 'n') ?? 20

  if (positional[0] === 'rebuild') {
    const r = await audit.rebuild(join(cfg.dataDir, 'sessions'))
    process.stdout.write(
      `${green('重建完成')}  ${r.sessions} 个会话 / ${r.toolCalls} 次工具调用 / ${r.llmCalls} 次模型调用 / ${r.approvals} 次审批\n`,
    )
    audit.close()
    return
  }

  if (flags.cost) {
    const c = audit.cost()
    process.stdout.write(
      `${bold('累计')}  ${c.calls} 次模型调用  prompt ${c.prompt}  completion ${c.completion}  cache_read ${c.cacheRead}\n`,
    )
    audit.close()
    return
  }

  const rows = audit.queryToolCalls({ sessionId, tool: str(flags, 'tool'), limit })
  if (flags.json) {
    process.stdout.write(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    audit.close()
    return
  }
  if (!rows.length) {
    process.stdout.write(dim('审计库里还没有工具调用（或该会话尚未产生）\n'))
    audit.close()
    return
  }
  process.stdout.write(`${bold('工具调用')}  最近 ${rows.length} 条\n`)
  for (const r of rows) {
    const ok = Number(r.ok) === 1 ? green('✓') : red('✗')
    const when = new Date(Number(r.finished_at)).toLocaleTimeString('zh-CN')
    const tool = String(r.tool).padEnd(12)
    const ms = `${String(r.ms ?? 0)}ms`.padStart(8)
    const bytes = `${r.out_bytes ?? 0}B`.padStart(7)
    const dec = r.decision && String(r.decision) !== 'allowed' ? yellow(String(r.decision)) : ''
    const auto = Number(r.auto) === 1 ? gray('auto') : ''
    process.stdout.write(`  ${ok} ${gray(when)}  ${tool}${gray(ms)}${gray(bytes)} ${dec} ${auto}\n`)
  }
  audit.close()
}

async function cmdUndo(cfg: Config, flags: Record<string, string | boolean>): Promise<void> {
  const session = str(flags, 'session') ? await Session.open(cfg.dataDir, str(flags, 'session')!) : await Session.latest(cfg.dataDir)
  if (!session) {
    process.stdout.write(dim('没有可撤销的会话\n'))
    return
  }
  const ck = new Checkpoints(join(cfg.dataDir, 'ckpt'))
  const turn = num(flags, 'turn')
  const r = await ck.undo(session.id, turn, { force: flags.force === true })
  if (!r.restored.length && !r.removed.length && !r.conflicts.length) {
    process.stdout.write(dim(`会话 ${session.id} 没有被快照过的改动\n`))
    return
  }
  for (const p of r.restored) process.stdout.write(`${green('恢复')} ${p}\n`)
  for (const p of r.removed) process.stdout.write(`${cyan('删除')} ${p}（该轮新建）\n`)
  for (const p of r.conflicts) process.stdout.write(`${yellow('冲突')} ${p}（内容已被外部改动，加 --force 覆盖）\n`)
  for (const p of r.skipped) process.stdout.write(`${gray('跳过')} ${p}（过大或二进制）\n`)
}

async function cmdServe(cfg: Config, flags: Record<string, string | boolean>): Promise<void> {
  const { startWebServer } = await import('./serve.ts')
  const host = str(flags, 'host') ?? '127.0.0.1'
  const port = num(flags, 'port') ?? 4399
  const token = str(flags, 'token')
  const noAuth = flags['no-auth'] === true
  const handle = await startWebServer({
    host,
    port,
    token,
    noAuth,
    cwd: cfg.root,
    dataDir: cfg.dataDir,
    session: str(flags, 'resume'),
    mode: cfg.mode,
  })
  process.stdout.write(`${bold('PackLeader Web 服务已启动')}  v${VERSION}\n`)
  process.stdout.write(`  访问地址：${cyan(handle.url)}\n`)
  process.stdout.write(`  工作目录：${dim(cfg.root)}\n`)
  if (handle.token) process.stdout.write(`  鉴权 Token：${dim(handle.token)}\n`)
  process.stdout.write(dim('按 Ctrl+C 停止服务。\n'))
  await new Promise<void>((resolveExit) => {
    const shutdown = () => {
      void handle.close().finally(() => resolveExit())
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

async function main(): Promise<void> {
  const { command, flags, positional } = parse(process.argv.slice(2))
  if (flags.help || command === 'help') return help()
  if (flags.version || command === 'version') return void process.stdout.write(`packleader ${VERSION}\n`)

  const cfg = resolveConfig(flags)
  if (command === 'sessions') return cmdSessions(cfg)
  if (command === 'audit') return cmdAudit(cfg, flags, positional)
  if (command === 'undo') return cmdUndo(cfg, flags)
  if (command === 'doctor') return cmdDoctor(cfg, flags)
  if (command === 'gui') return cmdGui(cfg, flags)
  if (command === 'perf') return cmdPerf(cfg, flags)
  if (command === 'serve') return cmdServe(cfg, flags)

  if (!cfg.apiKey) {
    // 没 Key 本身不算错：本地推理服务、免鉴权网关的 Key 就是空的。
    // 只有「既没 Key、端点也没自己指定过」（＝还在内置的 DeepSeek 官方端点）时才提前拦下，
    // 省得跑起来等一个 401 才看懂。
    if (!cfg.baseExplicit) {
      process.stderr.write(
        `${red('缺少 API Key')}\n  设置 PL_API_KEY，或用 --api-key / DEEPSEEK_API_KEY 传入。\n` +
          `  端点不校验鉴权的话，用 --base-url 指定端点即可不带 Key（默认 ${cfg.baseURL} · ${cfg.model}）。\n`,
      )
      process.exitCode = 2
      return
    }
  }

  const json = flags.json === true
  const renderer = new CliRenderer({
    json,
    showReasoning: flags['show-reasoning'] === true,
    onEvent: json ? (e) => process.stdout.write(`${JSON.stringify(e)}\n`) : undefined,
  })

  // `--repl` / PL_REPL=1：即使 stdin 不是 TTY 也进交互模式（便于用管道驱动、写集成测试）
  const forceRepl = flags.repl === true || process.env.PL_REPL === '1'
  const interactive = forceRepl || Boolean(process.stdin.isTTY)

  // 用「单一异步迭代器 + 自己排队」拿输入，而不是 rl.question：
  //   - rl.question 只接住提问那一刻到达的行，管道里的其它行会被丢掉
  //   - EOF 之后 rl.question 会抛 ERR_USE_AFTER_CLOSE，这里改成返回 null（正常退出）
  // ---- Ctrl+C 中断（状态声明在 ask 之前：ask 要维护 inputPending）----
  // 语义：进行中按一次 → 打断当前轮（落 turn/end reason=cancelled，回提示符）；
  //       空闲时按 → 退出（与普通 CLI 一致）；被打断后再按 → 强退。
  // 为什么第一次不直接退出：模型跑几十秒是常态，误按一次就把整段会话的收尾丢掉，
  // 比"多按一次"糟得多。桌面端本来就是这么分的（abort 不退出），两端口径要对齐。
  let turnCtrl: AbortController | undefined
  let busy = false
  let inputPending = false
  let sigintBound = false
  let lastSigint = 0
  /** 强退前要做的事（关审计库）。由 cleanup 定义后回填，避免 TDZ */
  let finalize: (() => void) | undefined

  let rl: ReturnType<typeof createInterface> | undefined
  let lines: AsyncIterator<string> | undefined
  const ask = async (q: string): Promise<string | null> => {
    rl ??= createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
      crlfDelay: Infinity,
    })
    lines ??= rl[Symbol.asyncIterator]()
    if (!sigintBound) {
      sigintBound = true
      // TTY 下 Ctrl+C 是 readline 的事件而不是进程信号。不在这里绑就没有 listener，
      // readline 会把输入流 pause 掉——表现就是"按了没反应"，所以两边都要绑。
      rl.on('SIGINT', onSigint)
    }
    if (process.stdin.isTTY) {
      rl.setPrompt(q)
      rl.prompt()
    } else {
      process.stdout.write(q)
    }
    inputPending = true
    try {
      const next = await lines.next()
      if (next.done) return null
      // 非 TTY 时用户输入不会被回显，补一个换行，免得提示和后续输出挤在一行
      if (!process.stdin.isTTY) process.stdout.write('\n')
      return next.value
    } finally {
      inputPending = false
    }
  }

  // ---- Ctrl+C 中断 ----
  // 语义见上方声明处的注释；这里只做接线。
  const onSigint = (): void => {
    // TTY 下是 readline 的 'SIGINT' 事件，非 TTY 下是进程信号；两条路都绑同一个
    // 处理函数，这里去重一次，否则一次按键可能既 abort 又 exit。
    const now = Date.now()
    if (now - lastSigint < 80) return
    lastSigint = now

    if (decideInterrupt({ busy, aborted: turnCtrl?.signal.aborted ?? false }) === 'abort') {
      turnCtrl?.abort()
      // 审批卡正等输入时那个 lines.next() 还挂着。异步迭代器不允许并发 next，
      // 不喂它一行，下一次提问就会永远等下去。空行 = 默认拒绝，语义也对得上。
      if (inputPending) {
        inputPending = false
        rl?.write('\n')
      }
      process.stdout.write(`\n${yellow('已中断当前轮')}${dim('（再按一次 Ctrl+C 退出）')}\n`)
      return
    }
    process.stdout.write('\n')
    // 退出前把审计库正常关掉。用 finalize 变量而不是直接调 cleanup：
    // SIGINT 可能在 cleanup 定义之前就到（极窄窗口），那时直接引用会撞上 TDZ。
    finalize?.()
    process.exit(130)
  }
  process.on('SIGINT', onSigint)

  const { Audit } = await import('./core/audit.ts')
  const audit = await Audit.open(join(cfg.dataDir, 'audit.sqlite'), { logsDir: cfg.logsDir })
  const checkpoints = new Checkpoints(join(cfg.dataDir, 'ckpt'))
  // 技能插件：启动时读一次配置（CLI 改配置要重启，与端点/Key 同一语义）
  const skillStates = loadSettingsSync(cfg.dataDir).skills
  registerSkillSecrets(skillStates)
  // 后台作业完成提醒：正在跑就把提醒插进当前轮（步骤边界落盘），空闲时直接打一行提示
  let cliAgent: Agent | undefined
  const notifyJobDone = (job: import('./tools/jobs.ts').Job): void => {
    const line = `[后台作业完成] ${job.id} ${job.status}${job.exitCode != null ? ` exit=${job.exitCode}` : ''}${job.description ? `（${job.description}）` : ''}，用 job_output(job="${job.id}") 取输出。`
    if (busy && cliAgent) {
      cliAgent.enqueueInsert({ text: line, at: Date.now() })
      return
    }
    renderer.onNotice(line)
  }
  const { JobManager } = await import('./tools/jobs.ts')
  const jobManager = new JobManager(cfg.dataDir)
  const tools = createDefaultTools({
    root: cfg.root,
    dataDir: cfg.dataDir,
    skills: () => skillStates,
    jobs: jobManager,
    onJobDone: notifyJobDone,
    webSearch: () => loadSettingsSync(cfg.dataDir).webSearch,
  })
  const llm = new OpenAiClient({
    baseURL: cfg.baseURL,
    apiKey: cfg.apiKey,
    model: cfg.model,
    // 思考等级：auto 时不加任何字段（见 reasoningExtraBody 的注释）
    extraBody: reasoningExtraBody(reasoningFrom(loadSettingsSync(cfg.dataDir))),
    ...cfg.llmTimeouts,
  })
  const policy = new Policy(cfg.root, cfg.mode)

  const wantsTty = !json && interactive
  const approver =
    cfg.approval === 'ask' && wantsTty
      ? new TerminalApprover(ask, { signal: () => turnCtrl?.signal })
      : undefined
  const broker = new ApprovalBroker(cfg.approval, approver)

  const sessionRef = str(flags, 'resume')
  const session = sessionRef
    ? await Session.open(cfg.dataDir, sessionRef)
    : flags.continue
      ? (await Session.latest(cfg.dataDir)) ?? (await Session.create(cfg.dataDir, metaFor(cfg)))
      : await Session.create(cfg.dataDir, metaFor(cfg))

  const verifyOpt = flags['no-verify'] === true ? null : cfg.verify ? { label: cfg.verify } : undefined
  const agent = new Agent({
    session,
    llm,
    tools,
    policy,
    broker,
    checkpoints,
    audit,
    dataDir: cfg.dataDir,
    renderer,
    maxSteps: cfg.maxSteps,
    // 验证闭环：--no-verify 关掉；--verify 指定命令；否则自动认项目 + 用 config.json 里的设置
    verify: verifyOpt,
    contextWindow: () => contextWindowOf(undefined, llm.cfg.model),
  })
  cliAgent = agent

  // subagent：只读调研隔离（强制 read-only，避免借子代理绕过 guarded 审批），跑完清子会话及可能残留的后台作业
  tools.register(
    createSubagentTool(async ({ prompt, label, maxSteps, signal }) => {
      const t0 = Date.now()
      let sub: Session | null = null
      try {
        sub = await Session.create(cfg.dataDir, metaFor(cfg))
        const subAgent = new Agent({
          session: sub,
          llm,
          tools,
          policy: new Policy(cfg.root, 'read-only'),
          broker: new ApprovalBroker('allow'),
          checkpoints,
          audit,
          dataDir: cfg.dataDir,
          maxSteps: Math.max(1, Math.min(maxSteps ?? 12, cfg.maxSteps)),
          verify: null,
          contextWindow: () => contextWindowOf(undefined, llm.cfg.model),
          signal,
        })
        const res = await subAgent.runTurn(label ? `[${label}]\n${prompt}` : prompt)
        const ok = res.reason === 'done'
        const error =
          res.reason === 'cancelled'
            ? '子代理已被取消'
            : res.reason === 'max-steps'
              ? `子代理达到最大步数上限（${res.steps} 步）`
              : res.reason === 'error'
                ? '子代理执行出错'
                : undefined
        return { ok, text: (res.text ?? '').trim(), steps: res.steps, ms: Date.now() - t0, ...(error ? { error } : {}) }
      } catch (e) {
        return { ok: false, text: '', error: (e as Error).message, ms: Date.now() - t0 }
      } finally {
        if (sub) {
          try {
            await jobManager.killSession(sub.id)
          } catch {
            /* 清理子会话作业失败不影响结果 */
          }
          try {
            await Session.remove(cfg.dataDir, sub.id)
          } catch {
            /* 清理失败不影响结果 */
          }
        }
      }
    }),
  )

  renderer.banner({ model: cfg.model, mode: cfg.mode, root: cfg.root, session: session.id, version: VERSION })

  const cleanup = () => {
    audit.close()
    rl?.close()
  }
  finalize = cleanup

  /**
   * 跑一轮，并挂上中断信号。
   * 每轮新建 controller：abort 之后 signal 永久是 aborted，跨轮复用会让下一轮直接秒取消。
   * finally 里一律清干净，中途抛错也不会把 busy 卡成 true（否则 Ctrl+C 之后再也退不出去）。
   */
  const runTurn = async (text: string): Promise<void> => {
    const ctrl = new AbortController()
    turnCtrl = ctrl
    agent.signal = ctrl.signal
    busy = true
    try {
      await agent.runTurn(text)
    } finally {
      busy = false
      turnCtrl = undefined
      agent.signal = undefined
    }
  }

  try {
    const task = positional.join(' ').trim()
    if (task) {
      await runTurn(task)
      return
    }
    if (!interactive) {
      // 管道输入且没要求交互：整段当作一个任务
      const chunks: Buffer[] = []
      for await (const c of process.stdin) chunks.push(c as Buffer)
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        process.stderr.write(`${red('没有输入')}\n`)
        process.exitCode = 1
        return
      }
      await runTurn(text)
      return
    }

    // 交互模式
    const replPrompt = process.stdin.isTTY ? `\n${cyan('›')} ` : '' // 非 TTY 下不该出现空提示符
    for (;;) {
      const raw = await ask(replPrompt)
      if (raw === null) {
        process.stdout.write(dim('\n（输入结束，退出）\n'))
        break
      }
      const line = raw.trim()
      if (!line) continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/help') {
        process.stdout.write(dim('命令：/compact /undo /cost /mode <read-only|guarded|full> /model <name> /sessions /exit /help\n直接输入即对话。\n'))
        continue
      }
      if (line === '/compact') {
        try {
          const r = await agent.compactNow('manual')
          if (!r) process.stdout.write(dim('当前对话还很短，不需要压缩\n'))
          else if (r.summary) {
            const scope = r.coveredTurns > 0 ? `覆盖 ${r.coveredTurns} 轮` : '覆盖早期步骤'
            process.stdout.write(`${green('已压缩')} ${scope}（${r.beforeChars} → ${r.afterChars} 字符）\n`)
          } else {
            process.stdout.write(`${green('已精简')} ${r.prunedTools} 条大工具输出（${r.beforeChars} → ${r.afterChars} 字符）\n`)
          }
        } catch (e) {
          process.stderr.write(`${red('压缩失败')} ${(e as Error).message}\n`)
        }
        continue
      }
      if (line === '/cost') {
        const c = audit.cost()
        process.stdout.write(`${bold('累计')}  ${c.calls} 次调用  prompt ${c.prompt}  completion ${c.completion}  cache_read ${c.cacheRead}\n`)
        continue
      }
      if (line.startsWith('/mode ')) {
        const m = line.slice(6).trim() as Mode
        if (['read-only', 'plan', 'guarded', 'full'].includes(m)) {
          policy.setMode(m)
          process.stdout.write(`${green('模式已切换')} ${m}\n`)
        } else {
          process.stdout.write(`${yellow('可选模式')} read-only | plan | guarded | full\n`)
        }
        continue
      }
      if (line.startsWith('/model ')) {
        const m = line.slice(7).trim()
        if (m) {
          llm.cfg.model = m
          process.stdout.write(`${green('模型已切换')} ${m}\n`)
        }
        continue
      }
      if (line === '/undo') {
        const r = await checkpoints.undo(session.id)
        if (!r.restored.length && !r.removed.length) process.stdout.write(dim('没有可撤销的改动\n'))
        for (const p of r.restored) process.stdout.write(`${green('恢复')} ${p}\n`)
        for (const p of r.removed) process.stdout.write(`${cyan('删除')} ${p}\n`)
        for (const p of r.conflicts) process.stdout.write(`${yellow('冲突')} ${p}\n`)
        continue
      }
      if (line === '/sessions') {
        await cmdSessions(cfg)
        continue
      }
      try {
        await runTurn(line)
      } catch (e) {
        process.stderr.write(`${red('错误')} ${(e as Error).message}\n`)
      }
    }
  } finally {
    cleanup()
  }
}

function metaFor(cfg: Config) {
  return { cwd: cfg.root, model: cfg.model, baseURL: cfg.baseURL, mode: cfg.mode, version: VERSION }
}

main().catch((e) => {
  process.stderr.write(`${red('致命错误')} ${(e as Error).stack ?? String(e)}\n`)
  process.exitCode = 1
})
