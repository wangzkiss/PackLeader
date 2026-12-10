import { memo, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import type { LiveTurn, SessionTurn } from '../types'
import { stripAttachmentBlock } from './UserMessageAttachments'

interface Props {
  turns: SessionTurn[]
  live?: LiveTurn | null
  active: number
  onJump: (index: number) => void
}

const excerpt = (s: string, max = 140): string => {
  const t = (s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** 鱼眼波浪曲线：鼠标处最亮最长，向两侧 4~5 条刻度平滑衰减 */
const ROW_H = 10
const BASE_W = 10
const PEAK_W = 26
const SIGMA = 2.0

function IndexRailView({ turns, live, active, onJump }: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const ticksRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{ floatIdx: number; idx: number; y: number } | null>(null)

  const entries = useMemo(() => {
    const list = turns.map((t) => ({
      key: `t-${t.turn}`,
      turn: t.turn,
      userText: stripAttachmentBlock(t.userText),
      finalText: t.finalText,
    }))
    if (live) {
      list.push({
        key: `live-${live.turn}`,
        turn: live.turn,
        userText: stripAttachmentBlock(live.userText),
        finalText: live.text,
      })
    }
    return list
  }, [turns, live])

  if (entries.length < 2) return null
  const clampedActive = Math.max(0, Math.min(active, entries.length - 1))
  const hovered = hover ? entries[hover.idx] : null

  const updatePointer = (e: MouseEvent<HTMLDivElement>) => {
    const ticksEl = ticksRef.current
    const railEl = railRef.current
    if (!ticksEl || !railEl) return
    const ticksRect = ticksEl.getBoundingClientRect()
    const railRect = railEl.getBoundingClientRect()
    const relY = e.clientY - ticksRect.top + ticksEl.scrollTop
    const floatIdx = Math.max(0, Math.min(entries.length - 1, relY / ROW_H - 0.5))
    const idx = Math.max(0, Math.min(entries.length - 1, Math.round(floatIdx)))
    const maxTop = Math.max(12, railRect.height - 150)
    const y = Math.max(12, Math.min(e.clientY - railRect.top - 36, maxTop))
    setHover({ floatIdx, idx, y })
  }

  return (
    <div className="rail" ref={railRef} aria-label="对话索引">
      <div
        className="rail-ticks"
        ref={ticksRef}
        onMouseMove={updatePointer}
        onMouseLeave={() => setHover(null)}
      >
        {entries.map((t, i) => {
          const isFocus = hover ? i === hover.idx : i === clampedActive
          let width = BASE_W
          let height = 2
          let alpha = 0.2

          if (hover) {
            const dist = Math.abs(i - hover.floatIdx)
            const wave = Math.exp(-(dist * dist) / (2 * SIGMA * SIGMA))
            width = BASE_W + (PEAK_W - BASE_W) * wave
            if (isFocus) {
              width = PEAK_W
              height = 3.5
              alpha = 0.96
            } else {
              height = dist < 1.5 ? 2.5 : 2
              alpha = 0.2 + 0.42 * wave
            }
          } else if (i === clampedActive) {
            width = 18
            height = 2.5
            alpha = 0.92
          } else {
            const dist = Math.abs(i - clampedActive)
            if (dist <= 2) {
              const wave = Math.exp(-(dist * dist) / (2 * 1.1 * 1.1))
              width = BASE_W + 4 * wave
              alpha = 0.2 + 0.16 * wave
            }
          }

          return (
            <button
              key={t.key}
              className={`rail-tick${isFocus ? ' hot' : ''}`}
              title={t.userText || `第 ${t.turn} 轮`}
              onClick={() => onJump(i)}
            >
              <span
                className="rail-bar"
                style={{
                  width: `${width.toFixed(1)}px`,
                  height: `${height}px`,
                  backgroundColor: `rgba(255, 255, 255, ${alpha.toFixed(2)})`,
                }}
              />
            </button>
          )
        })}
      </div>
      {hovered && hover && (
        <div className="rail-preview" style={{ top: hover.y }}>
          <div className="rail-preview-title">{excerpt(hovered.userText, 80) || `第 ${hovered.turn} 轮`}</div>
          {hovered.finalText && <div className="rail-preview-body">{excerpt(hovered.finalText, 180)}</div>}
          <div className="rail-preview-foot">点击跳到这一轮</div>
        </div>
      )}
    </div>
  )
}

export const IndexRail = memo(IndexRailView)