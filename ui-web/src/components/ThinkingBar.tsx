import { useEffect, useRef, useState } from 'react'
import { formatDuration } from '../timeline'

const oneLine = (s: string, max = 120): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

const tailPreview = (s: string, max = 120): string => {
  const lines = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  return oneLine(last || s, max)
}

/** 思考条：实时思考时展示最新滚动预览与计时，结束后收为紧凑单行，点击展开全文 */
export function ThinkingBar({
  text,
  running,
  ms = 0,
  startedAt,
  step,
  defaultOpen = false,
}: {
  text: string
  running?: boolean
  ms?: number
  startedAt?: number
  step?: number
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [now, setNow] = useState(() => Date.now())
  const liveRef = useRef<HTMLPreElement>(null)
  const fullRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (!running || !startedAt) return
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [running, startedAt])

  useEffect(() => {
    if (!running) return
    const el = open ? fullRef.current : liveRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text, running, open])

  if (!text.trim()) return null

  const liveMs = running && startedAt ? Math.max(ms, now - startedAt) : ms
  const dur = formatDuration(liveMs)
  const label = running ? '思考中' : '思考'
  const summary = running ? tailPreview(text, 100) : oneLine(text, 120)

  return (
    <div className={`think-bar${open ? ' open' : ''}${running ? ' live' : ''}`}>
      <button className="think-head" onClick={() => setOpen((v) => !v)}>
        <span className={`think-icon${running ? ' pulse' : ''}`} aria-hidden>
          <svg width="15" height="15" viewBox="0 0 18 18" fill="none">
            <rect x="3" y="3" width="12" height="12" rx="2.4" stroke="currentColor" strokeWidth="1.25" transform="rotate(45 9 9)" />
            <rect x="3" y="3" width="12" height="12" rx="2.4" stroke="currentColor" strokeWidth="1.25" />
            <rect x="7.6" y="7.6" width="2.8" height="2.8" rx="0.7" fill="currentColor" />
          </svg>
        </span>
        <span className="think-label">{label}</span>
        {dur && <span className="think-dur">{dur}</span>}
        {step && step > 1 && !running && <span className="think-step">第 {step} 步</span>}
        <span className={`think-summary${running ? ' live' : ''}`}>{summary}</span>
        <span className="think-chev">{open ? '▾' : '▸'}</span>
      </button>
      {running && !open && (
        <pre ref={liveRef} className="think-live-preview" onClick={() => setOpen(true)} title="点击展开完整思考">
          {text}
        </pre>
      )}
      {open && (
        <pre ref={fullRef} className="think-body">
          {text}
        </pre>
      )}
    </div>
  )
}
