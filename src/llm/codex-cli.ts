/**
 * 本机 Codex CLI 适配器：
 *   1. 检测本机已安装的 Codex CLI（优先 PackLeader 托管目录，其次系统全局 npm / PATH）
 *   2. 一键下载安装 `@openai/codex` 到 `<dataDir>/tools/codex`（无需管理员权限、不污染全局环境）
 *   3. 通过官方 `codex exec --json` / `codex exec resume <thread_id> --json` 驱动多轮对话与工具调用，
 *      将 JSONL 事件流实时映射为 PackLeader 的 Renderer / Session / Audit 事件。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import { killProcessTree } from '../core/proc.ts'
import type { ReasoningEffort } from '../core/settings.ts'
import { Session } from '../core/session.ts'
import type { Attachment, Mode, ToolCall, ToolResult } from '../core/types.ts'
import { runCodexAppServerTurn } from './codex-app-server.ts'
import { buildCodexMcpConfigArgs } from '../mcp-server.ts'

export const CODEX_LOCAL_URL = 'codex://local'
const CODEX_ENV_KEY = 'PACKLEADER_CODEX_API_KEY'

export interface CodexCliStatus {
  installed: boolean
  version: string
  source: 'system' | 'managed' | ''
  path: string
  /** 内部启动命令（优先直接用 node 跑 codex.js，避开 cmd.exe 引号转义与 PowerShell ExecutionPolicy） */
  execCommand?: string
  execPrefixArgs?: string[]
}

export interface CodexCommandSpec {
  command: string
  prefixArgs: string[]
  useShell?: boolean
}

export interface CodexArgsOptions {
  cwd: string
  dataDir?: string
  model?: string
  baseURL?: string
  apiKey?: string
  mode: Mode
  reasoning?: ReasoningEffort
  threadId?: string
  imagePaths?: string[]
}

export interface CodexArgsResult {
  args: string[]
  envPatch: Record<string, string>
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
}

export interface CodexRunOptions {
  dataDir: string
  cwd: string
  session: Session
  audit: Audit
  mode: Mode
  model: string
  baseURL: string
  apiKey: string
  reasoning?: ReasoningEffort
  vision?: boolean
  renderer?: Renderer
  signal?: AbortSignal
  /** 双向审批通道（App-Server JSON-RPC 模式启用实时审批弹窗） */
  approver?: Approver
  /** 运行中插话队列（App-Server JSON-RPC 模式通过 turn/steer 实时纠偏） */
  insertQueue?: PendingInsert[]
  /** 流空闲超时（秒） */
  idleSecs?: number
  /** 单次请求整体超时（秒） */
  requestSecs?: number
  /** 仅用于展示和落盘的原始用户输入（与拼入记忆上下文后的 prompt 分离） */
  displayText?: string
  /** 传输协议选择：auto（默认优先 App-Server）、app-server、exec（旧版单向 JSONL） */
  transport?: 'auto' | 'app-server' | 'exec'
  /** 仅测试注入用：跳过真实 detectCodexCli，直接运行指定命令 */
  commandOverride?: CodexCommandSpec
}

/** 将 PackLeader 的权限档映射为 Codex CLI 的沙箱策略 */
export function codexSandboxOf(mode: Mode): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (mode === 'read-only') return 'read-only'
  if (mode === 'full') return 'danger-full-access'
  return 'workspace-write'
}

/** 构造 `codex exec` / `codex exec resume` 的命令行参数与环境变量（API Key 永不进命令行参数） */
export function buildCodexArgs(opts: CodexArgsOptions): CodexArgsResult {
  const sandboxMode = codexSandboxOf(opts.mode)
  const configArgs: string[] = []
  const envPatch: Record<string, string> = {}

  const cleanUrl = (opts.baseURL ?? '').trim().replace(/\/+$/, '')
  if (/^https?:\/\//i.test(cleanUrl)) {
    configArgs.push(
      '-c', 'model_provider="packleader"',
      '-c', 'model_providers.packleader.name="PackLeader"',
      '-c', `model_providers.packleader.base_url=${JSON.stringify(cleanUrl)}`,
      '-c', 'model_providers.packleader.wire_api="responses"',
      '-c', 'model_providers.packleader.requires_openai_auth=false',
    )
    const key = (opts.apiKey ?? '').trim()
    if (key) {
      configArgs.push('-c', `model_providers.packleader.env_key=${JSON.stringify(CODEX_ENV_KEY)}`)
      envPatch[CODEX_ENV_KEY] = key
    }
  }

  if (opts.reasoning === 'low' || opts.reasoning === 'medium' || opts.reasoning === 'high') {
    configArgs.push('-c', `model_reasoning_effort=${JSON.stringify(opts.reasoning)}`)
  }

  if (opts.dataDir && opts.cwd) {
    configArgs.push(...buildCodexMcpConfigArgs({ dataDir: opts.dataDir, cwd: opts.cwd }))
  }

  const imageArgs: string[] = []
  for (const img of opts.imagePaths ?? []) {
    if (img.trim()) imageArgs.push('-i', img)
  }

  const model = (opts.model ?? '').trim()
  const modelArgs = model ? ['-m', model] : []
  const threadId = (opts.threadId ?? '').trim()

  if (threadId) {
    // codex exec resume 不接受 -C/-s，改由 spawn cwd 与 -c sandbox_mode 控制
    return {
      args: [
        'exec',
        'resume',
        '--json',
        '--skip-git-repo-check',
        ...modelArgs,
        ...imageArgs,
        '-c',
        `sandbox_mode=${JSON.stringify(sandboxMode)}`,
        ...configArgs,
        threadId,
        '-',
      ],
      envPatch,
      sandboxMode,
    }
  }

  return {
    args: [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C',
      opts.cwd,
      '-s',
      sandboxMode,
      ...modelArgs,
      ...imageArgs,
      ...configArgs,
      '-',
    ],
    envPatch,
    sandboxMode,
  }
}

/** 读取用户本机 ~/.codex/config.toml 中配置的模型名（用于 codex://local 候选提示） */
export async function readLocalCodexModels(): Promise<string[]> {
  const out: string[] = []
  const add = (m: string) => {
    const t = m.trim()
    if (t && !out.includes(t)) out.push(t)
  }
  try {
    const raw = await readFile(join(homedir(), '.codex', 'config.toml'), 'utf8')
    const match = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m)
    if (match?.[1]) add(match[1])
  } catch {
    /* 未配置 ~/.codex/config.toml */
  }
  for (const preset of ['gpt-5.4', 'gpt-5.4-mini', 'o3', 'o4-mini']) add(preset)
  return out
}

function runCapture(
  command: string,
  args: string[],
  opts: { timeoutMs?: number; shell?: boolean; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        shell: Boolean(opts.shell),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: (e as Error).message })
      return
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killTree(child)
          finish(null)
        }, opts.timeoutMs)
      : null
    timer?.unref?.()
    child.stdout?.on('data', (d) => (stdout += String(d)))
    child.stderr?.on('data', (d) => (stderr += String(d)))
    child.on('error', (e) => {
      stderr += e.message
      finish(null)
    })
    child.on('close', (code) => finish(code))
  })
}

const killTree = (child: ChildProcess): void => killProcessTree(child)

function isTransientCodexFailure(message: string): boolean {
  return /(?:HTTP|status)\s*5\d\d|service unavailable|temporarily unavailable|upstream.*(?:busy|unavailable)|try again later/i.test(message)
}

export function managedCodexDir(dataDir: string): string {
  return join(dataDir, 'tools', 'codex')
}

function managedCodexScript(dataDir: string): string {
  return join(managedCodexDir(dataDir), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
}

async function probeVersion(spec: CodexCommandSpec): Promise<string | null> {
  const res = await runCapture(spec.command, [...spec.prefixArgs, '--version'], {
    timeoutMs: 5_000,
    shell: spec.useShell,
  })
  if (res.code !== 0) return null
  const text = `${res.stdout}\n${res.stderr}`.trim()
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line || 'codex'
}

/** 从 PATH 查找已安装的 codex 可执行文件或背后的 codex.js */
async function findSystemCodex(): Promise<{ spec: CodexCommandSpec; displayPath: string } | null> {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? ''
    if (appData) {
      const globalJs = join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      if (existsSync(globalJs)) {
        return { spec: { command: process.execPath, prefixArgs: [globalJs] }, displayPath: globalJs }
      }
    }
    const whereRes = await runCapture('where', ['codex'], { timeoutMs: 3_000 })
    if (whereRes.code === 0) {
      const lines = whereRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      for (const hit of lines) {
        const sibJs = join(dirname(hit), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
        if (existsSync(sibJs)) {
          return { spec: { command: process.execPath, prefixArgs: [sibJs] }, displayPath: sibJs }
        }
      }
      const exe = lines.find((l) => /\.exe$/i.test(l))
      if (exe) return { spec: { command: exe, prefixArgs: [] }, displayPath: exe }
      const cmd = lines.find((l) => /\.(cmd|bat)$/i.test(l))
      if (cmd) return { spec: { command: cmd, prefixArgs: [], useShell: true }, displayPath: cmd }
    }
    return null
  }

  const whichRes = await runCapture('which', ['codex'], { timeoutMs: 3_000 })
  if (whichRes.code === 0) {
    const hit = whichRes.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
    if (hit) {
      const sibJs = join(dirname(hit), '..', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      if (existsSync(sibJs)) {
        return { spec: { command: process.execPath, prefixArgs: [sibJs] }, displayPath: sibJs }
      }
      return { spec: { command: hit, prefixArgs: [] }, displayPath: hit }
    }
  }
  return null
}

/** 检测本机是否可用 Codex CLI（优先 PackLeader 托管安装，其次系统已安装） */
export async function detectCodexCli(dataDir: string): Promise<CodexCliStatus> {
  const managedJs = managedCodexScript(dataDir)
  if (existsSync(managedJs)) {
    const spec: CodexCommandSpec = { command: process.execPath, prefixArgs: [managedJs] }
    const ver = await probeVersion(spec)
    if (ver) {
      return {
        installed: true,
        version: ver,
        source: 'managed',
        path: managedJs,
        execCommand: spec.command,
        execPrefixArgs: spec.prefixArgs,
      }
    }
  }

  const sys = await findSystemCodex()
  if (sys) {
    const ver = await probeVersion(sys.spec)
    if (ver) {
      return {
        installed: true,
        version: ver,
        source: 'system',
        path: sys.displayPath,
        execCommand: sys.spec.command,
        execPrefixArgs: sys.spec.prefixArgs,
      }
    }
  }

  return { installed: false, version: '', source: '', path: '' }
}

/** 解析用于一键安装 `@openai/codex` 的 npm 入口（优先直接用 node 跑 npm-cli.js） */
function resolveNpmLauncher(): { command: string; prefixArgs: string[]; useShell?: boolean } | null {
  const nodeDir = dirname(process.execPath)
  const candidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return { command: process.execPath, prefixArgs: [p] }
  }
  if (process.platform === 'win32') {
    const localNpmCmd = join(nodeDir, 'npm.cmd')
    if (existsSync(localNpmCmd)) return { command: localNpmCmd, prefixArgs: [], useShell: true }
    return { command: 'npm.cmd', prefixArgs: [], useShell: true }
  }
  return { command: 'npm', prefixArgs: [] }
}

/** 一键下载安装最新 `@openai/codex` 到 `<dataDir>/tools/codex` */
export async function installCodexCli(
  dataDir: string,
  opts: { onProgress?: (text: string) => void; signal?: AbortSignal } = {},
): Promise<CodexCliStatus> {
  const dir = managedCodexDir(dataDir)
  await mkdir(dir, { recursive: true })
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) {
    await writeFile(pkgPath, `${JSON.stringify({ name: 'packleader-codex-runtime', private: true }, null, 2)}\n`, 'utf8')
  }

  const npm = resolveNpmLauncher()
  if (!npm) throw new Error('未找到可用的 npm，请先安装 Node.js / npm 或手动执行 npm install -g @openai/codex')

  opts.onProgress?.('正在通过 npm 下载安装 @openai/codex…')

  const args = [...npm.prefixArgs, 'install', '--prefix', dir, '--no-audit', '--no-fund', '@openai/codex@latest']
  const exit = await new Promise<{ code: number | null; tail: string }>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(npm.command, args, {
        cwd: dir,
        shell: Boolean(npm.useShell),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      reject(new Error(`启动 npm 失败：${(e as Error).message}`))
      return
    }
    const tailLines: string[] = []
    let lastEmit = 0
    const pushOutput = (chunk: Buffer | string) => {
      const lines = String(chunk)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      for (const l of lines) {
        tailLines.push(l)
        if (tailLines.length > 20) tailLines.shift()
        const now = Date.now()
        if (now - lastEmit >= 350) {
          lastEmit = now
          opts.onProgress?.(l.slice(0, 140))
        }
      }
    }
    const onAbort = () => killTree(child)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      killTree(child)
      reject(new Error('安装 @openai/codex 超时（超过 5 分钟），请检查网络连接或 npm 镜像配置'))
    }, 300_000)
    timer.unref?.()

    child.stdout?.on('data', pushOutput)
    child.stderr?.on('data', pushOutput)
    child.on('error', (e) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      reject(new Error(`执行 npm 安装失败：${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ code, tail: tailLines.slice(-6).join('\n') })
    })
  })

  if (exit.code !== 0) {
    throw new Error(`安装 @openai/codex 失败（退出码 ${exit.code ?? '未知'}）${exit.tail ? `：\n${exit.tail}` : ''}`)
  }

  opts.onProgress?.('安装完成，正在验证 Codex CLI…')
  const status = await detectCodexCli(dataDir)
  if (!status.installed) {
    throw new Error('已下载 @openai/codex，但未能验证可执行版本，请检查杀毒拦截或重试安装')
  }
  return status
}

/** 解析单行 Codex `--json` 输出；无法解析则返回 null */
export function parseCodexLine(line: string): Record<string, unknown> | null {
  const s = line.trim()
  if (!s || !s.startsWith('{')) return null
  try {
    const parsed = JSON.parse(s) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return null
  } catch {
    return null
  }
}

function summarizeFileChanges(changes: unknown): string {
  if (!Array.isArray(changes) || !changes.length) return '(文件变更)'
  const parts: string[] = []
  for (const c of changes) {
    if (!c || typeof c !== 'object') continue
    const rec = c as Record<string, unknown>
    const p = String(rec.path ?? '').trim()
    const k = String(rec.kind ?? '').trim()
    if (p) parts.push(k ? `${k} ${p}` : p)
  }
  return parts.join(', ') || '(文件变更)'
}

/** 用本机 Codex CLI 执行一整轮对话，并将所有事件同步落入 PackLeader 会话与审计 */
export async function runCodexTurn(
  opts: CodexRunOptions,
  userText: string,
  files?: Attachment[],
): Promise<TurnResult> {
  const { dataDir, cwd, session, audit, mode, model, baseURL, apiKey, reasoning, vision, renderer, signal } = opts

  let spec: CodexCommandSpec
  if (opts.commandOverride) {
    spec = opts.commandOverride
  } else {
    const status = await detectCodexCli(dataDir)
    if (!status.installed || !status.execCommand) {
      const turn = session.nextTurn()
      const msg = '本机未检测到 Codex CLI：请打开「模型设置」点击「一键下载安装 Codex CLI」，或先执行 npm install -g @openai/codex'
      const visibleUserText = opts.displayText ?? userText
      await session.append({ kind: 'turn/start', turn })
      await session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
      renderer?.onTurnStart?.(turn, visibleUserText, files)
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
      throw new Error(msg)
    }
    spec = {
      command: status.execCommand,
      prefixArgs: status.execPrefixArgs ?? [],
      useShell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(status.execCommand),
    }
  }

  // 协议选择：优先使用 Codex App-Server 双向 JSON-RPC（支持双向审批与 turn/steer 实时插话）
  const envTransport = (process.env.PL_CODEX_TRANSPORT ?? '').trim().toLowerCase()
  const wantAppServer =
    opts.transport === 'app-server' ||
    (opts.transport !== 'exec' &&
      envTransport !== 'exec' &&
      (!opts.commandOverride || Boolean(opts.approver) || Boolean(opts.insertQueue)))

  if (wantAppServer) {
    return runCodexAppServerTurn(
      {
        command: spec.command,
        prefixArgs: spec.prefixArgs,
        useShell: spec.useShell,
        dataDir,
        cwd,
        session,
        audit,
        mode,
        model,
        baseURL,
        apiKey,
        reasoning,
        vision,
        renderer,
        signal,
        approver: opts.approver,
        insertQueue: opts.insertQueue,
        idleSecs: opts.idleSecs,
        requestSecs: opts.requestSecs,
        displayText: opts.displayText,
      },
      userText,
      files,
    )
  }

  const turn = session.nextTurn()
  const startedAt = Date.now()
  const visibleUserText = opts.displayText ?? userText

  await session.append({ kind: 'turn/start', turn })
  await session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
  renderer?.onTurnStart?.(turn, visibleUserText, files)

  const imagePaths =
    vision === false
      ? []
      : (files ?? [])
          .filter((f) => f.mime.startsWith('image/'))
          .map((f) => f.path)
          .filter(Boolean)

  const step = 1
  await session.append({ kind: 'step/start', turn, step })
  renderer?.onStepStart?.(step)

  const execOnce = async (
    threadId: string | undefined,
  ): Promise<{
    finalText: string
    totalCalls: number
    cancelled: boolean
    failedMsg: string
    emittedAny: boolean
    exitCode: number | null
    stderrTail: string
  }> => {
    const built = buildCodexArgs({
      cwd,
      ...(opts.commandOverride ? {} : { dataDir }),
      model,
      baseURL,
      apiKey,
      mode,
      reasoning,
      threadId,
      imagePaths,
    })

    const child = spawn(spec.command, [...spec.prefixArgs, ...built.args], {
      cwd,
      shell: Boolean(spec.useShell),
      windowsHide: true,
      env: { ...process.env, ...built.envPatch },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let cancelled = false
    const onAbort = () => {
      cancelled = true
      killTree(child)
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    // 通过 stdin 投喂 prompt，避免 Windows 命令行长度/换行/特殊字符限制
    try {
      child.stdin?.write(userText, 'utf8')
      child.stdin?.end()
    } catch {
      /* 子进程已提前退出 */
    }

    const startedTools = new Map<string, { call: ToolCall; startedAt: number }>()
    let finalText = ''
    let turnReasoning = ''
    let totalCalls = 0
    let lastError = ''
    let failedMsg = ''
    let emittedAny = false
    let usageRecorded = false
    const stderrLines: string[] = []
    let stdoutBuf = ''

    const handleEvent = async (ev: Record<string, unknown>): Promise<void> => {
      const evType = String(ev.type ?? '')
      if (evType === 'thread.started') {
        const tid = String(ev.thread_id ?? '').trim()
        if (tid && tid !== session.meta.codexThreadId) {
          session.meta = { ...session.meta, codexThreadId: tid }
          try {
            session.meta = await Session.setMeta(dataDir, session.id, { codexThreadId: tid })
          } catch {
            /* 落盘失败仍保留内存态 */
          }
        }
        return
      }

      if (evType === 'error') {
        const msg = String(ev.message ?? '').trim()
        if (!msg) return
        lastError = msg
        if (/^reconnecting/i.test(msg)) {
          renderer?.onNotice?.(`Codex 连接重试：${msg}`)
        }
        return
      }

      if (evType === 'turn.failed') {
        const errObj = ev.error as Record<string, unknown> | undefined
        failedMsg = String(errObj?.message ?? lastError ?? 'Codex 执行失败')
        return
      }

      if (evType === 'turn.completed') {
        const u = ev.usage as Record<string, unknown> | undefined
        const prompt = Number(u?.input_tokens ?? 0) || 0
        const cacheRead = Number(u?.cached_input_tokens ?? 0) || 0
        const completion = Number(u?.output_tokens ?? 0) || 0
        const elapsedMs = Date.now() - startedAt
        const usedModel = model || 'codex-cli'
        usageRecorded = true
        await session.append({
          kind: 'llm/usage',
          turn,
          step,
          prompt,
          completion,
          cacheRead,
          cacheWrite: 0,
          ms: elapsedMs,
          model: usedModel,
        })
        renderer?.onUsage?.({ prompt, completion, cacheRead, cacheWrite: 0, model: usedModel })
        audit.recordLlmCall({
          sessionId: session.id,
          turn,
          step,
          model: usedModel,
          msgs: 1,
          toolsN: totalCalls,
          prompt,
          completion,
          cacheRead,
          cacheWrite: 0,
          ms: elapsedMs,
          finish: 'stop',
          at: Date.now(),
        })
        return
      }

      if (evType === 'item.started' || evType === 'item.updated' || evType === 'item.completed') {
        const item = ev.item as Record<string, unknown> | undefined
        if (!item) return
        const itemType = String(item.type ?? '')
        const itemId = String(item.id ?? `codex_${Date.now()}_${totalCalls}`)

        if (itemType === 'reasoning') {
          if (evType === 'item.completed') {
            const text = String(item.text ?? '')
            if (text) {
              emittedAny = true
              turnReasoning += (turnReasoning ? '\n' : '') + text
              renderer?.onReasoning?.(text)
            }
          }
          return
        }

        if (itemType === 'agent_message') {
          if (evType === 'item.completed') {
            const text = String(item.text ?? '')
            if (text) {
              emittedAny = true
              finalText = text
              renderer?.onText?.(text)
              renderer?.onAssistantEnd?.(text)
              await session.append({
                kind: 'assistant/message',
                text,
                reasoning: turnReasoning,
                toolCalls: [],
                ms: Date.now() - startedAt,
                finish: 'stop',
              })
              turnReasoning = ''
            }
          }
          return
        }

        if (itemType === 'command_execution') {
          const command = String(item.command ?? '')
          if (evType === 'item.started') {
            emittedAny = true
            const call: ToolCall = { id: itemId, name: 'shell', args: { command } }
            startedTools.set(itemId, { call, startedAt: Date.now() })
            renderer?.onToolStart?.(call)
          } else if (evType === 'item.completed') {
            emittedAny = true
            let entry = startedTools.get(itemId)
            if (!entry) {
              const call: ToolCall = { id: itemId, name: 'shell', args: { command } }
              entry = { call, startedAt: Date.now() }
              renderer?.onToolStart?.(call)
            }
            startedTools.delete(itemId)
            totalCalls++
            const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined
            const ok = item.status === 'completed' && (exitCode === undefined || exitCode === 0)
            const content = String(item.aggregated_output ?? '')
            const ms = Math.max(0, Date.now() - entry.startedAt)
            const result: ToolResult = { ok, content, exitCode, ms }
            await session.append({ kind: 'tool/call', turn, step, call: entry.call })
            await session.append({
              kind: 'tool/result',
              callId: entry.call.id,
              name: entry.call.name,
              ok,
              content: content.slice(0, 32_768),
              ...(exitCode !== undefined ? { exitCode } : {}),
              ms,
            })
            renderer?.onToolEnd?.(entry.call, result)
          }
          return
        }

        if (itemType === 'file_change') {
          const summary = summarizeFileChanges(item.changes)
          if (evType === 'item.started') {
            emittedAny = true
            const call: ToolCall = { id: itemId, name: 'edit', args: { path: summary } }
            startedTools.set(itemId, { call, startedAt: Date.now() })
            renderer?.onToolStart?.(call)
          } else if (evType === 'item.completed') {
            emittedAny = true
            let entry = startedTools.get(itemId)
            if (!entry) {
              const call: ToolCall = { id: itemId, name: 'edit', args: { path: summary } }
              entry = { call, startedAt: Date.now() }
              renderer?.onToolStart?.(call)
            } else {
              entry.call = { ...entry.call, args: { path: summary } }
            }
            startedTools.delete(itemId)
            totalCalls++
            const ok = item.status !== 'failed'
            const ms = Math.max(0, Date.now() - entry.startedAt)
            const result: ToolResult = { ok, content: summary, ms }
            await session.append({ kind: 'tool/call', turn, step, call: entry.call })
            await session.append({
              kind: 'tool/result',
              callId: entry.call.id,
              name: entry.call.name,
              ok,
              content: summary,
              ms,
            })
            renderer?.onToolEnd?.(entry.call, result)
          }
          return
        }

        if (itemType === 'mcp_tool_call') {
          const server = String(item.server ?? 'mcp')
          const tool = String(item.tool ?? 'call')
          const name = `mcp__${server}__${tool}`
          const args =
            item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
              ? (item.arguments as Record<string, unknown>)
              : {}
          if (evType === 'item.started') {
            emittedAny = true
            const call: ToolCall = { id: itemId, name, args }
            startedTools.set(itemId, { call, startedAt: Date.now() })
            renderer?.onToolStart?.(call)
          } else if (evType === 'item.completed') {
            emittedAny = true
            let entry = startedTools.get(itemId)
            if (!entry) {
              const call: ToolCall = { id: itemId, name, args }
              entry = { call, startedAt: Date.now() }
              renderer?.onToolStart?.(call)
            }
            startedTools.delete(itemId)
            totalCalls++
            const errObj = item.error as Record<string, unknown> | undefined
            const ok = item.status !== 'failed' && !errObj
            const content = errObj?.message
              ? String(errObj.message)
              : typeof item.result === 'string'
                ? item.result
                : JSON.stringify(item.result ?? '')
            const ms = Math.max(0, Date.now() - entry.startedAt)
            const result: ToolResult = { ok, content, ms }
            await session.append({ kind: 'tool/call', turn, step, call: entry.call })
            await session.append({
              kind: 'tool/result',
              callId: entry.call.id,
              name: entry.call.name,
              ok,
              content: content.slice(0, 32_768),
              ms,
            })
            renderer?.onToolEnd?.(entry.call, result)
          }
          return
        }

        if (itemType === 'web_search') {
          const query = String(item.query ?? '')
          if (evType === 'item.started') {
            emittedAny = true
            const call: ToolCall = { id: itemId, name: 'web_search', args: { query } }
            startedTools.set(itemId, { call, startedAt: Date.now() })
            renderer?.onToolStart?.(call)
          } else if (evType === 'item.completed') {
            emittedAny = true
            let entry = startedTools.get(itemId)
            if (!entry) {
              const call: ToolCall = { id: itemId, name: 'web_search', args: { query } }
              entry = { call, startedAt: Date.now() }
              renderer?.onToolStart?.(call)
            }
            startedTools.delete(itemId)
            totalCalls++
            const ms = Math.max(0, Date.now() - entry.startedAt)
            const result: ToolResult = { ok: true, content: query, ms }
            await session.append({ kind: 'tool/call', turn, step, call: entry.call })
            await session.append({ kind: 'tool/result', callId: entry.call.id, name: entry.call.name, ok: true, content: query, ms })
            renderer?.onToolEnd?.(entry.call, result)
          }
          return
        }

        if (itemType === 'todo_list' && Array.isArray(item.items)) {
          const items = item.items
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
            .map((x) => ({ text: String(x.text ?? ''), done: Boolean(x.completed) }))
            .filter((x) => x.text)
          if (items.length) {
            emittedAny = true
            const call: ToolCall = { id: `todo_${itemId}`, name: 'todo_write', args: { items } }
            renderer?.onToolStart?.(call)
            renderer?.onToolEnd?.(call, { ok: true, content: `${items.length} items`, ms: 0, data: { items } })
          }
          return
        }

        if (itemType === 'error' && evType === 'item.completed') {
          const msg = String(item.message ?? '').trim()
          // Codex 对自定义模型名常输出 metadata fallback 提示，属于无害信息，不打扰用户
          if (msg && !/Model metadata for .+ not found/i.test(msg)) {
            renderer?.onNotice?.(msg)
          }
        }
      }
    }

    // 串行消费 JSONL 行，保证 session.append 顺序严格一致
    let queue = Promise.resolve()
    const enqueueLine = (line: string) => {
      const ev = parseCodexLine(line)
      if (!ev) return
      queue = queue.then(() => handleEvent(ev)).catch(() => {})
    }

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBuf += String(chunk)
        let idx = stdoutBuf.indexOf('\n')
        while (idx !== -1) {
          const line = stdoutBuf.slice(0, idx)
          stdoutBuf = stdoutBuf.slice(idx + 1)
          enqueueLine(line)
          idx = stdoutBuf.indexOf('\n')
        }
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        for (const l of String(chunk).split(/\r?\n/)) {
          const t = l.trim()
          if (t) {
            stderrLines.push(t)
            if (stderrLines.length > 15) stderrLines.shift()
          }
        }
      })
      child.on('error', (e) => {
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`启动 Codex CLI 失败：${e.message}`))
      })
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort)
        if (stdoutBuf.trim()) enqueueLine(stdoutBuf)
        resolve(code)
      })
    })

    await queue

    if (!failedMsg && exitCode !== 0 && !cancelled) {
      failedMsg = lastError || stderrLines.slice(-4).join('\n') || `Codex CLI 退出码 ${exitCode ?? '未知'}`
    }
    if (!usageRecorded && !cancelled && !failedMsg && finalText) {
      const usedModel = model || 'codex-cli'
      audit.recordLlmCall({
        sessionId: session.id,
        turn,
        step,
        model: usedModel,
        msgs: 1,
        toolsN: totalCalls,
        prompt: 0,
        completion: 0,
        cacheRead: 0,
        cacheWrite: 0,
        ms: Date.now() - startedAt,
        finish: 'stop',
        at: Date.now(),
      })
    }

    return {
      finalText,
      totalCalls,
      cancelled,
      failedMsg,
      emittedAny,
      exitCode,
      stderrTail: stderrLines.slice(-4).join('\n'),
    }
  }

  try {
    const existingThread = session.meta.codexThreadId
    let res = await execOnce(existingThread)

    // A gateway can fail before Codex emits any event (for example a 503
    // while pricing or routing a model). Retry once, but only before any
    // output/tool event exists so a tool is never executed twice.
    if (!res.cancelled && !res.emittedAny && res.failedMsg && isTransientCodexFailure(`${res.failedMsg}\n${res.stderrTail}`)) {
      renderer?.onNotice?.('Codex 上游暂时不可用，1 秒后自动重试一次…')
      await new Promise<void>((resolve) => setTimeout(resolve, 1000))
      res = await execOnce(existingThread)
    }

    // 如果旧的 Codex thread 失效/找不到且本轮尚未产生任何输出，自动清掉 threadId 并开新线程重试一次
    if (
      existingThread &&
      !res.cancelled &&
      res.failedMsg &&
      !res.emittedAny &&
      /thread|session|not found|no such|resume/i.test(`${res.failedMsg}\n${res.stderrTail}`)
    ) {
      session.meta = { ...session.meta, codexThreadId: undefined }
      await Session.setMeta(dataDir, session.id, { codexThreadId: '' }).catch(() => {})
      renderer?.onNotice?.('原 Codex 会话上下文已过期，已自动开启新的 Codex 会话继续')
      res = await execOnce(undefined)
    }

    await session.append({ kind: 'step/end', turn, step, toolCalls: res.totalCalls })

    if (res.cancelled) {
      await session.append({ kind: 'turn/end', turn, reason: 'cancelled' })
      return { text: res.finalText, steps: step, toolCalls: res.totalCalls, reason: 'cancelled' }
    }
    if (res.failedMsg) {
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: res.failedMsg })
      throw new Error(res.failedMsg)
    }
    await session.append({ kind: 'turn/end', turn, reason: 'done' })
    return { text: res.finalText, steps: step, toolCalls: res.totalCalls, reason: 'done' }
  } catch (e) {
    const last = session.events[session.events.length - 1]
    if (!last || last.kind !== 'turn/end') {
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: (e as Error).message })
    }
    throw e
  }
}
