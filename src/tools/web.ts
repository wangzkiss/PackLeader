/**
 * web_fetch：抓一个 http(s) 页面并转成便于阅读的纯文本（去掉 script/style/标签）。
 * 不需要 API key；给模型补上「查网页」这一块（之前只能靠 shell 跑 curl，Windows 引号编码都是坑）。
 */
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

/** 流式读取响应体，达到 maxBytes 立刻取消读取，避免遇到大文件把整份响应全拉进内存导致 OOM */
async function readBodyCapped(res: Response, maxBytes: number): Promise<{ buf: Buffer; truncatedBytes: boolean }> {
  const body = res.body
  if (!body) {
    const ab = await res.arrayBuffer()
    const raw = Buffer.from(ab)
    return raw.length > maxBytes ? { buf: raw.subarray(0, maxBytes), truncatedBytes: true } : { buf: raw, truncatedBytes: false }
  }
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  let truncatedBytes = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining))
        total = maxBytes
        truncatedBytes = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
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

export function createWebTools(): Tool[] {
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
        try {
          const res = await fetch(parsed.toString(), {
            redirect: 'follow',
            signal: ac.signal,
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; PackLeader/1.0)', accept: 'text/html,application/json,text/plain,*/*' },
          })
          const ctype = (res.headers.get('content-type') ?? '').toLowerCase()
          if (isBinaryContentType(ctype)) {
            await res.body?.cancel().catch(() => {})
            const len = res.headers.get('content-length')
            return {
              content: `HTTP ${res.status} · ${res.url}\n[不支持的二进制内容] Content-Type=${ctype}${len ? ` (${len} bytes)` : ''}，web_fetch 仅支持文本/HTML/JSON 页面。`,
              exitCode: 1,
            }
          }
          const { buf, truncatedBytes } = await readBodyCapped(res, MAX_BYTES)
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
  ]
}
