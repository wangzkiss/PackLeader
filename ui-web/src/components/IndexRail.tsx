import { memo, useRef, useState } from 'react'
import type { SessionTurn } from '../types'

interface Props {
  turns: SessionTurn[]
  active: number
  onJump: (index: number) => void
}

const excerpt = (s: string, max = 140): string => {
  const t = (s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function IndexRailView({ turns, active, onJump }: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{ i: number; y: number } | null>(null)
  if (turns.length < 2) return null
  const hovered = hover ? turns[hover.i] : null
  return (
    <div className="rail" ref={railRef} aria-label="对话索引">
      {turns.map((t, i) => (
        <button
          key={t.turn}
          className={`rail-tick${i === active ? ' hot' : ''}`}
          title={t.userText || `第 ${t.turn} 轮`}
          onClick={() => onJump(i)}
          onMouseEnter={(e) => {
            const top = railRef.current?.getBoundingClientRect().top ?? 0
            setHover({ i, y: Math.max(12, e.clientY - top - 24) })
          }}
          onMouseLeave={() => setHover(null)}
        />
      ))}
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