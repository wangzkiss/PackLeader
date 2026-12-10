import { memo, useMemo, useState } from 'react'
import { buildDetailTimeline, buildSummaryTimeline } from '../timeline'
import type { RawEvent, SessionTurn, TodoItem } from '../types'
import { TodoCard } from './TodoCard'
import { TurnTimelineFlow } from './TurnTimelineFlow'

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

function TurnCardView({
  t,
  events,
  loading,
  onEnsureDetail,
  onFork,
  fileUrls,
  onPreview,
}: {
  t: SessionTurn
  events?: RawEvent[]
  loading: boolean
  onEnsureDetail: (turn: number) => void
  onFork?: (turn: number) => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})

  const model = useMemo(
    () => (events ? buildDetailTimeline(events) : buildSummaryTimeline(t)),
    [events, t],
  )
  const processBlocks = useMemo(
    () => model.blocks.filter((b) => b.kind === 'process'),
    [model.blocks],
  )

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

  const allProcessOpen =
    processBlocks.length > 0 && processBlocks.every((b) => openMap[b.id] === true)
  const anyProcessOpen = processBlocks.some((b) => openMap[b.id] === true)

  const toggleAll = () => {
    if (!processBlocks.length) return
    const nextOpen = !allProcessOpen
    const next: Record<string, boolean> = {}
    for (const b of processBlocks) next[b.id] = nextOpen
    setOpenMap(next)
    if (nextOpen && !events) onEnsureDetail(t.turn)
  }

  const toggleBlock = (id: string) => {
    const nextOpen = !(openMap[id] === true)
    setOpenMap((prev) => ({ ...prev, [id]: nextOpen }))
    if (nextOpen && !events) onEnsureDetail(t.turn)
  }

  return (
    <div className="turn">
      <UserBubble text={t.userText} files={t.files} />
      <div className="turn-head-row">
        <button className={`turn-head${processBlocks.length ? '' : ' static'}`} onClick={toggleAll}>
          <span className="turn-status-line">
            <span className={`turn-dot ${t.status}`} />
            <span className="turn-verb">{statusText(t.status)}</span>
            <span className="turn-clock">{mmss(t.ms)}</span>
          </span>
          <span className="turn-sum-line">
            <span className="turn-sum-left">
              {processBlocks.length > 0 ? (allProcessOpen ? '▾ ' : '▸ ') : ''}
              {t.toolCount} 次工具调用
              {totalMs > 0 ? ` · 共 ${(totalMs / 1000).toFixed(1)}s` : ''}
              {steps > 0 ? ` · ${steps} 步` : ''}
              {model.stageCount > 0 ? ` · ${model.stageCount} 条阶段结论` : ''}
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

      <TurnTimelineFlow
        blocks={model.blocks}
        openMap={openMap}
        onToggleBlock={toggleBlock}
        loadingDetail={loading && !events}
        fileUrls={fileUrls}
        onPreview={onPreview}
      />

      {anyProcessOpen && model.memories.length > 0 && (
        <div className="turn-memories">
          {model.memories.map((m, i) => (
            <div key={`m-${i}`} className="memory-line">
              ✎ {m}
            </div>
          ))}
        </div>
      )}

      <TodoCard items={todo} />
    </div>
  )
}

export const TurnCard = memo(TurnCardView)
