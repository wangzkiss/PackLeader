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

/* ---------------- 英语音标 chip + 试听发音 ---------------- */

/** 行内 code 命中音标时改用这个不可见前缀传递「词 + 音标」，交给 code 组件渲染成可点发音的 chip */
const PHONETIC_MARK = '\u0001PLPHONETIC\u0001'
const IPA_SEP = '\u0002'

/** 音标形状：/…/ 包裹，内部不含斜杠与换行 */
const IPA_RE = /^\/[^/\n]{1,48}\/$/
/** 普通文本中的行内音标：排除 URL/路径粘连，仍需命中 IPA_CHAR_RE */
const INLINE_IPA_RE = /(?<![A-Za-z0-9_:])\/([^/\n]{1,48})\//g
/** 至少含一个 IPA 专用字符，避免把 /docs/ 这类路径当音标 */
const IPA_CHAR_RE = /[ˈˌəɪʊʌɜːθðʃʒŋɒæɑɔɛɡɹɾɫɦɯøœɐɘɵɤ]/
/** 英文单词（含连字符/撇号） */
const EN_WORD_RE = /[A-Za-z][A-Za-z'’-]*/g

interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
  data?: { hProperties?: Record<string, unknown> }
}

function mdastText(node: MdastNode): string {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(mdastText).join('')
}

/** 音标前面紧挨着的英文单词（通常写在 **bandwidth** 这类加粗里），顺带给那个加粗套上词条样式 */
function findWordBefore(kids: MdastNode[], idx: number): { word: string; node: MdastNode } | null {
  for (let i = idx - 1, steps = 0; i >= 0 && steps < 3; i--, steps++) {
    const sib = kids[i]!
    if (sib.type === 'break' || sib.type === 'html') continue
    if (!['text', 'strong', 'emphasis', 'delete'].includes(sib.type)) continue
    const text = mdastText(sib).trim()
    if (!text) continue
    const matches = text.match(EN_WORD_RE)
    const word = matches?.[matches.length - 1]?.replace(/['’-]+$/, '') ?? ''
    if (word.length < 2 || word.length > 24) continue
    // 只有「节点里除了这个词（可带 1. 这类序号、标点）没别的内容」时才算词条，
    // 避免把整句音标前面的说明文字当成单词
    const rest = text.replace(word, '').replace(/[\s\d.\-–—:：]/g, '')
    if (rest) continue
    return { word, node: sib }
  }
  return null
}

/** remark 插件：把行内代码或普通文本中的 `/ˈbændwɪdθ/` 音标标记化，并给紧邻词条加 md-word */
function remarkPhonetics() {
  return (tree: MdastNode): void => {
    const visit = (node: MdastNode): void => {
      const kids = node.children
      if (!kids) return
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i]!
        if (k.type === 'inlineCode' && typeof k.value === 'string') {
          const ipa = k.value.trim()
          if (IPA_RE.test(ipa) && IPA_CHAR_RE.test(ipa)) {
            const hit = findWordBefore(kids, i)
            if (hit && hit.node.type === 'strong') {
              hit.node.data = { ...hit.node.data, hProperties: { ...hit.node.data?.hProperties, className: 'md-word' } }
            }
            kids[i] = { type: 'inlineCode', value: `${PHONETIC_MARK}${hit?.word ?? ''}${IPA_SEP}${ipa}` }
            continue
          }
        }
        if (k.type === 'text' && typeof k.value === 'string' && k.value.includes('/')) {
          const raw = k.value
          INLINE_IPA_RE.lastIndex = 0
          const parts: MdastNode[] = []
          let last = 0
          let matched = false
          for (let m = INLINE_IPA_RE.exec(raw); m; m = INLINE_IPA_RE.exec(raw)) {
            const inner = m[1] ?? ''
            if (!IPA_CHAR_RE.test(inner)) continue
            matched = true
            if (m.index > last) {
              parts.push({ type: 'text', value: raw.slice(last, m.index) })
            }
            parts.push({ type: 'inlineCode', value: `${PHONETIC_MARK}${IPA_SEP}${m[0]}` })
            last = m.index + m[0].length
          }
          if (matched) {
            if (last < raw.length) {
              parts.push({ type: 'text', value: raw.slice(last) })
            }
            kids.splice(i, 1, ...parts)
            // 逐个为刚拆出的音标节点补齐前面的英文单词
            for (let j = i; j < i + parts.length; j++) {
              const p = kids[j]!
              if (p.type === 'inlineCode' && typeof p.value === 'string' && p.value.startsWith(`${PHONETIC_MARK}${IPA_SEP}`)) {
                const ipa = p.value.slice(PHONETIC_MARK.length + IPA_SEP.length)
                const hit = findWordBefore(kids, j)
                if (hit && hit.node.type === 'strong') {
                  hit.node.data = { ...hit.node.data, hProperties: { ...hit.node.data?.hProperties, className: 'md-word' } }
                }
                p.value = `${PHONETIC_MARK}${hit?.word ?? ''}${IPA_SEP}${ipa}`
              }
            }
            i += parts.length - 1
            continue
          }
        }
        visit(k)
      }
    }
    visit(tree)
  }
}

let activeWordAudio: HTMLAudioElement | null = null

function stopWordAudio(): void {
  if (activeWordAudio) {
    try {
      activeWordAudio.pause()
    } catch {
      /* 忽略 */
    }
    activeWordAudio = null
  }
  try {
    window.speechSynthesis?.cancel()
  } catch {
    /* 忽略 */
  }
}

/** 系统 TTS 兜底（在线词典音频拿不到时） */
function speakWithTts(word: string, finish: () => void): void {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
    finish()
    return
  }
  const u = new SpeechSynthesisUtterance(word)
  u.lang = 'en-US'
  u.rate = 0.92
  const voice = synth.getVoices().find((v) => /^en[-_](US|GB|AU)/i.test(v.lang))
  if (voice) u.voice = voice
  u.onend = finish
  u.onerror = finish
  synth.speak(u)
  window.setTimeout(finish, 6000)
}

/** 朗读英文单词：优先有道在线真人发音（美音），失败回落系统 TTS */
function speakWord(word: string, finish: () => void): void {
  stopWordAudio()
  let done = false
  let fellBack = false
  const end = (): void => {
    if (done) return
    done = true
    finish()
  }
  const fallback = (): void => {
    if (done || fellBack) return
    fellBack = true
    speakWithTts(word, end)
  }
  try {
    const audio = new Audio(`https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(word)}&type=2`)
    activeWordAudio = audio
    audio.onended = () => {
      if (activeWordAudio === audio) activeWordAudio = null
      end()
    }
    audio.onerror = fallback
    const p = audio.play()
    if (p && typeof p.catch === 'function') p.catch(fallback)
    window.setTimeout(() => {
      // 极少数情况下 onended/onerror 都不触发，这里兜底把播放态收回去
      if (!done && activeWordAudio === audio && audio.readyState === 0) fallback()
    }, 4000)
  } catch {
    fallback()
  }
}

const SpeakerIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path d="M8.6 2.9 5.2 5.6H3.1v4.8h2.1l3.4 2.7V2.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path
      d="M10.9 5.7c.8.6 1.2 1.4 1.2 2.3s-.4 1.7-1.2 2.3"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
  </svg>
)

/** 音标 chip：显示音标，右侧带喇叭按钮试听单词发音 */
function PhoneticChip({ word, ipa }: { word: string; ipa: string }) {
  const [playing, setPlaying] = useState(false)
  return (
    <span className="md-phonetic" data-word={word || undefined}>
      <span className="md-phonetic-ipa">{ipa}</span>
      {word && (
        <button
          type="button"
          className={`md-phonetic-play${playing ? ' playing' : ''}`}
          title={`试听发音：${word}`}
          aria-label={`试听 ${word} 的发音`}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (playing) {
              stopWordAudio()
              setPlaying(false)
              return
            }
            setPlaying(true)
            speakWord(word, () => setPlaying(false))
          }}
        >
          <SpeakerIcon />
        </button>
      )}
    </span>
  )
}

/** 提到模块顶层常量，避免每次父组件重渲染时重建数组/对象引用导致整棵 Markdown AST 重解析 */
const REMARK_PLUGINS = [remarkGfm, remarkPhonetics]
const MD_COMPONENTS: Components = {
  strong: ({ className, children }) => <strong className={className}>{children}</strong>,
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
    if (!className && trimmed.startsWith(PHONETIC_MARK)) {
      const [word = '', ipa = ''] = trimmed.slice(PHONETIC_MARK.length).split(IPA_SEP)
      return <PhoneticChip word={word} ipa={ipa} />
    }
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
