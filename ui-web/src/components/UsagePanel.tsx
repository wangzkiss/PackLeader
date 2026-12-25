import { useEffect, useMemo, useRef, useState } from 'react'
import type { UsageBucket, UsageRange, UsageReport } from '../types'

interface Props {
  report: UsageReport | null
  loading: boolean
  range: UsageRange
  month: string
  onQuery: (range: UsageRange, month?: string) => void
  onOpenSession?: (sessionId: string) => void
  onClose: () => void
}

const PRESETS: Array<{ id: UsageRange; label: string }> = [
  { id: 'today', label: '今天' },
  { id: '24h', label: '近 24h' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '全部' },
]

const MODEL_DOT_COLORS = ['#60a5fa', '#34d399', '#a78bfa', '#fbbf24', '#f472b6', '#38bdf8']

function fmtCn(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0'
  const abs = Math.abs(n)
  if (abs >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`
  if (abs >= 10_000) {
    const v = n / 10_000
    return `${v >= 100 ? v.toFixed(1) : v.toFixed(2)}万`
  }
  return Math.round(n).toLocaleString()
}

function fmtRmb(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '¥0.00'
  if (v >= 1) return `¥${v.toFixed(2)}`
  if (v >= 0.01) return `¥${v.toFixed(3)}`
  return `¥${v.toFixed(4)}`
}

function fmtDateTimeParts(ms: number): { date: string; time: string } {
  if (!ms) return { date: '-', time: '' }
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return {
    date: `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
  }
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms)}ms`
}

function fmtAxisLabel(key: string, kind: 'hour' | 'day' | 'month'): string {
  if (kind === 'hour') {
    const m = /(\d{2}:\d{2})$/.exec(key)
    return m ? m[1]! : key
  }
  if (kind === 'day') {
    const m = /^\d{4}-(\d{2}-\d{2})$/.exec(key)
    return m ? m[1]! : key
  }
  return key
}

function statusMeta(finish: string, error: string | null): { label: string; cls: 'ok' | 'warn' | 'err' } {
  if (error || finish === 'error') return { label: '异常', cls: 'err' }
  if (finish === 'length' || finish === 'max_tokens') return { label: '截断', cls: 'warn' }
  if (finish === 'cancelled') return { label: '取消', cls: 'warn' }
  return { label: '完成', cls: 'ok' }
}

export function UsagePanel({ report, loading, range, month, onQuery, onOpenSession, onClose }: Props) {
  const [hovered, setHovered] = useState<UsageBucket | null>(null)
  const [monthOpen, setMonthOpen] = useState(false)
  const monthWrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (monthOpen) {
          e.stopPropagation()
          setMonthOpen(false)
        } else {
          onClose()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [monthOpen, onClose])

  useEffect(() => {
    if (!monthOpen) return
    const onDown = (e: MouseEvent) => {
      if (monthWrapRef.current && !monthWrapRef.current.contains(e.target as Node)) {
        setMonthOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [monthOpen])

  const { maxTokens, peakBucket } = useMemo(() => {
    const list = report?.buckets ?? []
    let max = 0
    let peak: UsageBucket | null = null
    for (const b of list) {
      if (b.tokens > max) {
        max = b.tokens
        peak = b
      }
    }
    return { maxTokens: max, peakBucket: peak }
  }, [report])

  const axisTicks = useMemo(() => {
    const list = report?.buckets ?? []
    const kind = report?.bucketKind ?? 'hour'
    if (!list.length) return [] as Array<{ idx: number; label: string }>
    if (list.length <= 7) {
      return list.map((b, idx) => ({ idx, label: fmtAxisLabel(b.key, kind) }))
    }
    const want = 6
    const out: Array<{ idx: number; label: string }> = []
    const seen = new Set<number>()
    for (let i = 0; i <= want; i++) {
      const idx = Math.min(list.length - 1, Math.round((i * (list.length - 1)) / want))
      if (seen.has(idx)) continue
      seen.add(idx)
      out.push({ idx, label: fmtAxisLabel(list[idx]!.key, kind) })
    }
    return out
  }, [report])

  const summary = report?.summary
  const selectedMonth = month || report?.month || ''
  const selectedMonthOpt = useMemo(
    () => (report?.months ?? []).find((m) => m.month === selectedMonth) ?? report?.months[0] ?? null,
    [report, selectedMonth],
  )

  const totalTokens = summary?.totalTokens ?? 0
  const inputUncached = summary?.inputUncached ?? 0
  const cacheRead = summary?.cacheRead ?? 0
  const cacheWrite = summary?.cacheWrite ?? 0
  const completion = summary?.completion ?? 0
  const totalInput = inputUncached + cacheRead + cacheWrite
  const cacheHitRate = totalInput > 0 ? (cacheRead / totalInput) * 100 : 0
  const avgCostPerReq =
    summary && summary.requests > 0 && summary.costRmb > 0 ? summary.costRmb / summary.requests : 0

  const composition = useMemo(() => {
    const base = Math.max(1, totalTokens)
    const items = [
      { id: 'cache-read', label: '缓存命中', value: cacheRead, pct: (cacheRead / base) * 100 },
      { id: 'input', label: '未缓存输入', value: inputUncached, pct: (inputUncached / base) * 100 },
      ...(cacheWrite > 0
        ? [{ id: 'cache-write', label: '缓存写入', value: cacheWrite, pct: (cacheWrite / base) * 100 }]
        : []),
      { id: 'output', label: '输出', value: completion, pct: (completion / base) * 100 },
    ]
    return items
  }, [totalTokens, cacheRead, inputUncached, cacheWrite, completion])

  const activeBucket = hovered ?? (peakBucket && peakBucket.tokens > 0 ? peakBucket : null)
  const isTodayView = range === 'today'

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings usage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="usage-header">
          <div className="usage-header-left">
            <span className="usage-title-icon" aria-hidden>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2.5 13.5h11M4.2 11.2V7.6M8 11.2V3.2M11.8 11.2V5.6"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <span className="usage-title-text">用量记录看板</span>
            {report?.rangeLabel && <span className="usage-range-badge">{report.rangeLabel}</span>}
          </div>
          <div className="usage-head-actions">
            <button
              type="button"
              className="usage-refresh-btn"
              disabled={loading}
              onClick={() => onQuery(range, range === 'month' ? selectedMonth : undefined)}
              title="刷新用量统计"
            >
              <svg
                className={loading ? 'spin-inline' : undefined}
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
              >
                <path
                  d="M13.5 8a5.5 5.5 0 1 1-1.48-3.75M13.5 2.5v2.75h-2.75"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{loading ? '刷新中' : '刷新'}</span>
            </button>
            <button type="button" className="usage-close-btn" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
              ×
            </button>
          </div>
        </div>

        {/* 单行一体式分段筛选栏 */}
        <div className="usage-toolbar">
          <div className="usage-seg" role="tablist" aria-label="统计时间区间">
            {PRESETS.map((p) => {
              const active = range === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`usage-seg-btn${active ? ' active' : ''}`}
                  onClick={() => onQuery(p.id, p.id === 'month' ? selectedMonth : undefined)}
                >
                  {p.label}
                </button>
              )
            })}
          </div>

          <div className="usage-toolbar-right">
            <div className="usage-month-picker" ref={monthWrapRef}>
              <button
                type="button"
                className={`usage-month-trigger${monthOpen ? ' open' : ''}${range === 'month' ? ' active' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={monthOpen}
                onClick={() => setMonthOpen((v) => !v)}
                title="按自然月查看历史用量"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <rect x="2" y="3" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
                  <path d="M5 1.8v2.4M11 1.8v2.4M2 6.5h12" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                </svg>
                <span className="usage-month-trigger-main mono">
                  {selectedMonthOpt ? selectedMonthOpt.month : selectedMonth || '历史月份'}
                </span>
                {range === 'month' && selectedMonthOpt && (
                  <span className="usage-month-trigger-meta mono">
                    {fmtCn(selectedMonthOpt.totalTokens)} · {fmtRmb(selectedMonthOpt.costRmb)}
                  </span>
                )}
                <svg
                  className={`usage-month-chevron${monthOpen ? ' open' : ''}`}
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  aria-hidden
                >
                  <path
                    d="M2.75 4.5 6 7.75 9.25 4.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              {monthOpen && (
                <div className="usage-month-menu" role="listbox" aria-label="按自然月筛选">
                  {(report?.months ?? []).map((m) => {
                    const active = m.month === selectedMonth && range === 'month'
                    return (
                      <button
                        key={m.month}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`usage-month-option${active ? ' active' : ''}`}
                        onClick={() => {
                          setMonthOpen(false)
                          onQuery('month', m.month)
                        }}
                      >
                        <span className="usage-month-opt-key mono">{m.month}</span>
                        <span className="usage-month-opt-meta mono">
                          {fmtCn(m.totalTokens)} · {fmtRmb(m.costRmb)}
                        </span>
                        <span className="usage-month-opt-check" aria-hidden>
                          {active ? '✓' : ''}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="settings-scroll usage-body">
          {!report && loading ? (
            <div className="usage-empty-state">正在加载用量记录…</div>
          ) : (
            <>
              {/* 4 张核心大卡 */}
              <div className="usage-kpi-grid">
                <div className="usage-kpi-card kpi-tokens">
                  <div className="usage-kpi-top">
                    <span className="usage-kpi-label">总 Token 消耗</span>
                    <span className="usage-kpi-tag mono">
                      均 {fmtCn(summary?.avgTokensPerRequest ?? 0)} / 次
                    </span>
                  </div>
                  <div className="usage-kpi-val mono">{fmtCn(totalTokens)}</div>
                  <div className="usage-kpi-sub mono">{totalTokens.toLocaleString()} tokens</div>
                </div>

                <div className="usage-kpi-card kpi-cost">
                  <div className="usage-kpi-top">
                    <span className="usage-kpi-label">预估花费</span>
                    <span className="usage-kpi-tag mono">
                      {avgCostPerReq > 0 ? `均 ${fmtRmb(avgCostPerReq)} / 次` : 'RMB'}
                    </span>
                  </div>
                  <div className="usage-kpi-val mono">{fmtRmb(summary?.costRmb ?? 0)}</div>
                  <div className="usage-kpi-sub">
                    {summary && summary.pricedRequests > 0 ? '按模型公开单价估算' : '未匹配到模型单价'}
                  </div>
                </div>

                <div className="usage-kpi-card kpi-cache">
                  <div className="usage-kpi-top">
                    <span className="usage-kpi-label">缓存效率</span>
                    <span className="usage-kpi-tag mono">命中 {fmtCn(cacheRead)}</span>
                  </div>
                  <div className="usage-kpi-val mono">{cacheHitRate.toFixed(1)}%</div>
                  <div className="usage-kpi-sub mono">
                    未缓存 {fmtCn(inputUncached)}
                    {cacheWrite > 0 ? ` · 写入 ${fmtCn(cacheWrite)}` : ` · 输出 ${fmtCn(completion)}`}
                  </div>
                </div>

                <div className="usage-kpi-card kpi-reqs">
                  <div className="usage-kpi-top">
                    <span className="usage-kpi-label">请求与耗时</span>
                    <span className="usage-kpi-tag mono">均 {fmtMs(summary?.avgMs ?? 0)}</span>
                  </div>
                  <div className="usage-kpi-val mono">
                    {(summary?.requests ?? 0).toLocaleString()}
                    <span className="usage-kpi-unit"> 次</span>
                  </div>
                  <div className="usage-kpi-sub">
                    {summary && summary.unreportedUsage > 0
                      ? `其中 ${summary.unreportedUsage} 次未上报 usage`
                      : `覆盖 ${report?.byModel.length ?? 0} 个模型`}
                  </div>
                </div>
              </div>

              {/* Token 结构比例横条 */}
              {totalTokens > 0 && (
                <div className="usage-comp-card">
                  <div className="usage-comp-bar" role="img" aria-label="Token 构成比例">
                    {composition.map((c) =>
                      c.value > 0 ? (
                        <div
                          key={c.id}
                          className={`usage-comp-seg seg-${c.id}`}
                          style={{ width: `${Math.max(1.2, c.pct)}%` }}
                          title={`${c.label}：${c.value.toLocaleString()} tokens (${c.pct.toFixed(1)}%)`}
                        />
                      ) : null,
                    )}
                  </div>
                  <div className="usage-comp-legend">
                    {composition.map((c) => (
                      <div key={c.id} className="usage-comp-item">
                        <span className={`usage-comp-dot seg-${c.id}`} aria-hidden />
                        <span className="usage-comp-name">{c.label}</span>
                        <span className="usage-comp-val mono">{fmtCn(c.value)}</span>
                        <span className="usage-comp-pct mono">{c.pct.toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 按时段趋势柱状图 */}
              <section className="usage-section">
                <div className="usage-section-head usage-chart-head">
                  <div className="usage-section-title-group">
                    <span className="usage-section-title">按时段趋势</span>
                    {maxTokens > 0 && (
                      <span className="usage-section-pill mono">峰值 {fmtCn(maxTokens)}</span>
                    )}
                  </div>
                  <span className={`usage-hover-readout mono${activeBucket ? '' : ' empty'}`} aria-live="polite">
                    {activeBucket
                      ? `${hovered ? '' : '峰值 '}${activeBucket.key} · ${fmtCn(activeBucket.tokens)}（输入 ${fmtCn(activeBucket.inputUncached)} / 缓存 ${fmtCn(activeBucket.cacheRead)} / 输出 ${fmtCn(activeBucket.completion)}）· ${activeBucket.requests} 次 · ${fmtRmb(activeBucket.costRmb)}`
                      : '\u00A0'}
                  </span>
                </div>
                {report && report.buckets.length > 0 ? (
                  <div className="usage-chart-shell" onMouseLeave={() => setHovered(null)}>
                    <div className="usage-chart-grid" aria-hidden>
                      <div className="usage-grid-line">
                        <span className="usage-grid-label mono">{maxTokens > 0 ? fmtCn(maxTokens) : ''}</span>
                      </div>
                      <div className="usage-grid-line">
                        <span className="usage-grid-label mono">{maxTokens > 0 ? fmtCn(maxTokens / 2) : ''}</span>
                      </div>
                      <div className="usage-grid-line" />
                    </div>
                    <div className="usage-chart-wrap">
                      <div className="usage-bars">
                        {report.buckets.map((b) => {
                          const totalPct = maxTokens > 0 && b.tokens > 0 ? Math.max(4, (b.tokens / maxTokens) * 100) : 0
                          const cachedRatio = b.tokens > 0 ? Math.min(1, b.cacheRead / b.tokens) : 0
                          const freshPct = totalPct * (1 - cachedRatio)
                          const cachedPct = totalPct * cachedRatio
                          const isActive = hovered?.key === b.key
                          const isPeak = !hovered && peakBucket?.key === b.key && b.tokens > 0
                          return (
                            <div
                              key={b.key}
                              className={`usage-bar-col${isActive ? ' active' : ''}${isPeak ? ' peak' : ''}`}
                              onMouseEnter={() => setHovered(b)}
                              title={`${b.key}\n合计: ${b.tokens.toLocaleString()} tokens\n输入: ${b.inputUncached.toLocaleString()} / 缓存: ${b.cacheRead.toLocaleString()} / 输出: ${b.completion.toLocaleString()}\n请求: ${b.requests} 次 · 花费: ${fmtRmb(b.costRmb)}`}
                            >
                              {b.tokens > 0 ? (
                                <div className="usage-bar-stack" style={{ height: `${totalPct}%` }}>
                                  {freshPct > 0 && (
                                    <div
                                      className="usage-bar-fresh"
                                      style={{ height: `${Math.max(8, (freshPct / totalPct) * 100)}%` }}
                                    />
                                  )}
                                  {cachedPct > 0 && (
                                    <div
                                      className="usage-bar-cached"
                                      style={{ height: `${(cachedPct / totalPct) * 100}%` }}
                                    />
                                  )}
                                </div>
                              ) : (
                                <div className="usage-bar-zero" />
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                    {axisTicks.length > 0 && (
                      <div className="usage-axis-x mono">
                        {axisTicks.map((t) => (
                          <span key={t.idx} className="usage-axis-tick">
                            {t.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="usage-empty-inline">该时间段暂无调用记录</div>
                )}
              </section>

              {/* 按模型统计表 */}
              <section className="usage-section">
                <div className="usage-section-head">
                  <span className="usage-section-title">按模型分布</span>
                  <span className="usage-section-meta">{report?.byModel.length ?? 0} 个模型</span>
                </div>
                {report && report.byModel.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>模型</th>
                          <th className="num">请求</th>
                          <th className="num">未缓存输入</th>
                          <th className="num">缓存读</th>
                          {cacheWrite > 0 && <th className="num">缓存写</th>}
                          <th className="num">输出</th>
                          <th className="num">合计</th>
                          <th className="num">花费</th>
                          <th className="share-col">占比</th>
                          <th className="num">平均耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.byModel.map((m, idx) => (
                          <tr key={m.model}>
                            <td className="mono usage-model-cell" title={m.model}>
                              <span
                                className="usage-model-dot"
                                style={{ background: MODEL_DOT_COLORS[idx % MODEL_DOT_COLORS.length] }}
                                aria-hidden
                              />
                              <span className="usage-model-name">{m.model}</span>
                            </td>
                            <td className="num mono">{m.requests.toLocaleString()}</td>
                            <td className="num mono">{fmtCn(m.inputUncached)}</td>
                            <td className="num mono usage-dim">{fmtCn(m.cacheRead)}</td>
                            {cacheWrite > 0 && <td className="num mono usage-dim">{fmtCn(m.cacheWrite)}</td>}
                            <td className="num mono">{fmtCn(m.completion)}</td>
                            <td className="num mono usage-strong">{fmtCn(m.totalTokens)}</td>
                            <td className="num mono usage-cost-cell">{fmtRmb(m.costRmb)}</td>
                            <td className="share-col">
                              <div className="usage-share-inline">
                                <div className="usage-share-track">
                                  <div
                                    className="usage-share-fill"
                                    style={{
                                      width: `${Math.min(100, Math.max(0, m.sharePct))}%`,
                                      background: MODEL_DOT_COLORS[idx % MODEL_DOT_COLORS.length],
                                    }}
                                  />
                                </div>
                                <span className="usage-share-pct mono">{m.sharePct.toFixed(1)}%</span>
                              </div>
                            </td>
                            <td className="num mono usage-dim">{fmtMs(m.avgMs)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="usage-empty-inline">暂无模型调用数据</div>
                )}
              </section>

              {/* 最近请求表 */}
              <section className="usage-section">
                <div className="usage-section-head">
                  <span className="usage-section-title">最近请求明细</span>
                  <span className="usage-section-meta">最近 {report?.recent.length ?? 0} 条</span>
                </div>
                {report && report.recent.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>模型</th>
                          <th>会话</th>
                          <th>状态</th>
                          <th className="num">输入</th>
                          <th className="num">缓存读</th>
                          <th className="num">输出</th>
                          <th className="num">合计</th>
                          <th className="num">花费</th>
                          <th className="num">耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.recent.map((r) => {
                          const st = statusMeta(r.finish, r.error)
                          const dt = fmtDateTimeParts(r.at)
                          const highCost = r.costRmb >= 5
                          return (
                            <tr key={r.id}>
                              <td className="mono usage-time-cell" title={`${dt.date} ${dt.time}`}>
                                {!isTodayView && <span className="usage-time-date">{dt.date} </span>}
                                <span className="usage-time-clock">{dt.time}</span>
                              </td>
                              <td className="mono usage-model-cell" title={r.model}>
                                {r.model}
                              </td>
                              <td className="usage-session-cell">
                                {onOpenSession && r.sessionId ? (
                                  <button
                                    type="button"
                                    className="usage-session-pill"
                                    title={`跳转到会话：${r.sessionTitle}`}
                                    onClick={() => {
                                      onOpenSession(r.sessionId)
                                      onClose()
                                    }}
                                  >
                                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
                                      <path
                                        d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.6a1.7 1.7 0 0 1-1.7 1.7H6.6L3.6 13v-2.5H4.7A1.7 1.7 0 0 1 3 8.8V4.2Z"
                                        stroke="currentColor"
                                        strokeWidth="1.35"
                                        strokeLinejoin="round"
                                      />
                                    </svg>
                                    <span>{r.sessionTitle}</span>
                                  </button>
                                ) : (
                                  <span title={r.sessionTitle}>{r.sessionTitle}</span>
                                )}
                              </td>
                              <td>
                                <span className={`usage-status ${st.cls}`} title={r.error ?? r.finish}>
                                  <span className="usage-status-dot" aria-hidden />
                                  {st.label}
                                </span>
                              </td>
                              <td className="num mono">{fmtCn(r.inputUncached)}</td>
                              <td className="num mono usage-dim">{fmtCn(r.cacheRead)}</td>
                              <td className="num mono">{fmtCn(r.completion)}</td>
                              <td className="num mono usage-strong">{fmtCn(r.totalTokens)}</td>
                              <td className={`num mono usage-cost-cell${highCost ? ' high' : ''}`}>
                                {fmtRmb(r.costRmb)}
                              </td>
                              <td className="num mono usage-dim">{fmtMs(r.ms)}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="usage-empty-inline">该时间段暂无请求记录</div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
