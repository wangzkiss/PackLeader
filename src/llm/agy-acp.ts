/**
 * Antigravity CLI ACP (`agy acp --stdio`) 双向 JSON-RPC 2.0 客户端：
 *   1. 支持实时双向审批（`session/request_permission` ↔ PackLeader `Approver`）
 *   2. 支持运行中实时插话（监听 `insertQueue` → 同会话并发 `session/prompt`）
 *   3. 支持续接历史会话时通过 `session/load` 完整回放历史消息（用户消息、思考、工具调用与输出、助手回复）
 *   4. 支持优雅取消（`session/cancel` 通知 + 兜底进程树回收）与审批等待期间暂停空闲超时
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import type { ApprovalRequest, Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import { killProcessTree } from '../core/proc.ts'
import { loadSettings, type ReasoningEffort } from '../core/settings.ts'
import { Session } from '../core/session.ts'
import type { Attachment, Decision, Mode, ToolCall, ToolResult } from '../core/types.ts'
import { APP_VERSION } from '../core/version.ts'
import { summarizeCall } from '../host/protocol.ts'
import { buildAcpMcpServers } from '../mcp-server.ts'

export interface AgyAcpSpawnOptions {
  command: string
  prefixArgs?: string[]
  cwd: string
  mode?: Mode
  addDirs?: string[]
  idleMs?: number
  onActivity?: () => void
}

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

export interface AcpPermissionRequestParams {
  sessionId?: string
  toolCall?: Record<string, unknown>
  options?: AcpPermissionOption[]
}

export interface AgyAcpTurnOptions {
  dataDir: string
  cwd: string
  session: Session
  audit: Audit
  mode: Mode
  model: string
  reasoning?: ReasoningEffort
  command: string
  prefixArgs?: string[]
  addDirs?: string[]
  requestSecs?: number
  idleSecs?: number
  /** `session/set_model` 瞬时失败后的重试等待毫秒数（默认 1000ms，测试可设短值） */
  setModelRetryDelayMs?: number
  renderer?: Renderer
  approver?: Approver
  insertQueue?: PendingInsert[]
  signal?: AbortSignal
  /** 仅用于展示和落盘的原始用户输入（与拼入记忆上下文后的 prompt 分离） */
  displayText?: string
  /** 可选覆盖注入到 ACP 会话的 MCP 服务列表（默认自动挂载 PackLeader 内置插件与已启用的外部 MCP） */
  mcpServers?: Array<Record<string, unknown>>
  /** 本轮上下文达到该 token 数后在会话空闲时自动执行 `agy conversations compact --yes <id>`（默认 120_000，设 0 关闭） */
  autoCompactThreshold?: number
}

const execFileAsync = promisify(execFile)
export const AGY_AUTO_COMPACT_THRESHOLD = 120_000

export interface AgyReplayTurn {
  userText: string
  reasoning: string
  assistantText: string
  tools: Array<{ call: ToolCall; ok: boolean; content: string }>
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

/** 将 PackLeader 权限档映射为 ACP `session/set_mode` 的 modeId */
export function agyAcpModeId(mode: Mode): 'plan' | 'default' | 'auto' {
  if (mode === 'read-only') return 'plan'
  if (mode === 'full') return 'auto'
  return 'default'
}

/** 构造 `agy acp --stdio` 命令行参数 */
export function buildAgyAcpArgs(opts: { mode?: Mode; addDirs?: string[] }): string[] {
  const args = ['acp', '--stdio']
  if (opts.mode === 'read-only') {
    args.push('--sandbox')
  } else if (opts.mode === 'full') {
    args.push('--dangerously-skip-permissions')
  }
  for (const d of opts.addDirs ?? []) {
    if (d && d.trim()) args.push('--add-dir', d.trim())
  }
  return args
}

/** 将用户输入与本地附件构造为 ACP Prompt ContentBlocks */
export function buildAgyPromptBlocks(userText: string, files?: Attachment[]): Array<{ type: 'text'; text: string }> {
  const text = files?.length
    ? `${userText}\n\n[附带本地文件]\n${files.map((f) => `- ${f.path} (${f.name})`).join('\n')}`
    : userText
  return [{ type: 'text', text }]
}

/** 从 ACP tool_call / tool_call_update 中提取可读的工具输出文本 */
export function extractAcpToolOutput(update: Record<string, unknown>, ok: boolean): string {
  const parts: string[] = []
  const content = update.content
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text)
      } else if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
        const inner = rec.content as Record<string, unknown>
        if (inner.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
          parts.push(inner.text)
        }
      }
    }
  }
  if (parts.length > 0) return parts.join('\n')

  const rawOut = update.rawOutput
  if (typeof rawOut === 'string' && rawOut.trim()) return rawOut
  if (rawOut && typeof rawOut === 'object' && !Array.isArray(rawOut)) {
    const rec = rawOut as Record<string, unknown>
    if (typeof rec.output === 'string' && rec.output.trim()) return rec.output
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error
    const json = JSON.stringify(rawOut, null, 2)
    if (json && json !== '{}') return json
  }
  return ok ? '(已完成，无文本输出)' : '(执行失败)'
}

/** 根据 PackLeader Decision 选择最匹配的 ACP permission outcome */
export function mapDecisionToAcpOutcome(
  decision: Decision,
  options: AcpPermissionOption[],
): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const findKind = (...kinds: string[]) => {
    for (const k of kinds) {
      const hit = options.find((o) => o.kind === k)
      if (hit) return hit
    }
    return undefined
  }

  if (decision === 'allowed-session') {
    const opt = findKind('allow_always', 'allow_once') ?? options.find((o) => /^allow/i.test(o.optionId))
    if (opt) return { outcome: 'selected', optionId: opt.optionId }
  }
  if (decision === 'allowed-once') {
    const opt = findKind('allow_once', 'allow_always') ?? options.find((o) => /^allow/i.test(o.optionId))
    if (opt) return { outcome: 'selected', optionId: opt.optionId }
  }
  if (decision === 'denied' || decision === 'unavailable') {
    const opt = findKind('reject_once', 'reject_always') ?? options.find((o) => /^(deny|reject)/i.test(o.optionId))
    if (opt) return { outcome: 'selected', optionId: opt.optionId }
  }
  return { outcome: 'cancelled' }
}

/** 轻量 ACP stdio JSON-RPC 2.0 客户端 */
export class AgyAcpClient {
  private readonly child: ChildProcess
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private buf = ''
  private closed = false
  private stderrLines: string[] = []
  private notifyHandler?: (method: string, params: Record<string, unknown>) => void | Promise<void>
  private requestHandler?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  private eventChain = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idlePauseCount = 0
  private readonly idleMs: number
  private onIdleTimeout?: () => void
  private readonly onActivity?: () => void
  readonly exitPromise: Promise<number | null>

  constructor(opts: AgyAcpSpawnOptions) {
    const acpArgs = buildAgyAcpArgs({ mode: opts.mode, addDirs: opts.addDirs })
    this.idleMs = opts.idleMs && Number.isFinite(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : 0
    this.onActivity = opts.onActivity

    this.child = spawn(opts.command, [...(opts.prefixArgs ?? []), ...acpArgs], {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.exitPromise = new Promise<number | null>((resolveExit) => {
      this.child.on('error', (err) => {
        this.closed = true
        this.clearIdleTimer()
        this.rejectAll(new Error(`启动 Antigravity ACP 失败：${err.message}`))
        resolveExit(null)
      })
      this.child.on('close', (code) => {
        this.closed = true
        this.clearIdleTimer()
        if (this.buf.trim()) {
          const line = this.buf
          this.buf = ''
          this.handleLine(line)
        }
        void this.eventChain.finally(() => {
          const tail = this.stderrLines.slice(-4).join('\n')
          this.rejectAll(new Error(tail || `Antigravity ACP 进程已退出（退出码 ${code ?? 'unknown'}）`))
          resolveExit(code)
        })
      })
    })

    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => {
      this.bumpIdleTimer()
      this.onActivity?.()
      this.buf += chunk
      for (;;) {
        const nl = this.buf.indexOf('\n')
        if (nl < 0) break
        const line = this.buf.slice(0, nl)
        this.buf = this.buf.slice(nl + 1)
        this.handleLine(line)
      }
    })

    this.child.stderr?.setEncoding('utf8')
    this.child.stderr?.on('data', (chunk: string) => {
      this.bumpIdleTimer()
      for (const l of chunk.split(/\r?\n/)) {
        const t = l.trim()
        if (t) {
          this.stderrLines.push(t)
          if (this.stderrLines.length > 20) this.stderrLines.shift()
        }
      }
    })

    this.bumpIdleTimer()
  }

  get recentStderr(): string[] {
    return this.stderrLines
  }

  onNotification(handler: (method: string, params: Record<string, unknown>) => void | Promise<void>): void {
    this.notifyHandler = handler
  }

  onRequest(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.requestHandler = handler
  }

  setIdleTimeoutHandler(handler: () => void): void {
    this.onIdleTimeout = handler
  }

  /** 暂停空闲超时（支持引用计数：等待用户审批或外部长耗时工具执行期间互不覆盖） */
  pauseIdleTimer(): void {
    this.idlePauseCount++
    this.clearIdleTimer()
  }

  /** 恢复空闲超时 */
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
  }

  private rejectAll(err: Error): void {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      this.pending.delete(id)
      p.reject(err)
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch {
      /* ignore broken pipe */
    }
  }

  private handleLine(rawLine: string): void {
    const s = rawLine.trim()
    if (!s || !s.startsWith('{')) return
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(s) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }

    const hasId = msg.id !== undefined && msg.id !== null
    const method = typeof msg.method === 'string' ? msg.method : ''

    // 1. 服务端发来的 JSON-RPC 请求（例如 session/request_permission）
    if (method && hasId) {
      const id = msg.id
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      // 双向请求不能被普通事件队列阻塞，否则等待用户审批会卡死其他响应；独立派发
      void (async () => {
        try {
          if (!this.requestHandler) {
            this.writeJson({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Method not supported: ${method}` },
            })
            return
          }
          const result = await this.requestHandler(method, params)
          this.writeJson({ jsonrpc: '2.0', id, result })
        } catch (e) {
          this.writeJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: (e as Error).message || 'Request handler error' },
          })
        }
      })()
      return
    }

    // 2. 服务端发来的 JSON-RPC 通知（例如 session/update）
    if (method && !hasId) {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      if (this.notifyHandler) {
        const fn = this.notifyHandler
        this.eventChain = this.eventChain.then(() => fn(method, params)).catch(() => undefined)
      }
      return
    }

    // 3. 对客户端请求的 JSON-RPC 响应
    if (hasId) {
      const numId = typeof msg.id === 'number' ? msg.id : Number(msg.id)
      const p = this.pending.get(numId)
      if (!p) return
      this.pending.delete(numId)
      if (p.timer) clearTimeout(p.timer)
      // 等之前已入队的 session/update 通知按序处理完再 resolve 响应（保证回放/收尾顺序一致）
      void this.eventChain.then(() => {
        if (msg.error && typeof msg.error === 'object') {
          const e = msg.error as Record<string, unknown>
          p.reject(new Error(String(e.message ?? JSON.stringify(e))))
        } else {
          p.resolve(msg.result)
        }
      })
    }
  }

  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Antigravity ACP 连接已关闭'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`Antigravity ACP 请求超时（${method}, ${Math.round(timeoutMs / 1000)}s）`))
        }, timeoutMs)
      }
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      this.writeJson({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
    })
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.writeJson({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  async flushEvents(): Promise<void> {
    await this.eventChain
  }

  async close(): Promise<void> {
    this.clearIdleTimer()
    if (this.closed) return
    try {
      this.child.stdin?.end()
    } catch {
      /* ignore */
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const grace = new Promise<void>((r) => {
      timer = setTimeout(() => {
        killProcessTree(this.child)
        r()
      }, 800)
    })
    try {
      await Promise.race([this.exitPromise.then(() => undefined), grace])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/** 判断 agy 模型 ID 是否已自带思考等级后缀 */
function hasEffortSuffix(model?: string): boolean {
  const m = (model ?? '').trim()
  return Boolean(m && /-(none|low|medium|high|xhigh|max)$/i.test(m))
}

const FATAL_EXECUTOR_PREFIX = '⚠ failed to construct executor:'

/** 判断起始流式片段是否可能属于 `⚠ failed to construct executor:` 伪回复 */
function isSuspectFatalExecutorPrefix(buf: string): boolean {
  const trimmed = buf.trimStart()
  if (!trimmed) return true
  const lower = trimmed.toLowerCase()
  if (lower.startsWith(FATAL_EXECUTOR_PREFIX)) return true
  if (lower.startsWith('failed to construct executor:')) return true
  return (
    FATAL_EXECUTOR_PREFIX.startsWith(lower) ||
    'failed to construct executor:'.startsWith(lower)
  )
}

/**
 * 识别 Antigravity ACP 伪装成普通 `agent_message_chunk` 文本的致命执行器初始化错误
 * （例如网络/代理瞬时 `EOF` 导致 `availableModels` 拉取失败时的 `plan model not specified`），
 * 返回可读中文错误说明；普通正常回复返回 `null`。
 */
export function classifyAgyFatalReply(
  rawText: string,
  opts?: { model?: string; setModelError?: string },
): string | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null
  const m = /^(?:⚠\s*)?failed to construct executor:\s*([\s\S]+)$/i.exec(trimmed)
  if (!m) return null
  const detail = m[1]!.trim()
  const cleanModel = (opts?.model ?? '').trim()
  const setErr = (opts?.setModelError ?? '').trim()

  if (/plan model not specified/i.test(detail)) {
    if (!cleanModel) {
      return 'Antigravity 未指定有效模型（plan model not specified），请在模型选择器中选择一个可用模型后重试'
    }
    const looksLikeNetwork =
      !setErr ||
      /\b(EOF|timeout|timed\s*out|ECONN|ENOTFOUND|EAI_AGAIN|network|socket|loadCodeAssist|model config|fetch)\b/i.test(
        setErr,
      )
    if (looksLikeNetwork) {
      const cause = setErr ? `（${setErr}）` : ''
      return `Antigravity 连接 Google 模型服务瞬时中断，未能为会话绑定模型「${cleanModel}」${cause}。请检查网络或代理后重试`
    }
    return `Antigravity 未能绑定模型「${cleanModel}」（${setErr}），请在模型选择器中切换有效模型后重试`
  }

  if (/unknown model|model not found/i.test(detail) || /unknown model|model not found/i.test(setErr)) {
    const label = cleanModel ? `「${cleanModel}」` : ''
    return `Antigravity 服务端已不识别模型${label}（${detail}）。请在左下角模型选择器或「模型设置 → 拉取模型」中切换到最新可用模型后重试`
  }

  const cause = setErr ? `（${setErr}）` : ''
  return `Antigravity 执行器初始化失败：${detail}${cause}`
}

/** 将 ACP session/load 回放出的原始 session/update 列表整理为结构化轮次 */
export function groupAcpReplayUpdates(updates: Array<Record<string, unknown>>): AgyReplayTurn[] {
  const turns: AgyReplayTurn[] = []
  let cur: AgyReplayTurn | null = null
  let lastChunkKind: 'user' | 'assistant' | 'thought' | 'tool' | null = null
  const toolIndexMap = new Map<string, number>()

  const ensureTurn = (): AgyReplayTurn => {
    if (!cur) {
      cur = { userText: '', reasoning: '', assistantText: '', tools: [] }
      turns.push(cur)
    }
    return cur
  }

  for (const u of updates) {
    const kind = String(u.sessionUpdate ?? '')
    if (kind === 'user_message_chunk') {
      const content = u.content as Record<string, unknown> | undefined
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      if (!text) continue
      // 上一条不是 user_message_chunk（例如已经进入助手回复/工具调用）时，开启新一轮
      if (!cur || (lastChunkKind !== null && lastChunkKind !== 'user')) {
        cur = { userText: text, reasoning: '', assistantText: '', tools: [] }
        turns.push(cur)
        toolIndexMap.clear()
      } else {
        cur.userText += text
      }
      lastChunkKind = 'user'
      continue
    }

    if (kind === 'agent_thought_chunk') {
      const content = u.content as Record<string, unknown> | undefined
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      if (!text) continue
      ensureTurn().reasoning += text
      lastChunkKind = 'thought'
      continue
    }

    if (kind === 'agent_message_chunk') {
      const content = u.content as Record<string, unknown> | undefined
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      if (!text) continue
      ensureTurn().assistantText += text
      lastChunkKind = 'assistant'
      continue
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const turn = ensureTurn()
      const callId = String(u.toolCallId ?? `acp-replay-tool-${turn.tools.length + 1}`)
      const name = String(u.name ?? u.title ?? 'tool')
      const rawArgs =
        (u.args && typeof u.args === 'object' && !Array.isArray(u.args)
          ? (u.args as Record<string, unknown>)
          : u.rawInput && typeof u.rawInput === 'object' && !Array.isArray(u.rawInput)
            ? (u.rawInput as Record<string, unknown>)
            : {})
      const status = String(u.status ?? '')
      const ok = status !== 'failed' && status !== 'cancelled' && status !== 'error'
      const outText = extractAcpToolOutput(u, ok)

      const existingIdx = toolIndexMap.get(callId)
      if (existingIdx !== undefined) {
        const entry = turn.tools[existingIdx]!
        if (Object.keys(rawArgs).length > 0 && Object.keys(entry.call.args).length === 0) {
          entry.call.args = rawArgs
          entry.call.rawArguments = JSON.stringify(rawArgs)
        }
        if (status === 'completed' || status === 'failed' || status === 'cancelled') {
          entry.ok = ok
          entry.content = outText
        }
      } else {
        const call: ToolCall = {
          id: callId,
          name,
          args: rawArgs,
          rawArguments: JSON.stringify(rawArgs),
        }
        toolIndexMap.set(callId, turn.tools.length)
        turn.tools.push({ call, ok, content: outText })
      }
      lastChunkKind = 'tool'
    }
  }

  return turns.filter((t) => t.userText.trim() || t.assistantText.trim() || t.reasoning.trim() || t.tools.length > 0)
}

/** 通过 `agy acp --stdio` 的 `session/load` 拉取指定历史会话的完整消息列表 */
export async function loadAgyConversationHistory(opts: {
  command: string
  prefixArgs?: string[]
  cwd: string
  conversationId: string
  timeoutMs?: number
}): Promise<{ turns: AgyReplayTurn[]; title?: string }> {
  const client = new AgyAcpClient({
    command: opts.command,
    prefixArgs: opts.prefixArgs,
    cwd: opts.cwd,
    idleMs: opts.timeoutMs ?? 20_000,
  })
  const updates: Array<Record<string, unknown>> = []
  let title: string | undefined

  client.onNotification((method, params) => {
    if (method !== 'session/update') return
    const u = params.update
    if (!u || typeof u !== 'object' || Array.isArray(u)) return
    const rec = u as Record<string, unknown>
    if (rec.sessionUpdate === 'session_info_update' && typeof rec.title === 'string' && rec.title.trim()) {
      title = rec.title.trim()
      return
    }
    updates.push(rec)
  })

  try {
    await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'PackLeader', version: APP_VERSION },
      },
      12_000,
    )
    await client.request(
      'session/load',
      {
        sessionId: opts.conversationId,
        cwd: opts.cwd,
        mcpServers: [],
      },
      opts.timeoutMs ?? 20_000,
    )
    await client.flushEvents()
    return { turns: groupAcpReplayUpdates(updates), ...(title ? { title } : {}) }
  } finally {
    await client.close()
  }
}

/** 将回放出的历史轮次写入 PackLeader Session 日志，便于界面完整渲染历史消息与工具卡片 */
export async function importAgyReplayIntoSession(session: Session, turns: AgyReplayTurn[]): Promise<number> {
  let imported = 0
  for (const t of turns) {
    const turn = session.nextTurn()
    await session.append({ kind: 'turn/start', turn })
    if (t.userText) {
      await session.append({ kind: 'user/message', text: t.userText })
    }
    await session.append({ kind: 'step/start', turn, step: 1 })
    for (const item of t.tools) {
      await session.append({ kind: 'tool/call', turn, step: 1, call: item.call })
      await session.append({
        kind: 'tool/result',
        callId: item.call.id,
        name: item.call.name,
        ok: item.ok,
        content: item.content,
        ms: 0,
      })
    }
    if (t.assistantText || t.reasoning) {
      await session.append({
        kind: 'assistant/message',
        text: t.assistantText,
        reasoning: t.reasoning,
        toolCalls: [],
        ms: 0,
        finish: 'stop',
      })
    }
    await session.append({ kind: 'step/end', turn, step: 1, toolCalls: t.tools.length })
    await session.append({ kind: 'turn/end', turn, reason: 'done' })
    imported++
  }
  return imported
}

/** 使用 `agy acp --stdio` 执行一整轮对话（支持实时双向审批、运行中插话、工具流与用量回传） */
export async function runAgyAcpTurn(
  opts: AgyAcpTurnOptions,
  userText: string,
  files?: Attachment[],
): Promise<TurnResult> {
  const {
    dataDir,
    cwd,
    session,
    audit,
    mode,
    model,
    reasoning,
    command,
    prefixArgs,
    addDirs,
    requestSecs,
    idleSecs,
    setModelRetryDelayMs,
    renderer,
    approver,
    insertQueue,
    signal,
  } = opts

  const turn = session.nextTurn()
  const startedAt = Date.now()
  const visibleUserText = opts.displayText ?? userText

  await session.append({ kind: 'turn/start', turn })
  await session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
  renderer?.onTurnStart?.(turn, visibleUserText, files)

  let currentStep = 1
  let lastMessageId = ''
  await session.append({ kind: 'step/start', turn, step: currentStep })
  renderer?.onStepStart?.(currentStep)

  let finalText = ''
  let suspectFatalBuf = ''
  let emittedAnyText = false
  let setModelError = ''
  let reasoningText = ''
  let conversationId = session.meta.agyConversationId ?? ''
  let usage = { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }
  let latestContextTokens = 0
  let totalCalls = 0
  let resultError = ''
  let aborted = false
  let idleTimedOut = false
  const activeTools = new Map<string, { call: ToolCall; startedAt: number; step: number }>()
  const sessionAllowedTools = new Set<string>()

  const rawIdleMs = idleSecs && Number.isFinite(idleSecs) && idleSecs > 0 ? Math.round(idleSecs * 1000) : 0
  // ACP 深度思考或内部子代理阶段可能较长时间无流式分片；常规配置下保底 300s，同时保留测试场景下的短超时控制
  const idleMs = rawIdleMs >= 60_000 ? Math.max(rawIdleMs, 300_000) : rawIdleMs
  const reqTimeoutMs = requestSecs && Number.isFinite(requestSecs) && requestSecs > 0 ? Math.round(requestSecs * 1000) : undefined

  const client = new AgyAcpClient({
    command,
    prefixArgs,
    cwd,
    mode,
    addDirs,
    idleMs,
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

  const updateUsageFromObj = (u: Record<string, unknown> | undefined, ctxUsedRaw = 0) => {
    if (ctxUsedRaw > 0) latestContextTokens = ctxUsedRaw
    if (!u || typeof u !== 'object') {
      if (ctxUsedRaw > 0) {
        renderer?.onUsage?.({ ...usage, contextTokens: latestContextTokens, model: model || 'agy' })
      }
      return
    }
    const input = Number(u.inputTokens ?? u.input_tokens ?? 0) || 0
    const output = Number(u.outputTokens ?? u.output_tokens ?? 0) || 0
    const cacheRead = Number(u.cachedReadTokens ?? u.cache_read_tokens ?? 0) || 0
    const cacheWrite = Number(u.cachedWriteTokens ?? u.cache_write_tokens ?? 0) || 0
    if (input > 0 || output > 0 || cacheRead > 0) {
      // ACP turnUsage 的 inputTokens 通常为未缓存新输入，归一化为总输入（含 cacheRead + cacheWrite）对齐 OpenAI/Anthropic 口径
      const normalizedPrompt = input > 0 && input < cacheRead + cacheWrite ? input + cacheRead + cacheWrite : input
      usage = {
        prompt: normalizedPrompt || usage.prompt,
        completion: Math.max(usage.completion, output),
        cacheRead: cacheRead || usage.cacheRead,
        cacheWrite: cacheWrite || usage.cacheWrite,
      }
      // ACP turnUsage 是整轮多步累计计费用量；上下文窗口水位优先取单步 used，缺失时按本轮步数估算避免虚高爆表
      const estCtx =
        latestContextTokens > 0
          ? latestContextTokens
          : totalCalls > 0
            ? Math.round(usage.prompt / Math.max(1, totalCalls + 1))
            : usage.prompt
      renderer?.onUsage?.({ ...usage, ...(estCtx > 0 ? { contextTokens: estCtx } : {}), model: model || 'agy' })
    }
  }

  client.onNotification(async (method, params) => {
    if (method !== 'session/update') return
    const u = params.update
    if (!u || typeof u !== 'object' || Array.isArray(u)) return
    const update = u as Record<string, unknown>
    const kind = String(update.sessionUpdate ?? '')

    if (kind === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      const delta = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      if (delta) {
        reasoningText += delta
        renderer?.onReasoning?.(delta)
      }
      return
    }

    if (kind === 'agent_message_chunk') {
      const msgId = typeof update.messageId === 'string' ? update.messageId : ''
      if (msgId && lastMessageId && msgId !== lastMessageId) {
        await session.append({ kind: 'step/end', turn, step: currentStep, toolCalls: 0 })
        currentStep++
        await session.append({ kind: 'step/start', turn, step: currentStep })
        renderer?.onStepStart?.(currentStep)
      }
      if (msgId) lastMessageId = msgId

      const content = update.content as Record<string, unknown> | undefined
      const delta = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      if (delta) {
        if (!emittedAnyText && totalCalls === 0) {
          const nextBuf = suspectFatalBuf + delta
          if (isSuspectFatalExecutorPrefix(nextBuf)) {
            suspectFatalBuf = nextBuf
            return
          }
          emittedAnyText = true
          suspectFatalBuf = ''
          finalText += nextBuf
          renderer?.onText?.(nextBuf)
          return
        }
        finalText += delta
        renderer?.onText?.(delta)
      }
      return
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const callId = String(update.toolCallId ?? `acp-tool-${totalCalls + 1}`)
      const name = String(update.name ?? update.title ?? 'tool')
      const rawArgs =
        (update.args && typeof update.args === 'object' && !Array.isArray(update.args)
          ? (update.args as Record<string, unknown>)
          : update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
            ? (update.rawInput as Record<string, unknown>)
            : {})
      const status = String(update.status ?? '')

      if (!activeTools.has(callId)) {
        const wasEmpty = activeTools.size === 0
        totalCalls++
        const call: ToolCall = {
          id: callId,
          name,
          args: rawArgs,
          rawArguments: JSON.stringify(rawArgs),
        }
        activeTools.set(callId, { call, startedAt: Date.now(), step: currentStep })
        // 外部工具正在执行期间暂停空闲超时，避免长命令（如全量单测/构建）触发误杀
        if (wasEmpty) client.pauseIdleTimer()
        await session.append({ kind: 'tool/call', turn, step: currentStep, call })
        renderer?.onToolStart?.(call)
      }

      if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'error') {
        const entry = activeTools.get(callId)
        if (entry) {
          activeTools.delete(callId)
          if (activeTools.size === 0) client.resumeIdleTimer()
          const ok = status === 'completed'
          const outText = extractAcpToolOutput(update, ok)
          const ms = Math.max(0, Date.now() - entry.startedAt)
          const toolRes: ToolResult = { ok, content: outText, ms }
          await session.append({
            kind: 'tool/result',
            callId,
            name: entry.call.name,
            ok,
            content: outText,
            ms,
          })
          renderer?.onToolEnd?.(entry.call, toolRes)
        }
      }
      return
    }

    if (kind === 'usage_update') {
      const meta = update._meta as Record<string, unknown> | undefined
      const agyMeta = meta?.antigravity as Record<string, unknown> | undefined
      const turnUsage = agyMeta?.turnUsage as Record<string, unknown> | undefined
      const ctxUsed =
        Number(update.used ?? agyMeta?.contextTokens ?? agyMeta?.currentContextTokens ?? 0) || 0
      updateUsageFromObj(turnUsage, ctxUsed)
    }
  })

  // 双向审批处理：将 ACP session/request_permission 桥接到 PackLeader HostApprover
  client.onRequest(async (method, params) => {
    if (method !== 'session/request_permission') {
      throw new Error(`Unsupported ACP client method: ${method}`)
    }
    const reqParams = params as unknown as AcpPermissionRequestParams
    const toolCall = (reqParams.toolCall ?? {}) as Record<string, unknown>
    const options = Array.isArray(reqParams.options) ? reqParams.options : []
    const toolName = String(toolCall.name ?? toolCall.title ?? 'tool')
    const rawArgs =
      (toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
        ? (toolCall.args as Record<string, unknown>)
        : toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
          ? (toolCall.rawInput as Record<string, unknown>)
          : {})

    // full 模式直接自动放行；read-only 模式直接拒绝；已勾选本会话允许的同类工具直接放行
    if (mode === 'full') {
      return { outcome: mapDecisionToAcpOutcome('allowed-once', options) }
    }
    if (mode === 'read-only') {
      return { outcome: mapDecisionToAcpOutcome('denied', options) }
    }
    if (sessionAllowedTools.has(toolName)) {
      return { outcome: mapDecisionToAcpOutcome('allowed-session', options) }
    }

    const reqId = `agy-perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const title = typeof toolCall.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : ''
    const summary = summarizeCall(toolName, rawArgs)
    const reason = title || summary || `Antigravity 请求执行 ${toolName}`
    const detail =
      typeof rawArgs.CommandLine === 'string'
        ? rawArgs.CommandLine
        : typeof rawArgs.Path === 'string'
          ? rawArgs.Path
          : Object.keys(rawArgs).length > 0
            ? JSON.stringify(rawArgs, null, 2).slice(0, 1200)
            : ''

    await session.append({ kind: 'approval/asked', reqId, tool: toolName, reason })

    let decision: Decision = 'unavailable'
    if (approver) {
      // 等待用户操作审批卡片期间暂停空闲超时，避免用户思考稍久被误杀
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
    return { outcome: mapDecisionToAcpOutcome(decision, options) }
  })

  client.setIdleTimeoutHandler(() => {
    idleTimedOut = true
    if (conversationId) client.notify('session/cancel', { sessionId: conversationId })
    void client.close()
  })

  const onAbort = () => {
    aborted = true
    if (conversationId) client.notify('session/cancel', { sessionId: conversationId })
    void client.close()
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })

  let insertTimer: ReturnType<typeof setInterval> | null = null
  try {
    await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'PackLeader', version: APP_VERSION },
      },
      15_000,
    )

    // 自动挂载 PackLeader 内置插件 MCP Server（已启用内置技能 + remember + schedule_*）与用户配置的外部 MCP
    const mcpServers =
      opts.mcpServers ??
      (prefixArgs?.length
        ? []
        : buildAcpMcpServers({
            dataDir,
            cwd,
            userMcpServers: (await loadSettings(dataDir).catch(() => ({} as { mcpServers?: undefined }))).mcpServers,
          }))

    if (conversationId) {
      try {
        const res = await client.request<Record<string, unknown>>(
          'session/resume',
          { sessionId: conversationId, cwd, mcpServers },
          15_000,
        )
        const sid = typeof res?.sessionId === 'string' ? res.sessionId.trim() : conversationId
        if (sid) conversationId = sid
      } catch {
        // 远端会话不存在或无法 resume 时自动回退为新建会话，避免直接报错卡死
        const res = await client.request<Record<string, unknown>>(
          'session/new',
          { cwd, mcpServers },
          15_000,
        )
        const sid = typeof res?.sessionId === 'string' ? res.sessionId.trim() : ''
        if (sid) {
          conversationId = sid
          session.meta.agyConversationId = sid
          await Session.setMeta(dataDir, session.id, { agyConversationId: sid })
        }
        renderer?.onNotice?.('原 Antigravity 会话不可续接，已自动新建会话')
      }
    } else {
      const res = await client.request<Record<string, unknown>>(
        'session/new',
        { cwd, mcpServers },
        15_000,
      )
      const sid = typeof res?.sessionId === 'string' ? res.sessionId.trim() : ''
      if (sid) {
        conversationId = sid
        session.meta.agyConversationId = sid
        await Session.setMeta(dataDir, session.id, { agyConversationId: sid })
      }
    }

    const cleanModel = model.trim()
    const retryDelayMs =
      typeof setModelRetryDelayMs === 'number' && Number.isFinite(setModelRetryDelayMs) && setModelRetryDelayMs >= 0
        ? Math.round(setModelRetryDelayMs)
        : 1000

    const sleepAbortable = (ms: number): Promise<void> =>
      new Promise((resolveSleep) => {
        if (ms <= 0 || aborted || idleTimedOut || signal?.aborted) {
          resolveSleep()
          return
        }
        const onStop = () => {
          clearTimeout(t)
          resolveSleep()
        }
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onStop)
          resolveSleep()
        }, ms)
        signal?.addEventListener('abort', onStop, { once: true })
      })

    const applyModelWithRetry = async (): Promise<boolean> => {
      if (!cleanModel) return false
      try {
        await client.request('session/set_model', { sessionId: conversationId, modelId: cleanModel }, 10_000)
        setModelError = ''
        return true
      } catch (firstErr) {
        setModelError = (firstErr as Error).message || String(firstErr)
        // 明确的无效/已下线模型 ID 属于永久性错误，无需白等 1 秒重试
        if (/unknown model|model not found/i.test(setModelError)) return false
        if (aborted || idleTimedOut || signal?.aborted) return false
        await sleepAbortable(retryDelayMs)
        if (aborted || idleTimedOut || signal?.aborted) return false
        try {
          await client.request('session/set_model', { sessionId: conversationId, modelId: cleanModel }, 10_000)
          setModelError = ''
          return true
        } catch (secondErr) {
          setModelError = (secondErr as Error).message || setModelError
          return false
        }
      }
    }

    if (cleanModel) {
      await applyModelWithRetry()
    }
    if (reasoning && reasoning !== 'auto' && !hasEffortSuffix(model)) {
      await client
        .request(
          'session/set_config_option',
          { sessionId: conversationId, configId: 'thought_level', value: reasoning },
          10_000,
        )
        .catch(() => undefined)
    }
    await client
      .request('session/set_mode', { sessionId: conversationId, modeId: agyAcpModeId(mode) }, 10_000)
      .catch(() => undefined)

    // 运行中实时插话（insertQueue → 并发 session/prompt）：
    // ACP 服务器原生支持同会话并发 prompt（前一个 prompt 返回 end_turn，新 prompt 接管并继续输出）。
    const inFlightPrompts = new Set<Promise<void>>()
    let promptErr: Error | null = null

    const dispatchPrompt = (text: string, promptFiles?: Attachment[]) => {
      const p = client
        .request<Record<string, unknown>>(
          'session/prompt',
          {
            sessionId: conversationId,
            prompt: buildAgyPromptBlocks(text, promptFiles),
          },
          reqTimeoutMs,
        )
        .then((res) => {
          if (res && typeof res === 'object') {
            updateUsageFromObj(res.usage as Record<string, unknown> | undefined)
            const stopReason = String(res.stopReason ?? '')
            if (stopReason === 'cancelled') aborted = true
          }
        })
        .catch((err: unknown) => {
          if (!aborted && !idleTimedOut && !promptErr) {
            promptErr = err instanceof Error ? err : new Error(String(err))
          }
        })
        .finally(() => {
          inFlightPrompts.delete(p)
        })
      inFlightPrompts.add(p)
    }

    const drainInserts = async () => {
      if (!insertQueue || insertQueue.length === 0 || aborted || idleTimedOut) return
      const items = insertQueue.splice(0)
      for (const item of items) {
        await session.append({
          kind: 'user/message',
          text: item.text,
          ...(item.files?.length ? { files: item.files } : {}),
          interjection: true,
        })
        renderer?.onUserInsert?.(item.displayText ?? item.text, item.files)
        dispatchPrompt(item.text, item.files)
      }
    }

    const waitAllPrompts = async () => {
      while (inFlightPrompts.size > 0) {
        await Promise.all([...inFlightPrompts])
        await drainInserts()
      }
      await client.flushEvents()
    }

    dispatchPrompt(userText, files)
    if (insertQueue) {
      insertTimer = setInterval(() => {
        void drainInserts()
      }, 150)
    }

    // 等待所有已派发的 prompt（含中途插话派发的 prompt）全部结束
    await waitAllPrompts()

    // 若首轮因瞬时模型列表未就绪吐出 `⚠ failed to construct executor: plan model not specified`，
    // 自动延迟重绑一次模型并重发本轮 prompt；若仍失败则归类为明确错误而非绿点「已完成」
    let fatalReplyErr =
      !emittedAnyText && totalCalls === 0
        ? classifyAgyFatalReply(suspectFatalBuf, { model: cleanModel, setModelError })
        : null
    if (fatalReplyErr && cleanModel && !promptErr && !aborted && !idleTimedOut && !signal?.aborted) {
      await sleepAbortable(retryDelayMs)
      if (!aborted && !idleTimedOut && !signal?.aborted) {
        const recovered = await applyModelWithRetry()
        if (recovered) {
          suspectFatalBuf = ''
          lastMessageId = ''
          dispatchPrompt(userText, files)
          await waitAllPrompts()
          fatalReplyErr =
            !emittedAnyText && totalCalls === 0
              ? classifyAgyFatalReply(suspectFatalBuf, { model: cleanModel, setModelError })
              : null
        }
      }
    }

    if (fatalReplyErr && !aborted && !idleTimedOut) {
      suspectFatalBuf = ''
      resultError = fatalReplyErr
    } else if (suspectFatalBuf) {
      finalText += suspectFatalBuf
      renderer?.onText?.(suspectFatalBuf)
      suspectFatalBuf = ''
    }

    if (promptErr && !aborted && !idleTimedOut && !resultError) {
      resultError = (promptErr as Error).message
    }
  } catch (e) {
    if (!aborted && !idleTimedOut) {
      resultError = (e as Error).message || 'Antigravity ACP 执行失败'
    }
  } finally {
    if (insertTimer) clearInterval(insertTimer)
    signal?.removeEventListener('abort', onAbort)
    await client.close()
  }

  if (idleTimedOut && !aborted) {
    resultError = `Antigravity ACP 响应空闲超时（超过 ${Math.round(idleMs / 1000)} 秒无输出）`
  }

  if (activeTools.size > 0) {
    const toolReason = aborted
      ? '(已取消)'
      : idleTimedOut
        ? '(响应空闲超时，工具未完成)'
        : resultError || '(进程异常退出，工具未完成)'
    await flushActiveTools(toolReason)
  }

  const ms = Math.max(1, Date.now() - startedAt)
  const finishStatus: 'cancelled' | 'error' | 'stop' = aborted
    ? 'cancelled'
    : resultError
      ? 'error'
      : 'stop'

  await session.append({
    kind: 'assistant/message',
    text: finalText,
    reasoning: reasoningText,
    toolCalls: [],
    ms,
    finish: finishStatus,
  })

  let finalContextTokens = 0
  if (usage.prompt > 0 || usage.completion > 0) {
    finalContextTokens =
      latestContextTokens > 0
        ? latestContextTokens
        : totalCalls > 0
          ? Math.round(usage.prompt / Math.max(1, totalCalls + 1))
          : usage.prompt
    await session.append({
      kind: 'llm/usage',
      turn,
      step: currentStep,
      prompt: usage.prompt,
      completion: usage.completion,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      ...(finalContextTokens > 0 ? { contextTokens: finalContextTokens } : {}),
      ms,
      model: model || 'agy',
    })
    renderer?.onUsage?.({
      ...usage,
      ...(finalContextTokens > 0 ? { contextTokens: finalContextTokens } : {}),
      model: model || 'agy',
      ms,
    })
    audit.recordLlmCall({
      sessionId: session.id,
      turn,
      step: currentStep,
      model: model || 'agy',
      msgs: 1,
      toolsN: totalCalls,
      prompt: usage.prompt,
      completion: usage.completion,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      ms,
      finish: finishStatus,
      at: Date.now(),
    })
  }

  renderer?.onAssistantEnd?.(finalText)
  await session.append({ kind: 'step/end', turn, step: currentStep, toolCalls: totalCalls })

  if (aborted) {
    await session.append({ kind: 'turn/end', turn, reason: 'cancelled' })
    return { text: finalText, steps: currentStep, toolCalls: totalCalls, reason: 'cancelled' }
  }

  if (resultError) {
    const errMsg = resultError || client.recentStderr.slice(-4).join('\n') || 'Antigravity ACP 执行失败'
    await session.append({ kind: 'turn/end', turn, reason: 'error', error: errMsg })
    throw new Error(errMsg)
  }

  await session.append({ kind: 'turn/end', turn, reason: 'done' })

  // 长会话省额度与防慢响应自动压缩：ACP 连接已关闭（会话进入 idle），
  // 当单步上下文达到阈值（默认 120k）或单轮累计 prompt 超过 3 倍阈值（防超长窗口滚雪球）时触发官方 compact
  const compactThreshold = opts.autoCompactThreshold ?? AGY_AUTO_COMPACT_THRESHOLD
  const shouldCompact =
    compactThreshold > 0 &&
    Boolean(conversationId) &&
    (finalContextTokens >= compactThreshold ||
      (usage.prompt >= compactThreshold * 3 && finalContextTokens >= Math.floor(compactThreshold * 0.65)))
  if (shouldCompact && conversationId) {
    try {
      const compactArgs = [...(prefixArgs ?? []), 'conversations', 'compact', '--yes', conversationId]
      await execFileAsync(command, compactArgs, {
        cwd,
        timeout: 60_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      })
      renderer?.onNotice?.(
        `Antigravity 上下文已达 ~${Math.round(finalContextTokens / 1000)}k，已自动压缩历史会话以降低后续延迟与额度消耗`,
      )
    } catch {
      if (finalContextTokens >= 250_000) {
        renderer?.onNotice?.(
          `当前 Antigravity 会话上下文已达 ~${Math.round(finalContextTokens / 1000)}k（自动压缩未完成），建议新建对话或手动压缩以加快响应`,
        )
      }
    }
  }

  return { text: finalText, steps: currentStep, toolCalls: totalCalls, reason: 'done' }
}
