/**
 * Codex App-Server JSON-RPC 2.0 客户端（双向审批 + 运行中实时插话）：
 *
 * 通过官方 `codex app-server --stdio` 启动持久 JSON-RPC 2.0 双向通道：
 *   1. `initialize` → `initialized` 完成协议握手
 *   2. `thread/start` 或 `thread/resume` 维持多轮会话上下文（复用 `session.meta.codexThreadId`）
 *   3. `turn/start` 发起执行轮次，实时接收流式增量事件（`item/agentMessage/delta`、
 *      `item/reasoning/*Delta`、`item/started`、`item/completed`、`thread/tokenUsage/updated`、`turn/completed`）
 *   4. 双向审批：响应服务端 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、
 *      `item/permissions/requestApproval` 等请求，桥接到 PackLeader `HostApprover`（支持本会话记住）
 *   5. 运行中实时插话：消费 `insertQueue`，通过官方 `turn/steer` 在当前活跃轮次中实时纠偏/追加指令
 *   6. 中断控制：通过 `turn/interrupt` 优雅终止当前轮次并安全收尾残留工具卡片
 */

import { spawn, type ChildProcess } from 'node:child_process'
import type { ApprovalRequest, Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import { killProcessTree } from '../core/proc.ts'
import { Session } from '../core/session.ts'
import type { ReasoningEffort } from '../core/settings.ts'
import type { Attachment, Decision, Mode, ToolCall, ToolResult } from '../core/types.ts'
import { APP_VERSION } from '../core/version.ts'
import { buildCodexMcpConfigArgs } from '../mcp-server.ts'
import { summarizeCall } from '../host/protocol.ts'

const CODEX_ENV_KEY = 'PACKLEADER_CODEX_API_KEY'

export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never'
export type CodexApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

export interface CodexAppServerClientOptions {
  command: string
  prefixArgs?: string[]
  extraArgs?: string[]
  cwd: string
  envPatch?: Record<string, string>
  useShell?: boolean
  idleMs?: number
  onActivity?: () => void
}

export interface CodexAppServerTurnOptions {
  command: string
  prefixArgs?: string[]
  useShell?: boolean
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
  approver?: Approver
  insertQueue?: PendingInsert[]
  idleSecs?: number
  requestSecs?: number
  /** 仅用于展示和落盘的原始用户输入（与拼入记忆上下文后的 prompt 分离） */
  displayText?: string
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

/** 将 PackLeader 权限档映射为 Codex App-Server 的 approvalPolicy */
export function codexApprovalPolicyOf(mode: Mode): CodexApprovalPolicy {
  if (mode === 'full') return 'never'
  return 'on-request'
}

/** 将 PackLeader 权限档映射为 Codex App-Server 的 sandbox 策略 */
export function codexAppServerSandboxOf(mode: Mode): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (mode === 'read-only' || mode === 'plan') return 'read-only'
  if (mode === 'full') return 'danger-full-access'
  return 'workspace-write'
}

/** 将 PackLeader 审批决策映射为 Codex App-Server 协议标准 decision */
export function mapDecisionToCodexApproval(decision: Decision): CodexApprovalDecision {
  if (decision === 'allowed-once') return 'accept'
  if (decision === 'allowed-session') return 'acceptForSession'
  if (decision === 'denied') return 'decline'
  return 'cancel'
}

/** 构造 `codex app-server --stdio` 启动参数与环境变量（API Key 仅走环境变量） */
export function buildCodexAppServerArgs(opts: {
  baseURL?: string
  apiKey?: string
  reasoning?: ReasoningEffort
  dataDir?: string
  cwd?: string
}): { args: string[]; envPatch: Record<string, string> } {
  const args: string[] = ['app-server', '--stdio']
  const envPatch: Record<string, string> = {}

  const cleanUrl = (opts.baseURL ?? '').trim().replace(/\/+$/, '')
  if (/^https?:\/\//i.test(cleanUrl)) {
    args.push(
      '-c', 'model_provider="packleader"',
      '-c', 'model_providers.packleader.name="PackLeader"',
      '-c', `model_providers.packleader.base_url=${JSON.stringify(cleanUrl)}`,
      '-c', 'model_providers.packleader.wire_api="responses"',
      '-c', 'model_providers.packleader.requires_openai_auth=false',
    )
    const key = (opts.apiKey ?? '').trim()
    if (key) {
      args.push('-c', `model_providers.packleader.env_key=${JSON.stringify(CODEX_ENV_KEY)}`)
      envPatch[CODEX_ENV_KEY] = key
    }
  }

  if (opts.reasoning === 'low' || opts.reasoning === 'medium' || opts.reasoning === 'high') {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(opts.reasoning)}`)
  }

  if (opts.dataDir && opts.cwd) {
    args.push(...buildCodexMcpConfigArgs({ dataDir: opts.dataDir, cwd: opts.cwd }))
  }

  return { args, envPatch }
}

function buildUserInputs(text: string, files?: Attachment[], vision?: boolean): Array<Record<string, unknown>> {
  const inputs: Array<Record<string, unknown>> = [{ type: 'text', text, text_elements: [] }]
  if (vision !== false && files?.length) {
    for (const f of files) {
      if (f.mime.startsWith('image/') && f.path) {
        inputs.push({ type: 'localImage', path: f.path })
      }
    }
  }
  return inputs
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

function toolInfoFromThreadItem(item: Record<string, unknown>, fallbackId: string): {
  callId: string
  name: string
  args: Record<string, unknown>
  outputText?: string
  ok?: boolean
} | null {
  const rawType = String(item.type ?? '')
  const callId = String(item.id ?? fallbackId)

  if (rawType === 'commandExecution' || rawType === 'command_execution') {
    const command = String(item.command ?? '')
    const out = String(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? '').trim()
    const exitCode = typeof item.exitCode === 'number'
      ? item.exitCode
      : typeof item.exit_code === 'number'
        ? item.exit_code
        : undefined
    const status = String(item.status ?? '')
    const ok = status === 'failed' || status === 'declined' ? false : exitCode === undefined ? true : exitCode === 0
    return {
      callId,
      name: 'shell',
      args: { command },
      outputText: out || (ok ? '(命令执行完成)' : `(退出码 ${exitCode ?? '未知'})`),
      ok,
    }
  }

  if (rawType === 'fileChange' || rawType === 'file_change') {
    const summary = summarizeFileChanges(item.changes)
    const status = String(item.status ?? '')
    const ok = status !== 'failed' && status !== 'declined'
    return {
      callId,
      name: 'file_change',
      args: { changes: summary },
      outputText: ok ? `已应用文件变更：${summary}` : `文件变更未应用（${status || 'failed'}）：${summary}`,
      ok,
    }
  }

  if (rawType === 'mcpToolCall' || rawType === 'mcp_tool_call') {
    const server = String(item.server ?? '').trim()
    const tool = String(item.tool ?? 'mcp_tool').trim()
    const name = server ? `mcp__${server}__${tool}` : tool
    const args =
      item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
        ? (item.arguments as Record<string, unknown>)
        : {}
    const status = String(item.status ?? '')
    const ok = status !== 'failed' && !item.error
    const out = item.error
      ? String(typeof item.error === 'string' ? item.error : JSON.stringify(item.error))
      : item.result
        ? String(typeof item.result === 'string' ? item.result : JSON.stringify(item.result))
        : ok
          ? '(完成)'
          : '(失败)'
    return { callId, name, args, outputText: out.slice(0, 4000), ok }
  }

  if (rawType === 'webSearch' || rawType === 'web_search') {
    const query = String(item.query ?? '')
    return {
      callId,
      name: 'web_search',
      args: { query },
      outputText: query ? `已检索：${query}` : '(完成)',
      ok: true,
    }
  }

  return null
}

/** Codex App-Server 双向 JSON-RPC 2.0 客户端 */
export class CodexAppServerClient {
  private readonly child: ChildProcess
  private readonly pending = new Map<number, PendingRpc>()
  private nextId = 1
  private buf = ''
  private stderrLines: string[] = []
  private closed = false
  private notifHandler?: (method: string, params: Record<string, unknown>) => Promise<void> | void
  private requestHandler?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  private eventChain = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idlePauseCount = 0
  private readonly idleMs: number
  private onIdleTimeout?: () => void
  private readonly onActivity?: () => void

  constructor(opts: CodexAppServerClientOptions) {
    this.idleMs = opts.idleMs ?? 0
    this.onActivity = opts.onActivity
    const fullArgs = [...(opts.prefixArgs ?? []), ...(opts.extraArgs ?? [])]

    this.child = spawn(opts.command, fullArgs, {
      cwd: opts.cwd,
      shell: Boolean(opts.useShell),
      windowsHide: true,
      env: { ...process.env, ...(opts.envPatch ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.child.stdout?.on('data', (chunk: Buffer | string) => {
      this.buf += String(chunk)
      this.onActivity?.()
      this.bumpIdleTimer()
      let idx: number
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim()
        this.buf = this.buf.slice(idx + 1)
        if (line) this.handleLine(line)
      }
    })

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      for (const l of String(chunk).split(/\r?\n/)) {
        const t = l.trim()
        if (!t) continue
        this.stderrLines.push(t)
        if (this.stderrLines.length > 40) this.stderrLines.shift()
      }
    })

    this.child.on('error', (err) => {
      this.rejectAll(new Error(`启动 Codex App-Server 失败：${err.message}`))
    })

    this.child.on('close', (code) => {
      this.closed = true
      this.clearIdleTimer()
      const tail = this.stderrLines.slice(-4).join('\n')
      this.rejectAll(
        new Error(`Codex App-Server 进程已退出（code=${code ?? 'null'}）${tail ? `：\n${tail}` : ''}`),
      )
    })

    this.bumpIdleTimer()
  }

  onNotification(handler: (method: string, params: Record<string, unknown>) => Promise<void> | void): void {
    this.notifHandler = handler
  }

  onRequest(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.requestHandler = handler
  }

  setIdleTimeoutHandler(handler: () => void): void {
    this.onIdleTimeout = handler
  }

  pauseIdleTimer(): void {
    this.idlePauseCount++
    this.clearIdleTimer()
  }

  resumeIdleTimer(): void {
    if (this.idlePauseCount > 0) this.idlePauseCount--
    if (this.idlePauseCount === 0) this.bumpIdleTimer()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private bumpIdleTimer(): void {
    if (this.idleMs <= 0 || this.idlePauseCount > 0 || this.closed) return
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      this.onIdleTimeout?.()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
    } catch {
      /* stdin 已关闭 */
    }
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`Codex App-Server 已关闭，无法发送 ${method}`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject }
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`Codex App-Server 请求 ${method} 超时（${Math.round(timeoutMs / 1000)}s）`))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
      this.writeJson({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.writeJson({ jsonrpc: '2.0', method, params })
  }

  private respond(id: string | number, result: unknown): void {
    this.writeJson({ jsonrpc: '2.0', id, result })
  }

  private respondError(id: string | number, code: number, message: string): void {
    this.writeJson({ jsonrpc: '2.0', id, error: { code, message } })
  }

  private handleLine(line: string): void {
    if (!line.startsWith('{')) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const hasId = msg.id !== undefined && msg.id !== null
    const hasMethod = typeof msg.method === 'string'

    if (hasId && !hasMethod) {
      const idNum = Number(msg.id)
      const p = this.pending.get(idNum)
      if (!p) return
      this.pending.delete(idNum)
      if (p.timer) clearTimeout(p.timer)
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>
        p.reject(new Error(String(errObj.message ?? JSON.stringify(msg.error))))
      } else {
        p.resolve(msg.result)
      }
      return
    }

    if (hasId && hasMethod) {
      const reqId = msg.id as string | number
      const method = String(msg.method)
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {}
      if (!this.requestHandler) {
        this.respondError(reqId, -32601, `Method not handled: ${method}`)
        return
      }
      Promise.resolve(this.requestHandler(method, params))
        .then((res) => this.respond(reqId, res))
        .catch((err) => this.respondError(reqId, -32000, (err as Error).message || 'Request failed'))
      return
    }

    if (!hasId && hasMethod) {
      const method = String(msg.method)
      const params =
        msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {}
      if (this.notifHandler) {
        this.eventChain = this.eventChain
          .then(() => this.notifHandler?.(method, params))
          .catch(() => {})
      }
    }
  }

  async drainEvents(): Promise<void> {
    await this.eventChain
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  getStderrTail(): string {
    return this.stderrLines.slice(-6).join('\n')
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.clearIdleTimer()
    try {
      this.child.stdin?.end()
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killProcessTree(this.child)
        resolve()
      }, 600)
      timer.unref?.()
      this.child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/**
 * 通过 Codex App-Server 双向 JSON-RPC 执行一整轮对话：
 * 支持双向审批（HostApprover）、运行中实时插话（insertQueue → turn/steer）与优雅中断（turn/interrupt）。
 */
export async function runCodexAppServerTurn(
  opts: CodexAppServerTurnOptions,
  userText: string,
  files?: Attachment[],
): Promise<TurnResult> {
  const {
    command,
    prefixArgs = [],
    useShell,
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
    approver,
    insertQueue,
    idleSecs,
    requestSecs,
  } = opts

  const turn = session.nextTurn()
  const startedAt = Date.now()
  const visibleUserText = opts.displayText ?? userText
  const built = buildCodexAppServerArgs({
    baseURL,
    apiKey,
    reasoning,
    ...(prefixArgs?.length ? {} : { dataDir, cwd }),
  })
  const approvalPolicy = codexApprovalPolicyOf(mode)
  const sandbox = codexAppServerSandboxOf(mode)

  await session.append({ kind: 'turn/start', turn })
  await session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
  renderer?.onTurnStart?.(turn, visibleUserText, files)

  const step = 1
  await session.append({ kind: 'step/start', turn, step })
  renderer?.onStepStart?.(step)

  let finalText = ''
  let reasoningText = ''
  let threadId = (session.meta.codexThreadId ?? '').trim()
  let activeTurnId = ''
  let totalCalls = 0
  let resultError = ''
  let aborted = false
  let idleTimedOut = false
  let usage = { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }
  const activeTools = new Map<string, { call: ToolCall; startedAt: number }>()
  const sessionAllowedTools = new Set<string>()

  const rawIdleMs = idleSecs && Number.isFinite(idleSecs) && idleSecs > 0 ? Math.round(idleSecs * 1000) : 0
  const idleMs = rawIdleMs >= 60_000 ? Math.max(rawIdleMs, 300_000) : rawIdleMs
  const reqTimeoutMs = requestSecs && Number.isFinite(requestSecs) && requestSecs > 0 ? Math.round(requestSecs * 1000) : undefined

  const client = new CodexAppServerClient({
    command,
    prefixArgs,
    extraArgs: built.args,
    cwd,
    envPatch: built.envPatch,
    useShell,
    idleMs,
  })

  let turnDoneResolve!: (status: string) => void
  let turnDoneSettled = false
  const turnDonePromise = new Promise<string>((resolve) => {
    turnDoneResolve = (status: string) => {
      if (turnDoneSettled) return
      turnDoneSettled = true
      resolve(status)
    }
  })

  const flushActiveTools = async (reasonText: string) => {
    if (activeTools.size === 0) return
    const dangling = [...activeTools.values()]
    activeTools.clear()
    for (const entry of dangling) {
      const toolMs = Math.max(0, Date.now() - entry.startedAt)
      const toolRes: ToolResult = { ok: false, content: reasonText, ms: toolMs }
      await session.append({
        kind: 'tool/result',
        callId: entry.call.id,
        name: entry.call.name,
        ok: false,
        content: reasonText,
        ms: toolMs,
      })
      renderer?.onToolEnd?.(entry.call, toolRes)
    }
  }

  client.onNotification(async (method, params) => {
    if (method === 'thread/started') {
      const t = params.thread as Record<string, unknown> | undefined
      const tid = String(t?.id ?? params.threadId ?? '').trim()
      if (tid) threadId = tid
      return
    }

    if (method === 'turn/started') {
      const t = params.turn as Record<string, unknown> | undefined
      const tid = String(t?.id ?? params.turnId ?? '').trim()
      if (tid) activeTurnId = tid
      return
    }

    if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
      const delta = String(params.delta ?? '')
      if (delta) {
        reasoningText += delta
        renderer?.onReasoning?.(delta)
      }
      return
    }

    if (method === 'item/agentMessage/delta') {
      const delta = String(params.delta ?? '')
      if (delta) {
        finalText += delta
        renderer?.onText?.(delta)
      }
      return
    }

    if (method === 'item/started') {
      const item = params.item as Record<string, unknown> | undefined
      if (!item) return
      const info = toolInfoFromThreadItem(item, `codex-tool-${totalCalls + 1}`)
      if (!info || activeTools.has(info.callId)) return
      const wasEmpty = activeTools.size === 0
      totalCalls++
      const call: ToolCall = {
        id: info.callId,
        name: info.name,
        args: info.args,
        rawArguments: JSON.stringify(info.args),
      }
      activeTools.set(info.callId, { call, startedAt: Date.now() })
      if (wasEmpty) client.pauseIdleTimer()
      await session.append({ kind: 'tool/call', turn, step, call })
      renderer?.onToolStart?.(call)
      return
    }

    if (method === 'item/completed') {
      const item = params.item as Record<string, unknown> | undefined
      if (!item) return
      const rawType = String(item.type ?? '')
      if (rawType === 'agentMessage' || rawType === 'agent_message') {
        const text = String(item.text ?? '')
        if (text && !finalText) {
          finalText = text
          renderer?.onText?.(text)
        }
        return
      }
      if (rawType === 'reasoning') {
        const text = String(item.text ?? '')
        if (text && !reasoningText) {
          reasoningText = text
          renderer?.onReasoning?.(text)
        }
        return
      }
      const info = toolInfoFromThreadItem(item, `codex-tool-${totalCalls + 1}`)
      if (!info) return
      let entry = activeTools.get(info.callId)
      if (!entry) {
        totalCalls++
        const call: ToolCall = {
          id: info.callId,
          name: info.name,
          args: info.args,
          rawArguments: JSON.stringify(info.args),
        }
        entry = { call, startedAt: Date.now() }
        await session.append({ kind: 'tool/call', turn, step, call })
        renderer?.onToolStart?.(call)
      } else {
        activeTools.delete(info.callId)
        if (activeTools.size === 0) client.resumeIdleTimer()
      }
      const ok = info.ok !== false
      const outText = info.outputText ?? (ok ? '(完成)' : '(失败)')
      const ms = Math.max(0, Date.now() - entry.startedAt)
      const toolRes: ToolResult = { ok, content: outText, ms }
      await session.append({
        kind: 'tool/result',
        callId: info.callId,
        name: entry.call.name,
        ok,
        content: outText,
        ms,
      })
      renderer?.onToolEnd?.(entry.call, toolRes)
      const nowTs = Date.now()
      audit.recordToolCall({
        sessionId: session.id,
        turn,
        step,
        callId: info.callId,
        tool: entry.call.name,
        argsJson: JSON.stringify(entry.call.args),
        decision: 'allowed-once',
        status: ok ? 'done' : 'failed',
        auto: mode === 'full',
        ok,
        ms,
        outBytes: Buffer.byteLength(outText, 'utf8'),
        startedAt: entry.startedAt,
        finishedAt: nowTs,
      })
      return
    }

    if (method === 'thread/tokenUsage/updated') {
      const tu = params.tokenUsage as Record<string, unknown> | undefined
      const breakdown = (tu?.last ?? tu?.total) as Record<string, unknown> | undefined
      if (breakdown) {
        const input = Number(breakdown.inputTokens ?? breakdown.input_tokens ?? 0) || 0
        const cacheRead = Number(breakdown.cachedInputTokens ?? breakdown.cached_input_tokens ?? 0) || 0
        const output = Number(breakdown.outputTokens ?? breakdown.output_tokens ?? 0) || 0
        if (input > 0 || output > 0) {
          usage = {
            prompt: input || usage.prompt,
            completion: Math.max(usage.completion, output),
            cacheRead: cacheRead || usage.cacheRead,
            cacheWrite: 0,
          }
          renderer?.onUsage?.({ ...usage, model: model || 'codex-cli' })
        }
      }
      return
    }

    if (method === 'error') {
      const errObj = params.error as Record<string, unknown> | undefined
      const msg = String(errObj?.message ?? params.message ?? '').trim()
      if (msg) {
        if (/^reconnecting/i.test(msg)) renderer?.onNotice?.(`Codex 连接重试：${msg}`)
        else resultError = msg
      }
      return
    }

    if (method === 'turn/completed') {
      const t = params.turn as Record<string, unknown> | undefined
      const status = String(t?.status ?? 'completed')
      const errObj = t?.error as Record<string, unknown> | undefined
      if (status === 'failed' && errObj?.message) {
        resultError = String(errObj.message)
      }
      turnDoneResolve(status)
    }
  })

  // 双向审批桥接：将 Codex App-Server 的审批请求转发给 PackLeader HostApprover
  client.onRequest(async (method, params) => {
    const isCmd = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
    const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
    const isPerm = method === 'item/permissions/requestApproval'

    if (!isCmd && !isFile && !isPerm) {
      throw new Error(`Unsupported Codex App-Server client method: ${method}`)
    }

    const toolName = isCmd ? 'shell' : isFile ? 'file_change' : 'permissions'
    const commandStr = String(params.command ?? '')
    const reasonStr = String(params.reason ?? '').trim()
    const rawArgs: Record<string, unknown> = isCmd
      ? { command: commandStr, ...(params.cwd ? { cwd: params.cwd } : {}) }
      : isFile
        ? { grantRoot: params.grantRoot ?? cwd }
        : { ...params }

    if (mode === 'full') {
      return { decision: 'accept' as CodexApprovalDecision }
    }
    if (mode === 'read-only' || mode === 'plan') {
      return { decision: 'decline' as CodexApprovalDecision }
    }
    if (sessionAllowedTools.has(toolName)) {
      return { decision: 'acceptForSession' as CodexApprovalDecision }
    }

    const reqId = `codex-perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const reason = reasonStr || summarizeCall(toolName, rawArgs) || `Codex 请求执行 ${toolName}`
    const detail = isCmd
      ? commandStr
      : isFile
        ? String(params.grantRoot ?? '申请写入工作区文件变更')
        : JSON.stringify(params, null, 2).slice(0, 1200)

    await session.append({ kind: 'approval/asked', reqId, tool: toolName, reason })

    let decision: Decision = 'unavailable'
    if (approver) {
      client.pauseIdleTimer()
      try {
        const req: ApprovalRequest = { reqId, tool: toolName, reason, detail }
        decision = await approver.ask(req)
      } catch {
        decision = 'cancelled'
      } finally {
        client.resumeIdleTimer()
      }
    }

    await session.append({ kind: 'approval/decided', reqId, decision })
    if (decision === 'allowed-session') {
      sessionAllowedTools.add(toolName)
    }
    return { decision: mapDecisionToCodexApproval(decision) }
  })

  const sendInterrupt = () => {
    if (threadId && activeTurnId) {
      void client.request('turn/interrupt', { threadId, turnId: activeTurnId }, 3_000).catch(() => {})
    }
  }

  client.setIdleTimeoutHandler(() => {
    idleTimedOut = true
    sendInterrupt()
    turnDoneResolve('interrupted')
    void client.close()
  })

  const onAbort = () => {
    aborted = true
    sendInterrupt()
    turnDoneResolve('interrupted')
    void client.close()
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })

  let insertTimer: ReturnType<typeof setInterval> | null = null
  let steering = false

  try {
    await client.request(
      'initialize',
      {
        clientInfo: { name: 'PackLeader', version: APP_VERSION },
        capabilities: null,
      },
      15_000,
    )
    client.notify('initialized', {})

    // 复用已有 threadId 或新建 thread
    let startedThread = false
    if (threadId) {
      try {
        const res = (await client.request(
          'thread/resume',
          {
            threadId,
            cwd,
            ...(model ? { model } : {}),
            approvalPolicy,
            sandbox,
          },
          20_000,
        )) as Record<string, unknown> | undefined
        const tid = String((res?.thread as Record<string, unknown> | undefined)?.id ?? res?.threadId ?? threadId).trim()
        if (tid) threadId = tid
        startedThread = true
      } catch {
        threadId = ''
      }
    }

    if (!startedThread) {
      const res = (await client.request(
        'thread/start',
        {
          cwd,
          ...(model ? { model } : {}),
          approvalPolicy,
          sandbox,
        },
        20_000,
      )) as Record<string, unknown> | undefined
      const tid = String((res?.thread as Record<string, unknown> | undefined)?.id ?? res?.threadId ?? '').trim()
      if (tid) threadId = tid
    }

    if (!threadId) {
      throw new Error('Codex App-Server 未返回有效 threadId')
    }

    if (threadId !== session.meta.codexThreadId) {
      session.meta = { ...session.meta, codexThreadId: threadId }
      try {
        session.meta = await Session.setMeta(dataDir, session.id, { codexThreadId: threadId })
      } catch {
        /* 落盘失败仍保留内存态 */
      }
    }

    // 启动当前轮次
    const turnStartRes = (await client.request(
      'turn/start',
      {
        threadId,
        input: buildUserInputs(userText, files, vision),
        cwd,
        approvalPolicy,
        ...(reasoning === 'low' || reasoning === 'medium' || reasoning === 'high' ? { effort: reasoning } : {}),
      },
      30_000,
    )) as Record<string, unknown> | undefined
    const tidFromStart = String(
      (turnStartRes?.turn as Record<string, unknown> | undefined)?.id ?? turnStartRes?.turnId ?? '',
    ).trim()
    if (tidFromStart) activeTurnId = tidFromStart

    // 运行中实时插话轮询：消费 insertQueue → 官方 turn/steer
    if (insertQueue) {
      insertTimer = setInterval(() => {
        if (aborted || idleTimedOut || turnDoneSettled || steering || insertQueue.length === 0) return
        if (!threadId || !activeTurnId) return
        const ins = insertQueue.shift()
        if (!ins) return
        steering = true
        void (async () => {
          try {
            const display = ins.displayText || ins.text
            await session.append({
              kind: 'user/message',
              text: display,
              ...(ins.files?.length ? { files: ins.files } : {}),
            })
            renderer?.onUserInsert?.(display, ins.files)
            await client.request(
              'turn/steer',
              {
                threadId,
                expectedTurnId: activeTurnId,
                input: buildUserInputs(ins.text, ins.files, vision),
              },
              15_000,
            )
          } catch (e) {
            renderer?.onNotice?.(`Codex 实时插话未能送达：${(e as Error).message}`)
          } finally {
            steering = false
          }
        })()
      }, 150)
      insertTimer.unref?.()
    }

    // 等待 turn/completed 或请求超时
    let reqTimer: ReturnType<typeof setTimeout> | undefined
    const waitStatus = await Promise.race([
      turnDonePromise,
      ...(reqTimeoutMs
        ? [
            new Promise<string>((resolve) => {
              reqTimer = setTimeout(() => {
                resultError = `Codex 本轮执行超时（${Math.round(reqTimeoutMs / 1000)}s）`
                sendInterrupt()
                resolve('failed')
              }, reqTimeoutMs)
              reqTimer.unref?.()
            }),
          ]
        : []),
    ])
    if (reqTimer) clearTimeout(reqTimer)

    await client.drainEvents()

    if (aborted) {
      await flushActiveTools('已取消（用户中断）')
      await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls })
      await session.append({ kind: 'turn/end', turn, reason: 'cancelled' })
      return { text: finalText, steps: 1, toolCalls: totalCalls, reason: 'cancelled' }
    }

    if (idleTimedOut) {
      const msg = `Codex 长时间无响应（超过 ${Math.round(idleMs / 1000)}s），已自动中断`
      await flushActiveTools(msg)
      await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls })
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
      throw new Error(msg)
    }

    if (waitStatus === 'failed' || resultError) {
      const errMsg = resultError || 'Codex App-Server 执行失败'
      await flushActiveTools(errMsg)
      await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls })
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: errMsg })
      throw new Error(errMsg)
    }

    await flushActiveTools('工具调用未返回结束状态')

    const elapsedMs = Date.now() - startedAt
    const usedModel = model || 'codex-cli'
    if (usage.prompt > 0 || usage.completion > 0) {
      await session.append({
        kind: 'llm/usage',
        turn,
        step,
        prompt: usage.prompt,
        completion: usage.completion,
        cacheRead: usage.cacheRead,
        cacheWrite: 0,
        ms: elapsedMs,
        model: usedModel,
      })
      audit.recordLlmCall({
        sessionId: session.id,
        turn,
        step,
        model: usedModel,
        msgs: 1,
        toolsN: totalCalls,
        prompt: usage.prompt,
        completion: usage.completion,
        cacheRead: usage.cacheRead,
        cacheWrite: 0,
        ms: elapsedMs,
        finish: 'stop',
        at: Date.now(),
      })
    }

    await session.append({
      kind: 'assistant/message',
      text: finalText,
      reasoning: reasoningText,
      toolCalls: [],
      ms: elapsedMs,
      finish: 'stop',
    })
    await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls })
    await session.append({ kind: 'turn/end', turn, reason: 'done' })
    return { text: finalText, steps: 1, toolCalls: totalCalls, reason: 'done' }
  } catch (e) {
    if (aborted) {
      await flushActiveTools('已取消（用户中断）')
      await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls })
      await session.append({ kind: 'turn/end', turn, reason: 'cancelled' })
      return { text: finalText, steps: 1, toolCalls: totalCalls, reason: 'cancelled' }
    }
    const tail = client.getStderrTail()
    const msg = (e as Error).message || (tail ? `Codex App-Server 异常：${tail}` : 'Codex App-Server 异常')
    await flushActiveTools(msg)
    const lastEv = session.events[session.events.length - 1]
    if (!lastEv || lastEv.kind !== 'turn/end') {
      await session.append({ kind: 'step/end', turn, step, toolCalls: totalCalls }).catch(() => {})
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg }).catch(() => {})
    }
    throw new Error(msg)
  } finally {
    if (insertTimer) clearInterval(insertTimer)
    signal?.removeEventListener('abort', onAbort)
    await client.close()
  }
}
