import { useState } from 'react'
import type { Approval, DiffPreview, Question } from '../types'

/** 默认显示多少行 diff：够看清改了什么，又不让卡片把发送框顶走 */
const DIFF_HEAD_LINES = 18

const lineKind = (l: string): string => {
  if (l.startsWith('@@')) return 'hunk'
  if (l.startsWith('+')) return 'plus'
  if (l.startsWith('-')) return 'minus'
  return 'ctx'
}

/**
 * 审批卡上的改动预览。
 * 目的很具体：让人能看见"这一下到底改了哪几行"，而不是凭一个文件路径按允许。
 */
function DiffBlock({ d }: { d: DiffPreview }) {
  const [open, setOpen] = useState(false)
  // ---/+++ 头的信息已经在下面这行摘要里了，正文里再显示一遍只是噪声
  const body = d.text.split('\n').filter((l) => l && !l.startsWith('---') && !l.startsWith('+++'))
  const shown = open ? body : body.slice(0, DIFF_HEAD_LINES)
  const rest = body.length - shown.length

  return (
    <div className="ap-diff">
      <div className="ap-diff-head">
        <span className={`ap-diff-tag${d.created ? ' new' : ''}`}>{d.created ? '新建' : '修改'}</span>
        <code className="ap-diff-path" title={d.path}>
          {d.path}
        </code>
        {d.added > 0 && <span className="ap-diff-add">+{d.added}</span>}
        {d.removed > 0 && <span className="ap-diff-del">−{d.removed}</span>}
        {d.note && <span className="ap-diff-note">{d.note}</span>}
      </div>
      {body.length > 0 ? (
        <div className="ap-diff-body">
          {shown.map((l, i) => (
            <div key={`${i}-${l.slice(0, 12)}`} className={`ap-diff-line ${lineKind(l)}`}>
              {l || ' '}
            </div>
          ))}
        </div>
      ) : (
        <div className="ap-diff-empty">{d.note ?? '没有内容差异（只改了权限或时间戳类信息）'}</div>
      )}
      {rest > 0 && (
        <button type="button" className="ap-diff-more" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : `展开剩余 ${rest} 行`}
        </button>
      )}
    </div>
  )
}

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
      {a.diff ? <DiffBlock d={a.diff} /> : a.detail ? <pre className="ask-detail">{a.detail}</pre> : null}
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