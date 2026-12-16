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
  { id: '24h', label: '近 24 小时' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '全部' },
]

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
  if (!Number.isFinite(v) || v <= 0) return '¥0.0000'
  if (v >= 1) return `¥${v.toFixed(2)}`
  if (v >= 0.01) return `¥${v.toFixed(3)}`
  return `¥${v.toFixed(4)}`
}

function fmtTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms)}ms`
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

  const maxTokens = useMemo(() => {
    if (!report?.buckets.length) return 0
    let m = 0
    for (const b of report.buckets) {
      if (b.tokens > m) m = b.tokens
    }
    return m
  }, [report])

  const summary = report?.summary
  const selectedMonth = month || report?.month || ''
  const selectedMonthOpt = useMemo(
    () => (report?.months ?? []).find((m) => m.month === selectedMonth) ?? report?.months[0] ?? null,
    [report, selectedMonth],
  )

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings usage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>用量记录看板</span>
          <div className="usage-head-actions">
            <button
              type="button"
              className="usage-refresh-btn"
              disabled={loading}
              onClick={() => onQuery(range, range === 'month' ? selectedMonth : undefined)}
              title="刷新用量统计"
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
            <button type="button" className="settings-close" onClick={onClose} title="关闭 (Esc)">
              ×
            </button>
          </div>
        </div>

        <div className="settings-scroll usage-body">
          {/* 顶部时间筛选栏 */}
          <div className="usage-filters">
            <div className="usage-pills" role="tablist" aria-label="统计时间区间">
              {PRESETS.map((p) => {
                const active = range === p.id
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`usage-pill${active ? ' active' : ''}`}
                    onClick={() => onQuery(p.id, p.id === 'month' ? selectedMonth : undefined)}
                  >
                    {p.label}
                  </button>
                )
              })}
            </div>

            <div className="usage-month-row">
              <span className="usage-month-label">按自然月：</span>
              <div className="usage-month-picker" ref={monthWrapRef}>
                <button
                  type="button"
                  className={`usage-month-trigger${monthOpen ? ' open' : ''}`}
                  aria-haspopup="listbox"
                  aria-expanded={monthOpen}
                  onClick={() => setMonthOpen((v) => !v)}
                >
                  <span className="usage-month-trigger-main mono">
                    {selectedMonthOpt ? selectedMonthOpt.month : selectedMonth || '--'}
                  </span>
                  {selectedMonthOpt && (
                    <span className="usage-month-trigger-meta mono">
                      {fmtCn(selectedMonthOpt.totalTokens)} tokens · {fmtRmb(selectedMonthOpt.costRmb)}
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
                            {fmtCn(m.totalTokens)} tokens · {fmtRmb(m.costRmb)}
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
              {report?.rangeLabel && <span className="usage-range-caption">{report.rangeLabel}</span>}
            </div>
          </div>

          {!report && loading ? (
            <div className="usage-empty-state">正在加载用量记录…</div>
          ) : (
            <>
              {/* 8 张核心 KPI 卡片 */}
              <div className="usage-kpi-grid">
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">总 Token</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.totalTokens ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.totalTokens ?? 0).toLocaleString()}</div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">输入（未缓存）</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.inputUncached ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.inputUncached ?? 0).toLocaleString()}</div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">缓存命中</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.cacheRead ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.cacheRead ?? 0).toLocaleString()}</div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">缓存写入</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.cacheWrite ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.cacheWrite ?? 0).toLocaleString()}</div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">输出</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.completion ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.completion ?? 0).toLocaleString()}</div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">花费</div>
                  <div className="usage-kpi-val">{fmtRmb(summary?.costRmb ?? 0)}</div>
                  <div className="usage-kpi-sub">
                    {summary && summary.pricedRequests > 0 ? '按公开单价估算（RMB）' : '未匹配到模型单价'}
                  </div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">请求数</div>
                  <div className="usage-kpi-val">{(summary?.requests ?? 0).toLocaleString()}</div>
                  <div className="usage-kpi-sub">
                    {summary && summary.unreportedUsage > 0
                      ? `其中 ${summary.unreportedUsage} 次未上报 usage`
                      : `平均耗时 ${fmtMs(summary?.avgMs ?? 0)}`}
                  </div>
                </div>
                <div className="usage-kpi-card">
                  <div className="usage-kpi-label">平均每请求</div>
                  <div className="usage-kpi-val">{fmtCn(summary?.avgTokensPerRequest ?? 0)}</div>
                  <div className="usage-kpi-sub mono">{(summary?.avgTokensPerRequest ?? 0).toLocaleString()} tokens</div>
                </div>
              </div>

              {/* 按时段柱状图 */}
              <section className="usage-section">
                <div className="usage-section-head usage-chart-head">
                  <span className="usage-section-title">按时段</span>
                  <span className={`usage-hover-readout mono${hovered ? '' : ' empty'}`} aria-live="polite">
                    {hovered
                      ? `${hovered.key} · 合计 ${fmtCn(hovered.tokens)}（输入 ${fmtCn(hovered.inputUncached)} / 缓存读 ${fmtCn(hovered.cacheRead)} / 输出 ${fmtCn(hovered.completion)}）· ${hovered.requests} 次 · ${fmtRmb(hovered.costRmb)}`
                      : '\u00A0'}
                  </span>
                </div>
                {report && report.buckets.length > 0 ? (
                  <div className="usage-chart-wrap" onMouseLeave={() => setHovered(null)}>
                    <div className="usage-bars">
                      {report.buckets.map((b) => {
                        const pct = maxTokens > 0 && b.tokens > 0 ? Math.max(3, (b.tokens / maxTokens) * 100) : 0
                        const isActive = hovered?.key === b.key
                        return (
                          <div
                            key={b.key}
                            className={`usage-bar-col${isActive ? ' active' : ''}`}
                            onMouseEnter={() => setHovered(b)}
                            title={`${b.key}\n合计: ${b.tokens.toLocaleString()} tokens\n请求: ${b.requests} 次\n花费: ${fmtRmb(b.costRmb)}`}
                          >
                            <div
                              className={`usage-bar-fill${b.tokens === 0 ? ' zero' : ''}`}
                              style={{ height: b.tokens > 0 ? `${pct}%` : '2px' }}
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="usage-empty-inline">该时间段暂无调用记录</div>
                )}
                <div className="usage-chart-foot">{report?.bucketRangeLabel ?? ''}</div>
              </section>

              {/* 按模型统计表 */}
              <section className="usage-section">
                <div className="usage-section-head">
                  <span className="usage-section-title">按模型</span>
                  <span className="usage-section-meta">{report?.byModel.length ?? 0} 个模型</span>
                </div>
                {report && report.byModel.length > 0 ? (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>模型</th>
                          <th className="num">请求</th>
                          <th className="num">输入</th>
                          <th className="num">缓存读</th>
                          <th className="num">缓存写</th>
                          <th className="num">输出</th>
                          <th className="num">合计</th>
                          <th className="num">花费</th>
                          <th className="share-col">占比</th>
                          <th className="num">平均耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.byModel.map((m) => (
                          <tr key={m.model}>
                            <td className="mono usage-model-cell" title={m.model}>
                              {m.model}
                            </td>
                            <td className="num mono">{m.requests.toLocaleString()}</td>
                            <td className="num mono">{fmtCn(m.inputUncached)}</td>
                            <td className="num mono">{fmtCn(m.cacheRead)}</td>
                            <td className="num mono">{fmtCn(m.cacheWrite)}</td>
                            <td className="num mono">{fmtCn(m.completion)}</td>
                            <td className="num mono usage-strong">{fmtCn(m.totalTokens)}</td>
                            <td className="num mono">{fmtRmb(m.costRmb)}</td>
                            <td className="share-col">
                              <div className="usage-share-cell">
                                <div className="usage-share-track">
                                  <div
                                    className="usage-share-fill"
                                    style={{ width: `${Math.min(100, Math.max(0, m.sharePct))}%` }}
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
                  <span className="usage-section-title">最近请求</span>
                  <span className="usage-section-meta">展示最近 {report?.recent.length ?? 0} 条</span>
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
                          const isErr = Boolean(r.error) || r.finish === 'error'
                          return (
                            <tr key={r.id}>
                              <td className="mono usage-time-cell">{fmtTime(r.at)}</td>
                              <td className="mono usage-model-cell" title={r.model}>
                                {r.model}
                              </td>
                              <td className="usage-session-cell">
                                {onOpenSession && r.sessionId ? (
                                  <button
                                    type="button"
                                    className="usage-session-link"
                                    title={`跳转到会话：${r.sessionTitle}`}
                                    onClick={() => {
                                      onOpenSession(r.sessionId)
                                      onClose()
                                    }}
                                  >
                                    {r.sessionTitle}
                                  </button>
                                ) : (
                                  <span title={r.sessionTitle}>{r.sessionTitle}</span>
                                )}
                              </td>
                              <td>
                                <span
                                  className={`usage-status${isErr ? ' err' : ' ok'}`}
                                  title={r.error ?? r.finish}
                                >
                                  {isErr ? 'error' : r.finish}
                                </span>
                              </td>
                              <td className="num mono">{fmtCn(r.inputUncached)}</td>
                              <td className="num mono">{fmtCn(r.cacheRead)}</td>
                              <td className="num mono">{fmtCn(r.completion)}</td>
                              <td className="num mono usage-strong">{fmtCn(r.totalTokens)}</td>
                              <td className="num mono">{fmtRmb(r.costRmb)}</td>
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
