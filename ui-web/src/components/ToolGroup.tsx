import { useState } from 'react'
import type { ToolRow } from '../types'

const fmtMs = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)

export function ToolLine({
  row,
  fileUrls,
  onPreview,
}: {
  row: ToolRow
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const status = row.status === 'run' ? 'run' : row.ok === false ? 'fail' : 'ok'
  const args = row.args === undefined ? '' : typeof row.args === 'string' ? row.args : JSON.stringify(row.args)
  const preview = row.preview ?? ''
  const images = row.images ?? []
  return (
    <div className={`tool-row ${status}`}>
      <button className="tool-row-head" onClick={() => setOpen(!open)}>
        <span className="tool-icon">{status === 'run' ? <span className="spinner" /> : status === 'ok' ? '✓' : '✕'}</span>
        <code className="tool-name">{row.name}</code>
        <span className="tool-sum">{row.summary || args}</span>
        {row.ms ? <span className="tool-ms">{fmtMs(row.ms)}</span> : null}
      </button>
      {images.length > 0 && (
        <div className="tool-images">
          {images.map((img) => {
            const url = fileUrls?.[img.path]
            const name = img.path.split(/[\\/]/).pop() || img.path
            return (
              <button
                key={img.path}
                className="tool-thumb"
                title={img.path}
                onClick={() => onPreview?.(img.path)}
              >
                {url ? <img src={url} alt={name} /> : <span>🖼 {name}</span>}
              </button>
            )
          })}
        </div>
      )}
      {open && (
        <div className="tool-detail">
          {args && (
            <>
              <div className="tool-label">入参</div>
              <pre>{args.length > 4000 ? `${args.slice(0, 4000)}…` : args}</pre>
            </>
          )}
          {preview && (
            <>
              <div className="tool-label">结果</div>
              <pre>{preview.length > 6000 ? `${preview.slice(0, 6000)}…` : preview}</pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function ToolList({
  tools,
  fileUrls,
  onPreview,
}: {
  tools: ToolRow[]
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  if (!tools.length) return null
  return (
    <div className="tool-group flat">
      <div className="tool-list">
        {tools.map((t, idx) => (
          <ToolLine key={t.id || `${t.name}-${t.step ?? 0}-${idx}`} row={t} fileUrls={fileUrls} onPreview={onPreview} />
        ))}
      </div>
    </div>
  )
}

export function ToolGroup({
  tools,
  defaultOpen = false,
  fileUrls,
  onPreview,
}: {
  tools: ToolRow[]
  defaultOpen?: boolean
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  if (!tools.length) return null
  let totalMs = 0
  let failed = 0
  const counts = new Map<string, number>()
  for (const t of tools) {
    totalMs += t.ms ?? 0
    if (t.ok === false) failed++
    counts.set(t.name, (counts.get(t.name) ?? 0) + 1)
  }
  const running = tools.some((t) => t.status === 'run')
  const sum = [...counts.entries()].map(([n, c]) => `${n} ×${c}`).join(' · ')
  return (
    <div className="tool-group">
      <button className="tool-group-head" onClick={() => setOpen(!open)}>
        <span className="tg-title">
          {open ? '▾' : '▸'} {tools.length} 次工具调用
          {totalMs > 0 ? ` · 共 ${fmtMs(totalMs)}` : ''}
        </span>
        <span className="tg-sum">
          {running && <span className="tg-running">运行中... · </span>}
          {sum}
          {failed > 0 && <span className="tg-fail"> · {failed} 失败</span>}
        </span>
      </button>
      {open && (
        <div className="tool-list">
          {tools.map((t, idx) => (
            <ToolLine key={t.id || `${t.name}-${t.step ?? 0}-${idx}`} row={t} fileUrls={fileUrls} onPreview={onPreview} />
          ))}
        </div>
      )}
    </div>
  )
}