import { useState } from 'react'

const oneLine = (s: string, max = 80): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** 思考条：默认只留一行摘要，点开看整段 */
export function ThinkingBar({ text, running }: { text: string; running?: boolean }) {
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className={`think-bar${open ? ' open' : ''}`}>
      <button className="think-head" onClick={() => setOpen(!open)}>
        <span className="think-icon" aria-hidden>
          <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
            <rect x="3" y="3" width="12" height="12" rx="2.4" stroke="currentColor" strokeWidth="1.25" transform="rotate(45 9 9)" />
            <rect x="3" y="3" width="12" height="12" rx="2.4" stroke="currentColor" strokeWidth="1.25" />
            <rect x="7.6" y="7.6" width="2.8" height="2.8" rx="0.7" fill="currentColor" />
          </svg>
        </span>
        <span className="think-label">思考</span>
        <span className={`think-summary${running ? ' live' : ''}`}>{oneLine(text, 120)}</span>
        <span className="think-chev">{open ? '▾' : '▸'}</span>
      </button>
      {open && <pre className="think-body">{text}</pre>}
    </div>
  )
}