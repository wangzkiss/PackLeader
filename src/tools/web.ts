/**
 * web_fetch：抓一个 http(s) 页面并转成便于阅读的纯文本（去掉 script/style/标签）。
 * 不需要 API key；给模型补上「查网页」这一块（之前只能靠 shell 跑 curl，Windows 引号编码都是坑）。
 */
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import type { WebSearchSettings } from '../core/settings.ts'
import type { Tool } from '../core/tools.ts'

const MAX_BYTES = 200_000
const DEFAULT_MAX_CHARS = 20_000

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
}

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return fallback
  try {
    return String.fromCodePoint(cp)
  } catch {
    return fallback
  }
}

export function htmlToText(html: string): string {
  let s = html
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
  // 块级标签换行，行内标签直接去掉
  s = s.replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|ul|ol|table|pre|blockquote)[^>]*>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  s = s.replace(/&#(\d+);/g, (m, d) => safeFromCodePoint(Number(d), m))
  s = s.replace(/&#x([0-9a-f]+);/gi, (m, h) => safeFromCodePoint(parseInt(h, 16), m))
  s = s.replace(/&([a-z]+);/gi, (m, n) => ENTITIES[String(n).toLowerCase()] ?? m)
  s = s.replace(/[ \t\u00a0]+/g, ' ')
  s = s.replace(/\n\s*\n\s*\n+/g, '\n\n')
  return s.trim()
}

export function pickTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return m ? htmlToText(m[1]).replace(/\s+/g, ' ').slice(0, 200) : ''
}

/** 是否明显是二进制响应（图片/音视频/PDF/压缩包/可执行文件等，不适合当纯文本塞进上下文） */
function isBinaryContentType(ctype: string): boolean {
  if (!ctype) return false
  const mime = ctype.split(';')[0]!.trim().toLowerCase()
  if (mime.startsWith('text/')) return false
  if (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/yaml' ||
    mime === 'application/x-yaml' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return false
  }
  return (
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime.startsWith('font/') ||
    mime === 'application/pdf' ||
    mime === 'application/octet-stream' ||
    mime === 'application/zip' ||
    mime === 'application/gzip' ||
    mime === 'application/x-tar' ||
    mime === 'application/x-7z-compressed' ||
    mime === 'application/wasm'
  )
}

/** 简化响应：node:http 的 IncomingMessage 包一层，字段和原先 fetch 的 Response 用法对齐 */
interface SimpleResponse {
  status: number
  statusText: string
  url: string
  headers: Record<string, string | undefined>
  body: IncomingMessage
}

interface PinnedAddress {
  address: string
  family: 4 | 6
}

/** 自定义 lookup：连接时只用已校验过的地址列表，不再二次解析（防 DNS rebinding），同时保留双栈回落能力 */
function pinnedLookupFor(addresses: PinnedAddress[]): LookupFunction {
  // 优先选 IPv4（避免国内 Windows 无 IPv6 出口时单选 IPv6 连不上），all:true 时返回全部已校验地址供 Happy Eyeballs 回落
  const ordered = [...addresses].sort((a, b) => a.family - b.family)
  const first = ordered[0]!
  const fn = (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: (err: Error | null, addr: string | Array<{ address: string; family: number }>, fam?: number) => void,
  ): void => {
    if (options && options.all) callback(null, ordered.map((x) => ({ address: x.address, family: x.family })))
    else callback(null, first.address, first.family)
  }
  return fn as unknown as LookupFunction
}

/** 用 node:http/https 发一次 GET 请求；pinned 有值时固定用已校验地址连接 */
function requestWithPinnedAddress(u: URL, pinned: PinnedAddress[] | undefined, signal: AbortSignal): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = u.protocol === 'https:'
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const opts = {
      method: 'GET',
      hostname: host,
      port: u.port || (isHttps ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; PackLeader/1.0)', accept: 'text/html,application/json,text/plain,*/*' },
      ...(pinned?.length ? { lookup: pinnedLookupFor(pinned) } : {}),
      signal,
    }
    const req = (isHttps ? httpsRequest : httpRequest)(opts, (res) => {
      const headers: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(res.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
      }
      resolve({
        status: res.statusCode ?? 0,
        statusText: res.statusMessage ?? '',
        url: u.toString(),
        headers,
        body: res,
      })
    })
    req.on('error', reject)
    req.end()
  })
}

/** 流式读取响应体，达到 maxBytes 立刻停止，避免遇到大文件把整份响应全拉进内存导致 OOM */
async function readBodyCapped(res: SimpleResponse, maxBytes: number, signal?: AbortSignal): Promise<{ buf: Buffer; truncatedBytes: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  let truncatedBytes = false
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      if (buf.length === 0) continue
      const remaining = maxBytes - total
      if (buf.length > remaining) {
        if (remaining > 0) chunks.push(buf.subarray(0, remaining))
        total = maxBytes
        truncatedBytes = true
        res.body.destroy()
        break
      }
      chunks.push(buf)
      total += buf.length
    }
  } catch (e) {
    // 超时或主动中止必须往外抛，不能当成正常读完返回 exitCode: 0
    if (signal?.aborted) throw e
    /* 其余对端中途断开：把已读到的部分照常返回，由外层决定怎么报 */
  }
  return { buf: Buffer.concat(chunks, total), truncatedBytes }
}

function decodeBody(buf: Buffer, ctype: string): string {
  const m = /charset\s*=\s*["']?([a-z0-9._-]+)/i.exec(ctype)
  const charset = m?.[1]?.trim().toLowerCase()
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(buf)
    } catch {
      /* 不认识的编码回落 UTF-8 */
    }
  }
  return buf.toString('utf8')
}

/** 私有/回环/链路本地等不应被 web_fetch 访问的 IPv4 段（SSRF 防护） */
function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts as [number, number, number, number]
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10/8
  if (a === 127) return true // 回环
  if (a === 169 && b === 254) return true // 链路本地 + 云元数据 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16/12
  if (a === 192 && b === 168) return true // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64/10
  // 注意不拦 198.18/15：Clash 一类 fake-IP 代理会把这个网段当作任意域名的解析结果，
  // 拦了会让所有正常外网访问都被拒（本机就踩过）。
  if (a >= 224) return true // 组播/保留
  return false
}

/** 把 IPv6 字面量展开成 8 组 16 位整数（支持 :: 缩写与末尾内嵌 IPv4 写法） */
function expandIPv6(raw: string): number[] | null {
  let s = raw.toLowerCase().replace(/^\[|\]$/g, '')
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  // 末尾内嵌 IPv4：::ffff:127.0.0.1 或 ::127.0.0.1
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  let tail: number[] = []
  if (v4) {
    const oct = v4[1]!.split('.').map(Number)
    if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    tail = [(oct[0]! << 8) | oct[1]!, (oct[2]! << 8) | oct[3]!]
    s = s.slice(0, s.length - v4[1]!.length).replace(/:$/, '')
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const parse = (part: string): number[] | null => {
    if (!part) return []
    const out: number[] = []
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }
  const head = parse(halves[0] ?? '')
  const restOfHead = halves.length === 2 ? parse(halves[1] ?? '') : null
  if (!head) return null
  if (halves.length === 1) {
    const all = [...head, ...tail]
    return all.length === 8 ? all : null
  }
  if (!restOfHead) return null
  const missing = 8 - head.length - restOfHead.length - tail.length
  if (missing < 0) return null
  return [...head, ...new Array<number>(missing).fill(0), ...restOfHead, ...tail]
}

/** 私有/回环/链路本地等不应被 web_fetch 访问的 IPv6 段 */
function isBlockedIPv6(ip: string): boolean {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '')
  const groups = expandIPv6(s)
  if (!groups) {
    // 解析不了就保守按字符串前缀判断
    if (s === '::' || s === '::1') return true
    if (s.startsWith('fc') || s.startsWith('fd')) return true
    if (/^fe[89ab]/.test(s)) return true
    return s.startsWith('ff')
  }
  // IPv4-mapped ::ffff:a.b.c.d 与 IPv4-compatible ::a.b.c.d：按内嵌的 IPv4 判断
  const isV4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  const isV4Compat = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  if (isV4Mapped || isV4Compat) {
    const v4 = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`
    return isBlockedIPv4(v4)
  }
  // 内嵌 IPv4 的转换/隧道段：NAT64 64:ff9b::/96、6to4 2002::/16、Teredo 2001:0::/32
  // 这些地址看起来是公网 IPv6，实际连接会落到内嵌的 IPv4 上，全部按内嵌地址判断
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    const v4 = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`
    return isBlockedIPv4(v4)
  }
  if (groups[0] === 0x2002) {
    const v4 = `${groups[1]! >> 8}.${groups[1]! & 0xff}.${groups[2]! >> 8}.${groups[2]! & 0xff}`
    return isBlockedIPv4(v4)
  }
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    // Teredo 客户端 IPv4 在最后 32 位，且按位取反
    const a = ~groups[6]! & 0xffff
    const b = ~groups[7]! & 0xffff
    const v4 = `${a >> 8}.${a & 0xff}.${b >> 8}.${b & 0xff}`
    return isBlockedIPv4(v4)
  }
  if (groups.every((g) => g === 0)) return true // 未指定 ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true // 回环 ::1
  if ((groups[0]! & 0xfe00) === 0xfc00) return true // ULA fc00::/7
  if ((groups[0]! & 0xffc0) === 0xfe80) return true // 链路本地 fe80::/10
  if ((groups[0]! & 0xff00) === 0xff00) return true // 组播
  return false
}

function isBlockedIp(ip: string): boolean {
  const fam = isIP(ip)
  if (fam === 4) return isBlockedIPv4(ip)
  if (fam === 6) return isBlockedIPv6(ip)
  return false
}

function isLocalHostname(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  )
}

/** 校验结果：拒绝原因 / 已校验可用的白名单地址列表（固定给连接用，防 DNS rebinding） */
interface FetchCheck {
  deny: string | null
  /** 实际连接要用的已校验 IP 列表，空 = 交给默认解析 */
  addresses?: PinnedAddress[]
}

async function checkFetch(u: URL, opts: { allowPrivate?: boolean } = {}): Promise<FetchCheck> {
  if (opts.allowPrivate) return { deny: null }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return { deny: '缺少主机名' }
  const literal = isIP(host)
  if (literal && isBlockedIp(host)) return { deny: `主机 ${host} 属于内网/回环/保留地址` }
  if (isLocalHostname(host)) return { deny: `主机 ${host} 是本地地址` }
  if (literal) return { deny: null, addresses: [{ address: host, family: literal === 6 ? 6 : 4 }] }
  try {
    const addrs = await lookup(host, { all: true })
    const bad = addrs.find((a) => isBlockedIp(a.address))
    if (bad) return { deny: `主机 ${host} 解析到内网/回环/保留地址 ${bad.address}` }
    // 所有解析结果都已校验；连接时固定用这组地址，防止再解析一次时 DNS 反悔（rebinding）
    return {
      deny: null,
      addresses: addrs.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 })),
    }
  } catch {
    /* 解析失败交给实际连接自己报错 */
    return { deny: null }
  }
}

/**
 * 检查一个 URL 是否允许抓取；返回拒绝原因，null 表示放行。
 * 字面量 IP 与 DNS 解析结果都做校验，防止域名指向内网绕过。
 * 放行本机调试开关：环境变量 PL_WEB_ALLOW_PRIVATE=1。
 */
export async function blockedFetchReason(u: URL, opts: { allowPrivate?: boolean } = {}): Promise<string | null> {
  return (await checkFetch(u, opts)).deny
}

export function createWebTools(opts?: { getSearchConfig?: () => WebSearchSettings | undefined }): Tool[] {
  return [
    {
      name: 'web_fetch',
      description:
        '抓取一个 http(s) 网页并返回标题与正文纯文本（自动去掉 script/style/标签）。适合查文档、看 API 返回、读变更说明；返回内容过长会截断并在末尾说明。默认 30 秒超时，自动跟随重定向。只读，不改动任何东西。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要抓取的 http(s) 地址' },
          max_chars: { type: 'integer', description: '正文最多返回多少字符，默认 20000' },
          timeout_ms: { type: 'integer', description: '超时毫秒，默认 30000（最大 120000）' },
        },
        required: ['url'],
      },
      permission: 'read',
      run: async (ctx, args) => {
        const raw = String(args.url ?? '').trim()
        let parsed: URL
        try {
          parsed = new URL(raw)
        } catch {
          return { content: `无效的 URL：${raw || '（空）'}`, exitCode: 2 }
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { content: `只支持 http(s) 地址：${raw}`, exitCode: 2 }
        }
        if (parsed.username || parsed.password) {
          return { content: '禁止在 URL 中内嵌用户名或密码凭据', exitCode: 2 }
        }
        const maxChars = Math.max(500, Math.min(200_000, Number(args.max_chars) || DEFAULT_MAX_CHARS))
        const timeoutMs = Math.max(1000, Math.min(120_000, Number(args.timeout_ms) || 30_000))
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), timeoutMs)
        const onAbort = () => ac.abort()
        ctx.signal?.addEventListener('abort', onAbort)
        const allowPrivate = process.env.PL_WEB_ALLOW_PRIVATE === '1'
        try {
          const first = await checkFetch(parsed, { allowPrivate })
          if (first.deny) return { content: `[拒绝抓取] ${first.deny}（SSRF 防护；确需访问时设环境变量 PL_WEB_ALLOW_PRIVATE=1）`, exitCode: 2 }

          // 手工跟随重定向（最多 5 跳），每一跳都重新做内网校验，防「公网 302 跳内网」绕过
          let current = parsed
          let pinned = first.addresses
          let res!: SimpleResponse
          for (let hop = 1; ; hop++) {
            res = await requestWithPinnedAddress(current, pinned, ac.signal)
            const loc = res.headers['location']
            if (res.status >= 300 && res.status < 400 && loc) {
              res.body.destroy()
              if (hop > 5) return { content: `[抓取失败] ${raw}：重定向次数超过上限（5）`, exitCode: 1 }
              let nextUrl: URL
              try {
                nextUrl = new URL(loc, current)
              } catch {
                return { content: `[抓取失败] ${raw}：重定向目标地址无效 ${loc}`, exitCode: 1 }
              }
              if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
                return { content: `[拒绝抓取] 重定向到非 http(s) 地址：${nextUrl.toString()}`, exitCode: 2 }
              }
              // 调试开关只放行「入口地址」本身；重定向目标始终受检（不传 allowPrivate），
              // 防止「先放行本机、再 302 跳到内网」把开关变成万能钥匙
              const hopCheck = await checkFetch(nextUrl)
              if (hopCheck.deny) return { content: `[拒绝抓取] 重定向目标 ${hopCheck.deny}（SSRF 防护）`, exitCode: 2 }
              current = nextUrl
              pinned = hopCheck.addresses
              continue
            }
            break
          }
          const ctype = (res.headers['content-type'] ?? '').toLowerCase()
          if (isBinaryContentType(ctype)) {
            res.body.destroy()
            const len = res.headers['content-length']
            return {
              content: `HTTP ${res.status} · ${res.url}\n[不支持的二进制内容] Content-Type=${ctype}${len ? ` (${len} bytes)` : ''}，web_fetch 仅支持文本/HTML/JSON 页面。`,
              exitCode: 1,
            }
          }
          const { buf, truncatedBytes } = await readBodyCapped(res, MAX_BYTES, ac.signal)
          const body = decodeBody(buf, ctype)
          const isHtml = ctype.includes('html') || /^\s*<(!doctype|html)/i.test(body)
          const title = isHtml ? pickTitle(body) : ''
          let text = isHtml ? htmlToText(body) : body.trim()
          let truncated = ''
          if (text.length > maxChars) {
            text = text.slice(0, maxChars)
            truncated = `\n… [正文已截断，原长超过 ${maxChars} 字符；需要更多可加大 max_chars 或换更具体的页面]`
          } else if (truncatedBytes) {
            truncated = `\n… [响应体超过 ${MAX_BYTES} 字节上限，已流式截断]`
          }
          const head = [`HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''} · ${res.url}`]
          if (title) head.push(`标题：${title}`)
          if (res.status >= 400) head.push('[提示] 状态码 >= 400，这是错误响应')
          return {
            content: `${head.join('\n')}\n\n${text}${truncated}`,
            exitCode: res.status >= 400 ? 1 : 0,
          }
        } catch (e) {
          const msg = (e as Error).name === 'AbortError' ? `超时（${timeoutMs}ms）或被取消` : (e as Error).message
          return { content: `[抓取失败] ${raw}：${msg}`, exitCode: 1 }
        } finally {
          clearTimeout(timer)
          ctx.signal?.removeEventListener('abort', onAbort)
        }
      },
    },
    {
      name: 'web_search',
      description:
        '联网搜索公开资料并返回标题、链接与摘要列表（随后可用 web_fetch 抓取详情正文）。' +
        '支持 Tavily（TAVILY_API_KEY）、Exa（EXA_API_KEY）或自定义搜索端点（PL_SEARCH_URL / SearXNG）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          max_results: { type: 'integer', description: '返回条数，默认 5（1–10）' },
        },
        required: ['query'],
      },
      permission: 'read',
      tier: 'core',
      category: 'web',
      run: async (ctx, args) => {
        const query = String(args.query ?? '').trim()
        if (!query) return { content: 'query 不能为空', exitCode: 2 }
        const maxResults = Math.max(1, Math.min(10, Number(args.max_results) || 5))
        const cfg = opts?.getSearchConfig?.()
        const customUrl = process.env.PL_SEARCH_URL?.trim() || cfg?.searchUrl?.trim()
        const customKey = process.env.PL_SEARCH_API_KEY?.trim() || cfg?.searchApiKey?.trim()
        const tavilyKey = process.env.TAVILY_API_KEY?.trim() || cfg?.tavilyApiKey?.trim()
        const exaKey = process.env.EXA_API_KEY?.trim() || cfg?.exaApiKey?.trim()

        if (!customUrl && !tavilyKey && !exaKey) {
          return {
            content:
              '尚未配置联网搜索服务。可在桌面端「通用设置 → 联网搜索」中填写，或设置环境变量之一：\n' +
              '  - TAVILY_API_KEY（Tavily Search）\n' +
              '  - EXA_API_KEY（Exa Search）\n' +
              '  - PL_SEARCH_URL（自建 SearXNG 或自定义 JSON 搜索接口，可选 PL_SEARCH_API_KEY）',
            exitCode: 1,
          }
        }

        const ac = new AbortController()
        const onAbort = () => ac.abort()
        ctx.signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => ac.abort(), 25_000)
        try {
          let results: Array<{ title: string; url: string; snippet: string; siteName?: string; date?: string }> = []
          if (customUrl) {
            const isDeepSeekSearch =
              /\/v1\/tools\/search(?:$|[?#])/i.test(customUrl) || /api\.deepseek\.com/i.test(customUrl)
            const baseHeaders: Record<string, string> = {
              accept: 'application/json',
              'user-agent': 'Mozilla/5.0 (compatible; PackLeader/1.0)',
              ...(customKey ? { authorization: `Bearer ${customKey}` } : {}),
            }
            const postSearch = () =>
              fetch(customUrl, {
                method: 'POST',
                headers: { ...baseHeaders, 'content-type': 'application/json' },
                body: JSON.stringify(
                  isDeepSeekSearch
                    ? { type: 'text', query, count: maxResults, need_content: false }
                    : { query, q: query, count: maxResults, format: 'json', limit: maxResults, max_results: maxResults },
                ),
                signal: ac.signal,
              })
            let resp: Response
            if (isDeepSeekSearch) {
              // DeepSeek Search API (POST https://api.deepseek.com/v1/tools/search)
              resp = await postSearch()
            } else {
              const sep = customUrl.includes('?') ? '&' : '?'
              const target = `${customUrl}${sep}q=${encodeURIComponent(query)}&format=json&limit=${maxResults}`
              resp = await fetch(target, {
                method: 'GET',
                headers: baseHeaders,
                signal: ac.signal,
              })
              // 部分自定义搜索网关/接口仅接受 POST JSON：收到 405 时自动回退为 POST
              if (resp.status === 405) {
                resp = await postSearch()
              }
            }
            if (!resp.ok) {
              const errBody = await resp.text().catch(() => '')
              const detail = errBody.trim().slice(0, 160)
              throw new Error(`HTTP ${resp.status} (${customUrl})${detail ? `: ${detail}` : ''}`)
            }
            const data = (await resp.json()) as { results?: Array<Record<string, unknown>> }
            results = (data.results ?? []).slice(0, maxResults).map((r) => ({
              title: String(r.title ?? r.url ?? ''),
              url: String(r.url ?? ''),
              snippet: String(r.summary ?? r.content ?? r.snippet ?? r.description ?? '').slice(0, 600),
              ...(typeof r.site_name === 'string' && r.site_name.trim() ? { siteName: r.site_name.trim() } : {}),
              ...(typeof r.date === 'string' && r.date.trim() ? { date: r.date.trim().slice(0, 10) } : {}),
            }))
          } else if (tavilyKey) {
            const resp = await fetch('https://api.tavily.com/search', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ api_key: tavilyKey, query, max_results: maxResults }),
              signal: ac.signal,
            })
            if (!resp.ok) throw new Error(`Tavily HTTP ${resp.status}`)
            const data = (await resp.json()) as { results?: Array<Record<string, unknown>> }
            results = (data.results ?? []).slice(0, maxResults).map((r) => ({
              title: String(r.title ?? ''),
              url: String(r.url ?? ''),
              snippet: String(r.content ?? '').slice(0, 300),
            }))
          } else if (exaKey) {
            const resp = await fetch('https://api.exa.ai/search', {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-api-key': exaKey },
              body: JSON.stringify({ query, numResults: maxResults, contents: { text: { maxCharacters: 300 } } }),
              signal: ac.signal,
            })
            if (!resp.ok) throw new Error(`Exa HTTP ${resp.status}`)
            const data = (await resp.json()) as { results?: Array<Record<string, unknown>> }
            results = (data.results ?? []).slice(0, maxResults).map((r) => ({
              title: String(r.title ?? ''),
              url: String(r.url ?? ''),
              snippet: String(r.text ?? '').slice(0, 300),
            }))
          }
          if (!results.length) return { content: `未搜索到关于 "${query}" 的公开结果。` }
          const lines = results.map((r, i) => {
            const meta = [r.siteName, r.date].filter(Boolean).join(' · ')
            return `${i + 1}. ${r.title}${meta ? ` (${meta})` : ''}\n   URL: ${r.url}${r.snippet ? `\n   摘要: ${r.snippet}` : ''}`
          })
          return { content: `搜索 "${query}" 命中 ${results.length} 条结果：\n\n${lines.join('\n\n')}` }
        } catch (e) {
          return { content: `[搜索失败] ${(e as Error).message}`, exitCode: 1 }
        } finally {
          clearTimeout(timer)
          ctx.signal?.removeEventListener('abort', onAbort)
        }
      },
    },
  ]
}
