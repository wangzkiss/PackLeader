import { useCallback, useEffect, useMemo, useState } from 'react'
import { onHostLine, sendCmd } from '../bridge'

interface DailySessionItem {
  sessionId: string
  title: string
  cwd: string
  projectTag: string
  turnCount: number
  lastAt: number
  preview: string
}

interface DailyArchiveItem {
  date: string
  updatedAt: number
  preview: string
  lineCount: number
}

function todayStr(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function shiftDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays)
  const yy = dt.getFullYear()
  const mm = String(dt.getMonth() + 1).padStart(2, '0')
  const dd = String(dt.getDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

function fmtTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function DailyReportModal({ onClose }: { onClose: () => void }) {
  const [date, setDate] = useState<string>(todayStr)
  const [sideTab, setSideTab] = useState<'sessions' | 'archives'>('sessions')
  const [sessions, setSessions] = useState<DailySessionItem[]>([])
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())
  const [archives, setArchives] = useState<DailyArchiveItem[]>([])
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  const [extraPrompt, setExtraPrompt] = useState('')
  const [modelName, setModelName] = useState('')
  const [loading, setLoading] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null)

  const fetchDay = useCallback((targetDate: string) => {
    setLoading(true)
    setNotice(null)
    void sendCmd({ cmd: 'daily-report-collect', date: targetDate, requestId: `dr-col-${Date.now()}` })
  }, [])

  useEffect(() => {
    fetchDay(date)
  }, [date, fetchDay])

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(ev.type ?? '')
      if (!type.startsWith('daily-report-')) return

      if (type === 'daily-report-collect') {
        setLoading(false)
        if (ev.ok) {
          const list = Array.isArray(ev.sessions) ? (ev.sessions as DailySessionItem[]) : []
          setSessions(list)
          setExcluded(new Set())
          setContent(typeof ev.savedReport === 'string' ? ev.savedReport : '')
          setDirty(false)
          if (Array.isArray(ev.archives)) setArchives(ev.archives as DailyArchiveItem[])
          if (typeof ev.model === 'string') setModelName(ev.model)
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '采集对话记录失败') })
        }
        return
      }

      if (type === 'daily-report-generate') {
        setGenerating(false)
        if (ev.ok) {
          setContent(String(ev.content ?? ''))
          setDirty(false)
          if (Array.isArray(ev.archives)) setArchives(ev.archives as DailyArchiveItem[])
          if (ev.warning) {
            setNotice({ kind: 'warn', text: String(ev.warning) })
          } else {
            setNotice({
              kind: 'ok',
              text: `已根据 ${Number(ev.sessionCount ?? 0)} 个历史对话生成并归档 ${String(ev.date ?? date)} 工作日报`,
            })
          }
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '生成日报失败') })
        }
        return
      }

      if (type === 'daily-report-save') {
        setSaving(false)
        if (ev.ok) {
          setDirty(false)
          if (Array.isArray(ev.archives)) setArchives(ev.archives as DailyArchiveItem[])
          setNotice({ kind: 'ok', text: `已保存 ${String(ev.date ?? date)} 工作日报` })
        } else {
          setNotice({ kind: 'err', text: String(ev.error || '保存失败') })
        }
      }
    })
    return off
  }, [date])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const selectedCount = useMemo(
    () => sessions.filter((s) => !excluded.has(s.sessionId)).length,
    [sessions, excluded],
  )

  const toggleSession = (id: string) => {
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleGenerate = () => {
    if (generating) return
    setGenerating(true)
    setNotice(null)
    void sendCmd({
      cmd: 'daily-report-generate',
      date,
      excludeSessionIds: [...excluded],
      ...(extraPrompt.trim() ? { extraPrompt: extraPrompt.trim() } : {}),
      requestId: `dr-gen-${Date.now()}`,
    })
  }

  const handleSave = () => {
    if (!content.trim() || saving) return
    setSaving(true)
    void sendCmd({ cmd: 'daily-report-save', date, content, requestId: `dr-save-${Date.now()}` })
  }

  const handleCopy = async () => {
    if (!content.trim()) return
    try {
      await navigator.clipboard.writeText(content.trim())
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setNotice({ kind: 'err', text: '复制失败，请手动选中文本框复制' })
    }
  }

  const isToday = date === todayStr()

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="dr-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dr-head">
          <div className="dr-head-left">
            <span className="dr-head-ico" aria-hidden>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="2.4" y="2.2" width="11.2" height="11.6" rx="2" stroke="currentColor" strokeWidth="1.35" />
                <path d="M5.2 5.6h5.6M5.2 8.2h5.6M5.2 10.8h3.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </span>
            <span className="dr-title">每日工作日报</span>
            {modelName && <span className="dr-model-pill mono">{modelName}</span>}
          </div>

          <div className="dr-head-right">
            <div className="dr-date-bar">
              <button
                type="button"
                className="dr-date-nav"
                title="前一天"
                onClick={() => setDate((d) => shiftDate(d, -1))}
              >
                ‹
              </button>
              <input
                type="date"
                className="dr-date-input mono"
                value={date}
                max={todayStr()}
                onChange={(e) => {
                  if (e.target.value) setDate(e.target.value)
                }}
              />
              <button
                type="button"
                className="dr-date-nav"
                title="后一天"
                disabled={isToday}
                onClick={() => setDate((d) => shiftDate(d, 1))}
              >
                ›
              </button>
              {!isToday && (
                <button type="button" className="dr-today-btn" onClick={() => setDate(todayStr())}>
                  今天
                </button>
              )}
            </div>

            <button
              type="button"
              className="dr-primary-btn"
              disabled={generating || loading || selectedCount === 0}
              onClick={handleGenerate}
            >
              {generating ? '✨ 正在汇总生成…' : content ? '✨ 重新生成日报' : '✨ 一键生成日报'}
            </button>
            <button type="button" className="px-close" onClick={onClose} aria-label="关闭">
              ×
            </button>
          </div>
        </div>

        {notice && (
          <div className={`dr-notice ${notice.kind}`}>
            <span>{notice.text}</span>
            <button type="button" className="dr-notice-close" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        )}

        <div className="dr-body">
          {/* 左侧：当天会话筛选 / 历史日报归档 */}
          <aside className="dr-side">
            <div className="dr-side-tabs">
              <button
                type="button"
                className={`dr-side-tab${sideTab === 'sessions' ? ' active' : ''}`}
                onClick={() => setSideTab('sessions')}
              >
                当天对话 ({selectedCount}/{sessions.length})
              </button>
              <button
                type="button"
                className={`dr-side-tab${sideTab === 'archives' ? ' active' : ''}`}
                onClick={() => setSideTab('archives')}
              >
                历史归档 ({archives.length})
              </button>
            </div>

            {sideTab === 'sessions' ? (
              <div className="dr-side-list">
                {loading ? (
                  <div className="dr-empty">正在扫描 {date} 的历史对话…</div>
                ) : sessions.length === 0 ? (
                  <div className="dr-empty">{date} 当天没有历史对话记录</div>
                ) : (
                  <>
                    <div className="dr-side-actions">
                      <span className="dr-side-tip">勾选参与汇总的对话</span>
                      <button
                        type="button"
                        className="dr-link-btn"
                        onClick={() =>
                          setExcluded(
                            excluded.size === 0 ? new Set(sessions.map((s) => s.sessionId)) : new Set(),
                          )
                        }
                      >
                        {excluded.size === 0 ? '全不选' : '全选'}
                      </button>
                    </div>
                    {sessions.map((s) => {
                      const checked = !excluded.has(s.sessionId)
                      return (
                        <label key={s.sessionId} className={`dr-sess-item${checked ? ' checked' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSession(s.sessionId)}
                          />
                          <div className="dr-sess-body">
                            <div className="dr-sess-top">
                              <span className="dr-tag-pill">【{s.projectTag}】</span>
                              <span className="dr-sess-meta mono">
                                {s.turnCount}轮 · {fmtTime(s.lastAt)}
                              </span>
                            </div>
                            <div className="dr-sess-title" title={s.title}>
                              {s.title}
                            </div>
                          </div>
                        </label>
                      )
                    })}
                  </>
                )}
              </div>
            ) : (
              <div className="dr-side-list">
                {archives.length === 0 ? (
                  <div className="dr-empty">暂无已归档的历史日报</div>
                ) : (
                  archives.map((a) => (
                    <button
                      key={a.date}
                      type="button"
                      className={`dr-arch-item${a.date === date ? ' active' : ''}`}
                      onClick={() => {
                        setDate(a.date)
                        setSideTab('sessions')
                      }}
                    >
                      <div className="dr-arch-top">
                        <span className="dr-arch-date mono">{a.date}</span>
                        <span className="dr-arch-cnt mono">{a.lineCount} 条</span>
                      </div>
                      <div className="dr-arch-prev">{a.preview || '（空白）'}</div>
                    </button>
                  ))
                )}
              </div>
            )}
          </aside>

          {/* 右侧：日报预览与编辑区 */}
          <main className="dr-main">
            <div className="dr-extra-row">
              <input
                type="text"
                className="dr-extra-input"
                value={extraPrompt}
                placeholder="可选：补充本次汇总要求，如「把数仓相关问题合并成一条」「项目名统一写成数智能效」…"
                onChange={(e) => setExtraPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !generating && selectedCount > 0) handleGenerate()
                }}
              />
            </div>

            <div className="dr-editor-wrap">
              {generating ? (
                <div className="dr-gen-mask">
                  <div className="dr-gen-title">正在汇总 {date} 的 {selectedCount} 个对话记录…</div>
                  <div className="dr-gen-sub">正在提炼项目标签与工作成果，请稍候</div>
                </div>
              ) : null}
              <textarea
                className="dr-editor mono"
                value={content}
                placeholder={
                  sessions.length > 0
                    ? `点击右上角「✨ 一键生成日报」自动汇总 ${date} 的 ${selectedCount} 个对话，生成格式示例：\n\n${date.slice(5)}\n1、【曙光医院】修复2026年基准值和节能量接口问题；\n2、【数智能效】处理数仓楚江租户设备点位整点丢失，数仓兼容问题`
                    : `${date} 当天暂无对话记录，也可直接在此手动编写并保存日报…`
                }
                onChange={(e) => {
                  setContent(e.target.value)
                  setDirty(true)
                }}
              />
            </div>

            <div className="dr-foot">
              <span className="dr-foot-hint">
                {dirty ? '● 有未保存的修改' : content ? '已同步归档至本地 daily-reports 目录' : '支持在对话中直接让 AI 调用 daily_report 写日报'}
              </span>
              <div className="dr-foot-acts">
                <button
                  type="button"
                  className="dr-btn"
                  disabled={!content.trim() || saving || !dirty}
                  onClick={handleSave}
                >
                  {saving ? '保存中…' : '保存修改'}
                </button>
                <button
                  type="button"
                  className={`dr-btn copy${copied ? ' ok' : ''}`}
                  disabled={!content.trim()}
                  onClick={() => void handleCopy()}
                >
                  {copied ? '✓ 已复制日报' : '📋 一键复制'}
                </button>
              </div>
            </div>
          </main>
        </div>
      </div>
    </div>
  )
}
