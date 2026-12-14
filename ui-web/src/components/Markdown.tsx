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

/** 提到模块顶层常量，避免每次父组件重渲染时重建数组/对象引用导致整棵 Markdown AST 重解析 */
const REMARK_PLUGINS = [remarkGfm]
const MD_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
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
