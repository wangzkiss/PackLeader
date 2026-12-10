import { useState } from 'react'
import type { Approval, Question } from '../types'

export function ApprovalCard({
  a,
  onDecide,
}: {
  a: Approval
  onDecide: (decision: 'allowed-once' | 'allowed-session' | 'denied') => void
}) {
  return (
    <div className="ask-card approval">
      <div className="ask-head">
        <span className="ask-badge">需要确认</span>
        <code className="ask-tool">{a.tool}</code>
      </div>
      {a.reason && <div className="ask-reason">{a.reason}</div>}
      {a.detail && <pre className="ask-detail">{a.detail}</pre>}
      <div className="ask-actions">
        <button type="button" className="ok" onClick={() => onDecide('allowed-once')}>
          允许一次
        </button>
        <button type="button" className="session" onClick={() => onDecide('allowed-session')}>
          本会话允许
        </button>
        <button type="button" className="no" onClick={() => onDecide('denied')}>
          拒绝
        </button>
      </div>
    </div>
  )
}

export function QuestionCard({ q, onAnswer }: { q: Question; onAnswer: (value: string | null) => void }) {
  const [custom, setCustom] = useState('')
  const submitCustom = () => {
    const v = custom.trim()
    if (!v) return
    onAnswer(v)
    setCustom('')
  }

  return (
    <div className="ask-card question">
      <div className="ask-head">
        <span className="ask-badge">提问</span>
        <span className="ask-sub">请选择一项，或直接补充回答</span>
        <button type="button" className="ask-skip" onClick={() => onAnswer(null)}>
          跳过
        </button>
      </div>
      <div className="ask-reason">{q.question}</div>
      {q.options.length > 0 && (
        <div className="ask-options" role="list">
          {q.options.map((o, idx) => (
            <button key={`${idx}-${o}`} type="button" className="ask-opt" role="listitem" onClick={() => onAnswer(o)}>
              <span className="ask-opt-idx">{idx + 1}</span>
              <span className="ask-opt-text">{o}</span>
              <span className="ask-opt-arrow" aria-hidden>
                →
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="ask-custom-row">
        <input
          type="text"
          className="ask-custom-input"
          value={custom}
          placeholder="其他补充回答（Enter 提交）…"
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submitCustom()
            }
          }}
        />
        <button type="button" className="ask-custom-send" disabled={!custom.trim()} onClick={submitCustom}>
          提交
        </button>
      </div>
    </div>
  )
}