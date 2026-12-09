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
        <code>{a.tool}</code>
      </div>
      {a.reason && <div className="ask-reason">{a.reason}</div>}
      {a.detail && <pre className="ask-detail">{a.detail}</pre>}
      <div className="ask-actions">
        <button className="ok" onClick={() => onDecide('allowed-once')}>
          允许一次
        </button>
        <button className="session" onClick={() => onDecide('allowed-session')}>
          本会话允许
        </button>
        <button className="no" onClick={() => onDecide('denied')}>
          拒绝
        </button>
      </div>
    </div>
  )
}

export function QuestionCard({ q, onAnswer }: { q: Question; onAnswer: (value: string | null) => void }) {
  return (
    <div className="ask-card question">
      <div className="ask-head">
        <span className="ask-badge">提问</span>
      </div>
      <div className="ask-reason">{q.question}</div>
      <div className="ask-options">
        {q.options.map((o) => (
          <button key={o} onClick={() => onAnswer(o)}>
            {o}
          </button>
        ))}
        <button className="skip" onClick={() => onAnswer(null)}>
          跳过
        </button>
      </div>
    </div>
  )
}