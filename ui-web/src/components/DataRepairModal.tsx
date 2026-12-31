import { useCallback, useEffect, useMemo, useState } from 'react'
import { onHostLine, postDataRepairShellMsg, sendCmd } from '../bridge'

interface RepairBlock {
  meter_id: number | string
  meter_name?: string
  point_code: string
  segment: number | string
  power_direct?: number | string
  block_rows: number
  block_start: string
  block_end: string
  anchor_time: string | null
  anchor_value: string | number | null
  next_time: string | null
  next_value: string | number | null
  step_value: string | number | null
  step_ratio: string | number | null
  detect_status: string
}

interface PreviewRow {
  meter_id: number | string
  point_code: string
  segment: number | string
  report_time: string
  before_value: string | number
  after_value: string | number
  anchor_value: string | number
  next_value: string | number
  block_rows: number
  k: number
  delta_value: string | number
  before_ratio: string | number | null
}

function fmtDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function defaultRange(): { start: string; end: string } {
  const now = new Date()
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3)
  return { start: fmtDate(start), end: fmtDate(end) }
}

function blockKey(b: RepairBlock): string {
  return `${b.meter_id}|${b.point_code}|${b.segment}|${b.block_start}`
}

function statusMeta(st: string): { label: string; cls: string } {
  switch (st) {
    case 'REPAIRABLE':
      return { label: '可修复', cls: 'ok' }
    case 'STEP_TOO_LARGE':
      return { label: '步长过大', cls: 'warn' }
    case 'NO_NEXT_ANCHOR':
      return { label: '无后锚点', cls: 'muted' }
    case 'NO_PREV_ANCHOR':
      return { label: '无前锚点', cls: 'muted' }
    case 'COUNTER_RESET':
      return { label: '表计清零', cls: 'err' }
    default:
      return { label: st || '未知', cls: 'muted' }
  }
}

export function DataRepairModal({ onClose, detached = false }: { onClose: () => void; detached?: boolean }) {
  const initRange = useMemo(defaultRange, [])
  const [instance, setInstance] = useState('数智能效saas现网-doris')
  const [db, setDb] = useState('chujiang_dm')
  const [dbs, setDbs] = useState<string[]>([])
  const [startDate, setStartDate] = useState(initRange.start)
  const [endDate, setEndDate] = useState(initRange.end)
  const [meters, setMeters] = useState('')
  const [threshold, setThreshold] = useState('5.0')
  const [pinned, setPinned] = useState(false)

  const [detecting, setDetecting] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [blocks, setBlocks] = useState<RepairBlock[]>([])
  const [detectElapsed, setDetectElapsed] = useState<number | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'rows' | 'apply' | 'rollback'>('rows')

  const [rows, setRows] = useState<PreviewRow[]>([])
  const [batchId, setBatchId] = useState('')
  const [sqlDigest, setSqlDigest] = useState('')
  const [applySql, setApplySql] = useState('')
  const [rollbackSql, setRollbackSql] = useState('')
  const [rollbackBatchInput, setRollbackBatchInput] = useState('')
  const [copied, setCopied] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null)

  const selectedBlock = useMemo(
    () => blocks.find((b) => blockKey(b) === selectedKey) ?? null,
    [blocks, selectedKey],
  )

  const statusCounts = useMemo(() => {
    const m: Record<string, number> = {}
    for (const b of blocks) {
      m[b.detect_status] = (m[b.detect_status] ?? 0) + 1
    }
    return m
  }, [blocks])

  const loadPreview = useCallback(
    (b: RepairBlock) => {
      setSelectedKey(blockKey(b))
      setPreviewing(true)
      setNotice(null)
      setRows([])
      setApplySql('')
      void sendCmd({
        cmd: 'data-repair-preview',
        requestId: `rep-pre-${Date.now()}`,
        instance,
        db,
        startTime: `${startDate} 00:00:00`,
        endTime: `${endDate} 00:00:00`,
        meterId: b.meter_id,
        pointCode: b.point_code,
        segment: b.segment,
        blockStart: b.block_start,
        blockEnd: b.block_end,
        threshold: Number(threshold) || 5.0,
      })
    },
    [instance, db, startDate, endDate, threshold],
  )

  const runDetect = useCallback(() => {
    setDetecting(true)
    setNotice(null)
    setBlocks([])
    setSelectedKey(null)
    setRows([])
    setApplySql('')
    void sendCmd({
      cmd: 'data-repair-detect',
      requestId: `rep-det-${Date.now()}`,
      instance,
      db,
      startTime: `${startDate} 00:00:00`,
      endTime: `${endDate} 00:00:00`,
      meters,
      threshold: Number(threshold) || 5.0,
    })
  }, [instance, db, startDate, endDate, meters, threshold])

  useEffect(() => {
    if (detached) {
      document.title = '数据补数预览工作台 - PackLeader'
      postDataRepairShellMsg({ t: 'data-repair-ready' })
    }
    void sendCmd({ cmd: 'data-repair-dbs', requestId: `rep-dbs-${Date.now()}` })
  }, [detached])

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(ev.type ?? '')
      if (!type.startsWith('data-repair-')) return

      if (type === 'data-repair-dbs') {
        if (typeof ev.instance === 'string' && ev.instance) setInstance(ev.instance)
        if (typeof ev.defaultDb === 'string' && ev.defaultDb) setDb(ev.defaultDb)
        if (typeof ev.defaultThreshold === 'number') setThreshold(String(ev.defaultThreshold))
        if (ev.ok && Array.isArray(ev.dbs)) {
          setDbs(ev.dbs.map(String))
        } else if (ev.error) {
          setNotice({ kind: 'warn', text: String(ev.error) })
        }
        return
      }

      if (type === 'data-repair-detect') {
        setDetecting(false)
        if (ev.ok) {
          const list = Array.isArray(ev.blocks) ? (ev.blocks as RepairBlock[]) : []
          setBlocks(list)
          setDetectElapsed(typeof ev.elapsedMs === 'number' ? ev.elapsedMs : null)
          if (list.length === 0) {
            setNotice({ kind: 'ok', text: `巡检完成：${String(ev.db ?? db)} 在所选时间窗内无掉零读数块。` })
          } else {
            const firstRepairable = list.find((b) => b.detect_status === 'REPAIRABLE') ?? list[0]
            if (firstRepairable) loadPreview(firstRepairable)
          }
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '检测失败') })
        }
        return
      }

      if (type === 'data-repair-preview') {
        setPreviewing(false)
        if (ev.ok) {
          const list = Array.isArray(ev.rows) ? (ev.rows as PreviewRow[]) : []
          setRows(list)
          const bid = String(ev.batchId ?? '')
          setBatchId(bid)
          setRollbackBatchInput(bid)
          setSqlDigest(String(ev.sqlDigest ?? ''))
          setApplySql(String(ev.applySql ?? ''))
          setRollbackSql(String(ev.rollbackSql ?? ''))
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '预览失败') })
        }
        return
      }

      if (type === 'data-repair-rollback') {
        if (ev.ok) {
          setRollbackSql(String(ev.rollbackSql ?? ''))
          setSqlDigest(String(ev.sqlDigest ?? ''))
          setNotice({ kind: 'ok', text: `已生成批次 ${String(ev.batchId ?? '')} 的回滚 SQL` })
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '生成回滚 SQL 失败') })
        }
      }
    })
    return off
  }, [db, loadPreview])

  const copyText = async (tag: string, text: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(tag)
      setTimeout(() => setCopied((cur) => (cur === tag ? null : cur)), 1800)
    } catch {
      setNotice({ kind: 'warn', text: '复制到剪贴板失败，请手动选中复制。' })
    }
  }

  const impact = useMemo(() => {
    if (!selectedBlock) return null
    const a = Number(selectedBlock.anchor_value ?? 0)
    const b = Number(selectedBlock.next_value ?? 0)
    if (selectedBlock.next_value == null || b <= a) return null
    const fakeUsage = b
    const realUsage = b - a
    const dropPct = fakeUsage > 0 ? ((fakeUsage - realUsage) / fakeUsage) * 100 : 0
    return { fakeUsage, realUsage, fakeDelta: a, dropPct }
  }, [selectedBlock])

  const togglePin = () => {
    const next = !pinned
    setPinned(next)
    postDataRepairShellMsg({ t: 'data-repair-pin', pinned: next })
  }

  const minimizeToTray = () => {
    postDataRepairShellMsg({ t: 'data-repair-tray' })
  }

  const panelContent = (
    <div className={detached ? 'rep-modal rep-modal-detached' : 'rep-modal'} onClick={(e) => e.stopPropagation()}>
        <div className="rep-head">
          <div className="rep-head-left">
            <span className="rep-head-ico" aria-hidden>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path d="M2.5 11.5 6 7.5l2.8 2.5L13.5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                <circle cx="6" cy="7.5" r="1.2" fill="currentColor" />
                <circle cx="8.8" cy="10" r="1.2" fill="currentColor" />
              </svg>
            </span>
            <span className="rep-title">数据补数预览工作台</span>
            <span className="rep-pill">R01_ZERO_DROP · 只读走 Archery · 写库走工单</span>
          </div>
          <div className="rep-head-actions">
            {detached && (
              <>
                <button
                  type="button"
                  className={`rep-icon-btn${pinned ? ' active' : ''}`}
                  onClick={togglePin}
                  title={pinned ? '取消窗口置顶' : '窗口置顶'}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M9.8 2.4 13.6 6.2l-1.4 1.4-1.1-.4-2.3 2.3.4 2.1-1.1 1.1-2.2-2.2-2.7 2.7-.8-.8 2.7-2.7-2.2-2.2 1.1-1.1 2.1.4 2.3-2.3-.4-1.1 1.4-1.4Z"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  className="rep-icon-btn"
                  onClick={minimizeToTray}
                  title="最小化到系统托盘"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path d="M3 10.5h10M8 3v5.5M5.5 6.5 8 9l2.5-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </>
            )}
            <button type="button" className="rep-close" onClick={onClose} title={detached ? '关闭窗口' : '关闭 (ESC)'}>
              ×
            </button>
          </div>
        </div>

        <div className="rep-toolbar">
          <label className="rep-field">
            <span>租户库</span>
            <input
              list="rep-db-list"
              value={db}
              onChange={(e) => setDb(e.target.value)}
              placeholder="chujiang_dm"
            />
            <datalist id="rep-db-list">
              {dbs.map((d) => (
                <option key={d} value={d} />
              ))}
            </datalist>
          </label>
          <label className="rep-field">
            <span>开始日期</span>
            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
          <label className="rep-field">
            <span>结束日期(不含)</span>
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          </label>
          <label className="rep-field rep-field-sm">
            <span>表计过滤</span>
            <input
              value={meters}
              onChange={(e) => setMeters(e.target.value)}
              placeholder="空=全量，如 17,18"
            />
          </label>
          <label className="rep-field rep-field-xs">
            <span>步长阈值(%)</span>
            <input
              type="number"
              step="0.5"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          <button type="button" className="rep-btn primary" disabled={detecting} onClick={runDetect}>
            {detecting ? '巡检中…' : '开始巡检'}
          </button>
        </div>

        {notice && <div className={`rep-notice ${notice.kind}`}>{notice.text}</div>}

        <div className="rep-stats">
          <span>
            候选块：<strong>{blocks.length}</strong>
          </span>
          <span className="ok">
            可修复：<strong>{statusCounts.REPAIRABLE ?? 0}</strong>
          </span>
          <span className="warn">
            步长过大：<strong>{statusCounts.STEP_TOO_LARGE ?? 0}</strong>
          </span>
          <span className="muted">
            无后/前锚点：<strong>{(statusCounts.NO_NEXT_ANCHOR ?? 0) + (statusCounts.NO_PREV_ANCHOR ?? 0)}</strong>
          </span>
          <span className="err">
            表计清零：<strong>{statusCounts.COUNTER_RESET ?? 0}</strong>
          </span>
          {detectElapsed !== null && <span className="rep-elapsed">耗时 {detectElapsed} ms</span>}
        </div>

        <div className="rep-body">
          <div className="rep-list">
            {blocks.length === 0 ? (
              <div className="rep-empty">
                {detecting ? '正在通过 Archery 检测掉零块…' : '点击上方「开始巡检」检测掉零读数块'}
              </div>
            ) : (
              blocks.map((b) => {
                const k = blockKey(b)
                const meta = statusMeta(b.detect_status)
                const meterName = String(b.meter_name ?? '').trim()
                const copyTag = `meter:${k}`
                const copyVal = meterName || String(b.meter_id)
                return (
                  <div
                    key={k}
                    role="button"
                    tabIndex={0}
                    className={`rep-block-card${selectedKey === k ? ' active' : ''}`}
                    onClick={() => loadPreview(b)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        loadPreview(b)
                      }
                    }}
                  >
                    <div className="rep-block-top">
                      <strong>
                        表计 {b.meter_id} · seg{b.segment}
                      </strong>
                      <span className={`rep-badge ${meta.cls}`}>{meta.label}</span>
                    </div>
                    <div className="rep-block-meter-row">
                      <span className="rep-block-meter-name" title={meterName || `表计 ${b.meter_id}`}>
                        {meterName || '(未命名表计)'}
                      </span>
                      <button
                        type="button"
                        className={`rep-copy-ico${copied === copyTag ? ' copied' : ''}`}
                        title={copied === copyTag ? '已复制' : `复制表计名称：${copyVal}`}
                        aria-label={`复制表计名称 ${copyVal}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void copyText(copyTag, copyVal)
                        }}
                      >
                        {copied === copyTag ? (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                            <path d="M3.2 8.4 6.5 11.7 13 4.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        ) : (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                            <rect x="5.5" y="5.5" width="7.5" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                            <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H4A1.5 1.5 0 0 0 2.5 3.5v6A1.5 1.5 0 0 0 4 11h1.5" stroke="currentColor" strokeWidth="1.3" />
                          </svg>
                        )}
                      </button>
                    </div>
                    <div className="rep-block-code">{b.point_code}</div>
                    <div className="rep-block-meta">
                      <span>{b.block_rows} 行</span>
                      <span>
                        {String(b.block_start).slice(5, 16)} ~ {String(b.block_end).slice(5, 16)}
                      </span>
                    </div>
                    <div className="rep-block-meta">
                      <span>
                        A={b.anchor_value ?? '-'} → B={b.next_value ?? '-'}
                      </span>
                      {b.step_value != null && (
                        <span>
                          步长 {b.step_value} ({b.step_ratio}%)
                        </span>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div className="rep-detail">
            {selectedBlock && impact && (
              <div className="rep-impact-bar">
                <div>
                  <span className="rep-impact-lbl">修复前电量（含假电量）</span>
                  <strong className="bad">{impact.fakeUsage.toFixed(2)}</strong>
                </div>
                <div>
                  <span className="rep-impact-lbl">修复后真实增量</span>
                  <strong className="good">{impact.realUsage.toFixed(2)}</strong>
                </div>
                <div>
                  <span className="rep-impact-lbl">消除假电量</span>
                  <strong className="delta">
                    -{impact.fakeDelta.toFixed(2)} ({impact.dropPct.toFixed(2)}%)
                  </strong>
                </div>
                {batchId && (
                  <div>
                    <span className="rep-impact-lbl">批次 / SQL 指纹</span>
                    <code>
                      {batchId} · {sqlDigest}
                    </code>
                  </div>
                )}
              </div>
            )}

            <div className="rep-tabs">
              <button
                type="button"
                className={activeTab === 'rows' ? 'active' : ''}
                onClick={() => setActiveTab('rows')}
              >
                逐行前后对比 ({rows.length})
              </button>
              <button
                type="button"
                className={activeTab === 'apply' ? 'active' : ''}
                onClick={() => setActiveTab('apply')}
              >
                修复 SQL（Archery 工单）
              </button>
              <button
                type="button"
                className={activeTab === 'rollback' ? 'active' : ''}
                onClick={() => setActiveTab('rollback')}
              >
                一键回滚 SQL
              </button>
            </div>

            <div className="rep-tab-panel">
              {activeTab === 'rows' && (
                <>
                  {previewing ? (
                    <div className="rep-empty">正在加载逐行前后对比…</div>
                  ) : rows.length === 0 ? (
                    <div className="rep-empty">
                      {selectedBlock
                        ? `该块状态为 ${selectedBlock.detect_status}，无插值预览行。`
                        : '在左侧选择一个候选块查看逐行修复前后对比。'}
                    </div>
                  ) : (
                    <div className="rep-table-wrap">
                      <table className="rep-table">
                        <thead>
                          <tr>
                            <th>k / N</th>
                            <th>上报时间</th>
                            <th className="num">修复前</th>
                            <th className="num">修复后</th>
                            <th className="num">增量 (after - before)</th>
                            <th className="num">前锚点 A</th>
                            <th className="num">后锚点 B</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((r) => (
                            <tr key={`${r.report_time}-${r.k}`}>
                              <td>
                                {r.k} / {r.block_rows}
                              </td>
                              <td>{r.report_time}</td>
                              <td className="num bad">{r.before_value}</td>
                              <td className="num good">{r.after_value}</td>
                              <td className="num delta">+{r.delta_value}</td>
                              <td className="num">{r.anchor_value}</td>
                              <td className="num">{r.next_value}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}

              {activeTab === 'apply' && (
                <div className="rep-sql-pane">
                  <div className="rep-sql-bar">
                    <span>
                      批次：<code>{batchId || '-'}</code> ｜ 指纹：<code>{sqlDigest || '-'}</code>
                      （请拆成两条提交 Archery 工单：先审计表、后点位表）
                    </span>
                    <button
                      type="button"
                      className="rep-btn"
                      disabled={!applySql}
                      onClick={() => void copyText('apply', applySql)}
                    >
                      {copied === 'apply' ? '已复制' : '复制修复 SQL'}
                    </button>
                  </div>
                  <pre className="rep-sql-box">{applySql || '-- 请先在左侧选择可修复的候选块 --'}</pre>
                </div>
              )}

              {activeTab === 'rollback' && (
                <div className="rep-sql-pane">
                  <div className="rep-sql-bar">
                    <div className="rep-rb-input">
                      <span>批次号：</span>
                      <input
                        value={rollbackBatchInput}
                        onChange={(e) => setRollbackBatchInput(e.target.value)}
                        placeholder="如 BAT20261231_120000"
                      />
                      <button
                        type="button"
                        className="rep-btn"
                        onClick={() =>
                          void sendCmd({
                            cmd: 'data-repair-rollback',
                            requestId: `rep-rb-${Date.now()}`,
                            batchId: rollbackBatchInput,
                          })
                        }
                      >
                        生成回滚 SQL
                      </button>
                    </div>
                    <button
                      type="button"
                      className="rep-btn"
                      disabled={!rollbackSql}
                      onClick={() => void copyText('rollback', rollbackSql)}
                    >
                      {copied === 'rollback' ? '已复制' : '复制回滚 SQL'}
                    </button>
                  </div>
                  <pre className="rep-sql-box">{rollbackSql || '-- 输入批次号点击「生成回滚 SQL」 --'}</pre>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
  )

  if (detached) {
    return <div className="rep-detached-root">{panelContent}</div>
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      {panelContent}
    </div>
  )
}
