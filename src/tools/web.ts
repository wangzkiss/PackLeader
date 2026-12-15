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

export function htmlToText(html: string): string {
  let s = html
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
  // 块级标签换行，行内标签直接去掉
  s = s.replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|ul|ol|table|pre|blockquote)[^>]*>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  s = s.replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
  s = s.replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
  s = s.replace(/&([a-z]+);/gi, (m, n) => ENTITIES[String(n).toLowerCase()] ?? m)
  s = s.replace(/[ \t\u00a0]+/g, ' ')
  s = s.replace(/\n\s*\n\s*\n+/g, '\n\n')
  return s.trim()
}

export function pickTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return m ? htmlToText(m[1]).replace(/\s+/g, ' ').slice(0, 200) : ''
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
        if (!/^https?:\/\//i.test(raw)) return { content: `只支持 http(s) 地址：${raw || '（空）'}`, exitCode: 2 }
        const maxChars = Math.max(500, Math.min(200_000, Number(args.max_chars) || DEFAULT_MAX_CHARS))
        const timeoutMs = Math.max(1000, Math.min(120_000, Number(args.timeout_ms) || 30_000))
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), timeoutMs)
        const onAbort = () => ac.abort()
        ctx.signal?.addEventListener('abort', onAbort)
        try {
          const res = await fetch(raw, {
            redirect: 'follow',
            signal: ac.signal,
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; PackLeader/1.0)', accept: 'text/html,application/json,text/plain,*/*' },
          })
          const ctype = (res.headers.get('content-type') ?? '').toLowerCase()
          const buf = Buffer.from(await res.arrayBuffer())
          const sliced = buf.length > MAX_BYTES ? buf.subarray(0, MAX_BYTES) : buf
          const body = sliced.toString('utf8')
          const isHtml = ctype.includes('html') || /^\s*<(!doctype|html)/i.test(body)
          const title = isHtml ? pickTitle(body) : ''
          let text = isHtml ? htmlToText(body) : body.trim()
          let truncated = ''
          if (text.length > maxChars) {
            text = text.slice(0, maxChars)
            truncated = `\n… [正文已截断，原长超过 ${maxChars} 字符；需要更多可加大 max_chars 或换更具体的页面]`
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