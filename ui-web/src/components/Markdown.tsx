import { isValidElement, memo, useDeferredValue, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { hasWebView, onShellMessage, requestFile } from '../bridge'

/** 本地图片 data URL 缓存（避免切换/重渲染时反复读盘） */
const localImgCache = new Map<string, string>()

function resolveLocalImagePath(baseDir: string, rawSrc: string): string | null {
  const s = rawSrc.trim()
  if (!s || /^(?:https?:|data:|blob:)/i.test(s)) return null
  if (/^file:\/\//i.test(s)) {
    try {
      return decodeURIComponent(s.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\')
    } catch {
      return null
    }
  }
  if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\//g, '\\')
  if (!baseDir) return null
  const cleanSrc = decodeURIComponent(s.split(/[?#]/)[0] ?? s)
  const sep = baseDir.includes('\\') ? '\\' : '/'
  const baseParts = baseDir.replace(/[\\/]+$/, '').split(/[\\/]/)
  const relParts = cleanSrc.split(/[\\/]/)
  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (baseParts.length > 1) baseParts.pop()
    } else {
      baseParts.push(part)
    }
  }
  return baseParts.join(sep)
}

function LocalMdImage({ src, alt, baseDir }: { src?: string; alt?: string; baseDir?: string }) {
  const absPath = useMemo(() => (src ? resolveLocalImagePath(baseDir ?? '', src) : null), [baseDir, src])
  const [dataUrl, setDataUrl] = useState<string | null>(() => (absPath ? (localImgCache.get(absPath) ?? null) : null))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!absPath) return
    const cached = localImgCache.get(absPath)
    if (cached) {
      setDataUrl(cached)
      return
    }
    if (!hasWebView()) return
    let active = true
    const off = onShellMessage((m) => {
      if (m.t === 'file-data' && typeof m.path === 'string' && typeof m.data === 'string') {
        if (m.path.toLowerCase() === absPath.toLowerCase()) {
          const url = `data:${String(m.mime || 'image/png')};base64,${m.data}`
          localImgCache.set(absPath, url)
          if (active) setDataUrl(url)
        }
      }
    })
    requestFile(absPath, absPath)
    return () => {
      active = false
      off()
    }
  }, [absPath])

  if (!absPath) {
    return <img src={src} alt={alt ?? ''} loading="lazy" />
  }
  if (dataUrl) {
    return <img src={dataUrl} alt={alt ?? ''} loading="lazy" />
  }
  if (failed) {
    return <span className="md-img-miss">[图片未找到: {alt || src}]</span>
  }
  // 在 WebView2 环境下等待壳读盘，不让浏览器发 https://packleader.example/... 404 请求
  if (hasWebView()) {
    return <span className="md-img-loading">{alt || src}</span>
  }
  return <img src={src} alt={alt ?? ''} loading="lazy" onError={() => setFailed(true)} />
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  let lang = ''
  let code = ''
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const m = /language-([^\s]+)/.exec(children.props.className ?? '')
    if (m) lang = m[1] ?? ''
    code = String(children.props.children ?? '').replace(/\n$/, '')
  } else {
    code = String(children ?? '')
  }
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <div className="code-card">
      <div className="code-head">
        <span className="code-lang">{lang || 'text'}</span>
        <button className="code-copy" onClick={copy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

/** 支持在右侧查看器直接打开的常见文本/代码/文档扩展名 */
const VIEWABLE_EXTS =
  'ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|cs|java|kt|kts|cpp|c|h|hpp|vue|svelte|sql|xml|yml|yaml|json|jsonc|toml|ini|env|sh|bash|ps1|psm1|bat|cmd|css|scss|less|html|htm|svg|md|markdown|txt|log|csv|rb|php|swift|gradle|properties|conf|cfg'

/** 识别代码文件+行号引用（如 Foo.java:194-209、src/host.ts:42、L222-225），给与蓝色 </> 佐证高亮 */
const CODE_REF_RE = new RegExp(
  `^(?:(?:(?:[a-zA-Z]:[\\\\/])?[\\w./\\\\-]+\\.(?:${VIEWABLE_EXTS})):(?:L?\\d+(?:[-–]L?\\d+)?)|L\\d+(?:[-–]L?\\d+)?)$`,
  'i',
)

/** 识别不带行号的文件路径行内代码（如 src/host/files.ts、README.md、E:\\path\\plan.md） */
const FILE_PATH_RE = new RegExp(
  `^(?:[a-zA-Z]:[\\\\/]|[./\\\\]*)?[\\w.-]+(?:[\\\\/][\\w.-]+)*\\.(?:${VIEWABLE_EXTS})$`,
  'i',
)

const FileChipIcon = () => (
  <svg className="md-file-ico" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M4 1.75h5.2L12.75 5.3v8.95a.75.75 0 0 1-.75.75H4a.75.75 0 0 1-.75-.75V2.5A.75.75 0 0 1 4 1.75Z"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinejoin="round"
    />
    <path d="M9 1.9V5.5h3.6" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
  </svg>
)

/** 解析 file:///path#L10-L20 或相对路径链接（如 docs/plan.md#L10）为内部文件打开请求 */
function parseFileLink(href: string): { path: string; line?: number; endLine?: number } | null {
  const trimmed = href.trim()
  if (!trimmed) return null
  if (/^(?:https?:|mailto:|tel:|#)/i.test(trimmed)) return null
  const [base, hash] = trimmed.split('#')
  const isFileProto = /^file:\/\//i.test(base!)
  if (!isFileProto && !FILE_PATH_RE.test(base!)) return null
  let line: number | undefined
  let endLine: number | undefined
  if (hash) {
    const m = /^L?(\d+)(?:[-–]L?(\d+))?$/i.exec(hash.trim())
    if (m) {
      line = Number(m[1])
      endLine = m[2] ? Number(m[2]) : line
    }
  }
  return { path: base!, line, endLine }
}

function parseCodeRef(raw: string): { path: string; line?: number; endLine?: number } | null {
  const m = /^((?:[a-zA-Z]:[\\/])?[\w./\\-]+\.[A-Za-z0-9]+):L?(\d+)(?:[-–]L?(\d+))?$/i.exec(raw.trim())
  if (!m) return null
  const line = Number(m[2])
  return { path: m[1]!, line, endLine: m[3] ? Number(m[3]) : line }
}

function openInViewer(detail: { path: string; line?: number; endLine?: number }): void {
  window.dispatchEvent(new CustomEvent('pl:open-file', { detail }))
}

/**
 * react-markdown 默认 urlTransform 会把 `file:///` 清空为 `""`，
 * 导致 `[turn.ts](file:///D:/...)` 退化成 `<a href="" target="_blank">` 而在外部浏览器打开虚拟域名。
 * 这里显式放行 `file://` 与 Windows 盘符本地路径，其余仍交给 defaultUrlTransform 过滤 javascript:/vbscript: 等危险协议。
 */
export function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (/^file:\/\//i.test(trimmed)) return trimmed
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return trimmed
  return defaultUrlTransform(url)
}

/** 提到模块顶层常量，避免每次父组件重渲染时重建数组/对象引用导致整棵 Markdown AST 重解析 */
const REMARK_PLUGINS = [remarkGfm]
const MD_COMPONENTS: Components = {
  a: ({ href, children }) => {
    const parsed = href ? parseFileLink(href) : null
    if (parsed) {
      return (
        <a
          href={href}
          className="md-file-link"
          title="点击在右侧查看器中打开"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openInViewer(parsed)
          }}
        >
          <FileChipIcon />
          <span>{children}</span>
        </a>
      )
    }
    if (!href || !href.trim()) {
      return <span>{children}</span>
    }
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  },
  code: ({ className, children, ...rest }) => {
    // 代码块内的 <code> 带 language-* class，或包含换行；只对行内代码检测文件/行号引用
    const raw = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : ''
    const trimmed = raw.trim()
    if (!className && trimmed && !raw.includes('\n')) {
      if (CODE_REF_RE.test(trimmed)) {
        const ref = parseCodeRef(trimmed)
        return (
          <code
            className={`md-code-ref${ref ? ' clickable' : ''}`}
            title={ref ? '点击在右侧查看器中打开并定位到该行' : undefined}
            onClick={ref ? () => openInViewer(ref) : undefined}
            {...rest}
          >
            <span className="md-code-ref-ico" aria-hidden>
              &lt;/&gt;
            </span>
            {trimmed}
          </code>
        )
      }
      if (!trimmed.includes('://') && FILE_PATH_RE.test(trimmed)) {
        return (
          <code
            className="md-file-chip"
            title={`点击在右侧查看器中打开 ${trimmed}`}
            onClick={() => openInViewer({ path: trimmed })}
            {...rest}
          >
            <FileChipIcon />
            <span>{trimmed}</span>
          </code>
        )
      }
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  },
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
}

function MarkdownView({ text, streaming = false, baseDir }: { text: string; streaming?: boolean; baseDir?: string }) {
  // 流式输出时用 React 19 useDeferredValue 让出高优先级交互（滚动/输入/点击），完成后立即渲染最终文本
  const deferred = useDeferredValue(text)
  const rendered = streaming ? deferred : text
  const components = useMemo<Components>(
    () =>
      baseDir
        ? {
            ...MD_COMPONENTS,
            img: ({ src, alt }) => <LocalMdImage src={src} alt={alt} baseDir={baseDir} />,
          }
        : MD_COMPONENTS,
    [baseDir],
  )
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} urlTransform={safeMarkdownUrlTransform}>
        {rendered}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownView)
