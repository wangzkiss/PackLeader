import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { InterjectionBlock, ProcessBlock, ProcessEntry, TextBlock, TimelineBlock } from '../timeline'
import { formatDuration } from '../timeline'
import { Markdown } from './Markdown'
import { ThinkingBar } from './ThinkingBar'
import { ToolLine } from './ToolGroup'
import { stripAttachmentBlock, UserMessageAttachments } from './UserMessageAttachments'

/** 阶段结论自动折叠高度阈值（约 10 行正文） */
const STAGE_COLLAPSE_PX = 216
const STAGE_TRIGGER_PX = 252

function StageConclusion({ block }: { block: TextBlock }) {
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || block.streaming) {
      setOverflow(false)
      return
    }
    let raf = 0
    const check = () => {
      const next = el.scrollHeight > STAGE_TRIGGER_PX
      setOverflow((prev) => (prev === next ? prev : next))
    }
    const scheduleCheck = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        check()
      })
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(scheduleCheck)
    ro.observe(el)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [block.text, block.streaming])

  const clamped = !block.streaming && overflow && !expanded

  return (
    <div className={`stage-conclusion${clamped ? ' clamped' : ''}${block.streaming ? ' streaming' : ''}`}>
      <div className="stage-rail" aria-hidden />
      <div className="stage-content">
        <div
          ref={bodyRef}
          className="stage-md"
          style={clamped ? { maxHeight: `${STAGE_COLLAPSE_PX}px` } : undefined}
        >
          <Markdown text={block.text} streaming={block.streaming} />
        </div>
        {clamped && <div className="stage-fade" aria-hidden />}
        {!block.streaming && overflow && (
          <button className="stage-toggle" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '▴ 收起阶段结论' : '▾ 展开全文'}
          </button>
        )}
      </div>
    </div>
  )
}

function InterjectionChip({
  block,
  fileUrls,
  onPreview,
}: {
  block: InterjectionBlock
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const cleanText = stripAttachmentBlock(block.text)
  return (
    <div className="interjection-card">
      <span className="interjection-tag">补充指令</span>
      <div className="interjection-body">
        {cleanText.trim() && <div className="interjection-text">{cleanText}</div>}
        <UserMessageAttachments files={block.files} fileUrls={fileUrls} onPreview={onPreview} />
      </div>
    </div>
  )
}

function VerifyRow({ entry }: { entry: Extract<ProcessEntry, { kind: 'verify' }> }) {
  const [open, setOpen] = useState(false)
  const hasOut = Boolean(entry.output?.trim())
  const icon = entry.status === 'running' ? '◌' : entry.status === 'ok' ? '✓' : '✗'
  const prefix =
    entry.status === 'running' ? '自动验证运行中 · ' : entry.status === 'ok' ? '自动验证通过 · ' : '自动验证失败 · '
  return (
    <div className={`verify-row ${entry.status}`}>
      <button
        className={`line-chip ${entry.status === 'running' ? 'running' : entry.status === 'ok' ? 'ok' : 'bad'}${hasOut ? ' clickable' : ''}`}
        onClick={() => hasOut && setOpen((v) => !v)}
        disabled={!hasOut}
      >
        <span>
          {icon} {prefix}
          {entry.label}
          {entry.ms ? ` (${formatDuration(entry.ms)})` : ''}
        </span>
        {hasOut && <span className="verify-chev">{open ? '▾' : '▸'}</span>}
      </button>
      {open && hasOut && <pre className="verify-out">{entry.output}</pre>}
    </div>
  )
}

/** 把连续的 tool 条目打包成一个紧凑组，与 thought/verify/approval 按原顺序交错 */
function renderEntries(
  entries: ProcessEntry[],
  fileUrls?: Record<string, string>,
  onPreview?: (path: string) => void,
) {
  const nodes: React.ReactNode[] = []
  let toolBuf: Array<Extract<ProcessEntry, { kind: 'tool' }>> = []

  const flushTools = (keyPrefix: string) => {
    if (!toolBuf.length) return
    const batch = toolBuf
    toolBuf = []
    nodes.push(
      <div key={`tb-${keyPrefix}`} className="proc-tools">
        {batch.map((item, idx) => (
          <ToolLine
            key={item.id || `${item.row.name}-${idx}`}
            row={item.row}
            fileUrls={fileUrls}
            onPreview={onPreview}
          />
        ))}
      </div>,
    )
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (e.kind === 'tool') {
      toolBuf.push(e)
      continue
    }
    flushTools(e.id || String(i))
    if (e.kind === 'thought') {
      nodes.push(
        <ThinkingBar
          key={e.id}
          text={e.text}
          running={e.live}
          ms={e.ms}
          startedAt={e.startedAt}
          step={e.step}
        />,
      )
    } else if (e.kind === 'approval') {
      nodes.push(
        <div key={e.id} className="line-chip">
          审批 · <code>{e.tool}</code> · {e.decision}
        </div>,
      )
    } else if (e.kind === 'verify') {
      nodes.push(<VerifyRow key={e.id} entry={e} />)
    }
  }
  flushTools('tail')
  return nodes
}

function ProcessGroupCard({
  block,
  open,
  loadingDetail,
  onToggle,
  fileUrls,
  onPreview,
}: {
  block: ProcessBlock
  open: boolean
  loadingDetail?: boolean
  onToggle: () => void
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [now, setNow] = useState(() => Date.now())
  const activeThought = block.active ? block.entries.find((e) => e.kind === 'thought' && e.live) : undefined
  const activeStartedAt = activeThought?.kind === 'thought' ? activeThought.startedAt : undefined

  useEffect(() => {
    if (!activeStartedAt) return
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [activeStartedAt])

  const onlyThoughts = block.thoughtCount > 0 && block.toolCount === 0 && block.verifies.length === 0
  const runningVerify = block.verifies.some((v) => v.status === 'running')
  const lastVerify = block.verifies[block.verifies.length - 1]
  const isRunning = Boolean(block.active && (block.toolRunning > 0 || runningVerify || activeThought))

  const liveThoughtMs =
    activeStartedAt ? Math.max(block.thoughtMs, block.thoughtMs + Math.max(0, now - activeStartedAt)) : block.thoughtMs
  const thoughtDur = formatDuration(liveThoughtMs)
  const toolDur = formatDuration(block.toolMs)

  // 左侧标题片段
  const leftParts: string[] = []
  if (block.thoughtCount > 0) {
    const tLabel = activeThought
      ? `思考中${thoughtDur ? ` ${thoughtDur}` : ''}`
      : block.thoughtCount > 1
        ? `思考 ${block.thoughtCount} 次${thoughtDur ? ` · ${thoughtDur}` : ''}`
        : `思考${thoughtDur ? ` ${thoughtDur}` : ''}`
    leftParts.push(tLabel)
  }
  if (block.toolCount > 0) {
    leftParts.push(`${block.toolCount} 次工具调用${toolDur ? ` · ${toolDur}` : ''}`)
  }
  if (lastVerify) {
    leftParts.push(
      lastVerify.status === 'running'
        ? `验证中 · ${lastVerify.label}`
        : lastVerify.status === 'ok'
          ? `✓ 验证通过`
          : `✗ 验证失败`,
    )
  }
  if (!leftParts.length) {
    leftParts.push(block.endStep > block.startStep ? `第 ${block.startStep}–${block.endStep} 步` : `第 ${block.startStep} 步`)
  }

  const toolSummary = block.toolNames.map((x) => `${x.name} ×${x.count}`).join(' · ')

  return (
    <div className={`proc-group${open ? ' open' : ''}${block.active ? ' active' : ''}`}>
      <button className="proc-head" onClick={onToggle}>
        <span className="proc-chev">
          {isRunning ? <span className="spinner" /> : open ? '▾' : '▸'}
        </span>
        <span className="proc-title">{leftParts.join(' · ')}</span>
        <span className="proc-right">
          {onlyThoughts && block.thoughtPreview && !open && (
            <span className="proc-preview">{block.thoughtPreview}</span>
          )}
          {!onlyThoughts && toolSummary && <span className="proc-tools-sum">{toolSummary}</span>}
          {block.toolRunning > 0 && <span className="proc-run"> · 运行中</span>}
          {block.toolFailed > 0 && <span className="proc-fail"> · {block.toolFailed} 失败</span>}
        </span>
      </button>
      {open && (
        <div className="proc-body">
          {!block.detailed ? (
            <div className="proc-loading">{loadingDetail ? '正在读取过程明细…' : '暂无过程明细'}</div>
          ) : (
            renderEntries(block.entries, fileUrls, onPreview)
          )}
        </div>
      )}
    </div>
  )
}

export function TurnTimelineFlow({
  blocks,
  openMap,
  onToggleBlock,
  loadingDetail,
  fileUrls,
  onPreview,
}: {
  blocks: TimelineBlock[]
  openMap: Record<string, boolean>
  onToggleBlock: (id: string) => void
  loadingDetail?: boolean
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  if (!blocks.length) return null
  return (
    <div className="timeline-flow">
      {blocks.map((block) => {
        if (block.kind === 'process') {
          // 过程/思考卡默认收缩（含正在跑的那张），用户点击卡头才展开
          const isOpen = openMap[block.id] === true
          return (
            <ProcessGroupCard
              key={block.id}
              block={block}
              open={isOpen}
              loadingDetail={loadingDetail}
              onToggle={() => onToggleBlock(block.id)}
              fileUrls={fileUrls}
              onPreview={onPreview}
            />
          )
        }
        if (block.kind === 'interjection') {
          return <InterjectionChip key={block.id} block={block} fileUrls={fileUrls} onPreview={onPreview} />
        }
        if (block.kind === 'notice') {
          return (
            <div key={block.id} className="turn-notice">
              <span className="turn-notice-icon" aria-hidden>
                ⟳
              </span>
              <span>{block.text}</span>
            </div>
          )
        }
        if (block.isFinal) {
          return (
            <div key={block.id} className="final-conclusion">
              <Markdown text={block.text} streaming={block.streaming} />
            </div>
          )
        }
        return <StageConclusion key={block.id} block={block} />
      })}
    </div>
  )
}
