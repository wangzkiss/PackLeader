import { useEffect, useMemo, useRef, useState } from 'react'
import { charSpeakWeight } from '../tts'

export type WebLyricLayoutMode = 'two-center' | 'two-ktv' | 'one' | 'three'

function visualCharWidthPx(ch: string, fontSizePx: number): number {
  if (!ch) return 0
  if (ch === ' ') return fontSizePx * 0.32
  if (/[A-Za-z0-9]/.test(ch)) return fontSizePx * 0.56
  if (/[\x21-\x7e]/.test(ch)) return fontSizePx * 0.48
  return fontSizePx * 1.02
}

interface DynamicWrappedLine {
  text: string
  startWeight: number
  weight: number
  charWeights: number[]
}

function wrapParagraphToFillWidth(rawText: string, maxWidthPx: number, fontSizePx: number): {
  lines: DynamicWrappedLine[]
  totalWeight: number
} {
  const clean = rawText.replace(/\s+/g, ' ').trim()
  if (!clean) return { lines: [], totalWeight: 1 }
  const chars = Array.from(clean)
  const capW = Math.max(fontSizePx * 6, maxWidthPx)
  const breakRe = /[。！？!?；;：:，,、…—·\s]/
  const noLineStartRe = /^[”’"'）)》】\]>」』。！？!?；;，,、：:—…·]$/

  const rawLines: string[] = []
  let i = 0
  while (i < chars.length) {
    while (i < chars.length && chars[i] === ' ') i++
    if (i >= chars.length) break
    let w = 0
    let j = i
    let lastSoftBreak = -1
    while (j < chars.length) {
      const ch = chars[j]!
      const cw = visualCharWidthPx(ch, fontSizePx)
      if (j > i && w + cw > capW) break
      w += cw
      j++
      if (w >= capW * 0.72 && breakRe.test(ch)) {
        lastSoftBreak = j
      }
    }
    let cut = j
    if (cut < chars.length) {
      if (lastSoftBreak > i) {
        cut = lastSoftBreak
      } else {
        // 避免在英文单词中间截断
        if (/[A-Za-z0-9]/.test(chars[cut - 1]!) && /[A-Za-z0-9]/.test(chars[cut]!)) {
          let back = cut - 1
          while (back > i && /[A-Za-z0-9]/.test(chars[back]!)) back--
          if (back > i + 2) cut = back + 1
        }
        // 吸收紧随其后的闭引号/标点
        while (cut < chars.length && noLineStartRe.test(chars[cut]!)) cut++
      }
    }
    const piece = chars.slice(i, cut).join('').trim()
    if (piece) rawLines.push(piece)
    i = cut
  }

  const lines: DynamicWrappedLine[] = []
  let accW = 0
  for (const text of rawLines) {
    const cs = Array.from(text)
    const charWeights = cs.map((c) => charSpeakWeight(c))
    const weight = charWeights.reduce((a, b) => a + b, 0) || 1
    lines.push({ text, startWeight: accW, weight, charWeights })
    accW += weight
  }
  return { lines, totalWeight: accW || 1 }
}

interface LyricColorPreset {
  name: string
  readStart: string
  readEnd: string
  unread: string
}

const LYRIC_PRESETS: LyricColorPreset[] = [
  { name: '冰川蓝', readStart: '#E0F2FE', readEnd: '#38BDF8', unread: '#CBD5E1' },
  { name: '流光金', readStart: '#FEF08A', readEnd: '#F59E0B', unread: '#E2E8F0' },
  { name: '翡翠绿', readStart: '#BBF7D0', readEnd: '#10B981', unread: '#CBD5E1' },
  { name: '樱花粉', readStart: '#FBCFE8', readEnd: '#EC4899', unread: '#E9D5FF' },
  { name: '极简纯白', readStart: '#FFFFFF', readEnd: '#E2E8F0', unread: '#8896AB' },
]

const OPACITY_STEPS = [100, 85, 70, 55, 40, 25]
const LAYOUT_ORDER: WebLyricLayoutMode[] = ['two-center', 'two-ktv', 'one', 'three']
const LAYOUT_LABEL: Record<WebLyricLayoutMode, string> = {
  'two-center': '2行·居中',
  'two-ktv': '2行·交替',
  one: '1行·极简',
  three: '3行·滚动',
}

interface StoredLyricCfg {
  mode: WebLyricLayoutMode
  presetIdx: number
  useCustom: boolean
  customRead: string
  customUnread: string
  fontSize: number
  opacity: number
  backdrop: boolean
  width: number
  pos: { x: number; y: number } | null
}

const CFG_KEY = 'pl.desktopLyric.webCfg'

function loadLyricCfg(): StoredLyricCfg {
  const def: StoredLyricCfg = {
    mode: 'two-center',
    presetIdx: 0,
    useCustom: false,
    customRead: '#38BDF8',
    customUnread: '#CBD5E1',
    fontSize: 22,
    opacity: 95,
    backdrop: false,
    width: 720,
    pos: null,
  }
  try {
    const raw = localStorage.getItem(CFG_KEY)
    if (!raw) return def
    const parsed = JSON.parse(raw) as Partial<StoredLyricCfg>
    return {
      mode: LAYOUT_ORDER.includes(parsed.mode as WebLyricLayoutMode) ? (parsed.mode as WebLyricLayoutMode) : def.mode,
      presetIdx: typeof parsed.presetIdx === 'number' && parsed.presetIdx >= 0 && parsed.presetIdx < LYRIC_PRESETS.length ? parsed.presetIdx : 0,
      useCustom: Boolean(parsed.useCustom),
      customRead: typeof parsed.customRead === 'string' && /^#[0-9a-f]{6}$/i.test(parsed.customRead) ? parsed.customRead : def.customRead,
      customUnread: typeof parsed.customUnread === 'string' && /^#[0-9a-f]{6}$/i.test(parsed.customUnread) ? parsed.customUnread : def.customUnread,
      fontSize: typeof parsed.fontSize === 'number' ? Math.max(12, Math.min(38, parsed.fontSize)) : def.fontSize,
      opacity: typeof parsed.opacity === 'number' ? Math.max(25, Math.min(100, parsed.opacity)) : def.opacity,
      backdrop: Boolean(parsed.backdrop),
      width: typeof parsed.width === 'number' ? Math.max(360, Math.min(1400, parsed.width)) : def.width,
      pos:
        parsed.pos && typeof parsed.pos.x === 'number' && typeof parsed.pos.y === 'number'
          ? { x: parsed.pos.x, y: parsed.pos.y }
          : null,
    }
  } catch {
    return def
  }
}

function KaraokeText({
  text,
  sweep,
  align = 'center',
  scale = 1,
  dim = 1,
  readStart,
  readEnd,
  unread,
  fontSize,
}: {
  text: string
  sweep: number
  align?: 'left' | 'center' | 'right'
  scale?: number
  dim?: number
  readStart: string
  readEnd: string
  unread: string
  fontSize: number
}) {
  const clamped = Math.max(0, Math.min(1, sweep))
  const clipRight = `${((1 - clamped) * 100).toFixed(2)}%`
  const px = Math.round(fontSize * scale)

  return (
    <div className={`flyric-row align-${align}`} style={{ opacity: dim }}>
      <span className="flyric-line-wrap" style={{ fontSize: `${px}px` }}>
        <span className="flyric-line-base" style={{ color: unread }}>
          {text}
        </span>
        {clamped > 0.002 && (
          <span
            className="flyric-line-active"
            aria-hidden
            style={{
              backgroundImage: `linear-gradient(90deg, ${readStart}, ${readEnd})`,
              clipPath: `inset(0 ${clipRight} 0 0)`,
            }}
          >
            {text}
          </span>
        )}
      </span>
    </div>
  )
}

export function FloatingLyricBar({
  lines,
  lineIdx,
  lineProgress,
  paraProgress,
  fallbackText,
  loading,
  locked,
  onLockedChange,
  onClose,
}: {
  lines: string[]
  lineIdx: number
  lineProgress: number
  paraProgress?: number
  fallbackText?: string
  loading?: boolean
  locked: boolean
  onLockedChange: (next: boolean) => void
  onClose: () => void
}) {
  const [cfg, setCfg] = useState<StoredLyricCfg>(loadLyricCfg)
  const [colorPopOpen, setColorPopOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const readColorInputRef = useRef<HTMLInputElement>(null)
  const unreadColorInputRef = useRef<HTMLInputElement>(null)

  const updateCfg = (patch: Partial<StoredLyricCfg>) => {
    setCfg((prev) => {
      const next = { ...prev, ...patch }
      try {
        localStorage.setItem(CFG_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }

  useEffect(() => {
    if (locked) setColorPopOpen(false)
  }, [locked])

  const effectiveColors = useMemo(() => {
    if (cfg.useCustom) {
      return {
        name: '自定义',
        readStart: cfg.customRead,
        readEnd: cfg.customRead,
        unread: cfg.customUnread,
      }
    }
    return LYRIC_PRESETS[cfg.presetIdx] ?? LYRIC_PRESETS[0]!
  }, [cfg.useCustom, cfg.customRead, cfg.customUnread, cfg.presetIdx])

  const wrappedModel = useMemo(() => {
    const raw = (fallbackText ?? '').trim()
    if (!raw) return null
    const availW = Math.max(240, Math.min(cfg.width, window.innerWidth - 24) - 48)
    return wrapParagraphToFillWidth(raw, availW, cfg.fontSize)
  }, [fallbackText, cfg.width, cfg.fontSize])

  const { effectiveLines, idx, activeSweep } = useMemo(() => {
    if (wrappedModel && wrappedModel.lines.length > 0 && typeof paraProgress === 'number') {
      const targetW = Math.max(0, Math.min(1, paraProgress)) * wrappedModel.totalWeight
      let picked = wrappedModel.lines.length - 1
      for (let i = 0; i < wrappedModel.lines.length; i++) {
        const ln = wrappedModel.lines[i]!
        if (targetW <= ln.startWeight + ln.weight || i === wrappedModel.lines.length - 1) {
          picked = i
          break
        }
      }
      const seg = wrappedModel.lines[picked]!
      const localW = Math.max(0, Math.min(seg.weight, targetW - seg.startWeight))
      const n = seg.charWeights.length
      let sweep = 1
      if (n > 0) {
        let acc = 0
        for (let k = 0; k < n; k++) {
          const cw = seg.charWeights[k] ?? 1
          if (localW <= acc + cw || k === n - 1) {
            const frac = cw > 0 ? Math.min(1, Math.max(0, (localW - acc) / cw)) : 1
            sweep = Math.min(1, Math.max(0, (k + frac) / n))
            break
          }
          acc += cw
        }
      }
      return { effectiveLines: wrappedModel.lines.map((l) => l.text), idx: picked, activeSweep: sweep }
    }
    const list = lines.length > 0 ? lines : (fallbackText ?? '').trim() ? [(fallbackText ?? '').trim()] : []
    const clampedIdx = list.length > 0 ? Math.max(0, Math.min(list.length - 1, lineIdx)) : 0
    return { effectiveLines: list, idx: clampedIdx, activeSweep: lineProgress }
  }, [wrappedModel, paraProgress, lines, fallbackText, lineIdx, lineProgress])

  const curr = effectiveLines[idx] ?? ''
  const prev = idx > 0 ? effectiveLines[idx - 1] ?? '' : ''
  const next = idx + 1 < effectiveLines.length ? effectiveLines[idx + 1] ?? '' : ''

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (locked) return
    if ((e.target as HTMLElement).closest('button, input, .flyric-resize-handle, .flyric-color-pop')) return
    const el = rootRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const origX = rect.left
    const origY = rect.top

    const onMove = (ev: PointerEvent) => {
      const nx = Math.max(8, Math.min(window.innerWidth - rect.width - 8, origX + (ev.clientX - startX)))
      const ny = Math.max(8, Math.min(window.innerHeight - rect.height - 8, origY + (ev.clientY - startY)))
      updateCfg({ pos: { x: Math.round(nx), y: Math.round(ny) } })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const startResize = (dir: -1 | 1, e: React.PointerEvent<HTMLDivElement>) => {
    if (locked) return
    e.stopPropagation()
    const el = rootRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const origW = rect.width
    const origLeft = rect.left

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      const maxW = Math.min(1400, window.innerWidth - 24)
      const nextW = Math.max(360, Math.min(maxW, Math.round(origW + dx * dir)))
      if (dir === -1) {
        const nextLeft = Math.max(8, Math.round(origLeft + (origW - nextW)))
        updateCfg({ width: nextW, pos: { x: nextLeft, y: Math.round(rect.top) } })
      } else {
        updateCfg({ width: nextW })
      }
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const cycleLayout = () => {
    const curIdx = LAYOUT_ORDER.indexOf(cfg.mode)
    const nextMode = LAYOUT_ORDER[(curIdx + 1) % LAYOUT_ORDER.length]!
    updateCfg({ mode: nextMode })
  }

  const cycleOpacity = () => {
    let nextOp = 100
    for (let i = 0; i < OPACITY_STEPS.length; i++) {
      if (cfg.opacity >= OPACITY_STEPS[i]! - 3) {
        nextOp = OPACITY_STEPS[(i + 1) % OPACITY_STEPS.length]!
        break
      }
    }
    updateCfg({ opacity: nextOp })
  }

  const boxStyle: React.CSSProperties = {
    width: `min(${cfg.width}px, calc(100vw - 24px))`,
    ...(cfg.pos
      ? { left: `${cfg.pos.x}px`, top: `${cfg.pos.y}px`, transform: 'none', bottom: 'auto' }
      : {}),
  }

  const evenActive = idx % 2 === 0

  return (
    <div
      ref={rootRef}
      className={`flyric-floating${locked ? ' is-locked' : ''}${cfg.backdrop ? ' has-backdrop' : ''}`}
      style={boxStyle}
      onPointerDown={startDrag}
      onWheel={(e) => {
        if (locked) return
        const step = e.deltaY < 0 ? 5 : -5
        updateCfg({ opacity: Math.max(25, Math.min(100, cfg.opacity + step)) })
      }}
    >
      {!locked && (
        <>
          <div className="flyric-resize-handle left" onPointerDown={(e) => startResize(-1, e)} title="拖拽调整歌词宽度" />
          <div className="flyric-resize-handle right" onPointerDown={(e) => startResize(1, e)} title="拖拽调整歌词宽度" />
          <div className="flyric-toolbar">
            <button
              type="button"
              className="flyric-tbtn"
              title="切换歌词配色 / 自定义颜色"
              onClick={() => setColorPopOpen((v) => !v)}
            >
              <span className="flyric-color-dot" style={{ background: effectiveColors.readEnd }} />
              <span>{effectiveColors.name}</span>
            </button>
            <button type="button" className="flyric-tbtn" title="切换行数与排版模式" onClick={cycleLayout}>
              {LAYOUT_LABEL[cfg.mode]}
            </button>
            <button
              type="button"
              className="flyric-tbtn"
              title="减小字号"
              onClick={() => updateCfg({ fontSize: Math.max(12, cfg.fontSize - 2) })}
            >
              A-
            </button>
            <button
              type="button"
              className="flyric-tbtn"
              title="增大字号"
              onClick={() => updateCfg({ fontSize: Math.min(38, cfg.fontSize + 2) })}
            >
              A+
            </button>
            <button
              type="button"
              className="flyric-tbtn"
              title="点击切换透明度（支持鼠标滚轮微调）"
              onClick={cycleOpacity}
            >
              {cfg.opacity}%
            </button>
            <button
              type="button"
              className={`flyric-tbtn${cfg.backdrop ? ' active' : ''}`}
              title="切换半透明底衬"
              onClick={() => updateCfg({ backdrop: !cfg.backdrop })}
            >
              {cfg.backdrop ? '有底衬' : '纯透明'}
            </button>
            <button
              type="button"
              className="flyric-tbtn"
              title="锁定歌词并开启鼠标点击穿透（在迷你播放器点「词」图标即可解锁）"
              onClick={() => onLockedChange(true)}
            >
              🔒 锁定
            </button>
            <button type="button" className="flyric-tbtn close" title="隐藏歌词" onClick={onClose}>
              ×
            </button>
          </div>

          {colorPopOpen && (
            <div className="flyric-color-pop" onPointerDown={(e) => e.stopPropagation()}>
              <div className="flyric-preset-row">
                {LYRIC_PRESETS.map((p, i) => (
                  <button
                    key={p.name}
                    type="button"
                    className={`flyric-preset-chip${!cfg.useCustom && cfg.presetIdx === i ? ' active' : ''}`}
                    onClick={() => updateCfg({ presetIdx: i, useCustom: false })}
                  >
                    <span className="flyric-color-dot" style={{ background: p.readEnd }} />
                    <span>{p.name}</span>
                  </button>
                ))}
              </div>
              <div className="flyric-custom-row">
                <button
                  type="button"
                  className="flyric-tbtn"
                  onClick={() => readColorInputRef.current?.click()}
                >
                  <span className="flyric-color-dot" style={{ background: cfg.customRead }} />
                  <span>已读色</span>
                </button>
                <input
                  ref={readColorInputRef}
                  type="color"
                  className="flyric-hidden-color"
                  value={cfg.customRead}
                  onChange={(e) => updateCfg({ useCustom: true, customRead: e.target.value })}
                />
                <button
                  type="button"
                  className="flyric-tbtn"
                  onClick={() => unreadColorInputRef.current?.click()}
                >
                  <span className="flyric-color-dot" style={{ background: cfg.customUnread }} />
                  <span>未读色</span>
                </button>
                <input
                  ref={unreadColorInputRef}
                  type="color"
                  className="flyric-hidden-color"
                  value={cfg.customUnread}
                  onChange={(e) => updateCfg({ useCustom: true, customUnread: e.target.value })}
                />
                <label className="flyric-op-slider">
                  <span>透明度</span>
                  <input
                    type="range"
                    min={25}
                    max={100}
                    value={cfg.opacity}
                    onChange={(e) => updateCfg({ opacity: Number(e.target.value) })}
                  />
                </label>
              </div>
            </div>
          )}
        </>
      )}

      <div className="flyric-body" style={{ opacity: cfg.opacity / 100 }}>
        {effectiveLines.length === 0 ? (
          <KaraokeText
            text={loading ? '正在合成语音…' : '暂无正在朗读的内容'}
            sweep={loading ? 0.5 : 0}
            align="center"
            scale={0.92}
            dim={0.85}
            readStart={effectiveColors.readStart}
            readEnd={effectiveColors.readEnd}
            unread={effectiveColors.unread}
            fontSize={cfg.fontSize}
          />
        ) : cfg.mode === 'one' ? (
          <KaraokeText
            text={curr}
            sweep={activeSweep}
            align="center"
            readStart={effectiveColors.readStart}
            readEnd={effectiveColors.readEnd}
            unread={effectiveColors.unread}
            fontSize={cfg.fontSize}
          />
        ) : cfg.mode === 'two-center' ? (
          <>
            <KaraokeText
              text={curr}
              sweep={activeSweep}
              align="center"
              readStart={effectiveColors.readStart}
              readEnd={effectiveColors.readEnd}
              unread={effectiveColors.unread}
              fontSize={cfg.fontSize}
            />
            {next && (
              <KaraokeText
                text={next}
                sweep={0}
                align="center"
                scale={0.86}
                dim={0.82}
                readStart={effectiveColors.readStart}
                readEnd={effectiveColors.readEnd}
                unread={effectiveColors.unread}
                fontSize={cfg.fontSize}
              />
            )}
          </>
        ) : cfg.mode === 'two-ktv' ? (
          <>
            {(evenActive ? curr : next) && (
              <KaraokeText
                text={evenActive ? curr : next}
                sweep={evenActive ? activeSweep : 0}
                align="left"
                scale={evenActive ? 1 : 0.92}
                dim={evenActive ? 1 : 0.84}
                readStart={effectiveColors.readStart}
                readEnd={effectiveColors.readEnd}
                unread={effectiveColors.unread}
                fontSize={cfg.fontSize}
              />
            )}
            {(!evenActive ? curr : next) && (
              <KaraokeText
                text={!evenActive ? curr : next}
                sweep={!evenActive ? activeSweep : 0}
                align="right"
                scale={!evenActive ? 1 : 0.92}
                dim={!evenActive ? 1 : 0.84}
                readStart={effectiveColors.readStart}
                readEnd={effectiveColors.readEnd}
                unread={effectiveColors.unread}
                fontSize={cfg.fontSize}
              />
            )}
          </>
        ) : (
          <>
            {prev && (
              <KaraokeText
                text={prev}
                sweep={1}
                align="center"
                scale={0.82}
                dim={0.48}
                readStart={effectiveColors.readStart}
                readEnd={effectiveColors.readEnd}
                unread={effectiveColors.unread}
                fontSize={cfg.fontSize}
              />
            )}
            <KaraokeText
              text={curr}
              sweep={activeSweep}
              align="center"
              readStart={effectiveColors.readStart}
              readEnd={effectiveColors.readEnd}
              unread={effectiveColors.unread}
              fontSize={cfg.fontSize}
            />
            {next && (
              <KaraokeText
                text={next}
                sweep={0}
                align="center"
                scale={0.85}
                dim={0.78}
                readStart={effectiveColors.readStart}
                readEnd={effectiveColors.readEnd}
                unread={effectiveColors.unread}
                fontSize={cfg.fontSize}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}
