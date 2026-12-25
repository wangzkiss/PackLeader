/**
 * 通用 MCP（Model Context Protocol）客户端与服务管理器。
 *
 * 零外部依赖，直接基于 Node.js 原生 child_process / fetch 实现：
 *   1. Stdio 传输：兼容标准 newline-delimited JSON 与 Content-Length 帧格式
 *   2. Streamable HTTP 传输：兼容 JSON 与 SSE（text/event-stream）响应
 *   3. 配置兼容 Claude Desktop / Cursor / Claude Code 标准的 `mcpServers` JSON 结构
 *   4. 将每个已连接 MCP 服务暴露的工具映射为 PackLeader 的标准 Tool，自动进入 Agent 工具流水线
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerSecret } from './redact.ts'
import { APP_VERSION } from './version.ts'
import type { Tool, ToolContext, ToolOutcome } from './tools.ts'
import type { ImageRef } from './types.ts'

export interface McpServerConfig {
  /** Stdio 模式：可执行文件路径或命令名（如 C:\...\kite-mcp.exe / npx） */
  command?: string
  /** Stdio 模式：命令行参数 */
  args?: string[]
  /** Stdio 模式：附加环境变量 */
  env?: Record<string, string>
  /** Stdio 模式：工作目录（留空则继承宿主 cwd） */
  cwd?: string
  /** HTTP 模式：远程 MCP 端点 URL（Streamable HTTP / JSON-RPC） */
  url?: string
  /** HTTP 模式：附加请求头 */
  headers?: Record<string, string>
  /** 是否启用（缺省 true，方便直接粘贴标准 mcpServers JSON） */
  enabled?: boolean
  /** 单次工具调用超时（秒，缺省 120） */
  timeoutSecs?: number
}

export type McpServersMap = Record<string, McpServerConfig>

export interface McpToolInfo {
  /** MCP 服务端原始工具名 */
  name: string
  /** 注册进 PackLeader ToolRegistry 的名字（mcp__<server>__<tool>） */
  qualifiedName: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly?: boolean
  destructive?: boolean
}

export interface McpResourceInfo {
  server: string
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpPromptInfo {
  server: string
  name: string
  description?: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
}

export interface McpServerStatus {
  name: string
  enabled: boolean
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  status: 'disabled' | 'connecting' | 'connected' | 'error'
  tools: Array<{ name: string; qualifiedName: string; description: string }>
  error?: string
  updatedAt: number
}

const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'PackLeader', version: APP_VERSION }
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const DEFAULT_CALL_TIMEOUT_MS = 120_000
const SENSITIVE_KEY_RE = /(?:key|token|secret|pass|pwd|auth|cookie|cred)/i

// ---------- 配置清洗与脱敏 ----------

function cleanStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k ?? '').trim()
    if (!key) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v)
    }
  }
  return Object.keys(out).length ? out : undefined
}

export function cleanMcpServer(raw: unknown): McpServerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const command = typeof obj.command === 'string' ? obj.command.trim() : ''
  const url = typeof obj.url === 'string' ? obj.url.trim() : ''
  if (!command && !url) return undefined

  const cfg: McpServerConfig = {}
  if (command) {
    cfg.command = command
    if (Array.isArray(obj.args)) {
      const args = obj.args
        .filter((x) => typeof x === 'string' || typeof x === 'number')
        .map((x) => String(x))
      if (args.length) cfg.args = args
    }
    const env = cleanStringRecord(obj.env)
    if (env) cfg.env = env
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) cfg.cwd = obj.cwd.trim()
  } else {
    cfg.url = url
    const headers = cleanStringRecord(obj.headers)
    if (headers) cfg.headers = headers
  }

  if (typeof obj.enabled === 'boolean') cfg.enabled = obj.enabled
  if (typeof obj.timeoutSecs === 'number' && Number.isFinite(obj.timeoutSecs)) {
    cfg.timeoutSecs = Math.min(3600, Math.max(5, Math.round(obj.timeoutSecs)))
  }
  return cfg
}

/**
 * 清洗 mcpServers 配置。
 * 同时兼容两种输入形态：
 *   1) `{ "kite": { "command": "..." } }`
 *   2) `{ "mcpServers": { "kite": { "command": "..." } } }`（直接粘贴 Claude/Cursor 配置）
 */
export function cleanMcpServers(raw: unknown): McpServersMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const source =
    obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : obj
  const out: McpServersMap = {}
  for (const [k, v] of Object.entries(source)) {
    const name = String(k ?? '').trim()
    if (!name) continue
    const cleaned = cleanMcpServer(v)
    if (cleaned) out[name] = cleaned
  }
  return Object.keys(out).length ? out : undefined
}

/** 把可能含凭据的环境变量和请求头登记进日志脱敏器 */
export function registerMcpSecrets(servers: McpServersMap | undefined): void {
  if (!servers) return
  for (const cfg of Object.values(servers)) {
    if (cfg.env) {
      for (const [k, v] of Object.entries(cfg.env)) {
        if (SENSITIVE_KEY_RE.test(k) && v.trim()) registerSecret(v)
      }
    }
    if (cfg.headers) {
      for (const [k, v] of Object.entries(cfg.headers)) {
        if (SENSITIVE_KEY_RE.test(k) && v.trim()) registerSecret(v)
      }
    }
  }
}

// ---------- 工具名与 Schema 规范化 ----------

const sanitizeIdent = (s: string): string => s.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'tool'

/**
 * 生成注册进 ToolRegistry 的工具名：mcp__<server>__<tool>。
 * OpenAI / DeepSeek 等兼容接口普遍限制 function.name <= 64 字符，超长时保留前缀 + 6 位哈希。
 */
export function mcpToolName(serverName: string, toolName: string): string {
  const s = sanitizeIdent(serverName)
  const t = sanitizeIdent(toolName)
  const full = `mcp__${s}__${t}`
  if (full.length <= 64) return full
  const hash = createHash('sha256').update(`${serverName}:${toolName}`).digest('hex').slice(0, 6)
  return `${full.slice(0, 57)}_${hash}`
}

/** 规范化 MCP inputSchema，确保顶层始终是合法 JSON Schema object */
export function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} }
  }
  const obj = { ...(raw as Record<string, unknown>) }
  if (obj.type !== 'object') obj.type = 'object'
  if (!obj.properties || typeof obj.properties !== 'object' || Array.isArray(obj.properties)) {
    obj.properties = {}
  }
  return obj
}

// ---------- 底层客户端抽象 ----------

interface McpClient {
  connect(): Promise<McpToolInfo[]>
  listTools(): Promise<McpToolInfo[]>
  listResources(): Promise<McpResourceInfo[]>
  readResource(uri: string, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>
  listPrompts(): Promise<McpPromptInfo[]>
  getPrompt(name: string, args?: Record<string, string>, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>
  close(): Promise<void>
  isAlive(): boolean
  lastStderr(): string
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  onAbort?: () => void
  signal?: AbortSignal
}

/** 判断 Windows 下是否需要经 shell 解析命令（裸命令或 .cmd/.bat 需要，绝对路径 .exe 不需要） */
function needsShellOnWindows(command: string): boolean {
  if (process.platform !== 'win32') return false
  const lower = command.toLowerCase()
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return true
  if (lower.endsWith('.exe') || lower.endsWith('.com')) return false
  // 不含路径分隔符的裸命令（如 npx / uvx / python / node），经 shell 以支持 .cmd shim
  return !command.includes('\\') && !command.includes('/')
}

/**
 * Stdio MCP 客户端：维护一个长连接子进程，支持并发 JSON-RPC 请求。
 * 同时兼容 newline-delimited JSON 与 Content-Length 两种帧格式。
 */
export class StdioMcpClient implements McpClient {
  private serverName: string
  private cfg: McpServerConfig
  private child: ChildProcessWithoutNullStreams | null = null
  private buf: Buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private stderrTail = ''
  private closed = false
  private onUnexpectedExit?: (reason: string) => void
  private onToolsChanged?: () => void

  constructor(
    serverName: string,
    cfg: McpServerConfig,
    onUnexpectedExit?: (reason: string) => void,
    onToolsChanged?: () => void,
  ) {
    this.serverName = serverName
    this.cfg = cfg
    this.onUnexpectedExit = onUnexpectedExit
    this.onToolsChanged = onToolsChanged
  }

  isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  lastStderr(): string {
    return this.stderrTail.trim()
  }

  async connect(): Promise<McpToolInfo[]> {
    const command = this.cfg.command?.trim()
    if (!command) throw new Error('缺少 command')
    const args = this.cfg.args ?? []
    const useShell = needsShellOnWindows(command)

    const child = spawn(command, args, {
      cwd: this.cfg.cwd || undefined,
      env: { ...process.env, ...(this.cfg.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    })
    this.child = child
    this.closed = false
    this.buf = Buffer.alloc(0)
    this.stderrTail = ''

    let spawnErr: Error | null = null
    child.on('error', (err) => {
      spawnErr = err
      this.rejectAll(new Error(`无法启动 MCP 服务 "${this.serverName}" (${command}): ${err.message}`))
    })

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail += chunk.toString('utf8')
      if (this.stderrTail.length > 4096) this.stderrTail = this.stderrTail.slice(-4096)
    })

    child.stdout.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk])
      this.drainBuffer()
    })

    child.on('exit', (code, sig) => {
      const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ')
      const reason = `MCP 服务 "${this.serverName}" 已退出（code=${code ?? 'null'}${sig ? `, sig=${sig}` : ''}）${detail ? `: ${detail}` : ''}`
      this.child = null
      this.rejectAll(new Error(reason))
      if (!this.closed) this.onUnexpectedExit?.(reason)
    })

    try {
      await this.request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        undefined,
        DEFAULT_CONNECT_TIMEOUT_MS,
      )
      this.notify('notifications/initialized', {})

      const tools: McpToolInfo[] = []
      let cursor: string | undefined
      for (let page = 0; page < 20; page++) {
        const res = (await this.request(
          'tools/list',
          cursor ? { cursor } : {},
          undefined,
          DEFAULT_CONNECT_TIMEOUT_MS,
        )) as { tools?: Array<Record<string, unknown>>; nextCursor?: string } | undefined
        const list = Array.isArray(res?.tools) ? res!.tools : []
        for (const t of list) {
          const name = typeof t.name === 'string' ? t.name.trim() : ''
          if (!name) continue
          const ann = (t.annotations && typeof t.annotations === 'object' ? t.annotations : {}) as Record<string, unknown>
          tools.push({
            name,
            qualifiedName: mcpToolName(this.serverName, name),
            description: typeof t.description === 'string' ? t.description.trim() : '',
            inputSchema: normalizeInputSchema(t.inputSchema),
            readOnly: ann.readOnlyHint === true,
            destructive: ann.destructiveHint === true,
          })
        }
        if (typeof res?.nextCursor === 'string' && res.nextCursor) {
          cursor = res.nextCursor
        } else {
          break
        }
      }
      return tools
    } catch (err) {
      await this.close().catch(() => {})
      throw spawnErr ?? (err as Error)
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (!this.isAlive()) return []
    const listRes = (await this.request('tools/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { tools?: unknown[] }
    return parseToolList(this.serverName, listRes?.tools)
  }

  async listResources(): Promise<McpResourceInfo[]> {
    if (!this.isAlive()) return []
    try {
      const res = (await this.request('resources/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { resources?: unknown[] }
      return parseResourceList(this.serverName, res?.resources)
    } catch {
      return []
    }
  }

  async readResource(uri: string, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<unknown> {
    if (!this.isAlive()) throw new Error(`MCP 服务 "${this.serverName}" 未连接`)
    return this.request('resources/read', { uri }, signal, timeoutMs)
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    if (!this.isAlive()) return []
    try {
      const res = (await this.request('prompts/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { prompts?: unknown[] }
      return parsePromptList(this.serverName, res?.prompts)
    } catch {
      return []
    }
  }

  async getPrompt(name: string, args?: Record<string, string>, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<unknown> {
    if (!this.isAlive()) throw new Error(`MCP 服务 "${this.serverName}" 未连接`)
    return this.request('prompts/get', { name, arguments: args ?? {} }, signal, timeoutMs)
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.isAlive()) {
      throw new Error(`MCP 服务 "${this.serverName}" 未连接`)
    }
    return this.request('tools/call', { name, arguments: args ?? {} }, signal, timeoutMs)
  }

  async close(): Promise<void> {
    this.closed = true
    const child = this.child
    this.child = null
    this.rejectAll(new Error(`MCP 服务 "${this.serverName}" 已关闭`))
    if (!child) return
    try {
      child.stdin.end()
    } catch {
      /* ignore */
    }
    if (child.exitCode !== null) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        done()
      }, 1500)
      killTimer.unref?.()
      child.once('exit', done)
    })
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error(`MCP 服务 "${this.serverName}" 进程不可写`))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('已取消'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const cleanup = (entry: PendingRpc): void => {
        clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort)
        }
      }
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        cleanup(entry)
        reject(new Error(`MCP "${this.serverName}" 调用 ${method} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      timer.unref?.()

      const entry: PendingRpc = {
        resolve: (v) => {
          cleanup(entry)
          resolve(v)
        },
        reject: (e) => {
          cleanup(entry)
          reject(e)
        },
        timer,
        signal,
      }
      if (signal) {
        entry.onAbort = () => {
          if (!this.pending.delete(id)) return
          cleanup(entry)
          reject(new Error('已取消'))
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }

      this.pending.set(id, entry)
      try {
        this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (err) {
        this.pending.delete(id)
        cleanup(entry)
        reject(err as Error)
      }
    })
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id)
      entry.reject(err)
    }
  }

  /** 双兼容帧解析：Content-Length 头 + 按行 NDJSON */
  private drainBuffer(): void {
    while (this.buf.length > 0) {
      // 跳过前导空白换行
      let start = 0
      while (start < this.buf.length && (this.buf[start] === 0x0d || this.buf[start] === 0x0a)) start++
      if (start > 0) this.buf = this.buf.subarray(start)
      if (this.buf.length === 0) break

      // 情况 A：Content-Length 帧（LSP 风格）
      const headProbe = this.buf.subarray(0, Math.min(32, this.buf.length)).toString('ascii')
      if (/^content-length\s*:/i.test(headProbe)) {
        let sepIdx = this.buf.indexOf('\r\n\r\n')
        let sepLen = 4
        if (sepIdx === -1) {
          sepIdx = this.buf.indexOf('\n\n')
          sepLen = 2
        }
        if (sepIdx === -1) return // 头未收完
        const headerStr = this.buf.subarray(0, sepIdx).toString('ascii')
        const m = /content-length\s*:\s*(\d+)/i.exec(headerStr)
        if (!m) {
          this.buf = this.buf.subarray(sepIdx + sepLen)
          continue
        }
        const bodyLen = Number(m[1])
        const total = sepIdx + sepLen + bodyLen
        if (this.buf.length < total) return // 正文未收完
        const body = this.buf.subarray(sepIdx + sepLen, total).toString('utf8')
        this.buf = this.buf.subarray(total)
        this.handleMessageText(body)
        continue
      }

      // 情况 B：按行 NDJSON
      const nl = this.buf.indexOf(0x0a)
      if (nl === -1) return // 行未收完
      const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim()
      this.buf = this.buf.subarray(nl + 1)
      if (line) this.handleMessageText(line)
    }
  }

  private handleMessageText(text: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      // 部分 MCP 服务会在 stdout 打一行非 JSON 的启动日志，忽略即可
      return
    }
    if (!msg || typeof msg !== 'object') return

    // 响应消息
    if (typeof msg.id === 'number' && !('method' in msg)) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number }
        entry.reject(new Error(errObj.message || `JSON-RPC error ${errObj.code ?? ''}`))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // 服务端发来的 ping 请求：回空对象保持连接活跃
    if (msg.method === 'ping' && msg.id !== undefined && this.child?.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
      return
    }
    // 服务端主动推送工具清单变更通知：触发热刷新
    if (msg.method === 'notifications/tools/list_changed') {
      this.onToolsChanged?.()
    }
  }
}

/**
 * Streamable HTTP MCP 客户端：支持标准 HTTP JSON-RPC 与 SSE 响应。
 */
export class HttpMcpClient implements McpClient {
  private serverName: string
  private cfg: McpServerConfig
  private sessionId?: string
  private nextId = 1
  private connected = false

  constructor(serverName: string, cfg: McpServerConfig) {
    this.serverName = serverName
    this.cfg = cfg
  }

  isAlive(): boolean {
    return this.connected
  }

  lastStderr(): string {
    return ''
  }

  async connect(): Promise<McpToolInfo[]> {
    if (!this.cfg.url) throw new Error('缺少 url')
    await this.rpc(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      undefined,
      DEFAULT_CONNECT_TIMEOUT_MS,
    )
    await this.notify('notifications/initialized', {}).catch(() => {})
    const tools: McpToolInfo[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = (await this.rpc(
        'tools/list',
        cursor ? { cursor } : {},
        undefined,
        DEFAULT_CONNECT_TIMEOUT_MS,
      )) as { tools?: Array<Record<string, unknown>>; nextCursor?: string } | undefined
      const list = Array.isArray(res?.tools) ? res!.tools : []
      for (const t of list) {
        const name = typeof t.name === 'string' ? t.name.trim() : ''
        if (!name) continue
        const ann = (t.annotations && typeof t.annotations === 'object' ? t.annotations : {}) as Record<string, unknown>
        tools.push({
          name,
          qualifiedName: mcpToolName(this.serverName, name),
          description: typeof t.description === 'string' ? t.description.trim() : '',
          inputSchema: normalizeInputSchema(t.inputSchema),
          readOnly: ann.readOnlyHint === true,
          destructive: ann.destructiveHint === true,
        })
      }
      if (typeof res?.nextCursor === 'string' && res.nextCursor) cursor = res.nextCursor
      else break
    }
    this.connected = true
    return tools
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (!this.isAlive()) return []
    const listRes = (await this.rpc('tools/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { tools?: unknown[] }
    return parseToolList(this.serverName, listRes?.tools)
  }

  async listResources(): Promise<McpResourceInfo[]> {
    if (!this.isAlive()) return []
    try {
      const res = (await this.rpc('resources/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { resources?: unknown[] }
      return parseResourceList(this.serverName, res?.resources)
    } catch {
      return []
    }
  }

  async readResource(uri: string, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<unknown> {
    if (!this.isAlive()) throw new Error(`MCP 服务 "${this.serverName}" 未连接`)
    return this.rpc('resources/read', { uri }, signal, timeoutMs)
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    if (!this.isAlive()) return []
    try {
      const res = (await this.rpc('prompts/list', {}, undefined, DEFAULT_CONNECT_TIMEOUT_MS)) as { prompts?: unknown[] }
      return parsePromptList(this.serverName, res?.prompts)
    } catch {
      return []
    }
  }

  async getPrompt(name: string, args?: Record<string, string>, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<unknown> {
    if (!this.isAlive()) throw new Error(`MCP 服务 "${this.serverName}" 未连接`)
    return this.rpc('prompts/get', { name, arguments: args ?? {} }, signal, timeoutMs)
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    return this.rpc('tools/call', { name, arguments: args ?? {} }, signal, timeoutMs)
  }

  async close(): Promise<void> {
    this.connected = false
    this.sessionId = undefined
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.cfg.headers ?? {}),
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
    }
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await fetch(this.cfg.url!, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(10_000),
    })
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextId++
    const timeoutSig = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig
    const res = await fetch(this.cfg.url!, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: combined,
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 300)}` : ''}`)
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('text/event-stream')) {
      const raw = await res.text()
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const msg = JSON.parse(payload) as Record<string, unknown>
          if (msg.id === id) {
            if (msg.error && typeof msg.error === 'object') {
              const e = msg.error as { message?: string }
              throw new Error(e.message || 'MCP HTTP error')
            }
            return msg.result
          }
        } catch (err) {
          if (err instanceof SyntaxError) continue
          throw err
        }
      }
      throw new Error(`MCP "${this.serverName}" SSE 响应中未找到 id=${id} 的结果`)
    }
    const msg = (await res.json()) as Record<string, unknown>
    if (msg.error && typeof msg.error === 'object') {
      const e = msg.error as { message?: string; code?: number }
      throw new Error(e.message || `JSON-RPC error ${e.code ?? ''}`)
    }
    return msg.result
  }
}

// ---------- MCP 返回结果转换为 ToolOutcome ----------

const mimeToExt = (mime: string): string => {
  const m = mime.toLowerCase()
  if (m.includes('png')) return '.png'
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg'
  if (m.includes('webp')) return '.webp'
  if (m.includes('gif')) return '.gif'
  return '.bin'
}

async function formatCallResult(raw: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  if (!raw || typeof raw !== 'object') {
    return { content: raw === undefined ? '' : String(raw) }
  }
  const obj = raw as {
    content?: Array<Record<string, unknown>>
    isError?: boolean
    structuredContent?: unknown
  }
  const parts: string[] = []
  const images: ImageRef[] = []

  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (!item || typeof item !== 'object') continue
      const type = String(item.type ?? '')
      if (type === 'text' && typeof item.text === 'string') {
        parts.push(item.text)
      } else if (type === 'image' && typeof item.data === 'string') {
        const mime = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'image/png'
        const buf = Buffer.from(item.data, 'base64')
        if (ctx.dataDir) {
          const dir = join(ctx.dataDir, 'mcp-images')
          await mkdir(dir, { recursive: true })
          const file = join(dir, `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}${mimeToExt(mime)}`)
          await writeFile(file, buf)
          images.push({ path: file, mime, bytes: buf.length })
          parts.push(`[图片: ${file} (${mime}, ${buf.length} bytes)]`)
        } else {
          parts.push(`[图片: ${mime}, ${buf.length} bytes]`)
        }
      } else if (type === 'resource' && item.resource && typeof item.resource === 'object') {
        const res = item.resource as Record<string, unknown>
        if (typeof res.text === 'string') {
          parts.push(typeof res.uri === 'string' ? `[资源 ${res.uri}]\n${res.text}` : res.text)
        } else if (typeof res.uri === 'string') {
          parts.push(`[资源 ${res.uri}]`)
        }
      } else {
        parts.push(JSON.stringify(item))
      }
    }
  }

  if (!parts.length && obj.structuredContent !== undefined) {
    parts.push(JSON.stringify(obj.structuredContent, null, 2))
  }
  const text = parts.join('\n') || (obj.isError ? 'MCP 工具执行失败' : '(空返回)')
  if (obj.isError) {
    throw new Error(text)
  }
  return {
    content: text,
    ...(images.length ? { images } : {}),
  }
}

function parseToolList(serverName: string, rawList: unknown): McpToolInfo[] {
  const list = Array.isArray(rawList) ? (rawList as Array<Record<string, unknown>>) : []
  const out: McpToolInfo[] = []
  for (const t of list) {
    const name = typeof t.name === 'string' ? t.name.trim() : ''
    if (!name) continue
    const ann = (t.annotations && typeof t.annotations === 'object' ? t.annotations : {}) as Record<string, unknown>
    out.push({
      name,
      qualifiedName: mcpToolName(serverName, name),
      description: typeof t.description === 'string' ? t.description.trim() : '',
      inputSchema: normalizeInputSchema(t.inputSchema),
      readOnly: ann.readOnlyHint === true,
      destructive: ann.destructiveHint === true,
    })
  }
  return out
}

function parseResourceList(serverName: string, rawList: unknown): McpResourceInfo[] {
  const list = Array.isArray(rawList) ? (rawList as Array<Record<string, unknown>>) : []
  const out: McpResourceInfo[] = []
  for (const r of list) {
    const uri = typeof r.uri === 'string' ? r.uri.trim() : ''
    if (!uri) continue
    out.push({
      server: serverName,
      uri,
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : uri,
      ...(typeof r.description === 'string' ? { description: r.description.trim() } : {}),
      ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType.trim() } : {}),
    })
  }
  return out
}

function parsePromptList(serverName: string, rawList: unknown): McpPromptInfo[] {
  const list = Array.isArray(rawList) ? (rawList as Array<Record<string, unknown>>) : []
  const out: McpPromptInfo[] = []
  for (const p of list) {
    const name = typeof p.name === 'string' ? p.name.trim() : ''
    if (!name) continue
    const args = Array.isArray(p.arguments)
      ? (p.arguments as Array<Record<string, unknown>>)
          .filter((a) => typeof a?.name === 'string' && a.name.trim())
          .map((a) => ({
            name: String(a.name).trim(),
            ...(typeof a.description === 'string' ? { description: a.description.trim() } : {}),
            ...(typeof a.required === 'boolean' ? { required: a.required } : {}),
          }))
      : undefined
    out.push({
      server: serverName,
      name,
      ...(typeof p.description === 'string' ? { description: p.description.trim() } : {}),
      ...(args?.length ? { arguments: args } : {}),
    })
  }
  return out
}

const CIRCUIT_FAIL_THRESHOLD = 3
const CIRCUIT_COOLDOWN_MS = 60_000

// ---------- 管理器 ----------

interface ManagedEntry {
  name: string
  cfg: McpServerConfig
  sig: string
  client: McpClient | null
  status: 'disabled' | 'connecting' | 'connected' | 'error'
  tools: McpToolInfo[]
  error?: string
  updatedAt: number
  consecutiveFailures?: number
  circuitOpenUntil?: number
}

export class McpManager {
  private entries = new Map<string, ManagedEntry>()
  private onChange?: () => void

  constructor(opts?: { onChange?: () => void }) {
    this.onChange = opts?.onChange
  }

  /**
   * 将运行时连接与配置对齐：
   * - 删除的 / 禁用的：关闭旧进程
   * - 未变化且存活的：保持连接不动
   * - 新增的 / 改过配置的：重启并重新拉取工具清单
   */
  async sync(configs: McpServersMap | undefined): Promise<McpServerStatus[]> {
    const next = configs ?? {}
    registerMcpSecrets(next)

    // 关闭已被删除的服务
    const toClose: Promise<void>[] = []
    for (const [name, entry] of [...this.entries]) {
      if (!Object.prototype.hasOwnProperty.call(next, name)) {
        this.entries.delete(name)
        if (entry.client) toClose.push(entry.client.close().catch(() => {}))
      }
    }
    if (toClose.length) await Promise.allSettled(toClose)

    const tasks: Promise<void>[] = []
    for (const [name, cfg] of Object.entries(next)) {
      const enabled = cfg.enabled !== false
      const sig = JSON.stringify(cfg)
      const prev = this.entries.get(name)

      if (!enabled) {
        if (prev?.client) await prev.client.close().catch(() => {})
        this.entries.set(name, {
          name,
          cfg,
          sig,
          client: null,
          status: 'disabled',
          tools: [],
          updatedAt: Date.now(),
        })
        continue
      }

      if (prev && prev.sig === sig && prev.status === 'connected' && prev.client?.isAlive()) {
        continue
      }

      if (prev?.client) await prev.client.close().catch(() => {})
      const entry: ManagedEntry = {
        name,
        cfg,
        sig,
        client: null,
        status: 'connecting',
        tools: [],
        updatedAt: Date.now(),
      }
      this.entries.set(name, entry)
      tasks.push(this.connectEntry(entry))
    }

    this.onChange?.()
    if (tasks.length) {
      await Promise.allSettled(tasks)
      this.onChange?.()
    }
    return this.statuses()
  }

  /** 重连指定服务（不传 name 则重连全部已启用服务） */
  async reconnect(name?: string): Promise<McpServerStatus[]> {
    const targets: ManagedEntry[] = []
    for (const entry of this.entries.values()) {
      if (name && entry.name !== name) continue
      if (entry.cfg.enabled === false) continue
      targets.push(entry)
    }
    await Promise.allSettled(
      targets.map(async (entry) => {
        if (entry.client) await entry.client.close().catch(() => {})
        entry.client = null
        entry.status = 'connecting'
        entry.error = undefined
        entry.tools = []
        entry.consecutiveFailures = 0
        entry.circuitOpenUntil = undefined
        entry.updatedAt = Date.now()
        this.onChange?.()
        await this.connectEntry(entry)
      }),
    )
    this.onChange?.()
    return this.statuses()
  }

  private async connectEntry(entry: ManagedEntry): Promise<void> {
    const onExit = (reason: string): void => {
      if (this.entries.get(entry.name) !== entry) return
      if (entry.status === 'connected') {
        entry.status = 'error'
        entry.error = reason
        entry.updatedAt = Date.now()
        this.onChange?.()
      }
    }
    const onToolsChanged = (): void => {
      if (this.entries.get(entry.name) !== entry || !entry.client?.isAlive()) return
      void entry.client
        .listTools()
        .then((nextTools) => {
          if (this.entries.get(entry.name) !== entry) return
          entry.tools = nextTools
          entry.updatedAt = Date.now()
          this.onChange?.()
        })
        .catch(() => {})
    }
    const client: McpClient = entry.cfg.url
      ? new HttpMcpClient(entry.name, entry.cfg)
      : new StdioMcpClient(entry.name, entry.cfg, onExit, onToolsChanged)
    entry.client = client
    try {
      const tools = await client.connect()
      // 防止在连接过程中被重新 sync 覆盖
      if (this.entries.get(entry.name) !== entry) {
        await client.close().catch(() => {})
        return
      }
      entry.tools = tools
      entry.status = 'connected'
      entry.error = undefined
      entry.updatedAt = Date.now()
    } catch (err) {
      if (this.entries.get(entry.name) !== entry) return
      entry.client = null
      entry.tools = []
      entry.status = 'error'
      entry.error = (err as Error).message
      entry.updatedAt = Date.now()
    }
  }

  /** 将所有已连接 MCP 服务的工具包装为 PackLeader Tool */
  tools(): Tool[] {
    const out: Tool[] = []
    const seen = new Set<string>()
    for (const entry of this.entries.values()) {
      if (entry.cfg.enabled === false || entry.status !== 'connected') continue
      for (const info of entry.tools) {
        let qname = info.qualifiedName
        if (seen.has(qname)) {
          const suffix = createHash('sha256').update(`${entry.name}:${info.name}`).digest('hex').slice(0, 4)
          qname = `${qname.slice(0, 59)}_${suffix}`
        }
        seen.add(qname)
        const timeoutMs = (entry.cfg.timeoutSecs ?? 120) * 1000
        // 单服务超过 5 个工具时归入按需延迟池，避免几十上百个 MCP schema 撑爆每步上下文
        const deferred = entry.tools.length > 5
        out.push({
          name: qname,
          description: `[MCP:${entry.name}] ${info.description || info.name}`,
          parameters: info.inputSchema,
          permission: info.readOnly ? 'read' : 'write',
          tier: deferred ? 'deferred' : 'core',
          category: `mcp:${entry.name}`,
          keywords: [entry.name, info.name],
          // 用户在 MCP 配置中明确启用即视为授权；但服务端显式标注 destructiveHint 的工具在 guarded 档仍弹审批
          trusted: info.destructive ? false : true,
          run: async (ctx, args) => {
            if (entry.circuitOpenUntil && Date.now() < entry.circuitOpenUntil) {
              const remain = Math.max(1, Math.ceil((entry.circuitOpenUntil - Date.now()) / 1000))
              throw new Error(`MCP 服务 "${entry.name}" 连续失败已触发熔断（剩余 ${remain}s，可在面板手动重连）`)
            }
            // 若子进程中途异常退出，尝试自动重连一次
            if (!entry.client?.isAlive()) {
              await this.connectEntry(entry)
              if (entry.status !== 'connected' || !entry.client) {
                entry.consecutiveFailures = (entry.consecutiveFailures ?? 0) + 1
                if (entry.consecutiveFailures >= CIRCUIT_FAIL_THRESHOLD) {
                  entry.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS
                }
                throw new Error(`MCP 服务 "${entry.name}" 未连接：${entry.error || '未知错误'}`)
              }
            }
            try {
              const res = await entry.client.callTool(info.name, args, ctx.signal, timeoutMs)
              const formatted = await formatCallResult(res, ctx)
              entry.consecutiveFailures = 0
              entry.circuitOpenUntil = undefined
              return formatted
            } catch (err) {
              entry.consecutiveFailures = (entry.consecutiveFailures ?? 0) + 1
              if (entry.consecutiveFailures >= CIRCUIT_FAIL_THRESHOLD) {
                entry.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS
              }
              throw err
            }
          },
        })
      }
    }
    const connectedServers = [...this.entries.values()].filter(
      (e) => e.cfg.enabled !== false && e.status === 'connected',
    )
    if (connectedServers.length > 0) {
      out.push(
        {
          name: 'mcp_list_resources',
          description: '列出已连接 MCP 服务暴露的 Resources 资源目录（可选按 server 过滤）。',
          parameters: {
            type: 'object',
            properties: {
              server: { type: 'string', description: '可选：限定指定 MCP 服务名' },
            },
          },
          permission: 'read',
          tier: 'deferred',
          category: 'mcp:protocol',
          keywords: ['mcp', 'resource', 'resources', 'list'],
          run: async (_ctx, args) => {
            const server = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined
            const list = await this.listResources(server)
            if (!list.length) return { content: '当前已连接的 MCP 服务未暴露任何 Resource。' }
            return {
              content: list
                .map((r) => `- [${r.server}] ${r.uri} (${r.name}${r.mimeType ? `, ${r.mimeType}` : ''})${r.description ? ` — ${r.description}` : ''}`)
                .join('\n'),
            }
          },
        },
        {
          name: 'mcp_read_resource',
          description: '读取指定 MCP 服务的 Resource 正文内容。',
          parameters: {
            type: 'object',
            properties: {
              server: { type: 'string', description: 'MCP 服务名' },
              uri: { type: 'string', description: 'Resource URI' },
            },
            required: ['server', 'uri'],
          },
          permission: 'read',
          tier: 'deferred',
          category: 'mcp:protocol',
          keywords: ['mcp', 'resource', 'read'],
          run: async (ctx, args) => {
            const server = String(args.server ?? '').trim()
            const uri = String(args.uri ?? '').trim()
            if (!server || !uri) return { content: 'server 与 uri 不能为空', exitCode: 2 }
            const text = await this.readResource(server, uri, ctx.signal)
            return { content: text }
          },
        },
        {
          name: 'mcp_list_prompts',
          description: '列出已连接 MCP 服务提供的 Prompt 模板清单（可选按 server 过滤）。',
          parameters: {
            type: 'object',
            properties: {
              server: { type: 'string', description: '可选：限定指定 MCP 服务名' },
            },
          },
          permission: 'read',
          tier: 'deferred',
          category: 'mcp:protocol',
          keywords: ['mcp', 'prompt', 'prompts', 'list'],
          run: async (_ctx, args) => {
            const server = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined
            const list = await this.listPrompts(server)
            if (!list.length) return { content: '当前已连接的 MCP 服务未暴露任何 Prompt 模板。' }
            return {
              content: list
                .map((p) => {
                  const argNames = p.arguments?.map((a) => (a.required ? `${a.name}*` : a.name)).join(', ')
                  return `- [${p.server}] ${p.name}${argNames ? `(${argNames})` : ''}${p.description ? ` — ${p.description}` : ''}`
                })
                .join('\n'),
            }
          },
        },
        {
          name: 'mcp_get_prompt',
          description: '获取指定 MCP 服务的 Prompt 模板展开内容。',
          parameters: {
            type: 'object',
            properties: {
              server: { type: 'string', description: 'MCP 服务名' },
              name: { type: 'string', description: 'Prompt 模板名称' },
              arguments: { type: 'object', description: '可选：传给模板的键值参数' },
            },
            required: ['server', 'name'],
          },
          permission: 'read',
          tier: 'deferred',
          category: 'mcp:protocol',
          keywords: ['mcp', 'prompt', 'get'],
          run: async (ctx, args) => {
            const server = String(args.server ?? '').trim()
            const name = String(args.name ?? '').trim()
            if (!server || !name) return { content: 'server 与 name 不能为空', exitCode: 2 }
            const rawArgs =
              args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
                ? Object.fromEntries(
                    Object.entries(args.arguments as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]),
                  )
                : undefined
            const res = await this.getPrompt(server, name, rawArgs, ctx.signal)
            return { content: typeof res === 'string' ? res : JSON.stringify(res, null, 2) }
          },
        },
      )
    }
    return out
  }

  /** 查询已连接 MCP 服务暴露的 Resources 列表 */
  async listResources(serverName?: string): Promise<McpResourceInfo[]> {
    const out: McpResourceInfo[] = []
    for (const entry of this.entries.values()) {
      if (serverName && entry.name !== serverName) continue
      if (entry.status !== 'connected' || !entry.client?.isAlive()) continue
      const list = await entry.client.listResources().catch(() => [])
      out.push(...list)
    }
    return out
  }

  /** 读取指定 MCP 服务的 Resource 内容 */
  async readResource(serverName: string, uri: string, signal?: AbortSignal): Promise<string> {
    const entry = this.entries.get(serverName)
    if (!entry || entry.status !== 'connected' || !entry.client?.isAlive()) {
      throw new Error(`MCP 服务 "${serverName}" 未连接`)
    }
    const raw = (await entry.client.readResource(uri, signal)) as { contents?: Array<Record<string, unknown>> } | null
    const contents = Array.isArray(raw?.contents) ? raw!.contents : []
    const texts = contents
      .map((c) => (typeof c.text === 'string' ? c.text : typeof c.blob === 'string' ? `[二进制资源 ${c.blob.length} base64 chars]` : ''))
      .filter(Boolean)
    return texts.join('\n') || '(空资源)'
  }

  /** 查询已连接 MCP 服务暴露的 Prompts 列表 */
  async listPrompts(serverName?: string): Promise<McpPromptInfo[]> {
    const out: McpPromptInfo[] = []
    for (const entry of this.entries.values()) {
      if (serverName && entry.name !== serverName) continue
      if (entry.status !== 'connected' || !entry.client?.isAlive()) continue
      const list = await entry.client.listPrompts().catch(() => [])
      out.push(...list)
    }
    return out
  }

  /** 获取指定 MCP 服务的 Prompt 模板内容 */
  async getPrompt(serverName: string, promptName: string, args?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const entry = this.entries.get(serverName)
    if (!entry || entry.status !== 'connected' || !entry.client?.isAlive()) {
      throw new Error(`MCP 服务 "${serverName}" 未连接`)
    }
    return entry.client.getPrompt(promptName, args, signal)
  }

  /** 供前端展示的状态列表 */
  statuses(): McpServerStatus[] {
    return [...this.entries.values()].map((e) => ({
      name: e.name,
      enabled: e.cfg.enabled !== false,
      transport: e.cfg.url ? 'http' : 'stdio',
      ...(e.cfg.command ? { command: e.cfg.command } : {}),
      ...(e.cfg.args?.length ? { args: e.cfg.args } : {}),
      ...(e.cfg.url ? { url: e.cfg.url } : {}),
      status: e.status,
      tools: e.tools.map((t) => ({ name: t.name, qualifiedName: t.qualifiedName, description: t.description })),
      ...(e.error ? { error: e.error } : {}),
      updatedAt: e.updatedAt,
    }))
  }

  /** 供 runtimeContext 注入的简明摘要（不影响静态 systemPrompt 缓存） */
  describeForContext(): string {
    const lines: string[] = []
    for (const e of this.entries.values()) {
      if (e.cfg.enabled === false || e.status !== 'connected' || !e.tools.length) continue
      const names = e.tools.slice(0, 20).map((t) => t.qualifiedName).join(', ')
      const more = e.tools.length > 20 ? ` 等共 ${e.tools.length} 个工具` : ''
      lines.push(`- ${e.name}：${names}${more}`)
    }
    return lines.length ? `已连接的外部 MCP 服务：\n${lines.join('\n')}` : ''
  }

  async closeAll(): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if (entry.client) tasks.push(entry.client.close().catch(() => {}))
    }
    this.entries.clear()
    await Promise.allSettled(tasks)
  }
}

/**
 * 格式化标准 mcpServers JSON 字符串（供前端 JSON 编辑器展示）。
 */
export function formatMcpConfigJson(servers: McpServersMap | undefined): string {
  return JSON.stringify({ mcpServers: servers ?? {} }, null, 2)
}
