/**
 * PackLeader 独立 Web 服务模式（`pl serve`）：
 *   - 零第三方运行时依赖，基于 Node.js 内置 `node:http` + `node:crypto` 实现标准 RFC 6455 WebSocket 服务端；
 *   - 单端口同时托管 `ui-web/dist` 静态界面与 `/ws` 双向桥接（转发至 `src/host.ts` 的 NDJSON 通道）；
 *   - 默认强制 Token 鉴权（自动生成随机 Token 或由 `--token` / `PL_SERVE_TOKEN` 指定），
 *     让 macOS / Linux / 远程开发机直接通过浏览器使用完整桌面端 UI。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION } from './core/version.ts'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
}

const PREVIEW_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

// ---------- 零依赖 RFC 6455 WebSocket 编解码 ----------

export function computeWsAccept(key: string): string {
  return createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64')
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

interface WsClient {
  socket: Duplex
  open: boolean
  sendText: (text: string) => void
  close: () => void
}

function attachWsClient(
  socket: Duplex,
  onMessage: (text: string) => void,
  onClose: () => void,
): WsClient {
  let buf = Buffer.alloc(0)
  let fragOpcode = 0
  let fragChunks: Buffer[] = []

  const client: WsClient = {
    socket,
    open: true,
    sendText(text: string) {
      if (!client.open || socket.destroyed) return
      socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')))
    },
    close() {
      if (!client.open) return
      client.open = false
      if (!socket.destroyed) {
        try {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)))
        } catch {
          /* ignore */
        }
        socket.end()
      }
      onClose()
    },
  }

  const cleanup = () => {
    if (!client.open) return
    client.open = false
    onClose()
  }

  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const b0 = buf[0]!
      const b1 = buf[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buf.length < 4) return
        payloadLen = buf.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buf.length < 10) return
        const big = buf.readBigUInt64BE(2)
        if (big > BigInt(32 * 1024 * 1024)) {
          client.close()
          return
        }
        payloadLen = Number(big)
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + payloadLen) return
      const mask = masked ? buf.subarray(offset, offset + 4) : null
      offset += maskLen
      const payload = Buffer.from(buf.subarray(offset, offset + payloadLen))
      buf = buf.subarray(offset + payloadLen)
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!
      }

      if (opcode === 0x8) {
        client.close()
        return
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0xa, payload))
        continue
      }
      if (opcode === 0xa) continue

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          onMessage(payload.toString('utf8'))
        } else {
          fragOpcode = opcode
          fragChunks = [payload]
        }
      } else if (opcode === 0x0 && fragOpcode) {
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks)
          fragOpcode = 0
          fragChunks = []
          onMessage(full.toString('utf8'))
        }
      }
    }
  })

  socket.on('end', cleanup)
  socket.on('close', cleanup)
  socket.on('error', cleanup)
  return client
}

// ---------- 鉴权与路径定位 ----------

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function extractRequestToken(req: IncomingMessage, url: URL): string {
  const q = url.searchParams.get('token')?.trim()
  if (q) return q
  const auth = req.headers.authorization?.trim() ?? ''
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  const headerToken = req.headers['x-packleader-token']
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim()
  return ''
}

export function resolveWebDistDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const repo = resolve(here, '..')
  const candidates = [
    join(repo, 'ui-web', 'dist'),
    join(repo, 'build', 'out', 'web'),
    join(repo, 'web'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return candidates[0]!
}

// ---------- 服务启动入口 ----------

export interface ServeOptions {
  host?: string
  port?: number
  token?: string
  noAuth?: boolean
  cwd?: string
  dataDir?: string
  session?: string
  mode?: string
  webDistDir?: string
}

export interface ServeHandle {
  host: string
  port: number
  token: string
  url: string
  wsUrl: string
  server: Server
  close: () => Promise<void>
}

export async function startWebServer(opts: ServeOptions = {}): Promise<ServeHandle> {
  const bindHost = (opts.host ?? '127.0.0.1').trim() || '127.0.0.1'
  const isLoopback = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1'
  const requireAuth = opts.noAuth && isLoopback ? false : true
  const token = requireAuth
    ? (opts.token?.trim() || process.env.PL_SERVE_TOKEN?.trim() || randomBytes(20).toString('hex'))
    : ''

  const here = dirname(fileURLToPath(import.meta.url))
  const repo = resolve(here, '..')
  const hostEntry = join(here, 'host.ts')
  if (!existsSync(hostEntry)) {
    throw new Error(`找不到 Host 入口：${hostEntry}`)
  }

  const webDir = resolve(opts.webDistDir ?? resolveWebDistDir())
  const cwd = resolve(opts.cwd ?? process.cwd())

  const hostArgs = ['--disable-warning=ExperimentalWarning', hostEntry, '--cwd', cwd]
  if (opts.dataDir) hostArgs.push('--data-dir', resolve(opts.dataDir))
  if (opts.session) hostArgs.push('--resume', opts.session)
  if (opts.mode) hostArgs.push('--mode', opts.mode)

  const hostProc: ChildProcessWithoutNullStreams = spawn(process.execPath, hostArgs, {
    cwd: repo,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PL_PERF: process.env.PL_PERF ?? 'off' },
  })

  const clients = new Set<WsClient>()
  let lastReadyLine = ''

  const broadcastLine = (line: string): void => {
    for (const c of clients) c.sendText(line)
  }

  const handleReadFile = async (client: WsClient, msg: Record<string, unknown>): Promise<void> => {
    const filePath = typeof msg.path === 'string' ? msg.path : ''
    const id = typeof msg.id === 'string' ? msg.id : filePath
    if (!filePath) return
    try {
      const st = await stat(filePath)
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return
      const mime = PREVIEW_IMAGE_MIME[extname(filePath).toLowerCase()]
      if (!mime) return
      const buf = await readFile(filePath)
      client.sendText(JSON.stringify({ t: 'file-data', id, path: filePath, mime, data: buf.toString('base64') }))
    } catch {
      /* 忽略不可读文件 */
    }
  }

  let outBuf = ''
  hostProc.stdout.setEncoding('utf8')
  hostProc.stdout.on('data', (chunk: string) => {
    outBuf += chunk
    let nl: number
    while ((nl = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, nl).trim()
      outBuf = outBuf.slice(nl + 1)
      if (!line) continue
      if (line.includes('"type":"ready"')) lastReadyLine = line
      broadcastLine(line)
    }
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, version: APP_VERSION, authRequired: requireAuth }))
      return
    }

    if (requireAuth) {
      const reqToken = extractRequestToken(req, url)
      // 静态资源（/assets/*）可凭 Referer 或直接开放给已打开页面加载；入口 HTML 必须校验 token
      const isAsset = url.pathname.startsWith('/assets/') || url.pathname === '/favicon.ico' || url.pathname.endsWith('.png')
      if (!isAsset && (!reqToken || !safeTokenEqual(reqToken, token))) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Unauthorized: missing or invalid PackLeader serve token')
        return
      }
    }

    if (!existsSync(join(webDir, 'index.html'))) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`Web UI 产物未构建（找不到 ${join(webDir, 'index.html')}），请先运行 npm run web:build`)
      return
    }

    let relPath = decodeURIComponent(url.pathname)
    if (relPath === '/' || !relPath) relPath = '/index.html'
    const safeRel = normalize(relPath).replace(/^(\.\.[/\\])+/, '')
    let fullPath = join(webDir, safeRel)
    if (!fullPath.startsWith(webDir)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    try {
      const st = await stat(fullPath)
      if (!st.isFile()) fullPath = join(webDir, 'index.html')
    } catch {
      fullPath = join(webDir, 'index.html')
    }
    try {
      const content = await readFile(fullPath)
      const mime = STATIC_MIME[extname(fullPath).toLowerCase()] ?? 'application/octet-stream'
      res.writeHead(200, {
        'content-type': mime,
        'cache-control': fullPath.endsWith('index.html') ? 'no-store' : 'public, max-age=3600',
      })
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end('Not Found')
    }
  })

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname !== '/ws' && url.pathname !== '/') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    if (requireAuth) {
      const reqToken = extractRequestToken(req, url)
      if (!reqToken || !safeTokenEqual(reqToken, token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }
    const accept = computeWsAccept(key)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    const client = attachWsClient(
      socket,
      (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        if (trimmed.startsWith('{')) {
          try {
            const msg = JSON.parse(trimmed) as Record<string, unknown>
            if (msg && typeof msg.t === 'string' && msg.cmd === undefined) {
              if (msg.t === 'read-file') void handleReadFile(client, msg)
              return
            }
          } catch {
            /* 透传给 host */
          }
        }
        if (hostProc.stdin.writable) hostProc.stdin.write(`${trimmed}\n`)
      },
      () => {
        clients.delete(client)
      },
    )
    clients.add(client)

    // 新连接的浏览器标签页：先发最近一份 ready 快照并请求 host resync，确保秒级同步状态
    if (lastReadyLine) client.sendText(lastReadyLine)
    if (hostProc.stdin.writable) hostProc.stdin.write(`${JSON.stringify({ cmd: 'resync' })}\n`)
  })

  const port = opts.port ?? 4399
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, bindHost, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const displayHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost
  const qs = token ? `?token=${encodeURIComponent(token)}` : ''
  const pageUrl = `http://${displayHost}:${actualPort}/${qs}`
  const wsUrl = `ws://${displayHost}:${actualPort}/ws${qs}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const c of [...clients]) c.close()
    clients.clear()
    await new Promise<void>((ok) => server.close(() => ok()))
    if (!hostProc.killed && hostProc.exitCode === null) {
      try {
        hostProc.stdin.end()
      } catch {
        /* ignore */
      }
      await Promise.race([
        new Promise<void>((ok) => hostProc.once('exit', () => ok())),
        new Promise<void>((ok) => setTimeout(() => { hostProc.kill(); ok() }, 2000)),
      ])
    }
  }

  return { host: bindHost, port: actualPort, token, url: pageUrl, wsUrl, server, close }
}
