import { memo, useEffect, useMemo, useState } from 'react'
import { buildLiveTimeline, type NoticeBlock, type TextBlock } from '../timeline'
import type { LiveTurn, SessionTurn } from '../types'
import { Markdown } from './Markdown'
import { TodoCard } from './TodoCard'
import { TurnTimelineFlow } from './TurnTimelineFlow'
import { UserBubble } from './UserBubble'
import { TurnInterruptBanner } from './TurnCard'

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
  continuedFrom,
  onUndoMemory,
  onEdit,
  onContinue,
  interruptDismissed,
  onDismissInterrupt,
  onRetryOriginal,
  fileUrls,
  onPreview,
}: {
  live: LiveTurn
  continuedFrom?: SessionTurn | null
  onUndoMemory: (ids: string[]) => void
  onEdit?: (text: string) => void
  onContinue?: () => void
  interruptDismissed?: boolean
  onDismissInterrupt?: () => void
  onRetryOriginal?: (text: string) => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [now, setNow] = useState(Date.now())
  const [timelineOpen, setTimelineOpen] = useState(true)
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setTimelineOpen(true)
    setOpenMap({})
  }, [live.turn])

  useEffect(() => {
    if (live.status !== 'running') return
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [live.status])

  const model = useMemo(() => buildLiveTimeline(live), [live])
  const { finalBlock, traceBlocks, notices } = useMemo(() => {
    let pickedFinal: TextBlock | null = null
    for (let i = model.blocks.length - 1; i >= 0; i--) {
      const b = model.blocks[i]!
      if (b.kind === 'text' && b.isFinal) {
        pickedFinal = b
        break
      }
    }
    const foundNotices: NoticeBlock[] = []
    const rest = model.blocks.filter((b) => {
      if (b === pickedFinal) return false
      if (b.kind === 'notice') {
        foundNotices.push(b)
        return false
      }
      return true
    })
    return { finalBlock: pickedFinal, traceBlocks: rest, notices: foundNotices }
  }, [model.blocks])
  const hasCollapsible = traceBlocks.length > 0

  const runningTool = [...live.tools].reverse().find((t) => t.status === 'run')
  const prevMs = continuedFrom?.ms ?? 0
  const elapsed = prevMs + (live.status === 'running' ? Math.max(0, now - live.startedAt) : live.ms)
  let totalMs = 0
  let failed = 0
  const counts = new Map<string, number>()
  for (const t of continuedFrom?.tools ?? []) {
    totalMs += t.ms ?? 0
    if (t.ok === false) failed++
    counts.set(t.name, (counts.get(t.name) ?? 0) + 1)
  }
  for (const t of live.tools) {
    totalMs += t.ms ?? 0
    if (t.ok === false) failed++
    counts.set(t.name, (counts.get(t.name) ?? 0) + 1)
  }
  const sum = [...counts.entries()].map(([n, c]) => `${n} ×${c}`).join(' · ')
  const totalTools = (continuedFrom?.toolCount ?? 0) + live.tools.length
  const steps = (continuedFrom?.steps ?? 0) + Math.max(1, live.step || 1)
  const running = live.status === 'running'
  const lastStep = live.steps[live.steps.length - 1]
  const liveVerb = running
    ? runningTool
      ? `执行 ${runningTool.name}`
      : lastStep?.text && !lastStep.textDone
        ? '输出中'
        : lastStep?.reasoning
          ? '思考中'
          : '进行中'
    : statusText[live.status] ?? live.status

  const left = live.todo.filter((i) => !i.done).length
  const tail = !running && live.todo.length
    ? left > 0
      ? { text: `本轮结束·还剩 ${left} 项未完成`, color: '#F0B860' }
      : { text: '本轮结束·全部完成', color: '#4ADE80' }
    : undefined

  const toggleTimeline = () => {
    if (!hasCollapsible) return
    setTimelineOpen((v) => !v)
  }

  const toggleBlock = (id: string) => {
    const cur = openMap[id] === true
    setOpenMap((prev) => ({ ...prev, [id]: !cur }))
  }

  const displayUserText = continuedFrom ? continuedFrom.userText : live.userText
  const displayFiles = continuedFrom ? (continuedFrom.files ?? []) : live.files

  return (
    <div className={`turn live ${live.status}`}>
      <UserBubble
        text={displayUserText}
        files={displayFiles}
        fileUrls={fileUrls}
        onPreview={onPreview}
        onEdit={onEdit}
        turn={continuedFrom ? continuedFrom.turn : live.turn}
        disabled={running}
      />
      <button
        className={`turn-head${hasCollapsible ? '' : ' static'}`}
        title={hasCollapsible ? (timelineOpen ? '点击收起思考与工具调用过程' : '点击展开思考与工具调用过程') : undefined}
        onClick={toggleTimeline}
      >
        <span className="turn-status-line">
          <span className={`turn-dot ${running ? 'running' : live.status}`} />
          <span className="turn-verb">{liveVerb}</span>
          <span className="turn-clock">{mmss(elapsed)}</span>
        </span>
        <span className="turn-sum-line">
          <span className="turn-sum-left">
            {hasCollapsible ? (timelineOpen ? '▾ ' : '▸ ') : ''}
            {totalTools} 次工具调用
            {totalMs > 0 ? ` · 共 ${(totalMs / 1000).toFixed(1)}s` : ''} · {steps} 步
            {model.stageCount > 0 ? (
              <span className="turn-stage-badge"> · 含 {model.stageCount} 条阶段结论</span>
            ) : null}
          </span>
          <span className="turn-sum-right">
            {sum}
            {failed > 0 && <span className="fail"> · {failed} 失败</span>}
          </span>
        </span>
      </button>

      {notices.map((n) => (
        <div key={n.id} className="turn-notice">
          <span className="turn-notice-ico" aria-hidden>⟳</span>
          <span className="turn-notice-text">{n.text}</span>
        </div>
      ))}

      {timelineOpen && traceBlocks.length > 0 && (
        <div className="turn-body">
          <TurnTimelineFlow
            blocks={traceBlocks}
            openMap={openMap}
            onToggleBlock={toggleBlock}
            fileUrls={fileUrls}
            onPreview={onPreview}
          />
        </div>
      )}

      {finalBlock && (
        <div className={`reply${finalBlock.streaming ? ' streaming' : ''}`}>
          <Markdown text={finalBlock.text} />
        </div>
      )}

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
      {!running && live.status !== 'done' && onContinue && !interruptDismissed && (
        <TurnInterruptBanner
          status={live.status}
          error={live.error}
          userText={displayUserText}
          onContinue={onContinue}
          onDismiss={onDismissInterrupt}
          onRetryOriginal={displayUserText && live.status === 'error' && onRetryOriginal ? () => onRetryOriginal(displayUserText) : undefined}
        />
      )}
    </div>
  )
}

export const LiveTurnCard = memo(LiveTurnCardView)
