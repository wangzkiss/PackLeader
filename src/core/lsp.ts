/**
 * 零依赖轻量 LSP（Language Server Protocol）客户端桥接器：
 *   - 基于 Node.js 原生 child_process 实现标准 Content-Length 帧协议 JSON-RPC 2.0；
 *   - 自动探测本机已安装的 Language Server（TypeScript / Python / Go / Rust），懒启动、空闲自动回收；
 *   - 提供 Diagnostics（编译/类型诊断）、Definition（跳转定义）、References（全仓引用）与 Hover（类型悬停）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface LspServerSpec {
  id: string
  languageIds: Record<string, string>
  command: string
  args: string[]
}

export interface LspDiagnostic {
  file: string
  line: number
  col: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string
}

export interface LspLocation {
  file: string
  line: number
  col: number
}

const DEFAULT_SERVER_SPECS: LspServerSpec[] = [
  {
    id: 'typescript',
    languageIds: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript' },
    command: 'typescript-language-server',
    args: ['--stdio'],
  },
  {
    id: 'python',
    languageIds: { '.py': 'python' },
    command: 'pyright-langserver',
    args: ['--stdio'],
  },
  {
    id: 'go',
    languageIds: { '.go': 'go' },
    command: 'gopls',
    args: [],
  },
  {
    id: 'rust',
    languageIds: { '.rs': 'rust' },
    command: 'rust-analyzer',
    args: [],
  },
]

function findBinaryOnPath(cmd: string): string | null {
  if (cmd.includes('/') || cmd.includes('\\')) return existsSync(cmd) ? cmd : null
  const isWin = process.platform === 'win32'
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const p = join(dir, cmd + ext)
      if (existsSync(p)) return p
    }
  }
  return null
}

/** 探测当前机器上可用的 Language Server 列表 */
export function detectAvailableLspServers(customSpecs?: LspServerSpec[]): Array<LspServerSpec & { resolvedCommand: string }> {
  const specs = customSpecs ?? DEFAULT_SERVER_SPECS
  const out: Array<LspServerSpec & { resolvedCommand: string }> = []
  for (const s of specs) {
    const bin = findBinaryOnPath(s.command)
    if (bin) out.push({ ...s, resolvedCommand: bin })
  }
  return out
}

interface PendingReq {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const SEVERITY_MAP: Record<number, LspDiagnostic['severity']> = {
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint',
}

export class LspClient {
  readonly spec: LspServerSpec
  readonly root: string
  private readonly resolvedCommand: string
  private child: ChildProcessWithoutNullStreams | null = null
  private buf = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, PendingReq>()
  private initialized = false
  private openedVersions = new Map<string, number>()
  private diagnosticsByUri = new Map<string, LspDiagnostic[]>()
  private diagWaiters = new Map<string, Array<() => void>>()

  constructor(spec: LspServerSpec, root: string, resolvedCommand?: string) {
    this.spec = spec
    this.root = resolve(root)
    this.resolvedCommand = resolvedCommand ?? spec.command
  }

  private sendMessage(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) throw new Error(`LSP(${this.spec.id}) 未运行`)
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...payload }), 'utf8')
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii')
    this.child.stdin.write(Buffer.concat([header, body]))
  }

  private drainBuffer(): void {
    for (;;) {
      const sepIdx = this.buf.indexOf('\r\n\r\n')
      if (sepIdx < 0) return
      const headerStr = this.buf.subarray(0, sepIdx).toString('ascii')
      const m = /content-length:\s*(\d+)/i.exec(headerStr)
      if (!m) {
        this.buf = this.buf.subarray(sepIdx + 4)
        continue
      }
      const len = Number(m[1])
      const bodyStart = sepIdx + 4
      if (this.buf.length < bodyStart + len) return
      const raw = this.buf.subarray(bodyStart, bodyStart + len).toString('utf8')
      this.buf = this.buf.subarray(bodyStart + len)
      try {
        this.handleFrame(JSON.parse(raw) as Record<string, unknown>)
      } catch {
        /* 忽略畸形帧 */
      }
    }
  }

  private handleFrame(msg: Record<string, unknown>): void {
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) {
        const errObj = msg.error as { message?: string }
        p.reject(new Error(errObj.message || JSON.stringify(msg.error)))
      } else {
        p.resolve(msg.result)
      }
      return
    }
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as { uri?: string; diagnostics?: Array<Record<string, unknown>> }
      const uri = String(params.uri ?? '')
      if (!uri) return
      let file = uri
      try {
        file = fileURLToPath(uri)
      } catch {
        /* keep uri */
      }
      const list: LspDiagnostic[] = (params.diagnostics ?? []).map((d) => {
        const start = (d.range as { start?: { line?: number; character?: number } } | undefined)?.start
        return {
          file,
          line: (start?.line ?? 0) + 1,
          col: (start?.character ?? 0) + 1,
          severity: SEVERITY_MAP[Number(d.severity)] ?? 'info',
          message: String(d.message ?? ''),
          ...(typeof d.source === 'string' ? { source: d.source } : {}),
        }
      })
      this.diagnosticsByUri.set(uri, list)
      const waiters = this.diagWaiters.get(uri)
      if (waiters?.length) {
        this.diagWaiters.delete(uri)
        for (const w of waiters) w()
      }
    }
  }

  private request(method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error(`LSP(${this.spec.id}) 请求 ${method} 超时`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      this.sendMessage({ id, method, params })
    })
  }

  async ensureStarted(): Promise<void> {
    if (this.initialized && this.child && this.child.exitCode === null) return
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.resolvedCommand)
    const child = spawn(this.resolvedCommand, this.spec.args, {
      cwd: this.root,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    })
    this.child = child
    this.buf = Buffer.alloc(0)
    this.openedVersions.clear()

    child.stdout.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk])
      this.drainBuffer()
    })
    child.on('exit', () => {
      this.initialized = false
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error(`LSP(${this.spec.id}) 进程已退出`))
      }
      this.pending.clear()
    })

    const rootUri = pathToFileURL(this.root).href
    await this.request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: {},
          definition: {},
          references: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
        },
      },
    })
    this.sendMessage({ method: 'initialized', params: {} })
    this.initialized = true
  }

  async syncDocument(absFile: string): Promise<string> {
    await this.ensureStarted()
    const uri = pathToFileURL(resolve(absFile)).href
    const text = await readFile(absFile, 'utf8')
    const ext = extname(absFile).toLowerCase()
    const languageId = this.spec.languageIds[ext] ?? 'plaintext'
    const prevVer = this.openedVersions.get(uri)
    if (prevVer === undefined) {
      this.openedVersions.set(uri, 1)
      this.sendMessage({
        method: 'textDocument/didOpen',
        params: { textDocument: { uri, languageId, version: 1, text } },
      })
    } else {
      const nextVer = prevVer + 1
      this.openedVersions.set(uri, nextVer)
      this.sendMessage({
        method: 'textDocument/didChange',
        params: { textDocument: { uri, version: nextVer }, contentChanges: [{ text }] },
      })
    }
    return uri
  }

  async getDiagnostics(absFile: string, waitMs = 1200): Promise<LspDiagnostic[]> {
    const uri = await this.syncDocument(absFile)
    await new Promise<void>((ok) => {
      const timer = setTimeout(ok, waitMs)
      timer.unref?.()
      const list = this.diagWaiters.get(uri) ?? []
      list.push(() => {
        clearTimeout(timer)
        ok()
      })
      this.diagWaiters.set(uri, list)
    })
    return this.diagnosticsByUri.get(uri) ?? []
  }

  async definition(absFile: string, line1: number, col1: number): Promise<LspLocation[]> {
    const uri = await this.syncDocument(absFile)
    const raw = await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, col1 - 1) },
    })
    return normalizeLocations(raw)
  }

  async references(absFile: string, line1: number, col1: number): Promise<LspLocation[]> {
    const uri = await this.syncDocument(absFile)
    const raw = await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, col1 - 1) },
      context: { includeDeclaration: true },
    })
    return normalizeLocations(raw)
  }

  async hover(absFile: string, line1: number, col1: number): Promise<string> {
    const uri = await this.syncDocument(absFile)
    const raw = (await this.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, col1 - 1) },
    })) as { contents?: unknown } | null
    if (!raw?.contents) return ''
    if (typeof raw.contents === 'string') return raw.contents
    if (Array.isArray(raw.contents)) {
      return raw.contents
        .map((c) => (typeof c === 'string' ? c : typeof (c as { value?: unknown })?.value === 'string' ? (c as { value: string }).value : ''))
        .filter(Boolean)
        .join('\n')
    }
    const obj = raw.contents as { value?: unknown }
    return typeof obj.value === 'string' ? obj.value : ''
  }

  isRunning(): boolean {
    return this.initialized && this.child !== null && this.child.exitCode === null
  }

  async close(): Promise<void> {
    if (!this.child) return
    const child = this.child
    this.child = null
    this.initialized = false
    try {
      this.sendMessage({ id: this.nextId++, method: 'shutdown', params: null })
      this.sendMessage({ method: 'exit', params: null })
    } catch {
      /* ignore */
    }
    if (child.exitCode === null) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      await Promise.race([
        new Promise<void>((ok) => child.once('exit', () => ok())),
        new Promise<void>((ok) => setTimeout(ok, 1000)),
      ])
    }
  }
}

function normalizeLocations(raw: unknown): LspLocation[] {
  if (!raw) return []
  const arr = Array.isArray(raw) ? raw : [raw]
  const out: LspLocation[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const uri = String(obj.uri ?? obj.targetUri ?? '')
    const range = (obj.range ?? obj.targetSelectionRange ?? obj.targetRange) as
      | { start?: { line?: number; character?: number } }
      | undefined
    if (!uri) continue
    let file = uri
    try {
      file = fileURLToPath(uri)
    } catch {
      /* keep */
    }
    out.push({
      file,
      line: (range?.start?.line ?? 0) + 1,
      col: (range?.start?.character ?? 0) + 1,
    })
  }
  return out
}

export class LspManager {
  private readonly root: string
  private readonly available: Array<LspServerSpec & { resolvedCommand: string }>
  private clients = new Map<string, LspClient>()

  constructor(root: string, customSpecs?: LspServerSpec[]) {
    this.root = resolve(root)
    this.available = detectAvailableLspServers(customSpecs)
  }

  hasAnyServer(): boolean {
    return this.available.length > 0
  }

  clientForFile(absFile: string): LspClient | null {
    const ext = extname(absFile).toLowerCase()
    const spec = this.available.find((s) => Object.prototype.hasOwnProperty.call(s.languageIds, ext))
    if (!spec) return null
    let c = this.clients.get(spec.id)
    if (!c) {
      c = new LspClient(spec, this.root, spec.resolvedCommand)
      this.clients.set(spec.id, c)
    }
    return c
  }

  /** 仅在对应语言的 LSP 客户端已启动运行时，快速拉取 Error 级诊断（零冷启动开销，不拖慢普通编辑） */
  async quickErrorDiagnostics(absFile: string, opts?: { waitMs?: number; autoStart?: boolean }): Promise<LspDiagnostic[]> {
    const ext = extname(absFile).toLowerCase()
    const spec = this.available.find((s) => Object.prototype.hasOwnProperty.call(s.languageIds, ext))
    if (!spec) return []
    let client = this.clients.get(spec.id)
    if (!client) {
      if (!opts?.autoStart) return []
      client = this.clientForFile(absFile) ?? undefined
    }
    if (!client) return []
    if (!opts?.autoStart && !client.isRunning()) return []
    try {
      const list = await client.getDiagnostics(absFile, opts?.waitMs ?? 500)
      return list.filter((d) => d.severity === 'error')
    } catch {
      return []
    }
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((c) => c.close()))
    this.clients.clear()
  }
}
