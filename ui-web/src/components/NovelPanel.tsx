import { useEffect, useMemo, useState } from 'react'
import type { NovelChapterBrief, NovelStatusReport } from '../types'

interface Props {
  enabled: boolean
  report: NovelStatusReport | null
  loading: boolean
  chapterPreview: { chapter: number; content: string; loading: boolean } | null
  actionFeedback?: { kind: 'ok' | 'warn' | 'err'; text: string } | null
  actionBusy?: boolean
  onRefresh: () => void
  onReadChapter: (chapter: number) => void
  onWriteNext: () => void
  onCheckAll: () => void
  onExport: (format: 'md' | 'txt') => void
  onOpenSkills: () => void
  onClose: () => void
}

type TabKey = 'chapters' | 'threads' | 'characters'

function fmtWan(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 10_000) return `${(n / 10_000).toFixed(2)}万字`
  return `${Math.round(n).toLocaleString()} 字`
}

export function NovelPanel({
  enabled,
  report,
  loading,
  chapterPreview,
  actionFeedback,
  actionBusy,
  onRefresh,
  onReadChapter,
  onWriteNext,
  onCheckAll,
  onExport,
  onOpenSkills,
  onClose,
}: Props) {
  const [tab, setTab] = useState<TabKey>('chapters')
  const [selectedChapter, setSelectedChapter] = useState<NovelChapterBrief | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const meta = report?.meta ?? null
  const pct = meta && meta.targetWords > 0 ? Math.min(100, (report!.totalWords / meta.targetWords) * 100) : 0
  const maxChWords = useMemo(() => {
    const list = report?.chapters.slice(-30) ?? []
    return list.reduce((m, c) => (c.words > m ? c.words : m), 0)
  }, [report?.chapters])

  const overdueSet = useMemo(() => new Set((report?.overdueThreads ?? []).map((t) => t.id)), [report?.overdueThreads])

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings novel-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>长篇网文工程看板</span>
          <div className="usage-head-actions">
            {report?.exists && (
              <>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={onCheckAll}
                  title="对全书章节运行规则一致性检查"
                >
                  全书检查
                </button>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={() => onExport('md')}
                  title="合并导出全书为 Markdown"
                >
                  导出 MD
                </button>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={() => onExport('txt')}
                  title="合并导出全书为 TXT"
                >
                  导出 TXT
                </button>
              </>
            )}
            {report?.exists && enabled && (
              <button
                type="button"
                className="novel-primary-btn"
                onClick={() => {
                  onWriteNext()
                  onClose()
                }}
                title="新建独立会话并按上下文包续写下一章"
              >
                写下一章（第 {(meta?.currentChapter ?? 0) + 1} 章）
              </button>
            )}
            <button type="button" className="usage-refresh-btn" disabled={loading} onClick={onRefresh}>
              {loading ? '刷新中…' : '刷新'}
            </button>
            <button type="button" className="settings-close" onClick={onClose} title="关闭 (Esc)">
              ×
            </button>
          </div>
        </div>

        <div className="settings-scroll usage-body">
          {!enabled && (
            <div className="novel-banner">
              <span>当前未启用「长篇网文写作」插件，模型无法调用 novel 工具。</span>
              <button
                type="button"
                className="usage-refresh-btn"
                onClick={() => {
                  onClose()
                  onOpenSkills()
                }}
              >
                去插件设置开启
              </button>
            </div>
          )}

          {actionFeedback && (
            <div className={`novel-feedback ${actionFeedback.kind}`}>
              <pre className="novel-feedback-pre">{actionFeedback.text}</pre>
            </div>
          )}

          {loading && !report ? (
            <div className="usage-empty-state">正在读取小说工程…</div>
          ) : !report?.exists || !meta ? (
            <div className="novel-empty-card">
              <div className="novel-empty-title">当前工作目录尚未初始化小说工程</div>
              <div className="novel-empty-desc">
                启用「长篇网文写作」插件后，直接在对话里告诉模型“帮我立项一部玄幻小说《xxx》”，模型会调用{' '}
                <code>novel_write(action=init)</code> 创建设定、人物、大纲、章节与伏笔骨架。
              </div>
              {report?.novelDir && <div className="novel-empty-path mono">目标目录：{report.novelDir}</div>}
            </div>
          ) : (
            <>
              {/* 顶部书籍概览卡片 */}
              <div className="novel-hero">
                <div className="novel-hero-top">
                  <div>
                    <div className="novel-book-title">
                      《{meta.title}》
                      <span className="novel-tag">{meta.audience}</span>
                      {meta.genre.map((g) => (
                        <span key={g} className="novel-tag">
                          {g}
                        </span>
                      ))}
                    </div>
                    <div className="novel-book-sub mono">
                      {meta.currentVolume} · 已写至第 {meta.currentChapter} 章 · 视角 {meta.pov} · 每章目标{' '}
                      {meta.chapterWords.min}~{meta.chapterWords.max} 字
                    </div>
                  </div>
                  <div className="novel-hero-words">
                    <div className="novel-words-main">{fmtWan(report.totalWords)}</div>
                    <div className="novel-words-sub mono">
                      目标 {fmtWan(meta.targetWords)}（{pct.toFixed(2)}%）
                    </div>
                  </div>
                </div>
                <div className="novel-progress-track">
                  <div className="novel-progress-fill" style={{ width: `${Math.max(pct, report.totalWords > 0 ? 1.5 : 0)}%` }} />
                </div>
                <div className="novel-kpi-row">
                  <span>章节：{report.chapterCount} 章（已提交 {report.committedCount}）</span>
                  <span>人物：{report.characters.length} 位</span>
                  <span>
                    伏笔：未收 {report.openThreads} / 共 {report.threads.length}
                    {report.overdueThreads.length > 0 && (
                      <strong className="novel-overdue-badge"> · {report.overdueThreads.length} 个到期未收</strong>
                    )}
                  </span>
                </div>
              </div>

              {/* 最近 30 章字数柱状图 */}
              {report.chapters.length > 0 && (
                <section className="usage-section">
                  <div className="usage-section-head">
                    <span className="usage-section-title">最近章节字数</span>
                    <span className="usage-section-meta">最近 {Math.min(30, report.chapters.length)} 章</span>
                  </div>
                  <div className="novel-chart-wrap">
                    <div className="usage-bars">
                      {report.chapters.slice(-30).map((c) => {
                        const h = maxChWords > 0 ? Math.max(6, (c.words / maxChWords) * 100) : 6
                        return (
                          <div
                            key={c.id}
                            className="usage-bar-col"
                            title={`${c.id} 《${c.title}》\n${c.words.toLocaleString()} 字 · ${c.status}`}
                            onClick={() => {
                              setTab('chapters')
                              setSelectedChapter(c)
                              onReadChapter(c.num)
                            }}
                          >
                            <div
                              className={`usage-bar-fill${c.status === 'committed' ? '' : ' zero'}`}
                              style={{ height: `${h}%` }}
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </section>
              )}

              {/* 分栏切换 */}
              <div className="usage-pills">
                <button
                  type="button"
                  className={`usage-pill${tab === 'chapters' ? ' active' : ''}`}
                  onClick={() => setTab('chapters')}
                >
                  章节目录（{report.chapters.length}）
                </button>
                <button
                  type="button"
                  className={`usage-pill${tab === 'threads' ? ' active' : ''}`}
                  onClick={() => setTab('threads')}
                >
                  伏笔台账（未收 {report.openThreads}）
                </button>
                <button
                  type="button"
                  className={`usage-pill${tab === 'characters' ? ' active' : ''}`}
                  onClick={() => setTab('characters')}
                >
                  人物状态（{report.characters.length}）
                </button>
              </div>

              {tab === 'chapters' && (
                <div className="novel-split">
                  <div className="novel-list-pane">
                    {report.chapters.length === 0 ? (
                      <div className="usage-empty-inline">暂无章节</div>
                    ) : (
                      report.chapters.map((c) => {
                        const active = selectedChapter?.id === c.id
                        return (
                          <button
                            key={c.id}
                            type="button"
                            className={`novel-ch-row${active ? ' active' : ''}`}
                            onClick={() => {
                              setSelectedChapter(c)
                              onReadChapter(c.num)
                            }}
                          >
                            <span className="mono novel-ch-id">{c.id}</span>
                            <span className="novel-ch-title">{c.title}</span>
                            <span className={`novel-ch-status ${c.status}`}>
                              {c.status === 'committed' ? '已提交' : c.status === 'reviewed' ? '已审' : '草稿'}
                            </span>
                            <span className="mono novel-ch-words">{c.words.toLocaleString()}</span>
                          </button>
                        )
                      })
                    )}
                  </div>
                  <div className="novel-preview-pane">
                    {!selectedChapter ? (
                      <div className="usage-empty-inline">点击左侧章节预览正文</div>
                    ) : chapterPreview?.loading ? (
                      <div className="usage-empty-inline">正在读取 {selectedChapter.id}…</div>
                    ) : (
                      <pre className="novel-preview-text">{chapterPreview?.content || '（空）'}</pre>
                    )}
                  </div>
                </div>
              )}

              {tab === 'threads' && (
                <section className="usage-section">
                  {report.threads.length === 0 ? (
                    <div className="usage-empty-inline">暂无伏笔记录（提交章节时会自动维护）</div>
                  ) : (
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>ID</th>
                            <th>伏笔内容</th>
                            <th>类型</th>
                            <th>状态</th>
                            <th>埋设</th>
                            <th>计划回收</th>
                            <th>最新进展</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.threads.map((t) => {
                            const overdue = overdueSet.has(t.id)
                            return (
                              <tr key={t.id}>
                                <td className="mono">{t.id}</td>
                                <td className="usage-strong">{t.title}</td>
                                <td className="usage-dim">{t.kind}</td>
                                <td>
                                  <span className={`novel-ch-status ${t.status === 'closed' ? 'committed' : overdue ? 'overdue' : 'draft'}`}>
                                    {t.status === 'closed' ? '已收' : overdue ? '到期未收' : t.status === 'advanced' ? '推进中' : '未收'}
                                  </span>
                                </td>
                                <td className="mono usage-dim">{t.openedAt}</td>
                                <td className="mono usage-dim">{t.closedAt ? `已于 ${t.closedAt}` : t.plannedCloseAt || '-'}</td>
                                <td className="novel-note-cell">{t.notes[t.notes.length - 1] || '-'}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}

              {tab === 'characters' && (
                <div className="novel-char-grid">
                  {report.characters.length === 0 ? (
                    <div className="usage-empty-inline">暂无人物卡</div>
                  ) : (
                    report.characters.map((c) => (
                      <div key={c.id} className="novel-char-card">
                        <div className="novel-char-head">
                          <span className="novel-char-name">{c.name}</span>
                          <span className="mono usage-dim">{c.id}</span>
                          {c.importance && <span className="novel-tag">{c.importance}</span>}
                        </div>
                        {c.aliases.length > 0 && <div className="novel-char-line">别名：{c.aliases.join(' / ')}</div>}
                        {c.faction && <div className="novel-char-line">阵营：{c.faction}</div>}
                        {c.state.realm && <div className="novel-char-line">境界：{c.state.realm}</div>}
                        {c.state.status && <div className="novel-char-line">状态：{c.state.status}</div>}
                        {c.state.location && <div className="novel-char-line">位置：{c.state.location}</div>}
                        {c.state.items && c.state.items.length > 0 && (
                          <div className="novel-char-line">持有：{c.state.items.join('、')}</div>
                        )}
                        {c.state.lastChapter && (
                          <div className="novel-char-line mono usage-dim">最近出场：{c.state.lastChapter}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
