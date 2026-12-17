import { isValidElement, memo, useDeferredValue, useState } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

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

/** 识别代码文件+行号引用（如 Foo.java:194-209、src/host.ts:42、L222-225），给与蓝色 </> 佐证高亮 */
const CODE_REF_RE =
  /^(?:(?:[\w./\\-]+\.(?:java|ts|tsx|js|jsx|py|go|rs|cs|cpp|c|h|hpp|vue|sql|xml|yml|yaml|json|sh|ps1|css|html|md|kt|rb|php)):(?:L?\d+(?:[-–]L?\d+)?)|L\d+(?:[-–]L?\d+)?)$/

/** 解析 file:///path#L10-L20 或 path:10-20 为内部文件打开请求 */
function parseFileLink(href: string): { path: string; line?: number; endLine?: number } | null {
  if (!/^file:\/\//i.test(href)) return null
  const [base, hash] = href.split('#')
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
  const m = /^([\w./\\-]+\.[A-Za-z0-9]+):L?(\d+)(?:[-–]L?(\d+))?$/i.exec(raw.trim())
  if (!m) return null
  const line = Number(m[2])
  return { path: m[1]!, line, endLine: m[3] ? Number(m[3]) : line }
}

function openInViewer(detail: { path: string; line?: number; endLine?: number }): void {
  window.dispatchEvent(new CustomEvent('pl:open-file', { detail }))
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
          title="在右侧查看器中打开"
          onClick={(e) => {
            e.preventDefault()
            openInViewer(parsed)
          }}
        >
          {children}
        </a>
      )
    }
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  },
  code: ({ className, children, ...rest }) => {
    // 代码块内的 <code> 带 language-* class，或包含换行；只对行内代码检测文件行号引用
    const raw = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : ''
    if (!className && raw && !raw.includes('\n') && CODE_REF_RE.test(raw.trim())) {
      const ref = parseCodeRef(raw.trim())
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
          {raw.trim()}
        </code>
      )
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  },
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
}

function MarkdownView({ text, streaming = false }: { text: string; streaming?: boolean }) {
  // 流式输出时用 React 19 useDeferredValue 让出高优先级交互（滚动/输入/点击），完成后立即渲染最终文本
  const deferred = useDeferredValue(text)
  const rendered = streaming ? deferred : text
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
        {rendered}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownView)
