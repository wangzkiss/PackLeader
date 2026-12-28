import { useEffect, useRef, useState } from 'react'
import type { LiveFile } from '../types'
import { stripAttachmentBlock, UserMessageAttachments } from './UserMessageAttachments'

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

const INJECTED_PREFIX_RE = /^\[(?:PackLeader 长期记忆与项目上下文|前序会话压缩摘要|此前对话记录（)/
const USER_REQ_SEP = '\n\n[用户请求]\n'

/** 兼容历史旧会话：将早期落盘在 user/message 中的记忆注入前缀与真实用户提问拆开 */
function splitInjectedContext(text: string): { injected: string; body: string } {
  if (!INJECTED_PREFIX_RE.test(text)) return { injected: '', body: text }
  const idx = text.lastIndexOf(USER_REQ_SEP)
  if (idx < 0) return { injected: '', body: text }
  return {
    injected: text.slice(0, idx).trim(),
    body: text.slice(idx + USER_REQ_SEP.length),
  }
}

export function UserBubble({
  text,
  files,
  fileUrls,
  onPreview,
  onRetry,
  onEdit,
  onFork,
  turn,
  disabled,
}: {
  text: string
  files?: LiveFile[]
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
  onRetry?: (text: string) => void
  onEdit?: (text: string) => void
  onFork?: () => void
  turn?: number
  disabled?: boolean
}) {
  const cleanText = stripAttachmentBlock(text)
  const { injected, body } = splitInjectedContext(cleanText)
  const trimmed = body.trim()
  const [copied, setCopied] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  if (!trimmed && !(files?.length ?? 0)) return null

  const handleCopy = async () => {
    if (!trimmed) return
    const ok = await copyText(trimmed)
    if (!ok) return
    setCopied(true)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="user-row">
      {trimmed && (
        <div className={`user-actions${copied ? ' pinned' : ''}`} role="toolbar" aria-label="问题操作">
          <button
            type="button"
            className={`user-act-btn${copied ? ' done' : ''}`}
            title={copied ? '已复制' : '复制'}
            aria-label={copied ? '已复制' : '复制问题'}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path
                  d="M3.2 8.4 6.4 11.6 12.8 4.8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
                <path
                  d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4V9A1.5 1.5 0 0 0 4 10.5H5.5"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
              </svg>
            )}
          </button>
          {onRetry && (
            <button
              type="button"
              className="user-act-btn"
              title={disabled ? '对话运行中，暂不可重发' : '重新发送'}
              aria-label="重新发送"
              disabled={disabled}
              onClick={() => onRetry(trimmed)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path
                  d="M13 8a5 5 0 1 1-1.35-3.42M13 3v2.6h-2.6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {onEdit && (
            <button
              type="button"
              className="user-act-btn"
              title="填入输入框编辑"
              aria-label="填入输入框编辑"
              onClick={() => onEdit(trimmed)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path
                  d="M11.3 2.5a1.55 1.55 0 0 1 2.2 2.2L6 12.2l-3.1.9.9-3.1 7.5-7.5Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {onFork && (
            <button
              type="button"
              className="user-act-btn"
              title={turn ? `从第 ${turn} 轮分叉出新会话` : '从此处分叉出新会话'}
              aria-label="从此处分叉"
              onClick={onFork}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <circle cx="4.5" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
                <circle cx="4.5" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
                <circle cx="11.5" cy="5.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
                <path
                  d="M4.5 5.1V10.9M11.5 7.1C11.5 9.3 9.5 10 4.5 10"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
        </div>
      )}
      <div className="user-bubble">
        {injected && (
          <div style={{ marginBottom: trimmed ? 6 : 0 }}>
            <button
              type="button"
              onClick={() => setCtxOpen((v) => !v)}
              style={{
                border: 'none',
                background: 'rgba(255,255,255,0.06)',
                color: 'var(--fg-muted, rgba(255,255,255,0.65))',
                fontSize: 11.5,
                padding: '2px 8px',
                borderRadius: 6,
                cursor: 'pointer',
              }}
            >
              {ctxOpen ? '▾' : '▸'} 已注入项目记忆与上下文（{injected.length} 字）
            </button>
            {ctxOpen && (
              <pre
                style={{
                  margin: '6px 0 0',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'rgba(0,0,0,0.22)',
                  fontSize: 11.5,
                  lineHeight: 1.5,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  color: 'var(--fg-muted, rgba(255,255,255,0.72))',
                  maxHeight: 240,
                  overflowY: 'auto',
                }}
              >
                {injected}
              </pre>
            )}
          </div>
        )}
        {trimmed && <div className="user-text">{body}</div>}
        <UserMessageAttachments files={files} fileUrls={fileUrls} onPreview={onPreview} />
      </div>
    </div>
  )
}
