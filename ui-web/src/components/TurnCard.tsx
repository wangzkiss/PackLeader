import { memo, useMemo, useState } from 'react'
import type { RawEvent, SessionTurn, TodoItem, ToolImage, ToolRow } from '../types'
import { Markdown } from './Markdown'
import { ThinkingBar } from './ThinkingBar'
import { ToolGroup } from './ToolGroup'
import { TodoCard } from './TodoCard'

const mmss = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor(s / 60) % 60
  const sec = s % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

const statusText = (status: string): string => {
  switch (status) {
    case 'done':
      return '已完成'
    case 'error':
      return '出错'
    case 'cancelled':
      return '已中断'
    case 'max-steps':
      return '步数用尽'
    case 'running':
      return '未收尾'
    default:
      return status
  }
}

interface StepModel {
  n: number
  reasoning: string
  text: string
  tools: ToolRow[]
}

interface DetailModel {
  steps: StepModel[]
  approvals: Array<{ tool: string; decision: string }>
  verifies: Array<{ ok: boolean; label: string }>
  memories: string[]
}

const argsSummary = (name: string, args: unknown): string => {
  const a = (args ?? {}) as Record<string, unknown>
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string) : '')
  if (name === 'todo_write') return '维护执行方案'
  if (name === 'read' || name === 'write' || name === 'edit' || name === 'list' || name === 'stat' || name === 'hash' || name === 'outline') {
    const path = str('path')
    const line = a.start_line ?? a.line ?? a.start
    return path && line ? `${path}:${line}` : path
  }
  if (name === 'grep') return [str('pattern'), str('path')].filter(Boolean).join(' · ')
  if (name === 'glob') return str('pattern')
  if (name === 'find') return str('name') || str('pattern')
  if (name === 'shell') return str('cmd') || str('command')
  if (name === 'screenshot') return str('target') || 'screen'
  if (name === 'remember') return String(a.text ?? '').slice(0, 80)
  try {
    const raw = JSON.stringify(a)
    return raw === '{}' ? '' : raw.slice(0, 120)
  } catch {
    return ''
  }
}

const buildDetail = (events: RawEvent[]): DetailModel => {
  const results = new Map<string, { ok: boolean; content: string; ms: number; images?: ToolImage[] }>()
  for (const e of events) {
    if (e.kind === 'tool/result') {
      const images = Array.isArray(e.images) ? (e.images as ToolImage[]) : undefined
      results.set(String(e.callId ?? ''), {
        ok: Boolean(e.ok),
        content: String(e.content ?? ''),
        ms: Number(e.ms ?? 0),
        ...(images?.length ? { images } : {}),
      })
    }
  }
  const decided = new Map<string, string>()
  for (const e of events) {
    if (e.kind === 'approval/decided') decided.set(String(e.reqId ?? ''), String(e.decision ?? ''))
  }
  const steps: StepModel[] = []
  const approvals: DetailModel['approvals'] = []
  const verifies: DetailModel['verifies'] = []
  const memories: string[] = []
  let cur: StepModel = { n: 1, reasoning: '', text: '', tools: [] }
  steps.push(cur)
  for (const e of events) {
    switch (e.kind) {
      case 'step/start': {
        const n = Number(e.step ?? steps.length + 1)
        if (cur.tools.length || cur.reasoning || cur.text) {
          cur = { n, reasoning: '', text: '', tools: [] }
          steps.push(cur)
        } else {
          cur.n = n
        }
        break
      }
      case 'assistant/message': {
        const reasoning = String(e.reasoning ?? '').trim()
        if (reasoning) cur.reasoning = reasoning
        const text = String(e.text ?? '')
        if (text.trim()) cur.text = text
        break
      }
      case 'tool/call': {
        const call = e.call as { id?: string; name?: string; args?: unknown } | undefined
        const id = String(call?.id ?? '')
        const res = results.get(id)
        cur.tools.push({
          id,
          name: String(call?.name ?? ''),
          summary: argsSummary(String(call?.name ?? ''), call?.args),
          status: res ? (res.ok ? 'ok' : 'fail') : 'run',
          ok: res?.ok,
          ms: res?.ms ?? 0,
          preview: res?.content ?? '',
          args: call?.args,
          step: cur.n,
          ...(res?.images?.length ? { images: res.images } : {}),
        })
        break
      }
      case 'approval/asked':
        approvals.push({ tool: String(e.tool ?? ''), decision: decided.get(String(e.reqId ?? '')) ?? '待定' })
        break
      case 'verify/end':
        verifies.push({ ok: Boolean(e.ok), label: String(e.label ?? '') })
        break
      case 'memory/saved': {
        const items = (e.items as Array<{ text?: string }>) ?? []
        for (const it of items) if (it.text) memories.push(String(it.text))
        break
      }
      default:
        break
    }
  }
  return { steps: steps.filter((s) => s.reasoning || s.text || s.tools.length), approvals, verifies, memories }
}


function UserBubble({ text, files }: { text: string; files?: Array<{ name?: string }> }) {
  if (!text.trim() && !(files?.length ?? 0)) return null
  return (
    <div className="user-row">
      <div className="user-bubble">
        {text.trim() && <div className="user-text">{text}</div>}
        {files && files.length > 0 && (
          <div className="user-files">
            {files.map((f, i) => (
              <span key={i} className="user-file">
                {f.name || '附件'}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function StepChip({ n, text }: { n: number; text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`step-chip${open ? ' open' : ''}`}>
      <button className="step-head" onClick={() => setOpen(!open)}>
        <span className="step-no">第 {n} 步</span>
        <span className="step-sep">▸</span>
        <span className="step-text">{text.replace(/\s+/g, ' ').trim()}</span>
      </button>
      {open && <div className="step-body">{text}</div>}
    </div>
  )
}

function TurnCardView({
  t,
  open,
  events,
  loading,
  onToggle,
  onFork,
  fileUrls,
  onPreview,
}: {
  t: SessionTurn
  open: boolean
  events?: RawEvent[]
  loading: boolean
  onToggle: (turn: number) => void
  onFork?: (turn: number) => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const detail = useMemo(() => (open && events ? buildDetail(events) : null), [open, events])
  let totalMs = 0
  let failed = 0
  const counts = new Map<string, number>()
  for (const tool of t.tools) {
    totalMs += tool.ms ?? 0
    if (tool.ok === false) failed++
    counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  }
  const sum = [...counts.entries()].map(([n, c]) => `${n} ×${c}`).join(' · ')
  const todo = (t.todo ?? []) as TodoItem[]
  const steps = t.steps || 1
  return (
    <div className="turn">
      <UserBubble text={t.userText} files={t.files} />
      <div className="turn-head-row">
        <button className="turn-head" onClick={() => onToggle(t.turn)}>
          <span className="turn-status-line">
            <span className={`turn-dot ${t.status}`} />
            <span className="turn-verb">{statusText(t.status)}</span>
            <span className="turn-clock">{mmss(t.ms)}</span>
          </span>
          <span className="turn-sum-line">
            <span className="turn-sum-left">
              {open ? '▾' : '▸'} {t.toolCount} 次工具调用
              {totalMs > 0 ? ` · 共 ${(totalMs / 1000).toFixed(1)}s` : ''}
              {steps > 0 ? ` · ${steps} 步` : ''}
            </span>
            <span className="turn-sum-right">
              {sum}
              {failed > 0 && <span className="fail"> · {failed} 失败</span>}
            </span>
          </span>
        </button>
        {onFork && (
          <button
            className="turn-fork"
            title={`从第 ${t.turn} 轮分叉出新会话`}
            onClick={() => onFork(t.turn)}
          >
            ⑂ 分叉
          </button>
        )}
      </div>

      {open && (
        <div className="turn-process">
          {loading && <div className="dim">正在读取这一轮的过程…</div>}
          {detail?.steps.map((s, i) => {
            const isDupFinal = i === detail.steps.length - 1 && Boolean(t.finalText) && s.text.trim() === t.finalText.trim()
            return (
              <div key={i} className="step-block">
                {s.reasoning && <ThinkingBar text={s.reasoning} />}
                {s.tools.length > 0 && <ToolGroup tools={s.tools} defaultOpen fileUrls={fileUrls} onPreview={onPreview} />}
                {s.text && !isDupFinal && <StepChip n={s.n} text={s.text} />}
              </div>
            )
          })}
          {detail?.approvals.map((a, i) => (
            <div key={`a-${i}`} className="line-chip">
              审批 · <code>{a.tool}</code> · {a.decision}
            </div>
          ))}
          {detail?.verifies.map((v, i) => (
            <div key={`v-${i}`} className={`line-chip ${v.ok ? 'ok' : 'bad'}`}>
              {v.ok ? '✓' : '✗'} 自动验证 · {v.label}
            </div>
          ))}
          {detail?.memories.map((m, i) => (
            <div key={`m-${i}`} className="memory-line">
              ✎ {m}
            </div>
          ))}
        </div>
      )}

      {t.finalText && <Markdown text={t.finalText} />}
      <TodoCard items={todo} />
    </div>
  )
}

export const TurnCard = memo(TurnCardView)