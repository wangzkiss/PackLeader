import { memo, useEffect, useState } from 'react'
import type { SearchHit, SessionItem } from '../types'

interface Props {
  sessions: SessionItem[]
  activeId: string
  runningSessions: string[]
  searchQuery: string
  searchHits: SearchHit[] | null
  onSearch: (q: string) => void
  onPick: (id: string) => void
  onNew: (group?: string) => void
  onRename: (s: SessionItem) => void
  onGroup: (s: SessionItem) => void
  onUngroup: (s: SessionItem) => void
  onMoveToGroup: (id: string, group: string) => void
  onDelete: (s: SessionItem) => void
  onSettings: () => void
  onGeneral: () => void
  onSkills: () => void
  schedulesOpen?: boolean
  scheduleCount?: number
  onSchedules?: () => void
  busy: boolean
  width: number
}

const ago = (at: number): string => {
  if (!at) return ''
  const m = Math.round((Date.now() - at) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

const cwdText = (cwd?: string): string => (cwd ?? '').trim()

const FolderMiniIcon = () => (
  <svg className="session-cwd-icon" width="11" height="11" viewBox="0 0 20 20" fill="none" aria-hidden>
    <path
      d="M2.5 5.4A1.7 1.7 0 0 1 4.2 3.7h3.4c.44 0 .86.17 1.18.48l1.14 1.12h5.88A1.7 1.7 0 0 1 17.5 7v7.3A1.7 1.7 0 0 1 15.8 16H4.2a1.7 1.7 0 0 1-1.7-1.7V5.4Z"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinejoin="round"
    />
  </svg>
)

const COLLAPSE_KEY = 'pl.groups.collapsed'

const loadCollapsed = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}

interface MenuState {
  s: SessionItem
  x: number
  y: number
}

function SidebarView({
  sessions,
  activeId,
  runningSessions,
  searchQuery,
  searchHits,
  onSearch,
  onPick,
  onNew,
  onRename,
  onGroup,
  onUngroup,
  onMoveToGroup,
  onDelete,
  onSettings,
  onGeneral,
  onSkills,
  schedulesOpen,
  scheduleCount,
  onSchedules,
  busy,
  width,
}: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropGroup, setDropGroup] = useState<string | null>(null)

  useEffect(() => {
    const close = () => setMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [])

  const toggleGroup = (g: string) => {
    const next = new Set(collapsed)
    if (next.has(g)) next.delete(g)
    else next.add(g)
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next]))
    } catch {
      /* ignore */
    }
  }

  const expandGroup = (g: string) => {
    if (!collapsed.has(g)) return
    const next = new Set(collapsed)
    next.delete(g)
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next]))
    } catch {
      /* ignore */
    }
  }

  const buckets = new Map<string, SessionItem[]>()
  for (const s of sessions) {
    const g = (s.group ?? '').trim()
    if (!buckets.has(g)) buckets.set(g, [])
    buckets.get(g)!.push(s)
  }
  const names = [...buckets.keys()].filter(Boolean).sort()
  if (buckets.has('')) names.push('')

  const openMenu = (s: SessionItem, x: number, y: number) => {
    setMenu({ s, x: Math.min(x, window.innerWidth - 180), y: Math.min(y, window.innerHeight - 190) })
  }

  const searching = Boolean(searchQuery.trim())
  const runningSet = new Set(runningSessions)
  const bgRunningCount = runningSessions.filter((id) => id !== activeId).length

  return (
    <aside className="sidebar" style={{ width }}>
      <button className="new-chat" onClick={() => onNew()}>
        <span className="plus">＋</span>
        <span>新对话</span>
      </button>
      {onSchedules && (
        <button
          type="button"
          className={`side-nav-btn${schedulesOpen ? ' active' : ''}`}
          onClick={onSchedules}
        >
          <svg className="side-nav-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
            <circle cx="8" cy="8.8" r="5.2" stroke="currentColor" strokeWidth="1.35" />
            <path d="M6.2 2.4h3.6M8 6.2v2.8l2 1.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>定时任务</span>
          {Boolean(scheduleCount && scheduleCount > 0) && (
            <span className="side-nav-badge">{scheduleCount}</span>
          )}
        </button>
      )}
      <div className="side-search-wrap">
        <span className="side-search-ico" aria-hidden>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <circle cx="7.2" cy="7.2" r="4.6" stroke="currentColor" strokeWidth="1.4" />
            <path d="M10.8 10.8 14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </span>
        <input
          className="side-search"
          value={searchQuery}
          onChange={(e) => onSearch(e.target.value)}
          placeholder="搜索历史对话…"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && searchQuery) {
              e.stopPropagation()
              onSearch('')
            }
          }}
        />
        {searchQuery && (
          <button className="side-search-clear" onClick={() => onSearch('')} title="清空搜索">
            ×
          </button>
        )}
      </div>
      <div className="side-scroll">
        {searching ? (
          <>
            <div className="side-label">搜索结果（{searchHits ? searchHits.length : '…'}）</div>
            {(searchHits ?? []).map((h) => (
              <div
                key={h.id}
                className={`session-row${h.id === activeId ? ' active' : ''}${runningSet.has(h.id) ? ' running' : ''}`}
                onClick={() => onPick(h.id)}
              >
                <div className="session-main">
                  <div className="session-title" title={h.title || '新对话'}>
                    {runningSet.has(h.id) && <span className="session-run-dot" title="运行中" />}
                    {h.title || '新对话'}
                  </div>
                  {cwdText(h.cwd) && (
                    <div className="session-cwd" title={cwdText(h.cwd)}>
                      <FolderMiniIcon />
                      <span className="session-cwd-name">{cwdText(h.cwd)}</span>
                    </div>
                  )}
                  {h.snippet && <div className="search-snippet">{h.snippet}</div>}
                  <div className="session-meta">
                    {h.matchedTurn ? `第 ${h.matchedTurn} 轮 · ` : ''}
                    {h.turns} 轮 · {ago(h.updatedAt)}
                  </div>
                </div>
              </div>
            ))}
            {searchHits && searchHits.length === 0 && <div className="empty-side">没有匹配的对话</div>}
          </>
        ) : (
          <>
            <div
              className={`side-label${dropGroup === '' ? ' drop-over' : ''}`}
              onDragOver={(e) => {
                if (!dragId) return
                e.preventDefault()
                setDropGroup('')
              }}
              onDragLeave={() => setDropGroup((cur) => (cur === '' ? null : cur))}
              onDrop={(e) => {
                if (!dragId) return
                e.preventDefault()
                onMoveToGroup(dragId, '')
                setDragId(null)
                setDropGroup(null)
              }}
            >
              最近
            </div>
            {names.map((g) => {
              const rows = buckets.get(g) ?? []
              const isCollapsed = g ? collapsed.has(g) : false
              const hasRunning = Boolean(g && rows.some((s) => runningSet.has(s.id)))
              return (
                <div key={g || '__none'} className={`group${g ? ' named' : ''}`}>
                  {g && (
                    <div
                      role="button"
                      tabIndex={0}
                      className={`group-head${!isCollapsed ? ' open' : ''}${dropGroup === g ? ' drop-over' : ''}`}
                      title={`${g}（${rows.length} 个对话，点击${isCollapsed ? '展开' : '收起'}）`}
                      onClick={() => toggleGroup(g)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          toggleGroup(g)
                        }
                      }}
                      onDragOver={(e) => {
                        if (!dragId) return
                        e.preventDefault()
                        setDropGroup(g)
                      }}
                      onDragLeave={() => setDropGroup((cur) => (cur === g ? null : cur))}
                      onDrop={(e) => {
                        if (!dragId) return
                        e.preventDefault()
                        onMoveToGroup(dragId, g)
                        setDragId(null)
                        setDropGroup(null)
                      }}
                    >
                      <span className="group-icon" aria-hidden>
                        <svg className="group-folder-svg" width="15" height="15" viewBox="0 0 20 20" fill="none">
                          {isCollapsed ? (
                            <path
                              d="M2.5 5.4A1.7 1.7 0 0 1 4.2 3.7h3.4c.44 0 .86.17 1.18.48l1.14 1.12h5.88A1.7 1.7 0 0 1 17.5 7v7.3A1.7 1.7 0 0 1 15.8 16H4.2a1.7 1.7 0 0 1-1.7-1.7V5.4Z"
                              stroke="currentColor"
                              strokeWidth="1.45"
                              strokeLinejoin="round"
                            />
                          ) : (
                            <path
                              d="M2.5 5.4A1.7 1.7 0 0 1 4.2 3.7h3.3c.44 0 .86.17 1.18.48l1.05 1.02h5.67a1.6 1.6 0 0 1 1.6 1.6v1.2H5.2a1.5 1.5 0 0 0-1.44 1.08L2.5 13.5V5.4Zm1.7 10.6h11.35a1.5 1.5 0 0 0 1.44-1.08l1.28-4.42A1 1 0 0 0 17.31 9.2H5.35a1 1 0 0 0-.96.72l-1.35 4.66A1.1 1.1 0 0 0 4.2 16Z"
                              stroke="currentColor"
                              strokeWidth="1.35"
                              strokeLinejoin="round"
                            />
                          )}
                        </svg>
                        <svg className="group-caret-svg" width="12" height="12" viewBox="0 0 12 12" fill="none">
                          {isCollapsed ? (
                            <path d="M4.2 2.6 8.4 6 4.2 9.4V2.6Z" fill="currentColor" />
                          ) : (
                            <path d="M2.6 4.2 6 8.4 9.4 4.2H2.6Z" fill="currentColor" />
                          )}
                        </svg>
                      </span>
                      <span className="group-name">{g}</span>
                      {isCollapsed && hasRunning && <span className="session-run-dot" title="该分组有运行中的对话" />}
                      <span className="group-count">{rows.length}</span>
                      <button
                        type="button"
                        className="group-new-btn"
                        title={`在「${g}」中新建对话`}
                        aria-label={`在 ${g} 中新建对话`}
                        onClick={(e) => {
                          e.stopPropagation()
                          expandGroup(g)
                          onNew(g)
                        }}
                      >
                        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden>
                          <path
                            d="M10 3.25a6.75 6.75 0 1 1-3.36 12.6l-2.89.8.8-2.89A6.75 6.75 0 0 1 10 3.25Z"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <path
                            d="M10 7.1v5.8M7.1 10h5.8"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                  )}
                  {!isCollapsed &&
                    rows.map((s) => (
                      <div
                        key={s.id}
                        draggable
                        onDragStart={(e) => {
                          setDragId(s.id)
                          e.dataTransfer.effectAllowed = 'move'
                          e.dataTransfer.setData('text/plain', s.id)
                        }}
                        onDragEnd={() => {
                          setDragId(null)
                          setDropGroup(null)
                        }}
                        className={`session-row${s.id === activeId ? ' active' : ''}${runningSet.has(s.id) ? ' running' : ''}`}
                        onClick={() => onPick(s.id)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          openMenu(s, e.clientX, e.clientY)
                        }}
                      >
                        <div className="session-main">
                          <div className="session-title" title={s.title || '新对话'}>
                            {runningSet.has(s.id) && <span className="session-run-dot" title="运行中" />}
                            {s.title || '新对话'}
                          </div>
                          {cwdText(s.cwd) && (
                            <div className="session-cwd" title={cwdText(s.cwd)}>
                              <FolderMiniIcon />
                              <span className="session-cwd-name">{cwdText(s.cwd)}</span>
                            </div>
                          )}
                          <div className="session-meta">
                            {s.turns} 轮 · {ago(s.updatedAt)}
                          </div>
                        </div>
                        <button
                          className="session-more"
                          title="更多"
                          onClick={(e) => {
                            e.stopPropagation()
                            openMenu(s, e.clientX, e.clientY)
                          }}
                        >
                          ⋯
                        </button>
                      </div>
                    ))}
                </div>
              )
            })}
            {sessions.length === 0 && <div className="empty-side">还没有会话</div>}
          </>
        )}
      </div>
      <div className="side-foot">
        <span className="side-foot-status">
          <span className={`side-foot-dot${busy || bgRunningCount > 0 ? ' busy' : ''}`} aria-hidden />
          {busy && bgRunningCount > 0
            ? `运行中 · 另有 ${bgRunningCount} 个后台会话`
            : busy
              ? '运行中…'
              : bgRunningCount > 0
                ? `${bgRunningCount} 个后台会话运行中…`
                : '就绪'}
        </span>
        <div className="side-foot-acts">
          <button
            type="button"
            className="side-foot-btn"
            title="模型设置（模型端点 / API Key）"
            aria-label="模型设置"
            onClick={onSettings}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Zm6.2 2.8c0 .4-.03.8-.1 1.17l1.3 1.02-1.4 2.42-1.55-.62c-.6.5-1.3.9-2.06 1.13L10 14.8H6l-.4-1.67a5.9 5.9 0 0 1-2.05-1.13l-1.56.62-1.4-2.42 1.3-1.02a6.4 6.4 0 0 1 0-2.34L.6 5.8l1.4-2.42 1.55.62C4.15 3.5 4.84 3.1 5.6 2.87L6 1.2h4l.4 1.67c.75.23 1.44.63 2.05 1.13l1.56-.62 1.4 2.42-1.3 1.02c.06.37.1.76.1 1.18Z"
                fill="currentColor"
              />
            </svg>
          </button>
          <button
            type="button"
            className="side-foot-btn"
            title="通用设置（界面字体与外观）"
            aria-label="通用设置"
            onClick={onGeneral}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M2.5 4.2h11M2.5 8h11M2.5 11.8h11"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
              <circle cx="5.5" cy="4.2" r="1.5" fill="var(--side, #101216)" stroke="currentColor" strokeWidth="1.4" />
              <circle cx="10.5" cy="8" r="1.5" fill="var(--side, #101216)" stroke="currentColor" strokeWidth="1.4" />
              <circle cx="6.5" cy="11.8" r="1.5" fill="var(--side, #101216)" stroke="currentColor" strokeWidth="1.4" />
            </svg>
          </button>
          <button
            type="button"
            className="side-foot-btn"
            title="插件与 MCP 服务"
            aria-label="插件与 MCP 服务"
            onClick={onSkills}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M6 1.5v3M10 1.5v3M4.5 4.5h7a1 1 0 0 1 1 1v2.5a4.5 4.5 0 0 1-3.5 4.39V14a1 1 0 0 1-2 0v-1.61A4.5 4.5 0 0 1 3.5 8V5.5a1 1 0 0 1 1-1Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>

      {menu && (
        <div className="ctx-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button
            onClick={() => {
              onRename(menu.s)
              setMenu(null)
            }}
          >
            重命名
          </button>
          <button
            onClick={() => {
              onGroup(menu.s)
              setMenu(null)
            }}
          >
            移到分组…
          </button>
          {menu.s.group && (
            <button
              onClick={() => {
                onUngroup(menu.s)
                setMenu(null)
              }}
            >
              取消分组
            </button>
          )}
          <div className="ctx-sep" />
          <button
            className="danger"
            onClick={() => {
              onDelete(menu.s)
              setMenu(null)
            }}
          >
            删除会话
          </button>
        </div>
      )}
    </aside>
  )
}

export const Sidebar = memo(SidebarView)