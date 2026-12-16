import { useMemo, useState } from 'react'
import type { Mode, Provider, ReasoningEffort, Usage } from '../types'

interface Anchor {
  rect: DOMRect
}

const panelStyle = (rect: DOMRect, width: number): React.CSSProperties => {
  const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
  const bottom = Math.max(8, window.innerHeight - rect.top + 6)
  return { left, bottom, width }
}

export function ModelMenu({
  anchor,
  providers,
  activeProvider,
  model,
  onPick,
  onSettings,
  onClose,
}: {
  anchor: Anchor
  providers: Provider[]
  activeProvider: string
  model: string
  onPick: (providerId: string, model: string) => void
  onSettings: () => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const groups = useMemo(() => {
    return providers.map((p) => {
      const list = (p.models?.length ? p.models : [p.model]).filter(Boolean)
      const filtered = needle ? list.filter((m) => m.toLowerCase().includes(needle)) : list
      return { p, filtered }
    })
  }, [providers, needle])

  return (
    <>
      <div className="menu-mask" onClick={onClose} />
      <div className="menu model-menu" style={panelStyle(anchor.rect, 300)} onMouseDown={(e) => e.stopPropagation()}>
        <div className="menu-label">搜索模型</div>
        <input
          className="menu-search"
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="按名字过滤…"
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
          }}
        />
        <div className="menu-scroll">
          {groups.every((g) => g.filtered.length === 0) && <div className="menu-empty">没有匹配的模型</div>}
          {groups.map(({ p, filtered }) => (
            <div key={p.id} className="menu-group">
              <div className="menu-group-name">{p.name || p.baseURL}</div>
              {filtered.map((m) => {
                const active = p.id === activeProvider && m === model
                return (
                  <button
                    key={`${p.id}-${m}`}
                    className={`menu-row${active ? ' active' : ''}`}
                    onClick={() => {
                      onPick(p.id, m)
                      onClose()
                    }}
                  >
                    <span className="menu-row-text">{m}</span>
                    {active && <span className="menu-check">✓</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        <div className="menu-sep" />
        <button
          className="menu-footer"
          onClick={() => {
            onClose()
            onSettings()
          }}
        >
          在设置里换端点 / 拉取模型…
        </button>
      </div>
    </>
  )
}

const MODE_ORDER: Mode[] = ['read-only', 'guarded', 'full']
const MODE_SPEC: Record<Mode, { label: string; icon: string; tip: string; color: string }> = {
  'read-only': { label: '只读', icon: '◐', tip: '只读：写文件和执行命令一律拒绝', color: '#9AA1AC' },
  guarded: { label: '工作区内修改', icon: '✎', tip: '写文件 / 跑命令逐条询问；越界写直接拒绝', color: '#8FA6FF' },
  full: { label: '完全权限', icon: '⚠', tip: '写文件和执行命令都不再询问（危险命令仍会问一次）', color: '#F0B860' },
}

export function ModeMenu({
  anchor,
  mode,
  onPick,
  onClose,
}: {
  anchor: Anchor
  mode: Mode
  onPick: (m: Mode) => void
  onClose: () => void
}) {
  return (
    <>
      <div className="menu-mask" onClick={onClose} />
      <div className="menu mode-menu" style={panelStyle(anchor.rect, 260)} onMouseDown={(e) => e.stopPropagation()}>
        {MODE_ORDER.map((m) => {
          const spec = MODE_SPEC[m]
          return (
            <button
              key={m}
              className={`mode-row${m === mode ? ' active' : ''}`}
              onClick={() => {
                onPick(m)
                onClose()
              }}
            >
              <span className="mode-row-icon" style={{ color: spec.color }}>
                {spec.icon}
              </span>
              <span className="mode-row-main">
                <span className="mode-row-line">
                  <span className="mode-row-label">{spec.label}</span>
                  {m === mode && <span className="menu-check">✓</span>}
                </span>
                <span className="mode-row-tip">{spec.tip}</span>
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}

const REASONING_ORDER: ReasoningEffort[] = ['auto', 'low', 'medium', 'high']
const REASONING_SPEC: Record<ReasoningEffort, { label: string; icon: string; tip: string; color: string }> = {
  auto: { label: '跟随模型', icon: '◇', tip: '不发送思考等级参数，由服务端按默认走', color: '#9AA1AC' },
  low: { label: '快速', icon: '○', tip: '少想快答：改一处小地方、查一个文件时够用', color: '#7BD3A0' },
  medium: { label: '标准', icon: '◐', tip: '速度与推理深度的平衡档', color: '#8FA6FF' },
  high: { label: '深入', icon: '●', tip: '想清楚再动手：重构、排查难 bug，更慢也更费 token', color: '#F0B860' },
}

/** 模型名右侧的思考等级选择器 */
export function ReasoningMenu({
  anchor,
  reasoning,
  onPick,
  onClose,
}: {
  anchor: Anchor
  reasoning: ReasoningEffort
  onPick: (r: ReasoningEffort) => void
  onClose: () => void
}) {
  return (
    <>
      <div className="menu-mask" onClick={onClose} />
      <div className="menu mode-menu" style={panelStyle(anchor.rect, 268)} onMouseDown={(e) => e.stopPropagation()}>
        <div className="menu-label">思考等级</div>
        {REASONING_ORDER.map((r) => {
          const spec = REASONING_SPEC[r]
          return (
            <button
              key={r}
              className={`mode-row${r === reasoning ? ' active' : ''}`}
              onClick={() => {
                onPick(r)
                onClose()
              }}
            >
              <span className="mode-row-icon" style={{ color: spec.color }}>
                {spec.icon}
              </span>
              <span className="mode-row-main">
                <span className="mode-row-line">
                  <span className="mode-row-label">{spec.label}</span>
                  {r === reasoning && <span className="menu-check">✓</span>}
                </span>
                <span className="mode-row-tip">{spec.tip}</span>
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}

export function ContextCard({
  anchor,
  usage,
  contextWindow,
  onClose,
}: {
  anchor: Anchor
  usage: Usage
  contextWindow: number | null
  onClose: () => void
}) {
  const pct = contextWindow ? Math.min(100, Math.round((usage.latestPrompt / contextWindow) * 100)) : null
  // 累计缓存命中率：与平台账单同口径（命中缓存 ÷ 输入合计），中转的 prompt 不含缓存时补上分母
  const cumDen = usage.cacheRead > usage.prompt ? usage.cacheRead + usage.prompt : usage.prompt
  const cachePct =
    usage.cacheRead > 0 && cumDen > 0
      ? Math.min(100, Math.round((usage.cacheRead / cumDen) * 1000) / 10)
      : null
  return (
    <>
      <div className="menu-mask" onClick={onClose} />
      <div className="menu ctx-card" style={panelStyle(anchor.rect, 300)} onMouseDown={(e) => e.stopPropagation()}>
        <div className="ctx-title">上下文</div>
        {pct === null ? (
          <div className="ctx-dim">还没有可用的上下文用量</div>
        ) : (
          <>
            <div className="ctx-bar">
              <span style={{ width: `${pct}%` }} />
            </div>
            <div className="ctx-line">
              <span>已用</span>
              <span>
                {pct}% · {fmt(usage.latestPrompt)} / {fmt(contextWindow!)}
              </span>
            </div>
          </>
        )}
        <div className="ctx-sep" />
        <div className="ctx-line">
          <span>本次调用</span>
          <span>
            prompt {fmt(usage.latestPrompt)} · 命中缓存 {fmt(usage.latestCacheRead)}
          </span>
        </div>
        <div className="ctx-line">
          <span>本会话累计</span>
          <span>
            {usage.calls} 次 · prompt {fmt(usage.prompt)} · 输出 {fmt(usage.completion)}
          </span>
        </div>
        <div className="ctx-line">
          <span>缓存命中</span>
          <span>
            {fmt(usage.cacheRead)}
            {cachePct !== null ? `（${cachePct}%）` : ''}
          </span>
        </div>
      </div>
    </>
  )
}

function fmt(n: number): string {
  if (!n) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}