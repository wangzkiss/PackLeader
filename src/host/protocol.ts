/**
 * Host 通信基础件：
 *   - createHostEmitter：单调 seq + 40ms 流式增量合批（多会话并发与思考→正文顺序不串台）
 *   - parseHostArgs：命令行与环境变量参数解析
 *   - HostAsker / HostApprover：按会话隔离的挂起交互通道
 *   - summarizeCall：工具调用的一行 UI 摘要
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ApprovalRequest, Approver } from '../core/approval.ts'
import type { AskRequest } from '../core/tools.ts'
import type { Decision, Mode } from '../core/types.ts'

export type SendEvent = (e: Record<string, unknown>) => void

export function createHostEmitter(): { send: SendEvent; flushDeltas: () => void } {
  let uiSeq = 0
  const writeEvent = (e: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ ...e, seq: ++uiSeq, at: Date.now() })}\n`)
  }

  let deltaTimer: ReturnType<typeof setTimeout> | undefined
  let deltaSession: string | undefined
  const deltaBuf: { text: string; reasoning: string } = { text: '', reasoning: '' }

  const flushDeltas = (): void => {
    if (deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = undefined
    }
    const sess = deltaSession
    deltaSession = undefined
    for (const type of ['reasoning', 'text'] as const) {
      const delta = deltaBuf[type]
      if (!delta) continue
      deltaBuf[type] = ''
      writeEvent(sess ? { type, delta, session: sess } : { type, delta })
    }
  }

  const send: SendEvent = (e) => {
    const type = String(e.type)
    if (type === 'text' || type === 'reasoning') {
      const other = type === 'text' ? 'reasoning' : 'text'
      const sess = typeof e.session === 'string' && e.session ? e.session : undefined
      if ((deltaBuf.text || deltaBuf.reasoning) && deltaSession !== sess) flushDeltas()
      if (deltaBuf[other]) flushDeltas()
      deltaSession = sess
      deltaBuf[type] += String(e.delta ?? '')
      if (!deltaTimer) {
        deltaTimer = setTimeout(flushDeltas, 40)
        deltaTimer.unref?.()
      }
      return
    }
    flushDeltas()
    writeEvent(e)
  }

  return { send, flushDeltas }
}

export interface HostOpts {
  dataDir: string
  dataDirSet: boolean
  root: string
  mode: Mode
  modeSet: boolean
  apiKey: string
  apiKeyEnv: string
  baseURL: string
  model: string
  maxSteps: number
  session?: string
  cont: boolean
  verify: string
  noVerify: boolean
  vision: boolean
  visionSet: boolean
  llmTimeouts: { firstByteMs?: number; idleMs?: number; timeoutMs?: number }
  logsDir?: string
}

export function parseHostArgs(argv: string[]): HostOpts {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq !== -1) {
      flags[a.slice(2, eq)] = a.slice(eq + 1)
      continue
    }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      flags[key] = next
      i++
    } else flags[key] = true
  }
  const s = (k: string): string | undefined => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined)
  const mode = (s('mode') ?? process.env.PL_MODE ?? 'guarded') as Mode
  if (!['read-only', 'plan', 'guarded', 'full'].includes(mode)) throw new Error('--mode 只能是 read-only / plan / guarded / full')
  return {
    dataDir: resolve(s('data-dir') ?? process.env.PACKLEADER_HOME ?? join(homedir(), '.packleader')),
    dataDirSet: s('data-dir') !== undefined || Boolean(process.env.PACKLEADER_HOME?.trim()),
    root: resolve(s('cwd') ?? process.cwd()),
    mode,
    modeSet: s('mode') !== undefined || process.env.PL_MODE !== undefined,
    apiKey: s('api-key') ?? process.env.PL_API_KEY ?? '',
    apiKeyEnv: process.env.DEEPSEEK_API_KEY ?? process.env.OPENAI_API_KEY ?? '',
    baseURL: s('base-url') ?? process.env.PL_BASE_URL ?? process.env.DEEPSEEK_BASE_URL ?? '',
    model: s('model') ?? process.env.PL_MODEL ?? '',
    maxSteps: Number(s('max-steps') ?? 100) || 100,
    session: s('resume'),
    cont: flags.continue === true,
    verify: s('verify') ?? '',
    noVerify: flags['no-verify'] === true,
    vision: flags.vision === true || process.env.PL_VISION === '1',
    visionSet: flags.vision === true || flags['no-vision'] === true || process.env.PL_VISION !== undefined,
    llmTimeouts: {},
    logsDir: s('logs-dir'),
  }
}

/** 提问通道：把问题发给界面，等用户点一个选项（跳过则返回 null）；按会话隔离挂起态 */
export class HostAsker {
  private pending = new Map<string, { sessionId: string; payload: Record<string, unknown>; resolve: (v: string | null) => void }>()
  private readonly send: SendEvent

  constructor(send: SendEvent) {
    this.send = send
  }

  lastFor(sessionId: string): Record<string, unknown> | undefined {
    let hit: Record<string, unknown> | undefined
    for (const item of this.pending.values()) {
      if (item.sessionId === sessionId) hit = item.payload
    }
    return hit
  }

  ask(req: AskRequest, sessionId: string): Promise<string | null> {
    const reqId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const payload = { type: 'question', session: sessionId, reqId, question: req.question, options: req.options }
    this.send(payload)
    return new Promise<string | null>((resolve) => this.pending.set(reqId, { sessionId, payload, resolve }))
  }

  answer(reqId: string, value: string | null): void {
    const item = this.pending.get(reqId)
    if (!item) return
    this.pending.delete(reqId)
    item.resolve(value)
  }

  rejectSession(sessionId: string): void {
    for (const [k, item] of [...this.pending]) {
      if (item.sessionId !== sessionId) continue
      this.pending.delete(k)
      item.resolve(null)
    }
  }

  rejectAll(): void {
    for (const [k, item] of [...this.pending]) {
      this.pending.delete(k)
      item.resolve(null)
    }
  }
}

export class HostApprover {
  private pending = new Map<string, { sessionId: string; payload: Record<string, unknown>; resolve: (d: Decision) => void }>()
  private readonly send: SendEvent

  constructor(send: SendEvent) {
    this.send = send
  }

  lastFor(sessionId: string): Record<string, unknown> | undefined {
    let hit: Record<string, unknown> | undefined
    for (const item of this.pending.values()) {
      if (item.sessionId === sessionId) hit = item.payload
    }
    return hit
  }

  ask(req: ApprovalRequest, sessionId: string): Promise<Decision> {
    const payload = {
      type: 'approval',
      session: sessionId,
      reqId: req.reqId,
      tool: req.tool,
      reason: req.reason,
      detail: req.detail ?? '',
      diff: req.diff ?? null,
    }
    this.send(payload)
    return new Promise<Decision>((resolve) => this.pending.set(req.reqId, { sessionId, payload, resolve }))
  }

  forSession(sessionId: string): Approver {
    return { ask: (req) => this.ask(req, sessionId) }
  }

  decide(reqId: string, decision: Decision): void {
    const item = this.pending.get(reqId)
    if (!item) return
    this.pending.delete(reqId)
    item.resolve(decision)
  }

  rejectSession(sessionId: string): void {
    for (const [id, item] of [...this.pending]) {
      if (item.sessionId !== sessionId) continue
      this.pending.delete(id)
      item.resolve('denied')
    }
  }

  rejectAll(): void {
    for (const [id, item] of [...this.pending]) {
      this.pending.delete(id)
      item.resolve('denied')
    }
  }
}

export function summarizeCall(name: string, args: Record<string, unknown>): string {
  const pick = (k: string): string | undefined => (typeof args[k] === 'string' ? (args[k] as string) : undefined)
  const one = (s: string): string => (s.length > 100 ? `${s.slice(0, 100)}…` : s)
  switch (name) {
    case 'read':
    case 'write':
    case 'edit':
      return one(pick('path') ?? '')
    case 'read_file':
    case 'view_file':
    case 'write_to_file':
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const p = pick('Path') ?? pick('TargetFile') ?? pick('AbsolutePath') ?? pick('path') ?? ''
      const s = typeof args.StartLine === 'number' ? args.StartLine : undefined
      const e = typeof args.EndLine === 'number' ? args.EndLine : undefined
      const range = s !== undefined ? (e !== undefined ? ` (L${s}-${e})` : ` (L${s}+)`) : ''
      return one(`${p}${range}`)
    }
    case 'run_command':
      return one(pick('toolSummary') ?? pick('CommandLine') ?? pick('command') ?? '')
    case 'grep_search':
      return one([pick('Query') ?? pick('Pattern') ?? pick('pattern'), pick('SearchPath') ? `in ${pick('SearchPath')}` : ''].filter(Boolean).join(' '))
    case 'find_by_name':
    case 'list_dir':
      return one(pick('Pattern') ?? pick('SearchDirectory') ?? pick('DirectoryPath') ?? pick('Path') ?? '')
    case 'search_web':
      return one(pick('query') ?? pick('Query') ?? '')
    case 'glob':
      return one(pick('pattern') ?? '')
    case 'grep':
      return one([pick('pattern'), pick('path') ? `in ${pick('path')}` : ''].filter(Boolean).join(' '))
    case 'shell':
      return one(pick('command') ?? '')
    case 'todo_write':
      return 'todo'
    default:
      return one(JSON.stringify(args))
  }
}
