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
  onNew: () => void
  onRename: (s: SessionItem) => void
  onGroup: (s: SessionItem) => void
  onUngroup: (s: SessionItem) => void
  onMoveToGroup: (id: string, group: string) => void
  onDelete: (s: SessionItem) => void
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
      <button className="new-chat" onClick={onNew}>
        <span className="plus">＋</span>
        <span>新对话</span>
      </button>
      <div className="side-search-wrap">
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
              return (
                <div key={g || '__none'} className="group">
                  {g && (
                    <button
                      className={`group-head${dropGroup === g ? ' drop-over' : ''}`}
                      onClick={() => toggleGroup(g)}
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
                      <span className="group-caret">{isCollapsed ? '▸' : '▾'}</span>
                      <span className="group-name">{g}</span>
                      <span className="group-count">{rows.length}</span>
                    </button>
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
        {busy && bgRunningCount > 0
          ? `运行中 · 另有 ${bgRunningCount} 个后台会话`
          : busy
            ? '运行中…'
            : bgRunningCount > 0
              ? `${bgRunningCount} 个后台会话运行中…`
              : '就绪'}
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