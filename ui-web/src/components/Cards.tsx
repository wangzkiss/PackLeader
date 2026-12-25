import { useState } from 'react'
import type { Approval, DiffPreview, PlanRecordPayload, Question } from '../types'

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

function suggestRuleExpr(a: Approval): string {
  const detail = (a.detail ?? '').trim()
  if (a.tool === 'shell' && detail) {
    const firstLine = detail.split(/\r?\n/)[0]?.trim() ?? ''
    const parts = firstLine.split(/\s+/).filter(Boolean)
    if (parts.length >= 2) return `shell(${parts[0]} ${parts[1]}*)`
    if (parts.length === 1) return `shell(${parts[0]}*)`
  }
  if (a.diff?.path) {
    return `${a.tool}(${a.diff.path})`
  }
  return `${a.tool}(*)`
}

export function ApprovalCard({
  a,
  onDecide,
  onAllowRule,
}: {
  a: Approval
  onDecide: (decision: 'allowed-once' | 'allowed-session' | 'denied') => void
  onAllowRule?: (expr: string) => void
}) {
  const ruleExpr = suggestRuleExpr(a)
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
        {onAllowRule && (
          <button
            type="button"
            className="session"
            title={`将 ${ruleExpr} 永久加入当前项目 .packleader/permissions.json 白名单`}
            onClick={() => onAllowRule(ruleExpr)}
          >
            记住同类规则
          </button>
        )}
        <button type="button" className="no" onClick={() => onDecide('denied')}>
          拒绝
        </button>
      </div>
    </div>
  )
}

export function PlanCard({
  plan,
  onApprove,
  onDismiss,
}: {
  plan: PlanRecordPayload
  onApprove: (targetMode: 'guarded' | 'full') => void
  onDismiss: () => void
}) {
  return (
    <div className="ask-card approval plan-card">
      <div className="ask-head">
        <span className="ask-badge">审阅计划</span>
        <code className="ask-tool">{plan.title}</code>
        <span className="ask-sub">{plan.steps.length} 步 · {plan.files.length} 文件</span>
      </div>
      {plan.goal && <div className="ask-reason">{plan.goal}</div>}
      <div className="ap-diff">
        {plan.files.length > 0 && (
          <div className="ap-diff-head">
            <span className="ap-diff-tag">涉及文件</span>
            <code className="ap-diff-path">{plan.files.join(', ')}</code>
          </div>
        )}
        <div className="ap-diff-body">
          {plan.steps.map((step, i) => (
            <div key={`${i}-${step.slice(0, 12)}`} className="ap-diff-line ctx">
              {i + 1}. {step}
            </div>
          ))}
          {plan.verification && (
            <div className="ap-diff-line plus">验证：{plan.verification}</div>
          )}
        </div>
      </div>
      <div className="ask-actions">
        <button type="button" className="ok" onClick={() => onApprove('guarded')}>
          批准并执行（工作区内修改）
        </button>
        <button type="button" className="session" onClick={() => onApprove('full')}>
          批准并全自动执行
        </button>
        <button type="button" className="no" onClick={onDismiss}>
          暂不执行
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