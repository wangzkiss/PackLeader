import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasBridge, onHostLine, sendCmd } from '../bridge'

interface BranchInfo {
  current: string
  detached: string
  branches: string[]
  remoteBranches: string[]
  branchesLoaded: boolean
  upstream: string
  ahead: number
  behind: number
  dirtyCount: number
}

type BusyKind = '' | 'list' | 'refresh' | 'switch' | 'pull'
type Feedback = { kind: 'ok' | 'warn' | 'err'; text: string } | null

let sequence = 0
const FOCUS_COOLDOWN_MS = 10_000
const RENDER_LIMIT = 60

function GitBranchIcon({ size = 12 }: { size?: number }) {
  return (
    <svg className="branch-svg" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4.5" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="11.5" cy="5.5" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.5 5.25V10.75M11.5 7.25C11.5 9.5 9.5 10.2 4.5 10.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function BranchPicker({
  cwd,
  running,
  readOnly,
}: {
  cwd: string
  running: boolean
  readOnly: boolean
}) {
  const [info, setInfo] = useState<BranchInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<BusyKind>('')
  const [switchingTarget, setSwitchingTarget] = useState('')
  const [feedback, setFeedback] = useState<Feedback>(null)
  const [ctxMenu, setCtxMenu] = useState<{ branch: string; x: number; y: number } | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const btnRef = useRef<HTMLButtonElement>(null)
  const activeReqRef = useRef(0)
  const activeActionRef = useRef<string>('')
  const safetyTimerRef = useRef<number | null>(null)
  const wasRunningRef = useRef(running)
  const lastSummaryAtRef = useRef(0)

  const locked = running || readOnly
  const lockReason = running ? '对话运行中，暂不可切换或拉取分支' : readOnly ? '只读模式下仅支持查看与刷新' : ''

  const clearSafetyTimer = () => {
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current)
      safetyTimerRef.current = null
    }
  }

  const dispatchGit = useCallback(
    (
      cmd: 'git-branches' | 'git-refresh' | 'git-switch' | 'git-pull',
      extra?: { branch?: string; remote?: boolean; summaryOnly?: boolean },
    ) => {
      if (!cwd || !hasBridge()) return
      clearSafetyTimer()
      const id = ++sequence
      activeReqRef.current = id
      activeActionRef.current = cmd
      if (cmd === 'git-refresh') {
        setBusy('refresh')
        setFeedback(null)
      } else if (cmd === 'git-switch') {
        setBusy('switch')
        setSwitchingTarget(extra?.branch ?? '')
        setFeedback(null)
      } else if (cmd === 'git-pull') {
        setBusy('pull')
        setFeedback(null)
      } else if (cmd === 'git-branches' && !extra?.summaryOnly) {
        setBusy('list')
      }
      if (extra?.summaryOnly) lastSummaryAtRef.current = Date.now()
      void sendCmd({ cmd, cwd, requestId: id, ...(extra ?? {}) })

      const timeoutMs = cmd === 'git-pull' ? 35_000 : cmd === 'git-refresh' || cmd === 'git-switch' ? 20_000 : 10_000
      safetyTimerRef.current = window.setTimeout(() => {
        if (activeReqRef.current !== id) return
        activeReqRef.current = 0
        setBusy('')
        setSwitchingTarget('')
        if (cmd !== 'git-branches') {
          setFeedback({ kind: 'err', text: 'Git 操作响应超时，请稍后点击「刷新」确认当前状态' })
        }
      }, timeoutMs)
    },
    [cwd],
  )

  useEffect(() => {
    if (!cwd || !hasBridge()) {
      setInfo(null)
      return
    }
    const off = onHostLine((line) => {
      let m: Record<string, unknown>
      try {
        m = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (m?.type !== 'git-branches' || m.requestId !== activeReqRef.current) return
      clearSafetyTimer()
      const action = String(m.action ?? activeActionRef.current)
      activeReqRef.current = 0
      setBusy('')
      setSwitchingTarget('')

      if (typeof m.error === 'string' && m.error) {
        if (action === 'git-branches') {
          // 明确不是 Git 仓库时隐藏徽章；偶发超时等瞬态错误不抹掉已有状态
          if (/不是\s*Git\s*仓库/i.test(m.error)) {
            setInfo(null)
            setOpen(false)
          } else {
            setInfo((prev) => {
              if (!prev) return null
              setFeedback({ kind: 'warn', text: m.error as string })
              return prev
            })
          }
        } else {
          setFeedback({ kind: 'err', text: m.error })
        }
        return
      }

      const isSummary = m.summaryOnly === true
      setInfo((prev) => ({
        current: String(m.current ?? ''),
        detached: String(m.detached ?? ''),
        branches: isSummary ? (prev?.branches ?? []) : Array.isArray(m.branches) ? (m.branches as string[]) : [],
        remoteBranches: isSummary
          ? (prev?.remoteBranches ?? [])
          : Array.isArray(m.remoteBranches)
            ? (m.remoteBranches as string[])
            : [],
        branchesLoaded: isSummary ? (prev?.branchesLoaded ?? false) : true,
        upstream: String(m.upstream ?? ''),
        ahead: Number(m.ahead ?? 0) || 0,
        behind: Number(m.behind ?? 0) || 0,
        dirtyCount: Number(m.dirtyCount ?? 0) || 0,
      }))

      if (typeof m.warning === 'string' && m.warning) {
        setFeedback({ kind: 'warn', text: m.warning })
      } else if (typeof m.notice === 'string' && m.notice) {
        if (action === 'git-switch') {
          setFeedback(null)
          setOpen(false)
        } else {
          setFeedback({ kind: 'ok', text: m.notice })
        }
      }
    })

    // 首次挂载只拉轻量摘要（当前分支/上游/脏文件数），不枚举全部本地和远程分支
    dispatchGit('git-branches', { summaryOnly: true })
    const onFocus = () => {
      if (activeReqRef.current) return
      if (Date.now() - lastSummaryAtRef.current < FOCUS_COOLDOWN_MS) return
      dispatchGit('git-branches', { summaryOnly: true })
    }
    window.addEventListener('focus', onFocus)
    return () => {
      clearSafetyTimer()
      off()
      window.removeEventListener('focus', onFocus)
    }
  }, [cwd, dispatchGit])

  // 一轮对话跑完后自动刷新一次轻量摘要
  useEffect(() => {
    if (wasRunningRef.current && !running && !activeReqRef.current) {
      dispatchGit('git-branches', { summaryOnly: true })
    }
    wasRunningRef.current = running
  }, [running, dispatchGit])

  useEffect(() => {
    if (!open) {
      setCtxMenu(null)
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (ctxMenu) setCtxMenu(null)
        else setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, ctxMenu])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const openCtxMenu = (e: React.MouseEvent, branch: string) => {
    if (!branch) return
    e.preventDefault()
    e.stopPropagation()
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 176))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 48))
    setCtxMenu({ branch, x, y })
  }

  const copyBranchName = async (name: string) => {
    setCtxMenu(null)
    let ok = false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(name)
        ok = true
      }
    } catch {
      ok = false
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea')
        ta.value = name
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        ok = document.execCommand('copy')
        document.body.removeChild(ta)
      } catch {
        ok = false
      }
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    setFeedback(ok ? { kind: 'ok', text: `已复制分支名：${name}` } : { kind: 'err', text: '复制失败，请检查剪贴板权限' })
    if (ok) {
      copyTimerRef.current = window.setTimeout(() => {
        setFeedback((cur) => (cur?.text === `已复制分支名：${name}` ? null : cur))
      }, 2000)
    }
  }

  const needle = query.trim().toLowerCase()
  const filteredLocal = useMemo(() => {
    const list = info?.branches ?? []
    if (!needle) return list
    return list.filter((b) => b.toLowerCase().includes(needle))
  }, [info?.branches, needle])

  const filteredRemote = useMemo(() => {
    const list = info?.remoteBranches ?? []
    if (!needle) return list
    return list.filter((b) => b.toLowerCase().includes(needle))
  }, [info?.remoteBranches, needle])

  if (!info) return null

  const { current, detached, branches, remoteBranches, branchesLoaded, upstream, ahead, behind, dirtyCount } = info
  const label = current || (detached ? `HEAD @ ${detached}` : 'HEAD')
  const showSearch = !branchesLoaded || branches.length + remoteBranches.length >= 5
  const visibleLocal = filteredLocal.slice(0, RENDER_LIMIT)
  const visibleRemote = filteredRemote.slice(0, RENDER_LIMIT)

  const toggleOpen = () => {
    if (open) {
      setOpen(false)
      return
    }
    const r = btnRef.current?.getBoundingClientRect() ?? null
    setRect(r)
    setQuery('')
    setFeedback(null)
    setOpen(true)
    if (!busy || busy === 'list') dispatchGit('git-branches', { summaryOnly: false })
  }

  const menuStyle: React.CSSProperties = rect
    ? {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 316 - 8)),
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
        width: 316,
      }
    : { left: 16, bottom: 64, width: 316 }

  const pillTitle = [
    `当前分支：${label}`,
    upstream ? `上游：${upstream}` : '',
    ahead > 0 ? `领先 ${ahead} 个提交` : '',
    behind > 0 ? `落后 ${behind} 个提交` : '',
    dirtyCount > 0 ? `${dirtyCount} 处未提交改动` : '工作区干净',
    lockReason || '点击切换分支、拉取或刷新',
  ]
    .filter(Boolean)
    .join(' · ')

  const isMutating = busy === 'refresh' || busy === 'switch' || busy === 'pull'

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`pill branch-pill${open ? ' open' : ''}${dirtyCount > 0 ? ' dirty' : ''}`}
        aria-label={`Git 分支 ${label}`}
        aria-expanded={open}
        title={pillTitle}
        onClick={toggleOpen}
      >
        <span className={isMutating ? 'spin-inline branch-icon-wrap' : 'branch-icon-wrap'}>
          {isMutating ? '⟳' : <GitBranchIcon size={12} />}
        </span>
        <span className="branch-pill-name">{label}</span>
        {dirtyCount > 0 && <span className="branch-dirty-dot" aria-label={`${dirtyCount} 处未提交改动`} />}
        {(ahead > 0 || behind > 0) && (
          <span className="branch-sync-mini">
            {behind > 0 && <span className="behind">↓{behind}</span>}
            {ahead > 0 && <span className="ahead">↑{ahead}</span>}
          </span>
        )}
        <span className="branch-caret">⌃</span>
      </button>

      {open && (
        <>
          <div
            className="menu-mask"
            onClick={() => {
              setCtxMenu(null)
              setOpen(false)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              setCtxMenu(null)
            }}
          />
          <div
            className="menu branch-menu"
            style={menuStyle}
            onMouseDown={(e) => {
              e.stopPropagation()
              if (ctxMenu) setCtxMenu(null)
            }}
          >
            <div className="branch-menu-head">
              <div className="branch-menu-title">
                <GitBranchIcon size={13} />
                <span>Git 分支</span>
                <span className={`branch-dirty-badge${dirtyCount > 0 ? ' dirty' : ' clean'}`}>
                  {dirtyCount > 0 ? `${dirtyCount} 处改动` : '干净'}
                </span>
              </div>
              <div className="branch-menu-acts">
                <button
                  type="button"
                  className={`branch-act-btn${behind > 0 && !locked ? ' accent' : ''}`}
                  disabled={locked || isMutating || !current}
                  title={
                    !current
                      ? '游离 HEAD 状态无法直接拉取'
                      : lockReason || (upstream ? `从 ${upstream} 拉取最新提交` : '拉取当前分支最新提交')
                  }
                  onClick={() => dispatchGit('git-pull')}
                >
                  <span className={busy === 'pull' ? 'spin-inline' : ''}>{busy === 'pull' ? '⟳' : '↓'}</span>
                  <span>{busy === 'pull' ? '拉取中' : behind > 0 ? `拉取 (${behind})` : '拉取'}</span>
                </button>
                <button
                  type="button"
                  className="branch-act-btn"
                  disabled={isMutating}
                  title="同步远端分支并刷新本地状态（git fetch --prune）"
                  onClick={() => dispatchGit('git-refresh')}
                >
                  <span className={busy === 'refresh' ? 'spin-inline' : ''}>⟳</span>
                  <span>{busy === 'refresh' ? '刷新中' : '刷新'}</span>
                </button>
              </div>
            </div>

            <div
              className="branch-current-bar"
              onContextMenu={(e) => openCtxMenu(e, current || detached)}
              title="右键复制当前分支名称"
            >
              <span className="branch-cur-main mono">
                {current || `HEAD @ ${detached}`}
              </span>
              {upstream ? (
                <span className="branch-cur-upstream mono" title={`上游跟踪分支：${upstream}`}>
                  → {upstream}
                </span>
              ) : (
                <span className="branch-cur-upstream">未关联上游</span>
              )}
              {(ahead > 0 || behind > 0) && (
                <span className="branch-cur-counts mono">
                  {behind > 0 && <span className="behind">↓{behind}</span>}
                  {ahead > 0 && <span className="ahead">↑{ahead}</span>}
                </span>
              )}
            </div>

            {lockReason && <div className="branch-lock-tip">{lockReason}</div>}

            {feedback && (
              <div className={`branch-feedback ${feedback.kind}`}>
                <span className="branch-feedback-text">{feedback.text}</span>
                <button type="button" className="branch-feedback-close" onClick={() => setFeedback(null)} aria-label="关闭提示">
                  ×
                </button>
              </div>
            )}

            {showSearch && (
              <input
                className="menu-search branch-search"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索本地或远程分支…"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setOpen(false)
                  }
                }}
              />
            )}

            <div className="menu-scroll branch-scroll" onScroll={() => ctxMenu && setCtxMenu(null)}>
              {!branchesLoaded && busy === 'list' ? (
                <div className="menu-empty">正在加载分支列表…</div>
              ) : (
                <>
                  <div className="menu-group">
                    <div className="menu-group-name">本地分支（{filteredLocal.length}）</div>
                    {visibleLocal.length === 0 ? (
                      <div className="menu-empty">没有匹配的本地分支</div>
                    ) : (
                      <>
                        {visibleLocal.map((b) => {
                          const active = b === current
                          const isSwitchingThis = busy === 'switch' && switchingTarget === b
                          return (
                            <div key={b} onContextMenu={(e) => openCtxMenu(e, b)}>
                              <button
                                type="button"
                                className={`menu-row branch-row${active ? ' active' : ''}`}
                                disabled={isMutating || (!active && locked)}
                                title={active ? `当前所在分支：${b}（右键可复制）` : `${lockReason || `切换到分支 ${b}`}（右键可复制）`}
                                onClick={() => {
                                  if (active) {
                                    setOpen(false)
                                    return
                                  }
                                  dispatchGit('git-switch', { branch: b })
                                }}
                              >
                                <span className="branch-row-icon">
                                  <GitBranchIcon size={11} />
                                </span>
                                <span className="menu-row-text">{b}</span>
                                {isSwitchingThis ? (
                                  <span className="branch-row-tag">切换中…</span>
                                ) : active ? (
                                  <span className="menu-check">✓</span>
                                ) : null}
                              </button>
                            </div>
                          )
                        })}
                        {filteredLocal.length > visibleLocal.length && (
                          <div className="menu-empty">
                            仅展示前 {visibleLocal.length} / {filteredLocal.length} 个，输入关键词过滤
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {visibleRemote.length > 0 && (
                    <div className="menu-group">
                      <div className="menu-group-name">远程分支（点击检出到本地 · {filteredRemote.length}）</div>
                      {visibleRemote.map((rb) => {
                        const isSwitchingThis = busy === 'switch' && switchingTarget === rb
                        return (
                          <div key={rb} onContextMenu={(e) => openCtxMenu(e, rb)}>
                            <button
                              type="button"
                              className="menu-row branch-row remote"
                              disabled={isMutating || locked}
                              title={`${lockReason || `检出远程分支 ${rb} 到本地`}（右键可复制）`}
                              onClick={() => dispatchGit('git-switch', { branch: rb, remote: true })}
                            >
                              <span className="branch-row-icon remote">☁</span>
                              <span className="menu-row-text">{rb}</span>
                              {isSwitchingThis && <span className="branch-row-tag">检出中…</span>}
                            </button>
                          </div>
                        )
                      })}
                      {filteredRemote.length > visibleRemote.length && (
                        <div className="menu-empty">
                          仅展示前 {visibleRemote.length} / {filteredRemote.length} 个，输入关键词过滤
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
          {ctxMenu && (
            <div
              className="branch-ctx-menu"
              style={{ left: ctxMenu.x, top: ctxMenu.y }}
              onMouseDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              <button
                type="button"
                className="branch-ctx-item"
                onClick={() => void copyBranchName(ctxMenu.branch)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
                  <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4V9A1.5 1.5 0 0 0 4 10.5H5.5" stroke="currentColor" strokeWidth="1.35" />
                </svg>
                <span>复制分支名称</span>
              </button>
            </div>
          )}
        </>
      )}
    </>
  )
}
