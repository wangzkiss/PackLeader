import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { onHostLine, onShellMessage, postDataRepairShellMsg, sendCmd, type ResizeEdge } from '../bridge'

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

const RESIZE_EDGES: ResizeEdge[] = [
  'left',
  'right',
  'top',
  'bottom',
  'topleft',
  'topright',
  'bottomleft',
  'bottomright',
]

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
      return { label: '无后锚点', cls: 'err' }
    case 'NO_PREV_ANCHOR':
      return { label: '无前锚点', cls: 'err' }
    case 'COUNTER_RESET':
      return { label: '表计清零', cls: 'muted' }
    default:
      return { label: st || '未知', cls: 'muted' }
  }
}

/** 去除 SQL 中的所有单行（--）与块级（/* ... *\/）注释，保留字符串字面量内的内容 */
function stripSqlCommentsForCopy(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length
  let inSingle = false
  let inDouble = false

  while (i < n) {
    const ch = sql[i]
    const next = i + 1 < n ? sql[i + 1] : ''

    if (inSingle) {
      out += ch
      if (ch === "'" && next === "'") {
        out += next
        i += 2
        continue
      }
      if (ch === "'") inSingle = false
      i++
      continue
    }

    if (inDouble) {
      out += ch
      if (ch === '"' && next === '"') {
        out += next
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      i++
      continue
    }

    if (ch === "'") {
      inSingle = true
      out += ch
      i++
      continue
    }

    if (ch === '"') {
      inDouble = true
      out += ch
      i++
      continue
    }

    // 单行注释 --
    if (ch === '-' && next === '-') {
      i += 2
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i++
      continue
    }

    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && i + 1 < n && sql[i + 1] === '/')) i++
      if (i < n) i += 2
      continue
    }

    out += ch
    i++
  }

  // 清理注释移除后残留的多余空行，语句间最多保留一个空行
  const lines = out.split(/\r?\n/).map((l) => l.replace(/\s+$/, ''))
  const cleaned: string[] = []
  let prevBlank = true
  for (const line of lines) {
    if (line.trim() === '') {
      if (!prevBlank) {
        cleaned.push('')
        prevBlank = true
      }
    } else {
      cleaned.push(line)
      prevBlank = false
    }
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') cleaned.pop()
  return cleaned.join('\n')
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'AS', 'ON', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
  'OUTER', 'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'UNION', 'ALL', 'DISTINCT',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'OVER', 'PARTITION', 'ROWS', 'BETWEEN',
  'UNBOUNDED', 'PRECEDING', 'CURRENT', 'ROW', 'FOLLOWING', 'ASC', 'DESC',
  'ROUND', 'COALESCE', 'IFNULL', 'NULLIF', 'CAST', 'CONCAT', 'MAX', 'MIN', 'SUM',
  'COUNT', 'LEAD', 'LAG', 'ROW_NUMBER', 'NOW', 'CURRENT_TIMESTAMP',
])

function highlightSqlLine(line: string): ReactNode {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('--')) {
    return <span className="sql-cmt">{line}</span>
  }
  const nodes: ReactNode[] = []
  let i = 0
  const n = line.length
  let key = 0

  while (i < n) {
    if (line[i] === '-' && line[i + 1] === '-') {
      nodes.push(
        <span key={key++} className="sql-cmt">
          {line.slice(i)}
        </span>,
      )
      break
    }
    if (line[i] === "'") {
      let j = i + 1
      while (j < n) {
        if (line[j] === "'" && line[j + 1] === "'") {
          j += 2
          continue
        }
        if (line[j] === "'") {
          j++
          break
        }
        j++
      }
      nodes.push(
        <span key={key++} className="sql-str">
          {line.slice(i, j)}
        </span>,
      )
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(line[i])) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_]/.test(line[j])) j++
      const word = line.slice(i, j)
      if (SQL_KEYWORDS.has(word.toUpperCase())) {
        nodes.push(
          <span key={key++} className="sql-kw">
            {word}
          </span>,
        )
      } else {
        nodes.push(word)
      }
      i = j
      continue
    }
    if (/[0-9]/.test(line[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
      let j = i + 1
      while (j < n && /[0-9.]/.test(line[j])) j++
      nodes.push(
        <span key={key++} className="sql-num">
          {line.slice(i, j)}
        </span>,
      )
      i = j
      continue
    }
    let j = i + 1
    while (j < n && line[j] !== "'" && !(line[j] === '-' && line[j + 1] === '-') && !/[A-Za-z_0-9]/.test(line[j])) {
      j++
    }
    nodes.push(line.slice(i, j))
    i = j
  }
  return nodes.length > 0 ? nodes : '\u00A0'
}

function SqlCodeViewer({ sql, placeholder }: { sql: string; placeholder: string }) {
  const lines = useMemo(() => (sql ? sql.split(/\r?\n/) : []), [sql])
  if (!sql) {
    return <div className="rep-sql-empty">{placeholder}</div>
  }
  return (
    <div className="rep-sql-code" role="region" aria-label="SQL 预览">
      {lines.map((line, idx) => (
        <div key={idx} className="rep-sql-line">
          <span className="rep-sql-ln" aria-hidden>
            {idx + 1}
          </span>
          <span className="rep-sql-txt">{highlightSqlLine(line)}</span>
        </div>
      ))}
    </div>
  )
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
  const [maximized, setMaximized] = useState(false)

  const [detecting, setDetecting] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [blocks, setBlocks] = useState<RepairBlock[]>([])
  const [detectElapsed, setDetectElapsed] = useState<number | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'rows' | 'apply' | 'rollback'>('rows')
  const [listSearchOpen, setListSearchOpen] = useState(false)
  const [listQuery, setListQuery] = useState('')
  const [onlyRepairable, setOnlyRepairable] = useState(false)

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

  const filteredBlocks = useMemo(() => {
    const q = listQuery.trim().toLowerCase()
    return blocks.filter((b) => {
      if (onlyRepairable && b.detect_status !== 'REPAIRABLE') return false
      if (!q) return true
      const idStr = String(b.meter_id).toLowerCase()
      const nameStr = String(b.meter_name ?? '').toLowerCase()
      const codeStr = String(b.point_code ?? '').toLowerCase()
      return idStr.includes(q) || nameStr.includes(q) || codeStr.includes(q)
    })
  }, [blocks, listQuery, onlyRepairable])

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
    if (!detached) return
    return onShellMessage((m) => {
      if (m.t === 'data-repair-maximized') {
        setMaximized(Boolean(m.maximized))
      }
    })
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

  const copyCleanSql = (tag: string, sql: string) => {
    const clean = stripSqlCommentsForCopy(sql)
    if (!clean) return
    void copyText(tag, clean)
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

  const toggleMaximize = () => {
    postDataRepairShellMsg({ t: 'data-repair-maximize' })
  }

  const onHeadMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!detached || e.button !== 0) return
    if ((e.target as HTMLElement).closest('button, input, select, a')) return
    postDataRepairShellMsg({ t: 'data-repair-drag' })
  }

  const onHeadDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!detached) return
    if ((e.target as HTMLElement).closest('button, input, select, a')) return
    toggleMaximize()
  }

  const panelContent = (
    <div className={detached ? 'rep-modal rep-modal-detached' : 'rep-modal'} onClick={(e) => e.stopPropagation()}>
      <div
        className={`rep-head${detached ? ' rep-head-draggable' : ''}`}
        onMouseDown={onHeadMouseDown}
        onDoubleClick={onHeadDoubleClick}
      >
        <div className="rep-head-left">
          <span className="rep-head-ico" aria-hidden>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
              <path
                d="M2.2 11.5 5.8 7.6l2.9 2.4L13.8 4.4"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="5.8" cy="7.6" r="1.25" fill="currentColor" />
              <circle cx="8.7" cy="10" r="1.25" fill="currentColor" />
            </svg>
          </span>
          <span className="rep-title">数据补数预览工作台</span>
          <span className="rep-pill">
            <span className="rep-pill-dot" aria-hidden />
            R01_ZERO_DROP · 只读走 Archery · 写库走工单
          </span>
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
                disabled={detecting}
                onClick={runDetect}
                title="重新巡检"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className={detecting ? 'rep-spin' : undefined}>
                  <path
                    d="M13.2 8a5.2 5.2 0 1 1-1.4-3.55M13.2 2.6v2.7h-2.7"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <span className="rep-head-sep" aria-hidden />
              <button
                type="button"
                className="rep-icon-btn"
                onClick={minimizeToTray}
                title="最小化到系统托盘"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <path d="M3 8.5h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className="rep-icon-btn"
                onClick={toggleMaximize}
                title={maximized ? '还原窗口' : '最大化'}
              >
                {maximized ? (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                    <rect x="3" y="5" width="8" height="8" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
                    <path d="M5.5 5V3.8A1.2 1.2 0 0 1 6.7 2.6h5.5a1.2 1.2 0 0 1 1.2 1.2v5.5a1.2 1.2 0 0 1-1.2 1.2H11" stroke="currentColor" strokeWidth="1.35" />
                  </svg>
                ) : (
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                    <rect x="3" y="3" width="10" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
                  </svg>
                )}
              </button>
            </>
          )}
          <button
            type="button"
            className="rep-close"
            onClick={onClose}
            title={detached ? '关闭（隐藏到托盘）' : '关闭 (ESC)'}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>

      <div className="rep-toolbar">
        <label className="rep-field rep-field-db">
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
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
            <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          {detecting ? '巡检中…' : '开始巡检'}
        </button>
      </div>

      {notice && <div className={`rep-notice ${notice.kind}`}>{notice.text}</div>}

      <div className="rep-stats">
        <span className="rep-stat-chip neutral">
          候选块：<strong>{blocks.length}</strong>
        </span>
        <span className="rep-stat-chip ok">
          可修复：<strong>{statusCounts.REPAIRABLE ?? 0}</strong>
        </span>
        <span className="rep-stat-chip warn">
          步长过大：<strong>{statusCounts.STEP_TOO_LARGE ?? 0}</strong>
        </span>
        <span className="rep-stat-chip err">
          无后/前锚点：<strong>{(statusCounts.NO_NEXT_ANCHOR ?? 0) + (statusCounts.NO_PREV_ANCHOR ?? 0)}</strong>
        </span>
        <span className="rep-stat-chip muted">
          表计清零：<strong>{statusCounts.COUNTER_RESET ?? 0}</strong>
        </span>
        {detectElapsed !== null && <span className="rep-elapsed">耗时 {detectElapsed} ms</span>}
      </div>

      <div className="rep-body">
        <div className="rep-sidebar">
          <div className="rep-list-head">
            <span className="rep-list-title">
              候选块列表 ({filteredBlocks.length}
              {filteredBlocks.length !== blocks.length ? `/${blocks.length}` : ''})
            </span>
            <div className="rep-list-tools">
              <button
                type="button"
                className={`rep-tool-ico${listSearchOpen || listQuery ? ' active' : ''}`}
                title="搜索表计 ID 或名称"
                onClick={() => setListSearchOpen((v) => !v)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
                  <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className={`rep-tool-ico${onlyRepairable ? ' active' : ''}`}
                title={onlyRepairable ? '当前仅看可修复（点击显示全部）' : '仅显示可修复块'}
                onClick={() => setOnlyRepairable((v) => !v)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <path d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
          </div>

          {listSearchOpen && (
            <div className="rep-list-search">
              <input
                value={listQuery}
                onChange={(e) => setListQuery(e.target.value)}
                placeholder="筛选表计 ID / 名称 / 点位…"
                autoFocus
              />
              {listQuery && (
                <button type="button" onClick={() => setListQuery('')} title="清空">
                  ×
                </button>
              )}
            </div>
          )}

          <div className="rep-list">
            {filteredBlocks.length === 0 ? (
              <div className="rep-empty">
                {detecting
                  ? '正在通过 Archery 检测掉零块…'
                  : blocks.length > 0
                    ? '当前筛选条件下无匹配候选块'
                    : '点击上方「开始巡检」检测掉零读数块'}
              </div>
            ) : (
              filteredBlocks.map((b) => {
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
                    <div className="rep-block-meta rep-block-vals">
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
        </div>

        <div className="rep-detail">
          {selectedBlock && impact && (
            <div className="rep-kpi-grid">
              <div className="rep-kpi-card">
                <span className="rep-kpi-lbl">修复前电量（含假电量）</span>
                <strong className="rep-kpi-val bad">{impact.fakeUsage.toFixed(2)}</strong>
              </div>
              <div className="rep-kpi-card">
                <span className="rep-kpi-lbl">修复后真实增量</span>
                <strong className="rep-kpi-val good">{impact.realUsage.toFixed(2)}</strong>
              </div>
              <div className="rep-kpi-card">
                <span className="rep-kpi-lbl">消除假电量</span>
                <strong className="rep-kpi-val delta">-{impact.fakeDelta.toFixed(2)}</strong>
                <span className="rep-kpi-sub">({impact.dropPct.toFixed(2)}%)</span>
              </div>
              <div className="rep-kpi-card">
                <span className="rep-kpi-lbl">批次 / SQL 指纹</span>
                <code className="rep-kpi-code">{batchId || '-'}</code>
                <code className="rep-kpi-digest">{sqlDigest || '-'}</code>
              </div>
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
                            <td className="muted">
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
                  <div className="rep-sql-meta">
                    <div className="rep-sql-meta-top">
                      批次：<code>{batchId || '-'}</code>
                      <span className="rep-sql-sep">|</span>
                      指纹：<code>{sqlDigest || '-'}</code>
                    </div>
                    <div className="rep-sql-meta-tip">
                      请拆成两条提交 Archery 工单：先审计表、后点位表（复制时自动去除全部注释）
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`rep-btn copy-sql${copied === 'apply' ? ' copied' : ''}`}
                    disabled={!applySql}
                    onClick={() => copyCleanSql('apply', applySql)}
                  >
                    {copied === 'apply' ? '已复制（无注释）' : '复制修复 SQL'}
                  </button>
                </div>
                <SqlCodeViewer sql={applySql} placeholder="-- 请先在左侧选择可修复的候选块 --" />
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
                    className={`rep-btn copy-sql${copied === 'rollback' ? ' copied' : ''}`}
                    disabled={!rollbackSql}
                    onClick={() => copyCleanSql('rollback', rollbackSql)}
                  >
                    {copied === 'rollback' ? '已复制（无注释）' : '复制回滚 SQL'}
                  </button>
                </div>
                <SqlCodeViewer sql={rollbackSql} placeholder="-- 输入批次号点击「生成回滚 SQL」 --" />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )

  if (detached) {
    return (
      <div className="rep-detached-root">
        {!maximized &&
          RESIZE_EDGES.map((edge) => (
            <div
              key={edge}
              className={`rep-edge rep-edge-${edge}`}
              onMouseDown={(e) => {
                if (e.button !== 0) return
                e.preventDefault()
                postDataRepairShellMsg({ t: 'data-repair-resize', edge })
              }}
            />
          ))}
        {panelContent}
      </div>
    )
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      {panelContent}
    </div>
  )
}
