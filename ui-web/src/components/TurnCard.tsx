import { memo, useMemo, useState } from 'react'
import { buildDetailTimeline, buildSummaryTimeline, type TextBlock } from '../timeline'
import type { LiveFile, RawEvent, SessionTurn, TodoItem } from '../types'
import { Markdown } from './Markdown'
import { TodoCard } from './TodoCard'
import { TurnTimelineFlow } from './TurnTimelineFlow'
import { stripAttachmentBlock, UserMessageAttachments } from './UserMessageAttachments'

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

function UserBubble({
  text,
  files,
  fileUrls,
  onPreview,
}: {
  text: string
  files?: LiveFile[]
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const cleanText = stripAttachmentBlock(text)
  if (!cleanText.trim() && !(files?.length ?? 0)) return null
  return (
    <div className="user-row">
      <div className="user-bubble">
        {cleanText.trim() && <div className="user-text">{cleanText}</div>}
        <UserMessageAttachments files={files} fileUrls={fileUrls} onPreview={onPreview} />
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
  const [open, setOpen] = useState(false)
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})

  const model = useMemo(
    () => (events ? buildDetailTimeline(events) : buildSummaryTimeline(t)),
    [events, t],
  )
  const { finalBlock, traceBlocks } = useMemo(() => {
    let pickedFinal: TextBlock | null = null
    for (let i = model.blocks.length - 1; i >= 0; i--) {
      const b = model.blocks[i]!
      if (b.kind === 'text' && b.isFinal) {
        pickedFinal = b
        break
      }
    }
    const trace = pickedFinal ? model.blocks.filter((b) => b !== pickedFinal) : model.blocks
    return { finalBlock: pickedFinal, traceBlocks: trace }
  }, [model.blocks])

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
  const hasTrace = traceBlocks.length > 0
  const finalText = finalBlock?.text ?? (!hasTrace ? t.finalText : '')

  const toggleTurn = () => {
    if (!hasTrace) return
    const nextOpen = !open
    setOpen(nextOpen)
    if (nextOpen) {
      if (!events) onEnsureDetail(t.turn)
      // 没有中间结论、仅有一个过程组时，点一次顶部栏直接展开明细，避免二次点击
      if (traceBlocks.length === 1 && traceBlocks[0]!.kind === 'process') {
        const onlyId = traceBlocks[0]!.id
        setOpenMap((prev) => (prev[onlyId] === undefined ? { ...prev, [onlyId]: true } : prev))
      }
    }
  }

  const toggleBlock = (id: string) => {
    const nextOpen = !(openMap[id] === true)
    setOpenMap((prev) => ({ ...prev, [id]: nextOpen }))
    if (nextOpen && !events) onEnsureDetail(t.turn)
  }

  return (
    <div className="turn">
      <UserBubble text={t.userText} files={t.files} fileUrls={fileUrls} onPreview={onPreview} />
      <div className="turn-head-row">
        <button className={`turn-head${hasTrace ? '' : ' static'}`} onClick={toggleTurn}>
          <span className="turn-status-line">
            <span className={`turn-dot ${t.status}`} />
            <span className="turn-verb">{statusText(t.status)}</span>
            <span className="turn-clock">{mmss(t.ms)}</span>
          </span>
          <span className="turn-sum-line">
            <span className="turn-sum-left">
              {hasTrace ? (open ? '▾ ' : '▸ ') : ''}
              {t.toolCount} 次工具调用
              {totalMs > 0 ? ` · 共 ${(totalMs / 1000).toFixed(1)}s` : ''}
              {steps > 0 ? ` · ${steps} 步` : ''}
              {model.stageCount > 0 && (
                <span className="turn-stage-badge"> · 含 {model.stageCount} 条阶段结论</span>
              )}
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

      {open && hasTrace && (
        <div className="turn-process">
          <TurnTimelineFlow
            blocks={traceBlocks}
            openMap={openMap}
            onToggleBlock={toggleBlock}
            loadingDetail={loading && !events}
            fileUrls={fileUrls}
            onPreview={onPreview}
          />
          {model.memories.length > 0 && (
            <div className="turn-memories">
              {model.memories.map((m, i) => (
                <div key={`m-${i}`} className="memory-line">
                  ✎ {m}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {finalText && (
        <div className="final-conclusion">
          <Markdown text={finalText} />
        </div>
      )}
      <TodoCard items={todo} />
    </div>
  )
}

export const TurnCard = memo(TurnCardView)
