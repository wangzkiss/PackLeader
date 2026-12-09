import { memo, useEffect, useState } from 'react'
import type { LiveTurn } from '../types'
import { Markdown } from './Markdown'
import { ThinkingBar } from './ThinkingBar'
import { ToolList } from './ToolGroup'
import { TodoCard } from './TodoCard'

const mmss = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor(s / 60) % 60
  const sec = s % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

const statusText: Record<string, string> = {
  running: '进行中',
  done: '已完成',
  error: '出错',
  cancelled: '已中断',
  'max-steps': '步数用尽',
}

function LiveTurnCardView({
  live,
  onUndoMemory,
  fileUrls,
  onPreview,
}: {
  live: LiveTurn
  onUndoMemory: (ids: string[]) => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [now, setNow] = useState(Date.now())
  const [open, setOpen] = useState(true)
  useEffect(() => {
    if (live.status !== 'running') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live.status])

  const runningTool = [...live.tools].reverse().find((t) => t.status === 'run')
  const elapsed = live.status === 'running' ? Math.max(0, now - live.startedAt) : live.ms
  let totalMs = 0
  let failed = 0
  const counts = new Map<string, number>()
  for (const t of live.tools) {
    totalMs += t.ms ?? 0
    if (t.ok === false) failed++
    counts.set(t.name, (counts.get(t.name) ?? 0) + 1)
  }
  const sum = [...counts.entries()].map(([n, c]) => `${n} ×${c}`).join(' · ')
  const steps = Math.max(1, live.step || 1)
  const running = live.status === 'running'
  const left = live.todo.filter((i) => !i.done).length
  const tail = !running && live.todo.length
    ? left > 0
      ? { text: `本轮结束·还剩 ${left} 项未完成`, color: '#F0B860' }
      : { text: '本轮结束·全部完成', color: '#4ADE80' }
    : undefined
  const liveHint = runningTool
    ? `${runningTool.name}${runningTool.summary ? ` ${runningTool.summary}` : ''}`
    : live.reasoning
      ? live.reasoning.replace(/\s+/g, ' ').trim().slice(-46)
      : ''
  const lastStep = live.steps[live.steps.length - 1]
  const finalText = running
    ? lastStep && lastStep.tools.length === 0
      ? lastStep.text
      : ''
    : lastStep?.text || live.text
  const mergedReasoning = live.steps
    .map((s) => s.reasoning.trim())
    .filter(Boolean)
    .join('\n\n') || live.reasoning
  const hasTrace = Boolean(mergedReasoning || live.tools.length > 0 || live.verifies.length > 0)

  return (
    <div className={`turn live ${live.status}`}>
      {(live.userText.trim() || live.files.length > 0) && (
        <div className="user-row">
          <div className="user-bubble">
            {live.userText.trim() && <div className="user-text">{live.userText}</div>}
            {live.files.length > 0 && (
              <div className="user-files">
                {live.files.map((f) => (
                  <span key={f.path} className="user-file">
                    {f.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <button className="turn-head" onClick={() => setOpen((v) => !v)}>
        <span className="turn-status-line">
          <span className={`turn-dot ${running ? 'running' : live.status}`} />
          <span className="turn-verb">{statusText[live.status] ?? live.status}</span>
          <span className="turn-clock">{mmss(elapsed)}</span>
        </span>
        <span className="turn-sum-line">
          <span className="turn-sum-left">
            {hasTrace ? (open ? '▾ ' : '▸ ') : ''}
            {live.tools.length} 次工具调用
            {totalMs > 0 ? ` · 共 ${(totalMs / 1000).toFixed(1)}s` : ''} · {steps} 步
          </span>
          <span className="turn-sum-right">
            {running && liveHint && <span className="turn-live-hint">{liveHint}</span>}
            {sum}
            {failed > 0 && <span className="fail"> · {failed} 失败</span>}
          </span>
        </span>
      </button>

      {open && hasTrace && (
        <div className="turn-process">
          {mergedReasoning && <ThinkingBar text={mergedReasoning} running={running && !finalText && !runningTool} />}
          {live.tools.length > 0 && <ToolList tools={live.tools} fileUrls={fileUrls} onPreview={onPreview} />}
          {live.verifies.map((v, i) => (
            <div key={`v-${v.round}-${i}`} className={`line-chip ${v.status === 'running' ? 'running' : v.status === 'ok' ? 'ok' : 'bad'}`}>
              {v.status === 'running' ? '◌ 自动验证运行中 · ' : v.status === 'ok' ? '✓ 自动验证 · ' : '✗ 自动验证失败 · '}
              {v.label}
              {v.ms ? ` (${(v.ms / 1000).toFixed(1)}s)` : ''}
            </div>
          ))}
        </div>
      )}
      {finalText && <Markdown text={finalText} />}
      <TodoCard items={live.todo} tail={tail} />
      {live.memories.length > 0 && (
        <div className="memories">
          {live.memories.map((m) => (
            <div key={m.id} className="memory-card">
              <span className="memory-text">✎ {m.text}</span>
              <button onClick={() => onUndoMemory([m.id])}>撤销</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const LiveTurnCard = memo(LiveTurnCardView)