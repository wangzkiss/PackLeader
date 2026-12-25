/**
 * 暗色工作目录选择弹框：与 SettingsPanel / SkillsPanel 共用同一套视觉体系，
 * 替代 .NET Framework 原生老旧白底 FolderBrowserDialog。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

const FV_BOOKMARKS_KEY = 'pl.fv.bookmarks'
const FV_BOOKMARKS_EVENT = 'pl:fv-bookmarks-changed'

function loadBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(FV_BOOKMARKS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

function saveBookmarks(next: string[]): void {
  try {
    localStorage.setItem(FV_BOOKMARKS_KEY, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(FV_BOOKMARKS_EVENT, { detail: next }))
  } catch {
    /* ignore */
  }
}

function shortDirLabel(p: string): string {
  const clean = p.replace(/[\\/]+$/, '')
  if (!clean) return p
  const parts = clean.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || clean
}

function sameDir(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()
}

export interface DirListing {
  path: string
  parent: string | null
  drives: string[]
  shortcuts: Array<{ label: string; path: string }>
  dirs: Array<{ name: string; path: string }>
  error?: string
}

interface Props {
  currentCwd: string
  listing: DirListing | null
  loading: boolean
  onBrowse: (dir: string) => void
  onPick: (dir: string) => void
  onClose: () => void
}

export function FolderPickerDialog({ currentCwd, listing, loading, onBrowse, onPick, onClose }: Props) {
  const [pathInput, setPathInput] = useState(listing?.path || currentCwd)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [bookmarks, setBookmarks] = useState<string[]>(loadBookmarks)
  const [navHist, setNavHist] = useState<string[]>(() => {
    const init = (listing?.path || currentCwd || '').trim()
    return init ? [init] : []
  })
  const [navIdx, setNavIdx] = useState<number>(() => ((listing?.path || currentCwd || '').trim() ? 0 : -1))
  const navModeRef = useRef<'push' | 'jump'>('push')

  const browsePush = useCallback(
    (dir: string) => {
      const clean = dir.trim()
      if (!clean) return
      navModeRef.current = 'push'
      onBrowse(clean)
    },
    [onBrowse],
  )

  useEffect(() => {
    const onSync = (ev: Event) => {
      const detail = (ev as CustomEvent<string[]>).detail
      setBookmarks(Array.isArray(detail) ? detail : loadBookmarks())
    }
    window.addEventListener(FV_BOOKMARKS_EVENT, onSync)
    return () => window.removeEventListener(FV_BOOKMARKS_EVENT, onSync)
  }, [])

  useEffect(() => {
    const p = listing?.path?.trim()
    if (!p) return
    setPathInput(p)
    setFilter('')
    setSelected(null)
    if (navModeRef.current === 'jump') {
      navModeRef.current = 'push'
      return
    }
    setNavHist((prev) => {
      if (navIdx >= 0 && sameDir(prev[navIdx], p)) return prev
      const head = prev.slice(0, navIdx + 1)
      const next = [...head, p].slice(-50)
      setNavIdx(next.length - 1)
      return next
    })
  }, [listing?.path]) // eslint-disable-line react-hooks/exhaustive-deps

  const canBack = navIdx > 0
  const canForward = navIdx >= 0 && navIdx < navHist.length - 1

  const goBack = useCallback(() => {
    if (!canBack || loading) return
    const nextIdx = navIdx - 1
    const target = navHist[nextIdx]
    if (!target) return
    navModeRef.current = 'jump'
    setNavIdx(nextIdx)
    onBrowse(target)
  }, [canBack, loading, navIdx, navHist, onBrowse])

  const goForward = useCallback(() => {
    if (!canForward || loading) return
    const nextIdx = navIdx + 1
    const target = navHist[nextIdx]
    if (!target) return
    navModeRef.current = 'jump'
    setNavIdx(nextIdx)
    onBrowse(target)
  }, [canForward, loading, navIdx, navHist, onBrowse])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        goBack()
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault()
        goForward()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goBack, goForward])

  const visibleDirs = useMemo(() => {
    const list = listing?.dirs ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter((d) => d.name.toLowerCase().includes(q))
  }, [listing?.dirs, filter])

  const targetDir = selected || listing?.path || pathInput.trim()
  const isTargetBookmarked = Boolean(targetDir && bookmarks.some((b) => sameDir(b, targetDir)))

  const toggleBookmark = (dir: string) => {
    const clean = dir.trim()
    if (!clean) return
    setBookmarks((prev) => {
      const exists = prev.some((x) => sameDir(x, clean))
      const next = exists ? prev.filter((x) => !sameDir(x, clean)) : [clean, ...prev].slice(0, 20)
      saveBookmarks(next)
      return next
    })
  }

  const goInput = () => {
    const next = pathInput.trim()
    if (!next) return
    browsePush(next)
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings folder-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>切换工作目录</span>
          <button type="button" className="settings-close" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings-sub">
          为当前对话选择工作目录；切换后工具的读写范围与项目记忆将同步切到该目录。
        </div>

        <div className="folder-path-bar">
          <button
            type="button"
            className="folder-up-btn"
            title="后退（Alt+←）"
            aria-label="后退"
            disabled={!canBack || loading}
            onClick={goBack}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M10.5 3.5 6 8l4.5 4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="folder-up-btn"
            title="前进（Alt+→）"
            aria-label="前进"
            disabled={!canForward || loading}
            onClick={goForward}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M5.5 3.5 10 8l-4.5 4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="folder-up-btn"
            title="返回上一级"
            aria-label="返回上一级"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && browsePush(listing.parent)}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M8 12.5V3.8M4.2 7.5 8 3.7l3.8 3.8"
                stroke="currentColor"
                strokeWidth="1.45"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <input
            type="text"
            className="settings-input mono folder-path-input"
            value={pathInput}
            placeholder="输入或粘贴文件夹路径，按 Enter 打开…"
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                goInput()
              }
            }}
          />
          <button type="button" className="folder-go-btn" onClick={goInput} disabled={!pathInput.trim() || loading}>
            打开
          </button>
          <button
            type="button"
            className={`folder-star-btn${isTargetBookmarked ? ' starred' : ''}`}
            title={isTargetBookmarked ? '取消收藏此目录' : '收藏当前目录'}
            aria-label={isTargetBookmarked ? '取消收藏此目录' : '收藏当前目录'}
            disabled={!targetDir}
            onClick={() => targetDir && toggleBookmark(targetDir)}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill={isTargetBookmarked ? 'currentColor' : 'none'} aria-hidden>
              <path
                d="m8 2.2 1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9L2.33 6.32l3.92-.57L8 2.2Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>

        {((listing?.shortcuts?.length ?? 0) > 0 || (listing?.drives?.length ?? 0) > 0 || bookmarks.length > 0) && (
          <div className="folder-quick-bar">
            {currentCwd && (
              <button
                type="button"
                className={`folder-chip${sameDir(listing?.path, currentCwd) ? ' active' : ''}`}
                title={currentCwd}
                onClick={() => browsePush(currentCwd)}
              >
                当前目录
              </button>
            )}
            {(listing?.shortcuts ?? []).map((sc) => (
              <button
                key={sc.path}
                type="button"
                className={`folder-chip${sameDir(listing?.path, sc.path) ? ' active' : ''}`}
                title={sc.path}
                onClick={() => browsePush(sc.path)}
              >
                {sc.label}
              </button>
            ))}
            {(listing?.drives ?? []).map((d) => (
              <button
                key={d}
                type="button"
                className={`folder-chip mono${sameDir(listing?.path, d) ? ' active' : ''}`}
                onClick={() => browsePush(d)}
              >
                {d.replace(/\\$/, '')}
              </button>
            ))}
            {bookmarks.map((bm) => (
              <span
                key={bm}
                className={`folder-chip fav${sameDir(listing?.path, bm) ? ' active' : ''}`}
                title={`${bm}（单击进入浏览，双击直接选择）`}
              >
                <button
                  type="button"
                  className="folder-chip-fav-btn"
                  onClick={() => browsePush(bm)}
                  onDoubleClick={() => onPick(bm)}
                >
                  <span className="folder-chip-star" aria-hidden>★</span>
                  <span>{shortDirLabel(bm)}</span>
                </button>
                <button
                  type="button"
                  className="folder-chip-del"
                  title="取消收藏"
                  aria-label={`取消收藏 ${shortDirLabel(bm)}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleBookmark(bm)
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="folder-filter-wrap">
          <input
            type="text"
            className="settings-input folder-filter-input"
            value={filter}
            placeholder="筛选当前目录下的文件夹…"
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button type="button" className="folder-filter-clear" onClick={() => setFilter('')} title="清空筛选">
              ×
            </button>
          )}
        </div>

        <div className="folder-list" role="listbox" aria-label="子文件夹列表">
          {loading && !listing ? (
            <div className="folder-empty">正在读取目录…</div>
          ) : listing?.error ? (
            <div className="folder-error">{listing.error}</div>
          ) : visibleDirs.length === 0 ? (
            <div className="folder-empty">{filter ? '没有匹配的文件夹' : '当前目录下没有子文件夹'}</div>
          ) : (
            visibleDirs.map((d) => {
              const active = selected === d.path
              return (
                <div
                  key={d.path}
                  role="option"
                  aria-selected={active}
                  className={`folder-row${active ? ' active' : ''}`}
                  onClick={() => setSelected(active ? null : d.path)}
                  onDoubleClick={() => browsePush(d.path)}
                  title={`${d.path}（双击进入）`}
                >
                  <span className="folder-row-icon" aria-hidden>
                    <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
                      <path
                        d="M2.5 5.2A1.7 1.7 0 0 1 4.2 3.5h3.5c.45 0 .88.18 1.2.5l1.1 1.1h5.8A1.7 1.7 0 0 1 17.5 6.8v7.7a1.7 1.7 0 0 1-1.7 1.7H4.2a1.7 1.7 0 0 1-1.7-1.7V5.2Z"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                  <span className="folder-row-name">{d.name}</span>
                  <button
                    type="button"
                    className="folder-row-enter"
                    title="进入该文件夹"
                    onClick={(e) => {
                      e.stopPropagation()
                      browsePush(d.path)
                    }}
                  >
                    进入 ›
                  </button>
                </div>
              )
            })
          )}
        </div>

        <div className="settings-foot">
          <span className="folder-chosen mono" title={targetDir}>
            {targetDir}
          </span>
          <button type="button" className="ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="save" disabled={!targetDir} onClick={() => targetDir && onPick(targetDir)}>
            选择此目录
          </button>
        </div>
      </div>
    </div>
  )
}
