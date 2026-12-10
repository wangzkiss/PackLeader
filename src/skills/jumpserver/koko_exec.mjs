#!/usr/bin/env node
/**
 * JumpServer 网页终端（koko）通道 — 零依赖 Node.js 实现
 *
 * 链路三步：
 *   1. 网页表单登录 GET/POST /core/auth/login/ 换会话 cookie
 *   2. POST /api/v1/authentication/connection-token/ (connect_method = web_cli)
 *   3. ws(s)://<host>/koko/ws/terminal/?token=…（子协议 JMS-KOKO + Cookie）收 CONNECT 后
 *      发 TERMINAL_INIT，再逐条 TERMINAL_DATA
 *
 * 用法（纯 Node.js 标准库，无需第三方依赖）：
 *   node koko_exec.mjs profile
 *   node koko_exec.mjs assets [搜索词]
 *   node koko_exec.mjs accounts <asset_id>
 *   node koko_exec.mjs run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]
 */
import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { join } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { guardCommand } from './js_api.mjs'

export const JS_URL = (process.env.JS_URL || 'http://js.everhomes.com').replace(/\/+$/, '')

const SETTLE_MS = Math.round((Number(process.env.KOKO_SETTLE) || 1.2) * 1000)
const COMMAND_LIMIT_MS = Math.round((Number(process.env.KOKO_CMD_LIMIT) || 30) * 1000)
const BANNER_WAIT_MS = Math.round((Number(process.env.KOKO_BANNER_WAIT) || 4.0) * 1000)
const CTRL_U = '\x15'

const USAGE = `JumpServer 网页终端（koko）客户端（Node.js 零依赖版）
用法:
  node koko_exec.mjs profile
  node koko_exec.mjs assets [搜索词]
  node koko_exec.mjs accounts <asset_id>
  node koko_exec.mjs run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]`

// ── 凭据 ────────────────────────────────────────────────
function kiteCreds() {
  const local = process.env.LOCALAPPDATA || ''
  if (!local) return [null, null]
  const cfg = join(local, 'Kite', 'config.toml')
  const sec = join(local, 'Kite', 'secrets.json')
  if (!existsSync(cfg) || !existsSync(sec)) return [null, null]
  try {
    const toml = readFileSync(cfg, 'utf8')
    const secrets = JSON.parse(readFileSync(sec, 'utf8'))
    let user = null
    const m = toml.match(/\[\[plugin\]\]\s*id\s*=\s*"zuolin-jumpserver"([\s\S]*?)(?=\[\[plugin\]\]|$)/)
    if (m) {
      const mu = m[1].match(/^username\s*=\s*"([^"]*)"/m)
      if (mu) user = mu[1]
    }
    const pwd = secrets['plugin.zuolin-jumpserver.password'] || null
    return [user, pwd]
  } catch {
    return [null, null]
  }
}

function loadLogin() {
  const user = process.env.JS_USERNAME || ''
  const pwd = process.env.JS_PASSWORD || ''
  if (user && pwd) return [user, pwd]
  const path = process.env.JS_LOGIN_FILE || 'C:\\Users\\2025\\bastion_login.json'
  if (existsSync(path)) {
    try {
      const d = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
      if (d.username && d.password) return [d.username, d.password]
    } catch {
      /* 忽略 */
    }
  }
  const [ku, kp] = kiteCreds()
  if (ku && kp) return [ku, kp]
  console.error(`[失败] 没有登录凭据：设 JS_USERNAME/JS_PASSWORD，或放 ${path}`)
  process.exit(1)
}

// ── HTTP 会话（直连内网，忽略自签名证书，自动保 cookie 跟随重定向） ──
class WebSession {
  constructor() {
    /** @type {Map<string, string>} */
    this.cookies = new Map()
  }

  _ingest(setCookies) {
    if (!setCookies) return
    const list = Array.isArray(setCookies) ? setCookies : [setCookies]
    for (const raw of list) {
      const pair = String(raw).split(';', 1)[0]
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  cookieOf(part) {
    const low = part.toLowerCase()
    for (const [k, v] of this.cookies.entries()) {
      if (k.toLowerCase().includes(low)) return v
    }
    return null
  }

  _openOnce(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr)
      const mod = u.protocol === 'https:' ? https : http
      const reqHeaders = { ...headers }
      const ck = this.cookieHeader()
      if (ck) reqHeaders.Cookie = ck
      if (body !== null) reqHeaders['Content-Length'] = Buffer.byteLength(body)
      const req = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method,
          headers: reqHeaders,
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        (res) => {
          this._ingest(res.headers['set-cookie'])
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              url: urlStr,
            })
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${urlStr}`)))
      req.on('error', reject)
      if (body !== null) req.write(body)
      req.end()
    })
  }

  async open(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
    let curUrl = urlStr
    let curMethod = method
    let curBody = body
    const curHeaders = { ...headers }
    for (let hop = 0; hop < 8; hop++) {
      const res = await this._openOnce(curUrl, {
        method: curMethod,
        headers: curHeaders,
        body: curBody,
        timeoutMs,
      })
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        curUrl = new URL(res.headers.location, curUrl).toString()
        if ([301, 302, 303].includes(res.status)) {
          curMethod = 'GET'
          curBody = null
          delete curHeaders['Content-Type']
        }
        continue
      }
      return res
    }
    throw new Error(`重定向次数过多: ${urlStr}`)
  }
}

const CSRF_RES = [
  /name=["']csrfmiddlewaretoken["'][^>]*?value=["']([^"']+)["']/,
  /value=["']([^"']+)["'][^>]*?name=["']csrfmiddlewaretoken["']/,
]

function htmlCsrf(html) {
  for (const rx of CSRF_RES) {
    const m = html.match(rx)
    if (m) return m[1]
  }
  return null
}

export async function login(url) {
  const sess = new WebSession()
  const [user, pwd] = loadLogin()
  const page = `${url}/core/auth/login/?next=/ui/`
  const r1 = await sess.open(page, { headers: { Accept: 'text/html' } })
  const html = r1.body.toString('utf8')
  const token = htmlCsrf(html) || sess.cookieOf('csrftoken')
  if (!token) {
    console.error('[失败] 登录页上没找到 csrfmiddlewaretoken（页面结构变了？）')
    process.exit(1)
  }

  const form = new URLSearchParams({
    username: user,
    password: pwd,
    csrfmiddlewaretoken: token,
  }).toString()
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: page,
    Origin: url,
    Accept: 'text/html,application/xhtml+xml',
  }
  const csrf = sess.cookieOf('csrftoken')
  if (csrf) headers['X-CSRFToken'] = csrf

  const r2 = await sess.open(page, { method: 'POST', headers, body: form })
  if (r2.status >= 400) {
    console.error(`[失败] 网页登录 HTTP ${r2.status}：${r2.body.subarray(0, 300).toString('utf8')}`)
    process.exit(1)
  }
  if (!(sess.cookieOf('sessionid') || sess.cookieOf('session'))) {
    console.error('[失败] 登录没拿到会话 cookie——账号或口令不对？')
    process.exit(1)
  }

  const r3 = await sess.open(`${url}/api/v1/users/profile/`, { headers: { Accept: 'application/json' } })
  if (r3.status >= 400) {
    console.error(`[失败] 会话校验 HTTP ${r3.status}：${r3.body.subarray(0, 300).toString('utf8')}`)
    process.exit(1)
  }
  return sess
}

async function api(sess, url, path, body = null, method = 'GET') {
  const headers = { Accept: 'application/json' }
  if (method !== 'GET') {
    headers.Referer = `${url}/ui/`
    const csrf = sess.cookieOf('csrftoken')
    if (csrf) headers['X-CSRFToken'] = csrf
  }
  let data = null
  if (body !== null) {
    headers['Content-Type'] = 'application/json'
    data = JSON.stringify(body)
  }
  const res = await sess.open(`${url}${path}`, { method, headers, body: data })
  const text = res.body.toString('utf8')
  try {
    return [res.status, text.trim() ? JSON.parse(text) : {}]
  } catch {
    return [res.status, text.slice(0, 500)]
  }
}

function rowsOf(v) {
  if (Array.isArray(v)) return v
  return v && typeof v === 'object' && Array.isArray(v.results) ? v.results : []
}

// ── 连接令牌 ────────────────────────────────────────────
export async function connectionToken(sess, url, asset, account) {
  const payload = {
    asset,
    account,
    protocol: 'ssh',
    input_username: account,
    input_secret: '',
    connect_method: 'web_cli',
    connect_options: {
      charset: 'default',
      backspaceAsCtrlH: false,
      disableautohash: false,
      resolution: 'auto',
      appletConnectMethod: 'web',
      reusable: false,
    },
  }
  const [st, d] = await api(sess, url, '/api/v1/authentication/connection-token/', payload, 'POST')
  if (!(st >= 200 && st < 300)) {
    throw new Error(`换连接令牌失败 HTTP ${st}：${JSON.stringify(d).slice(0, 400)}`)
  }
  const token = d && typeof d === 'object' ? d.id : null
  if (!token) throw new Error(`换连接令牌的响应里没有 id：${JSON.stringify(d)}`)
  return token
}

// ── 极简 WebSocket 客户端（RFC 6455，支持 Cookie / 子协议 / 自签名 TLS） ──
class RawWS {
  constructor(socket, initialBuf) {
    this.sock = socket
    this.buf = initialBuf
    /** @type {Array<{op: number, payload: Buffer}>} */
    this.frames = []
    this.closed = false
    this.error = null
    this.waiter = null

    this._drainFrames()
    this.sock.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk])
      this._drainFrames()
    })
    this.sock.on('error', (err) => {
      this.error = err
      this.closed = true
      this._wake()
    })
    this.sock.on('close', () => {
      this.closed = true
      this._wake()
    })
  }

  static connect(wsUrl, cookie, origin, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const u = new URL(wsUrl)
      const isTls = u.protocol === 'wss:'
      const host = u.hostname
      const port = Number(u.port) || (isTls ? 443 : 80)
      const sock = isTls
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
        : net.connect({ host, port })

      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        sock.destroy()
        reject(new Error(`ws 握手超时 (${timeoutMs}ms)`))
      }, timeoutMs)

      const fail = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        reject(err)
      }

      sock.on('error', fail)
      const onConnect = () => {
        const key = crypto.randomBytes(16).toString('base64')
        const path = `${u.pathname || '/'}${u.search || ''}`
        const req =
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Protocol: JMS-KOKO\r\n` +
          `Origin: ${origin}\r\n` +
          `Cookie: ${cookie}\r\n` +
          `\r\n`
        sock.write(req)
      }
      if (isTls) sock.once('secureConnect', onConnect)
      else sock.once('connect', onConnect)

      let handBuf = Buffer.alloc(0)
      const onData = (chunk) => {
        handBuf = Buffer.concat([handBuf, chunk])
        const sep = handBuf.indexOf('\r\n\r\n')
        if (sep === -1) return
        sock.removeListener('data', onData)
        sock.removeListener('error', fail)
        clearTimeout(timer)
        const head = handBuf.subarray(0, sep).toString('latin1')
        const statusLine = head.split('\r\n', 1)[0] || ''
        if (!statusLine.includes(' 101 ')) {
          settled = true
          sock.destroy()
          reject(new Error(`ws 握手失败：${statusLine}`))
          return
        }
        settled = true
        const rest = handBuf.subarray(sep + 4)
        resolve(new RawWS(sock, rest))
      }
      sock.on('data', onData)
      sock.once('close', () => {
        if (!settled) fail(new Error('ws 握手被对端关闭'))
      })
    })
  }

  _wake() {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w()
    }
  }

  _drainFrames() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const op = b0 & 0x0f
      const masked = Boolean(b1 & 0x80)
      let len = b1 & 0x7f
      let off = 2
      if (len === 126) {
        if (this.buf.length < off + 2) return
        len = this.buf.readUInt16BE(off)
        off += 2
      } else if (len === 127) {
        if (this.buf.length < off + 8) return
        len = Number(this.buf.readBigUInt64BE(off))
        off += 8
      }
      let mask = null
      if (masked) {
        if (this.buf.length < off + 4) return
        mask = this.buf.subarray(off, off + 4)
        off += 4
      }
      if (this.buf.length < off + len) return
      let payload = Buffer.from(this.buf.subarray(off, off + len))
      this.buf = this.buf.subarray(off + len)
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      }
      if (op === 0x9) {
        this._sendFrame(0x0a, payload)
        continue
      }
      this.frames.push({ op, payload })
      this._wake()
    }
  }

  _sendFrame(opcode, payload) {
    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload)
    const mask = crypto.randomBytes(4)
    const n = data.length
    let head
    if (n < 126) {
      head = Buffer.from([0x80 | opcode, 0x80 | n])
    } else if (n < 65536) {
      head = Buffer.alloc(4)
      head[0] = 0x80 | opcode
      head[1] = 0x80 | 126
      head.writeUInt16BE(n, 2)
    } else {
      head = Buffer.alloc(10)
      head[0] = 0x80 | opcode
      head[1] = 0x80 | 127
      head.writeBigUInt64BE(BigInt(n), 2)
    }
    const masked = Buffer.allocUnsafe(n)
    for (let i = 0; i < n; i++) masked[i] = data[i] ^ mask[i % 4]
    this.sock.write(Buffer.concat([head, mask, masked]))
  }

  sendText(s) {
    this._sendFrame(0x1, s)
  }

  async recv(timeoutMs) {
    if (this.frames.length) return this.frames.shift()
    if (this.closed) return { op: 0x8, payload: Buffer.alloc(0) }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter === done) this.waiter = null
        resolve()
      }, Math.max(10, timeoutMs))
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      this.waiter = done
    })
    if (this.frames.length) return this.frames.shift()
    if (this.closed) return { op: 0x8, payload: Buffer.alloc(0) }
    return null
  }

  close() {
    try {
      this._sendFrame(0x8, Buffer.alloc(0))
      this.sock.end()
      this.sock.unref()
      setTimeout(() => {
        try {
          this.sock.destroy()
        } catch {
          /* 忽略 */
        }
      }, 50).unref()
    } catch {
      /* 忽略 */
    }
  }
}

// ── 终端会话 ────────────────────────────────────────────
const ANSI_OSC = /\x1b\][^\x07]*\x07/g
const ANSI_CSI = /\x1b\[[0-9;?]*[a-zA-Z]/g
const PROMPT_RE = /^\[[^\]\r\n]*\][#$]\s*$/
const PROMPT_TAIL = /\[[^\]\r\n]{0,60}\][#$]\s*$/

function cleanTerminal(s) {
  return s.replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(/\r/g, '')
}

function pack(term, kind, data) {
  return JSON.stringify({ id: term, type: kind, data })
}

export function tidy(text, lines) {
  const lineSet = new Set(lines)
  const out = []
  for (const ln of text.split(/\r?\n/)) {
    const s = ln.trim()
    if (lineSet.has(s)) continue
    if (PROMPT_RE.test(s)) continue
    out.push(ln)
  }
  while (out.length && !out[out.length - 1].trim()) out.pop()
  return out.join('\n')
}

async function waitConnect(ws) {
  const end = Date.now() + 20_000
  while (Date.now() < end) {
    const got = await ws.recv(Math.max(50, end - Date.now()))
    if (!got) continue
    if (got.op === 0x8) throw new Error('ws 连接在收到 CONNECT 前被关闭')
    if (got.op !== 0x1) continue
    try {
      const v = JSON.parse(got.payload.toString('utf8'))
      if (v.type === 'CONNECT' && v.id) return v.id
    } catch {
      /* 跳过非 JSON */
    }
  }
  throw new Error('连上 koko 但没等到 CONNECT（令牌过期，或这个账号没有连接权限？）')
}

async function pump(ws, term, limitMs, buf, stopPrompt = false) {
  const settleMs = stopPrompt ? Math.max(SETTLE_MS, 8000) : SETTLE_MS
  const started = Date.now()
  let last = started
  let gotAny = false
  while (true) {
    const spent = Date.now() - started
    if (spent >= limitMs) return
    let wait = limitMs - spent
    if (gotAny) {
      const quiet = Date.now() - last
      if (quiet >= settleMs) return
      wait = Math.min(wait, settleMs - quiet)
    }
    const r = await ws.recv(Math.max(50, wait))
    if (!r) {
      if (gotAny && Date.now() - last >= settleMs) return
      continue
    }
    if (r.op === 0x8) throw new Error('终端会话被对端关闭')
    if (r.op === 0x1) {
      const txt = r.payload.toString('utf8')
      let v = null
      try {
        v = JSON.parse(txt)
      } catch {
        buf.push(txt)
        gotAny = true
        last = Date.now()
      }
      if (v) {
        if (v.type === 'PING') {
          ws.sendText(pack(term, 'PONG', ''))
        } else if (v.type === 'TERMINAL_DATA') {
          const d = v.data
          buf.push(typeof d === 'string' ? d : JSON.stringify(d))
        }
        gotAny = true
        last = Date.now()
      }
    } else {
      buf.push(r.payload.toString('utf8'))
      gotAny = true
      last = Date.now()
    }
    if (stopPrompt && gotAny) {
      const tail = buf.slice(-8).join('').slice(-160)
      if (PROMPT_TAIL.test(tail)) return
    }
  }
}

export async function kokoSession(url, cookie, token, lines) {
  const wsProto = url.startsWith('https://') ? 'wss://' : 'ws://'
  const hostPart = url.split('://', 2)[1].replace(/\/+$/, '')
  const wsUrl = `${wsProto}${hostPart}/koko/ws/terminal/?token=${encodeURIComponent(token)}`
  const ws = await RawWS.connect(wsUrl, cookie, url)
  try {
    const term = await waitConnect(ws)
    ws.sendText(pack(term, 'TERMINAL_INIT', JSON.stringify({ cols: 220, rows: 60, code: '' })))
    const buf = []
    await pump(ws, term, BANNER_WAIT_MS, buf)

    const out = []
    for (const line of lines) {
      ws.sendText(pack(term, 'TERMINAL_DATA', CTRL_U))
      await pump(ws, term, 600, buf)
      const mark = buf.length
      ws.sendText(pack(term, 'TERMINAL_DATA', `${line}\r`))
      await pump(ws, term, COMMAND_LIMIT_MS, buf, true)
      const seg = cleanTerminal(buf.slice(mark).join('')).trim()
      out.push(seg || `（\`${line}\`：没有输出）`)
    }
    return out.join('\n')
  } finally {
    ws.close()
  }
}

// ── 子命令 ──────────────────────────────────────────────
async function cmdProfile() {
  const sess = await login(JS_URL)
  const [st, d] = await api(sess, JS_URL, '/api/v1/users/profile/')
  if (st >= 400) {
    console.error(`[失败] HTTP ${st}：${JSON.stringify(d)}`)
    process.exit(1)
  }
  console.log(
    JSON.stringify(
      {
        name: d.name,
        username: d.username,
        is_superuser: d.is_superuser,
        org_roles: (d.org_roles || []).map((r) => r.display_name),
        last_login: d.last_login,
      },
      null,
      2,
    ),
  )
}

async function cmdAssets(args) {
  const sess = await login(JS_URL)
  const search = args[1] || ''
  let path = '/api/v1/perms/users/self/assets/?limit=100'
  if (search) path += `&search=${encodeURIComponent(search)}`
  const [st, d] = await api(sess, JS_URL, path)
  if (st >= 400) {
    console.error(`[失败] HTTP ${st}：${JSON.stringify(d)}`)
    process.exit(1)
  }
  const rows = rowsOf(d)
  console.log(`共 ${d.count ?? rows.length} 台，本次列出 ${rows.length} 台`)
  for (const r of rows) {
    console.log(`${String(r.id || '').padEnd(38)} ${String(r.address || '').padEnd(14)} ${r.name || ''}`)
  }
}

async function cmdAccounts(args) {
  if (args.length < 2) {
    console.error('用法: accounts <asset_id>')
    process.exit(2)
  }
  const sess = await login(JS_URL)
  const [st, d] = await api(sess, JS_URL, `/api/v1/perms/users/self/assets/${args[1]}/accounts/`)
  if (st >= 400) {
    console.error(`[失败] HTTP ${st}：${JSON.stringify(d)}`)
    process.exit(1)
  }
  const rows = rowsOf(d)
  if (!rows.length) {
    console.log('这个资产上没有可用账号（多数是资产没授权给当前账号）')
    return
  }
  for (const r of rows) {
    console.log(
      `${String(r.name || r.alias || '').padEnd(20)} ${String(r.username || '').padEnd(20)} ${r.secret_type_display || ''}`,
    )
  }
}

async function cmdRun(args, allow) {
  if (args.length < 4) {
    console.error('用法: run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]')
    process.exit(2)
  }
  const [, assetIds, account, command] = args
  guardCommand(command, allow)
  const lines = command
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length) {
    console.error('command 是空的')
    process.exit(2)
  }
  const assets = assetIds
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
  const t0 = Date.now()
  const sess = await login(JS_URL)
  const cookies = sess.cookieHeader()

  for (const asset of assets) {
    console.log(`=== 资产 ${asset}（账号 ${account}）===`)
    try {
      const token = await connectionToken(sess, JS_URL, asset, account)
      const text = await kokoSession(JS_URL, cookies, token, lines)
      console.log(tidy(text, lines))
    } catch (e) {
      console.log(`[失败] ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
  }
  console.error(`\n[本地耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s]`)
}

async function main() {
  const rawArgs = process.argv.slice(2)
  const allow = rawArgs.includes('--allow-mutating')
  const args = rawArgs.filter((a) => a !== '--allow-mutating')
  if (!args.length) {
    console.log(USAGE)
    process.exit(2)
  }
  const cmd = args[0]
  if (cmd === 'profile') await cmdProfile()
  else if (cmd === 'assets') await cmdAssets(args)
  else if (cmd === 'accounts') await cmdAccounts(args)
  else if (cmd === 'run') await cmdRun(args, allow)
  else {
    console.log(`未知命令: ${cmd}`)
    console.log(USAGE)
    process.exit(2)
  }
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()
if (isEntry) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
