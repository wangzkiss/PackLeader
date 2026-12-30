import { memo, useMemo, useState } from 'react'
import { buildDetailTimeline, buildSummaryTimeline, type NoticeBlock, type TextBlock } from '../timeline'
import type { RawEvent, SessionTurn, TodoItem } from '../types'
import { Markdown } from './Markdown'
import { TodoCard } from './TodoCard'
import { TurnTimelineFlow } from './TurnTimelineFlow'
import { UserBubble } from './UserBubble'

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

function TurnCardView({
  t,
  events,
  loading,
  onEnsureDetail,
  onFork,
  onRetry,
  onEdit,
  running,
  isLast,
  interruptDismissed,
  onDismissInterrupt,
  fileUrls,
  onPreview,
}: {
  t: SessionTurn
  events?: RawEvent[]
  loading: boolean
  onEnsureDetail: (turn: number) => void
  onFork?: (turn: number) => void
  onRetry?: (text: string) => void
  onEdit?: (text: string) => void
  running?: boolean
  isLast?: boolean
  interruptDismissed?: boolean
  onDismissInterrupt?: () => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})

  const model = useMemo(
    () => (events ? buildDetailTimeline(events) : buildSummaryTimeline(t)),
    [events, t],
  )
  const { finalBlock, traceBlocks, notices } = useMemo(() => {
    let pickedFinal: TextBlock | null = null
    for (let i = model.blocks.length - 1; i >= 0; i--) {
      const b = model.blocks[i]!
      if (b.kind === 'text' && b.isFinal) {
        pickedFinal = b
        break
      }
    }
    // 系统提示（如「已自动压缩早期历史」）常驻显示，不藏进过程折叠里；
    // 同一轮若跨多步触发了多次上下文自动压缩，合并为一条汇总提示，避免连续堆叠
    const rawNotices = model.blocks.filter((b): b is NoticeBlock => b.kind === 'notice')
    const compactNotices = rawNotices.filter((n) => n.text.includes('上下文接近窗口上限') || n.text.includes('已自动精简') || n.text.includes('已自动压缩'))
    const systemNotices: NoticeBlock[] =
      compactNotices.length <= 1
        ? rawNotices
        : [
            ...rawNotices.filter((n) => !compactNotices.includes(n)),
            {
              ...compactNotices[compactNotices.length - 1]!,
              text: `本轮共自动优化上下文 ${compactNotices.length} 次 · 最近一次：${compactNotices[compactNotices.length - 1]!.text.replace(/^上下文接近窗口上限，/, '')}`,
            },
          ]
    const trace = model.blocks.filter((b) => b !== pickedFinal && b.kind !== 'notice')
    return { finalBlock: pickedFinal, traceBlocks: trace, notices: systemNotices }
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
      <UserBubble
        text={t.userText}
        files={t.files}
        fileUrls={fileUrls}
        onPreview={onPreview}
        onRetry={onRetry}
        onEdit={onEdit}
        onFork={onFork ? () => onFork(t.turn) : undefined}
        turn={t.turn}
        disabled={running}
      />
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
      </div>

      {notices.map((n) => (
        <div key={n.id} className="turn-notice">
          <span className="turn-notice-icon" aria-hidden>
            ⟳
          </span>
          <span>{n.text}</span>
        </div>
      ))}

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
      {isLast && !running && t.status !== 'done' && !interruptDismissed && (
        <TurnInterruptBanner
          status={t.status}
          error={
            t.error ||
            (() => {
              const endEv = events?.find((ev) => ev.kind === 'turn/end' && typeof ev.error === 'string' && ev.error)
              return endEv ? String(endEv.error) : ''
            })()
          }
          userText={t.userText}
          onContinue={() => onRetry?.('继续完成刚才未完成的任务')}
          onDismiss={onDismissInterrupt}
          onRetryOriginal={t.userText && t.status === 'error' ? () => onRetry?.(t.userText) : undefined}
        />
      )}
    </div>
  )
}

export function TurnInterruptBanner({
  status,
  error,
  userText,
  onContinue,
  onDismiss,
  onRetryOriginal,
}: {
  status: string
  error?: string
  userText?: string
  onContinue: () => void
  onDismiss?: () => void
  onRetryOriginal?: () => void
}) {
  const title =
    status === 'error'
      ? '本轮因异常中断'
      : status === 'cancelled'
        ? '本轮已手动中断'
        : status === 'max-steps'
          ? '本轮已达步数上限，任务可能尚未全部完成'
          : '本轮上次未正常收尾'
  const hint =
    error?.trim() ||
    (status === 'error'
      ? '执行过程中发生错误（已完成的前序结果仍保留在上下文中），可直接点击「继续」从断点恢复。'
      : status === 'cancelled'
        ? '已完成的前序结果仍保留在上下文中，需要时可点击「继续」接着往下做。'
        : '可点击「继续」从当前进度接着完成剩余步骤。')
  return (
    <div className={`turn-interrupt-card ${status === 'error' ? 'err' : 'warn'}`} role="alert">
      <div className="turn-interrupt-body">
        <div className="turn-interrupt-title">
          <span className="turn-interrupt-icon" aria-hidden>
            {status === 'error' ? (
              '!'
            ) : status === 'cancelled' ? (
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                <path d="M4 2.5v7M8 2.5v7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            ) : (
              '↻'
            )}
          </span>
          <span>{title}</span>
        </div>
        <div className="turn-interrupt-detail">{hint}</div>
      </div>
      <div className="turn-interrupt-actions">
        {onDismiss && (
          <button
            type="button"
            className="turn-interrupt-btn cancel"
            onClick={onDismiss}
            title="取消并不再提示继续执行"
          >
            <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden>
              <path d="M3.5 3.5 10.5 10.5M10.5 3.5 3.5 10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span>取消</span>
          </button>
        )}
        <button type="button" className="turn-interrupt-btn primary" onClick={onContinue}>
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden>
            <path d="M4.2 3.1 10.6 7 4.2 10.9V3.1Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>
          <span>继续执行</span>
        </button>
        {onRetryOriginal && userText && (
          <button type="button" className="turn-interrupt-btn" onClick={onRetryOriginal} title="重新发送本轮原问题">
            重发原问题
          </button>
        )}
      </div>
    </div>
  )
}

export const TurnCard = memo(TurnCardView)
