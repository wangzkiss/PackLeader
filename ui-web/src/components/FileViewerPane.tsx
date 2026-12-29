import { useEffect, useMemo, useRef, useState } from 'react'
import { highlightLines } from '../highlight'
import { onHostLine } from '../bridge'
import { triggerQuickUploadArticle } from './CloudSyncDrawer'
import { Markdown } from './Markdown'

export interface FsTreeEntry {
  name: string
  path: string
  isDir: boolean
  ext: string
  changeSource?: 'task' | 'git'
  changeKind?: 'M' | 'A'
  changedCount?: number
  changeTurn?: number
  changeNote?: string
}

export interface FileDiffInfo {
  label: string
  text: string
  added: number
  removed: number
  truncated?: boolean
  note?: string
}

export interface ViewedFile {
  path: string
  relPath: string
  name: string
  ext: string
  size?: number
  mtimeMs?: number
  content: string
  binary?: boolean
  error?: string
  diff?: FileDiffInfo
}

interface ParsedDiffRow {
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'note'
  lineNo?: number
  sign: string
  text: string
}

function parseUnifiedDiff(diffText: string): ParsedDiffRow[] {
  const rows: ParsedDiffRow[] = []
  let oldLine = 0
  let newLine = 0
  for (const raw of diffText.split(/\r?\n/)) {
    if (
      raw.startsWith('diff --git ') ||
      raw.startsWith('index ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('+++ ') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('deleted file mode')
    ) {
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
    if (hunk) {
      oldLine = Number(hunk[1]) || 1
      newLine = Number(hunk[2]) || 1
      rows.push({ kind: 'hunk', sign: '', text: raw })
      continue
    }
    if (raw.startsWith('+')) {
      rows.push({ kind: 'add', lineNo: newLine++, sign: '+', text: raw.slice(1) })
    } else if (raw.startsWith('-')) {
      rows.push({ kind: 'del', lineNo: oldLine++, sign: '-', text: raw.slice(1) })
    } else if (raw.startsWith(' ')) {
      oldLine++
      rows.push({ kind: 'ctx', lineNo: newLine++, sign: ' ', text: raw.slice(1) })
    } else if (raw.startsWith('…')) {
      rows.push({ kind: 'note', sign: '', text: raw })
    }
  }
  return rows
}

function fileBadge(ext: string): { label: string; color: string } | null {
  const e = ext.toLowerCase().replace(/^\./, '')
  if (e === 'tsx' || e === 'jsx') return { label: '⚛', color: '#38bdf8' }
  if (e === 'ts' || e === 'mts') return { label: 'TS', color: '#3b82f6' }
  if (e === 'js' || e === 'mjs') return { label: 'JS', color: '#facc15' }
  if (e === 'md' || e === 'markdown') return { label: 'MD', color: '#a78bfa' }
  if (e === 'json') return { label: '{}', color: '#fbbf24' }
  if (e === 'css' || e === 'scss') return { label: '#', color: '#60a5fa' }
  if (e === 'cs') return { label: 'C#', color: '#34d399' }
  if (e === 'py') return { label: 'PY', color: '#38bdf8' }
  if (e === 'ps1' || e === 'sh') return { label: '>_', color: '#4ade80' }
  if (e === 'html' || e === 'xml' || e === 'svg') return { label: '<>', color: '#fb923c' }
  if (e === 'sql') return { label: 'DB', color: '#f472b6' }
  if (e === 'txt' || e === 'log') return { label: 'TXT', color: '#94a3b8' }
  return null
}

const GenericFileIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M4 2.2h5.2L12.5 5.5v8.3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    />
    <path d="M9 2.3V5.6h3.3" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
  </svg>
)

function isMarkdownExt(ext: string): boolean {
  const e = ext.toLowerCase()
  return e === '.md' || e === '.markdown'
}

const FV_FONT_KEY = 'pl.fv.fontSize'
const FV_BOOKMARKS_KEY = 'pl.fv.bookmarks'
const FV_FONT_DEFAULT = 13
const FV_FONT_MIN = 11
const FV_FONT_MAX = 24
const DRIVES_ROOT = '__DRIVES__'

function loadBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(FV_BOOKMARKS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

function parentDirOf(dir: string): string {
  if (!dir || dir === DRIVES_ROOT) return DRIVES_ROOT
  const clean = dir.replace(/[\\/]+$/, '')
  if (!clean) return '/'
  // Windows 盘符根目录如 "C:" → 回到盘符列表
  if (/^[A-Za-z]:$/.test(clean)) return DRIVES_ROOT
  const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'))
  if (idx < 0) return DRIVES_ROOT
  if (idx === 0) return '/'
  const up = clean.slice(0, idx)
  if (/^[A-Za-z]:$/.test(up)) return `${up}\\`
  return up
}

function splitDirCrumbs(dir: string): Array<{ label: string; path: string }> {
  if (!dir || dir === DRIVES_ROOT) {
    return [{ label: '此电脑', path: DRIVES_ROOT }]
  }
  const winMatch = /^([A-Za-z]:)(?:[\\/](.*))?$/.exec(dir)
  if (winMatch) {
    const drive = winMatch[1]!
    const rest = (winMatch[2] ?? '').split(/[\\/]+/).filter(Boolean)
    const out: Array<{ label: string; path: string }> = [
      { label: '此电脑', path: DRIVES_ROOT },
      { label: drive, path: `${drive}\\` },
    ]
    let acc = `${drive}\\`
    for (const seg of rest) {
      acc = acc.endsWith('\\') ? `${acc}${seg}` : `${acc}\\${seg}`
      out.push({ label: seg, path: acc })
    }
    return out
  }
  const parts = dir.split('/').filter(Boolean)
  const out: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }]
  let acc = ''
  for (const seg of parts) {
    acc += `/${seg}`
    out.push({ label: seg, path: acc })
  }
  return out
}

function loadFvFontSize(): number {
  try {
    const raw = localStorage.getItem(FV_FONT_KEY)
    const n = raw ? Number(raw) : NaN
    if (Number.isFinite(n) && n >= FV_FONT_MIN && n <= FV_FONT_MAX) return Math.round(n)
  } catch {
    /* ignore */
  }
  return FV_FONT_DEFAULT
}

interface MdHeading {
  level: 1 | 2 | 3
  text: string
  index: number
}

function extractMdHeadings(md: string): MdHeading[] {
  const out: MdHeading[] = []
  let inFence = false
  for (const raw of md.split(/\r?\n/)) {
    const t = raw.trim()
    if (/^(?:```|~~~)/.test(t)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^(#{1,3})\s+(.+?)\s*#*$/.exec(t)
    if (!m) continue
    const level = m[1]!.length as 1 | 2 | 3
    const text = m[2]!.replace(/[`*_~]/g, '').trim()
    if (text) out.push({ level, text, index: out.length })
  }
  return out
}

function isEditableExt(ext: string): boolean {
  const e = ext.toLowerCase()
  return e === '.md' || e === '.txt'
}

export function FileViewerPane({
  cwd,
  file,
  loading,
  saving,
  saveError,
  savedAt,
  highlightRange,
  treeCache,
  treeRefreshNonce,
  drives,
  shortcuts,
  detached,
  pinned,
  onDetach,
  onDock,
  onTogglePin,
  onRequestDir,
  onOpenFile,
  onSaveFile,
  onSetCwd,
  onRefresh,
  onClose,
}: {
  cwd: string
  file: ViewedFile | null
  loading: boolean
  saving?: boolean
  saveError?: string
  savedAt?: number
  highlightRange?: { start: number; end: number } | null
  treeCache: Record<string, FsTreeEntry[]>
  treeRefreshNonce?: number
  drives?: string[]
  shortcuts?: Array<{ label: string; path: string }>
  detached?: boolean
  pinned?: boolean
  onDetach?: () => void
  onDock?: () => void
  onTogglePin?: () => void
  onRequestDir: (dir: string) => void
  onOpenFile: (path: string) => void
  onSaveFile?: (path: string, content: string) => void
  onSetCwd?: (dir: string) => void
  onRefresh: () => void
  onClose: () => void
}) {
  const [treeOpen, setTreeOpen] = useState(false)
  const [browseDir, setBrowseDir] = useState<string>(() => cwd || DRIVES_ROOT)
  const [navHist, setNavHist] = useState<string[]>(() => [cwd || DRIVES_ROOT])
  const [navIdx, setNavIdx] = useState(0)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [showHidden, setShowHidden] = useState(true)
  const [onlyModified, setOnlyModified] = useState(false)
  const [sortBy, setSortBy] = useState<'name' | 'type'>('name')
  const [sortAsc, setSortAsc] = useState(true)
  const [bookmarksOpen, setBookmarksOpen] = useState(false)
  const [bookmarks, setBookmarks] = useState<string[]>(loadBookmarks)

  useEffect(() => {
    const onSync = (ev: Event) => {
      const detail = (ev as CustomEvent<string[]>).detail
      setBookmarks(Array.isArray(detail) ? detail : loadBookmarks())
    }
    window.addEventListener('pl:fv-bookmarks-changed', onSync)
    return () => window.removeEventListener('pl:fv-bookmarks-changed', onSync)
  }, [])
  const [filter, setFilter] = useState('')
  const [viewMode, setViewMode] = useState<'preview' | 'source' | 'edit' | 'diff'>('preview')
  const [draft, setDraft] = useState('')
  const [fontSize, setFontSize] = useState<number>(loadFvFontSize)
  const [copied, setCopied] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [cloudUploadState, setCloudUploadState] = useState<'idle' | 'busy' | 'ok' | 'err'>('idle')
  const [cloudUploadMsg, setCloudUploadMsg] = useState('')
  const [tocOpen, setTocOpen] = useState(false)

  useEffect(() => {
    setCloudUploadState('idle')
    setCloudUploadMsg('')
  }, [file?.path])

  useEffect(() => {
    if (cloudUploadState !== 'busy') return
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as { type?: string; ok?: boolean; error?: string }
        if (ev.type !== 'sync-book-upload') return
        if (ev.ok) {
          setCloudUploadState('ok')
          setCloudUploadMsg('已上传到云端书架')
          window.setTimeout(() => setCloudUploadState('idle'), 2600)
        } else {
          setCloudUploadState('err')
          setCloudUploadMsg(ev.error || '上传失败，请先在创作与阅读中心配置 S3/MinIO')
          window.setTimeout(() => setCloudUploadState('idle'), 4000)
        }
      } catch {
        /* ignore */
      }
    })
    return off
  }, [cloudUploadState])
  const codeBodyRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const prevCwdRef = useRef(cwd)
  const pathInputRef = useRef<HTMLInputElement>(null)

  const navigateTo = (target: string, pushHistory = true) => {
    const clean = target.trim() || DRIVES_ROOT
    setBrowseDir(clean)
    setEditingPath(false)
    setBookmarksOpen(false)
    setFilter('')
    onRequestDir(clean)
    if (pushHistory) {
      setNavHist((prev) => {
        const head = prev.slice(0, navIdx + 1)
        if (head[head.length - 1] === clean) return head
        const next = [...head, clean].slice(-40)
        setNavIdx(next.length - 1)
        return next
      })
    }
  }

  // 当会话 cwd 切换时，若当前目录浏览器仍停在旧 cwd，自动同步到新 cwd
  useEffect(() => {
    if (cwd && cwd !== prevCwdRef.current) {
      const oldCwd = prevCwdRef.current
      prevCwdRef.current = cwd
      if (!browseDir || browseDir === DRIVES_ROOT || browseDir === oldCwd) {
        navigateTo(cwd, true)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd])

  useEffect(() => {
    if (editingPath) {
      window.setTimeout(() => {
        pathInputRef.current?.focus()
        pathInputRef.current?.select()
      }, 0)
    }
  }, [editingPath])

  const canBack = navIdx > 0
  const canForward = navIdx < navHist.length - 1
  const canUp = browseDir !== DRIVES_ROOT && browseDir !== '/'
  const isBookmarked = browseDir !== DRIVES_ROOT && bookmarks.includes(browseDir)

  const toggleBookmark = () => {
    if (!browseDir || browseDir === DRIVES_ROOT) return
    setBookmarks((prev) => {
      const next = prev.includes(browseDir) ? prev.filter((x) => x !== browseDir) : [browseDir, ...prev].slice(0, 20)
      try {
        localStorage.setItem(FV_BOOKMARKS_KEY, JSON.stringify(next))
        window.dispatchEvent(new CustomEvent('pl:fv-bookmarks-changed', { detail: next }))
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const changeFontSize = (next: number) => {
    const clamped = Math.max(FV_FONT_MIN, Math.min(FV_FONT_MAX, Math.round(next)))
    setFontSize(clamped)
    try {
      localStorage.setItem(FV_FONT_KEY, String(clamped))
    } catch {
      /* ignore */
    }
  }

  const isMd = Boolean(file && isMarkdownExt(file.ext))
  const canEdit = Boolean(file && !file.binary && !file.error && isEditableExt(file.ext))
  const hasDiff = Boolean(file && !file.binary && !file.error && file.diff && (file.diff.added > 0 || file.diff.removed > 0))
  const effectiveMode: 'preview' | 'source' | 'edit' | 'diff' =
    viewMode === 'diff' && hasDiff
      ? 'diff'
      : viewMode === 'edit' && canEdit
        ? 'edit'
        : isMd && viewMode === 'preview'
          ? 'preview'
          : 'source'
  const dirty = Boolean(canEdit && file && draft !== file.content)

  // 切换文件或文件内容更新后同步草稿；换新文件时退出编辑态，无改动时退出改动态
  useEffect(() => {
    setDraft(file?.content ?? '')
    setViewMode((prev) => {
      if (prev === 'edit') return file && isMarkdownExt(file.ext) ? 'preview' : 'source'
      if (prev === 'diff' && !(file?.diff && (file.diff.added > 0 || file.diff.removed > 0))) {
        return file && isMarkdownExt(file.ext) ? 'preview' : 'source'
      }
      return prev
    })
  }, [file?.path])

  useEffect(() => {
    if (file && !dirty) {
      setDraft(file.content)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file?.content, file?.mtimeMs])

  useEffect(() => {
    if (!savedAt) return
    setJustSaved(true)
    const t = window.setTimeout(() => setJustSaved(false), 1800)
    return () => window.clearTimeout(t)
  }, [savedAt])

  // 切换到新目录时自动拉当前浏览目录文件列表
  useEffect(() => {
    if (browseDir && treeOpen && !treeCache[browseDir]) {
      onRequestDir(browseDir)
    }
  }, [browseDir, treeOpen, treeCache, onRequestDir])

  // 滚动定位：源码带高亮行时滚到高亮行；否则预览 / 编辑 / 源码默认定位到内容最后的位置
  useEffect(() => {
    if (!file || file.binary || file.error) return
    if (effectiveMode === 'diff') return
    if (effectiveMode === 'source' && highlightRange?.start && codeBodyRef.current) {
      const row = codeBodyRef.current.querySelector(`[data-line="${highlightRange.start}"]`) as HTMLElement | null
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'smooth' })
        return
      }
    }
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (effectiveMode === 'edit') {
          const ed = editorRef.current
          if (ed) {
            ed.scrollTop = ed.scrollHeight
            const end = ed.value.length
            try {
              ed.setSelectionRange(end, end)
            } catch {
              /* ignore */
            }
          }
        } else if (codeBodyRef.current) {
          codeBodyRef.current.scrollTop = codeBodyRef.current.scrollHeight
        }
      })
    })
    return () => {
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [file?.path, file?.mtimeMs, file?.binary, file?.error, highlightRange?.start, highlightRange?.end, effectiveMode])

  const displayContent = dirty ? draft : (file?.content ?? '')

  const tokenLines = useMemo(() => {
    if (!file || file.binary || file.error) return []
    if (effectiveMode !== 'source') return []
    return highlightLines(displayContent, file.ext)
  }, [file, effectiveMode, displayContent])

  const diffRows = useMemo(() => {
    if (!hasDiff || effectiveMode !== 'diff' || !file?.diff?.text) return []
    return parseUnifiedDiff(file.diff.text)
  }, [hasDiff, effectiveMode, file?.diff?.text])

  const tocItems = useMemo(() => {
    if (!isMd || effectiveMode !== 'preview' || !displayContent) return []
    return extractMdHeadings(displayContent)
  }, [isMd, effectiveMode, displayContent])

  const fileBaseDir = useMemo(() => {
    if (!file?.path) return undefined
    const d = parentDirOf(file.path)
    return d && d !== DRIVES_ROOT ? d : undefined
  }, [file?.path])

  const scrollToHeading = (idx: number) => {
    const root = codeBodyRef.current
    if (!root) return
    const nodes = root.querySelectorAll('.fv-md-body h1, .fv-md-body h2, .fv-md-body h3')
    const el = nodes[idx] as HTMLElement | undefined
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const breadcrumbs = useMemo(() => {
    if (!file) return []
    const rootName = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
    const parts = file.relPath.split('/').filter(Boolean)
    if (rootName && !file.relPath.includes(':') && !file.relPath.startsWith('/')) {
      return [rootName, ...parts]
    }
    return parts
  }, [file, cwd])

  const dirCrumbs = useMemo(() => splitDirCrumbs(browseDir), [browseDir])

  const copyContent = () => {
    if (!file || !displayContent) return
    void navigator.clipboard?.writeText(displayContent).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  const triggerSave = () => {
    if (!file || !canEdit || !dirty || saving || !onSaveFile) return
    onSaveFile(file.path, draft)
  }

  const q = filter.trim().toLowerCase()

  const modifiedEntryCount = useMemo(() => {
    const raw = treeCache[browseDir]
    if (!raw) return 0
    return raw.filter((e) => Boolean(e.changeSource)).length
  }, [treeCache, browseDir])

  const dirEntries = useMemo(() => {
    const raw = treeCache[browseDir]
    if (!raw) return null
    let list = raw
    if (!showHidden) {
      list = list.filter((e) => !e.name.startsWith('.'))
    }
    if (onlyModified) {
      list = list.filter((e) => Boolean(e.changeSource))
    }
    if (q) {
      list = list.filter((e) => e.name.toLowerCase().includes(q))
    }
    const dirFactor = sortAsc ? 1 : -1
    return [...list].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      if (sortBy === 'type' && !a.isDir && !b.isDir) {
        const extCmp = a.ext.localeCompare(b.ext, undefined, { sensitivity: 'base' })
        if (extCmp !== 0) return extCmp * dirFactor
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) * dirFactor
    })
  }, [treeCache, browseDir, showHidden, onlyModified, q, sortBy, sortAsc])

  const badge = file ? fileBadge(file.ext) : null
  const hasFileView = Boolean(file || loading)
  const showTree = (!hasFileView && !detached) || treeOpen
  const fullTree = !hasFileView && !detached

  // 会话切换、文件修改或轮次结束时，若目录树可见则自动重新拉取当前目录以更新修改标识
  useEffect(() => {
    if (treeRefreshNonce && browseDir && showTree) {
      onRequestDir(browseDir)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeRefreshNonce])

  return (
    <aside className="fv-pane" aria-label="代码与文档查看器">
      <div className="fv-head">
        {showTree ? (
          <div className="fv-nav-path fv-head-path" title={browseDir || cwd}>
            {editingPath ? (
              <input
                ref={pathInputRef}
                className="fv-nav-path-input"
                type="text"
                value={pathDraft}
                placeholder="输入目录路径后按 Enter…"
                onChange={(e) => setPathDraft(e.target.value)}
                onBlur={() => setEditingPath(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (pathDraft.trim()) navigateTo(pathDraft.trim(), true)
                    else setEditingPath(false)
                  } else if (e.key === 'Escape') {
                    setEditingPath(false)
                  }
                }}
              />
            ) : (
              <>
                <div
                  className="fv-nav-crumbs"
                  onDoubleClick={() => {
                    setPathDraft(browseDir === DRIVES_ROOT ? '' : browseDir)
                    setEditingPath(true)
                  }}
                >
                  {dirCrumbs.map((c, idx) => {
                    const last = idx === dirCrumbs.length - 1
                    return (
                      <span className="fv-nav-crumb-wrap" key={`${c.path}-${idx}`}>
                        {idx > 0 && <span className="fv-nav-crumb-sep">›</span>}
                        <button
                          type="button"
                          className={`fv-nav-crumb${last ? ' current' : ''}`}
                          title={c.path}
                          onClick={() => navigateTo(c.path, true)}
                        >
                          {c.label}
                        </button>
                      </span>
                    )
                  })}
                </div>
                <button
                  type="button"
                  className="fv-nav-edit-btn"
                  title="手动输入路径"
                  onClick={() => {
                    setPathDraft(browseDir === DRIVES_ROOT ? '' : browseDir)
                    setEditingPath(true)
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.7-7.5Z"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </>
            )}
          </div>
        ) : (
        <div className="fv-crumbs" title={file?.path || browseDir || cwd}>
          {file ? (
            breadcrumbs.map((seg, i) => {
              const isLast = i === breadcrumbs.length - 1
              return (
                <span className="fv-crumb-seg" key={`${seg}-${i}`}>
                  {i > 0 && <span className="fv-crumb-sep">›</span>}
                  {isLast && (
                    badge ? (
                      <span className="fv-crumb-ico" style={{ color: badge.color }}>
                        {badge.label}
                      </span>
                    ) : (
                      <span className="fv-crumb-ico fv-generic-ico">
                        <GenericFileIcon />
                      </span>
                    )
                  )}
                  <span className={isLast ? 'fv-crumb-file' : 'fv-crumb-dir'}>{seg}</span>
                  {isLast && dirty && <span className="fv-dirty-dot" title="有未保存的修改" />}
                </span>
              )
            })
          ) : (
            <span className="fv-head-title">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path
                  d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.2 1.2h5.4A1.2 1.2 0 0 1 14 5.4v6.4A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
              <span>文件浏览</span>
            </span>
          )}
        </div>
        )}

        {showTree && (
          <div className="fv-head-nav" aria-label="目录导航">
            <button
              type="button"
              className="fv-nav-btn"
              title="后退"
              disabled={!canBack}
              onClick={() => {
                if (!canBack) return
                const idx = navIdx - 1
                setNavIdx(idx)
                navigateTo(navHist[idx]!, false)
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path d="M10.5 3.5 6 8l4.5 4.5M6 8h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="fv-nav-btn"
              title="前进"
              disabled={!canForward}
              onClick={() => {
                if (!canForward) return
                const idx = navIdx + 1
                setNavIdx(idx)
                navigateTo(navHist[idx]!, false)
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path d="M5.5 3.5 10 8l-4.5 4.5M10 8H3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="fv-nav-btn"
              title="上一级目录"
              disabled={!canUp}
              onClick={() => navigateTo(parentDirOf(browseDir), true)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path d="M3.5 7.5 8 3l4.5 4.5M8 3v10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className={`fv-nav-btn fv-nav-bm${bookmarksOpen ? ' active' : ''}`}
              title="盘符与快捷目录"
              onClick={() => setBookmarksOpen((v) => !v)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M4 2.5h8a.8.8 0 0 1 .8.8v10.2L8 10.6l-4.8 2.9V3.3a.8.8 0 0 1 .8-.8Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              className={`fv-nav-btn${isBookmarked ? ' starred' : ''}`}
              title={isBookmarked ? '取消收藏此目录' : '收藏此目录'}
              disabled={browseDir === DRIVES_ROOT}
              onClick={toggleBookmark}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill={isBookmarked ? 'currentColor' : 'none'}>
                <path
                  d="m8 2.2 1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9L2.33 6.32l3.92-.57L8 2.2Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {onSetCwd && (
              <button
                type="button"
                className={`fv-nav-btn${cwd && browseDir === cwd ? ' cwd-now' : ''}`}
                title={browseDir === cwd ? '已是当前会话工作目录' : '将此目录设为当前会话工作目录'}
                disabled={browseDir === DRIVES_ROOT || browseDir === cwd}
                onClick={() => {
                  if (browseDir && browseDir !== DRIVES_ROOT) onSetCwd(browseDir)
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <path d="m3.5 4.5 3.5 3.5-3.5 3.5M8.5 11.5h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}
            <button
              type="button"
              className="fv-nav-btn"
              title="刷新当前目录"
              onClick={() => onRequestDir(browseDir)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M13 8a5 5 0 1 1-1.35-3.4M13 2.8v2.5h-2.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        )}

        <div className="fv-acts">
          {hasFileView && (isMd || canEdit) && (
            <div className="fv-md-toggle" role="tablist" aria-label="文件视图切换">
              {isMd && (
                <button
                  type="button"
                  className={`fv-md-tab${effectiveMode === 'preview' ? ' active' : ''}`}
                  onClick={() => setViewMode('preview')}
                >
                  预览
                </button>
              )}
              <button
                type="button"
                className={`fv-md-tab${effectiveMode === 'source' ? ' active' : ''}`}
                onClick={() => setViewMode('source')}
              >
                {isMd ? '源码' : '查看'}
              </button>
              {canEdit && (
                <button
                  type="button"
                  className={`fv-md-tab${effectiveMode === 'edit' ? ' active' : ''}`}
                  onClick={() => setViewMode('edit')}
                >
                  编辑
                </button>
              )}
            </div>
          )}
          {hasFileView && (
            <>
              <div className="fv-font-ctrl" aria-label="调整查看与编辑字号">
                <button
                  type="button"
                  className="fv-font-btn"
                  title="缩小字号"
                  disabled={fontSize <= FV_FONT_MIN}
                  onClick={() => changeFontSize(fontSize - 1)}
                >
                  A-
                </button>
                <button
                  type="button"
                  className="fv-font-val"
                  title={`当前 ${fontSize}px（点击恢复默认 ${FV_FONT_DEFAULT}px）`}
                  onClick={() => changeFontSize(FV_FONT_DEFAULT)}
                >
                  {fontSize}
                </button>
                <button
                  type="button"
                  className="fv-font-btn"
                  title="放大字号"
                  disabled={fontSize >= FV_FONT_MAX}
                  onClick={() => changeFontSize(fontSize + 1)}
                >
                  A+
                </button>
              </div>
              {canEdit && file && !file.binary && !file.error && (
                <button
                  type="button"
                  className={`fv-icon-btn${cloudUploadState === 'ok' ? ' active' : ''}`}
                  title={
                    cloudUploadState === 'busy'
                      ? '正在上传到云端书架…'
                      : cloudUploadMsg || '导入并上传当前文章到云端书架 (S3 / MinIO)'
                  }
                  disabled={cloudUploadState === 'busy'}
                  onClick={() => {
                    setCloudUploadState('busy')
                    setCloudUploadMsg('')
                    triggerQuickUploadArticle(file.path)
                  }}
                >
                  {cloudUploadState === 'ok' ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                      <path d="M3.2 8.4 6.5 11.6 12.8 4.6" stroke="#22c55e" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : cloudUploadState === 'err' ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#f87171" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                      <path
                        d="M4.6 12.5h7a2.6 2.6 0 0 0 .4-5.16A3.7 3.7 0 0 0 5 6.3a2.9 2.9 0 0 0-.4 6.2Z"
                        stroke="currentColor"
                        strokeWidth="1.25"
                        strokeLinejoin="round"
                      />
                      <path d="M8 10.6V6.8m0 0-1.6 1.6M8 6.8l1.6 1.6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </button>
              )}
              <button
                type="button"
                className="fv-icon-btn"
                title={copied ? '已复制全文' : '复制文件内容'}
                disabled={!file || !displayContent}
                onClick={copyContent}
              >
                {copied ? (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path d="M3.2 8.4 6.5 11.6 12.8 4.6" stroke="#22c55e" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.4" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M10.8 5.2V3.6A1.1 1.1 0 0 0 9.7 2.5H3.6A1.1 1.1 0 0 0 2.5 3.6v6.1a1.1 1.1 0 0 0 1.1 1.1h1.6" stroke="currentColor" strokeWidth="1.3" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="fv-icon-btn"
                title="刷新当前文件"
                onClick={() => {
                  if (browseDir) onRequestDir(browseDir)
                  if (file) onRefresh()
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M13.5 8a5.5 5.5 0 1 1-1.48-3.75M13.5 2.5v2.75h-2.75"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className={`fv-icon-btn${treeOpen ? ' active' : ''}`}
                title={treeOpen ? '收起文件目录' : '展开文件目录'}
                onClick={() => {
                  const next = !treeOpen
                  setTreeOpen(next)
                  if (next && browseDir && !treeCache[browseDir]) onRequestDir(browseDir)
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <path d="M2.5 4h11M2.5 8h7.5M2.5 12h9.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
                </svg>
              </button>
              {isMd && effectiveMode === 'preview' && tocItems.length >= 2 && (
                <button
                  type="button"
                  className={`fv-icon-btn${tocOpen ? ' active' : ''}`}
                  title={tocOpen ? '收起章节大纲' : '展开章节大纲（TOC）'}
                  onClick={() => setTocOpen((v) => !v)}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path d="M3 4h10M5.5 8h7.5M5.5 12h6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                    <circle cx="3" cy="8" r="0.9" fill="currentColor" />
                    <circle cx="3" cy="12" r="0.9" fill="currentColor" />
                  </svg>
                </button>
              )}
            </>
          )}
          {!detached && onDetach && (
            <button
              type="button"
              className="fv-icon-btn"
              title="在独立窗口中打开（可任意移动/跨屏）"
              onClick={onDetach}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M9.5 2.5h4v4M13.3 2.7 8.2 7.8M6.5 3.5h-2A1.5 1.5 0 0 0 3 5v6.5A1.5 1.5 0 0 0 4.5 13H11a1.5 1.5 0 0 0 1.5-1.5v-2"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {detached && onTogglePin && (
            <button
              type="button"
              className={`fv-icon-btn${pinned ? ' active' : ''}`}
              title={pinned ? '取消窗口置顶' : '窗口置顶'}
              onClick={onTogglePin}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M5.5 2.5h5l-.6 3.7 1.9 1.9v1.2H4.2V8.1l1.9-1.9-.6-3.7ZM8 9.3v4.2"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {detached && onDock && (
            <button
              type="button"
              className="fv-icon-btn"
              title="收回到主窗口右侧栏"
              onClick={onDock}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5v-9ZM9.5 2v12"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {!detached && (
            <button type="button" className="fv-icon-btn" title="关闭右侧查看器" onClick={onClose}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {file && (hasDiff || showTree) && (() => {
        const lastSep = Math.max(file.path.lastIndexOf('\\'), file.path.lastIndexOf('/'))
        const dirPart = lastSep >= 0 ? file.path.slice(0, lastSep + 1) : ''
        const namePart = lastSep >= 0 ? file.path.slice(lastSep + 1) : file.path
        return (
          <div className="fv-diff-bar" role="tablist" aria-label="文件路径与改动切换">
            <div
              role="tab"
              tabIndex={0}
              aria-selected={effectiveMode !== 'diff'}
              className={`fv-path-strip${effectiveMode !== 'diff' ? ' active' : ''}${hasDiff ? ' clickable' : ''}`}
              title={file.path}
              onClick={() => {
                if (effectiveMode === 'diff') setViewMode(isMd ? 'preview' : 'source')
              }}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && effectiveMode === 'diff') {
                  e.preventDefault()
                  setViewMode(isMd ? 'preview' : 'source')
                }
              }}
            >
              {badge ? (
                <span className="fv-crumb-ico" style={{ color: badge.color }}>
                  {badge.label}
                </span>
              ) : (
                <span className="fv-crumb-ico fv-generic-ico">
                  <GenericFileIcon />
                </span>
              )}
              <span className="fv-diff-path-text">
                {dirPart && <span className="fv-path-dir">{dirPart}</span>}
                <span className="fv-path-name">{namePart}</span>
              </span>
              {dirty && <span className="fv-dirty-dot" title="有未保存的修改" />}
            </div>
            {hasDiff && file.diff && (
              <button
                type="button"
                className={`fv-diff-tab fv-diff-pill${effectiveMode === 'diff' ? ' active' : ''}`}
                onClick={() => setViewMode(effectiveMode === 'diff' ? (isMd ? 'preview' : 'source') : 'diff')}
                title={effectiveMode === 'diff' ? '返回查看当前文件' : '查看 Git 改动对比'}
              >
                <span>{file.diff.label}</span>
                <span className="fv-diff-add">+{file.diff.added}</span>
                <span className="fv-diff-del">-{file.diff.removed}</span>
              </button>
            )}
          </div>
        )
      })()}

      {canEdit && (effectiveMode === 'edit' || dirty || saveError || justSaved) && (
        <div className="fv-edit-bar">
          <span className={`fv-edit-status${saveError ? ' error' : justSaved && !dirty ? ' ok' : ''}`}>
            {saveError
              ? `保存失败：${saveError}`
              : saving
                ? '正在保存…'
                : dirty
                  ? '有未保存的修改（Ctrl+S 保存）'
                  : justSaved
                    ? '已保存到磁盘'
                    : '编辑模式（Ctrl+S 保存）'}
          </span>
          <div className="fv-edit-acts">
            {dirty && (
              <button
                type="button"
                className="fv-revert-btn"
                disabled={saving}
                onClick={() => setDraft(file?.content ?? '')}
              >
                还原
              </button>
            )}
            <button
              type="button"
              className="fv-save-btn"
              disabled={!dirty || saving}
              onClick={triggerSave}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}

      <div className="fv-main">
        {showTree && (
          <div className={`fv-tree${fullTree ? ' full' : ''}`}>
            <div className="fv-nav">
              {bookmarksOpen && (
                <div className="fv-nav-bm-menu">
                  {cwd && (
                    <button type="button" className="fv-nav-bm-item" onClick={() => navigateTo(cwd, true)}>
                      <span className="fv-nav-bm-tag">工作区</span>
                      <span className="fv-nav-bm-text" title={cwd}>{cwd}</span>
                    </button>
                  )}
                  {bookmarks.map((bm) => (
                    <button key={bm} type="button" className="fv-nav-bm-item" onClick={() => navigateTo(bm, true)}>
                      <span className="fv-nav-bm-tag">收藏</span>
                      <span className="fv-nav-bm-text" title={bm}>{bm}</span>
                    </button>
                  ))}
                  {shortcuts?.map((sc) => (
                    <button key={sc.path} type="button" className="fv-nav-bm-item" onClick={() => navigateTo(sc.path, true)}>
                      <span className="fv-nav-bm-tag">{sc.label}</span>
                      <span className="fv-nav-bm-text" title={sc.path}>{sc.path}</span>
                    </button>
                  ))}
                  {drives && drives.length > 0 && (
                    <div className="fv-nav-drives">
                      {drives.map((d) => (
                        <button key={d} type="button" className="fv-nav-drive-chip" onClick={() => navigateTo(d, true)}>
                          {d.replace(/\\$/, '')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="fv-nav-filter">
                <div className="fv-nav-search-box">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" className="fv-nav-search-ico" aria-hidden>
                    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" />
                    <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  </svg>
                  <input
                    type="text"
                    value={filter}
                    placeholder="本目录内滤..."
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </div>
                {(modifiedEntryCount > 0 || onlyModified) && (
                  <button
                    type="button"
                    className={`fv-nav-pill fv-nav-mod-btn${onlyModified ? ' active' : ''}`}
                    title={onlyModified ? '显示全部文件' : `仅看已修改文件（当前目录 ${modifiedEntryCount} 项）`}
                    onClick={() => setOnlyModified((v) => !v)}
                  >
                    <span className="fv-nav-mod-dot" />
                    <span>{modifiedEntryCount}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={`fv-nav-pill${showHidden ? ' active' : ''}`}
                  title={showHidden ? '隐藏点文件（以 . 开头）' : '显示隐藏文件（以 . 开头）'}
                  onClick={() => setShowHidden((v) => !v)}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z"
                      stroke="currentColor"
                      strokeWidth="1.3"
                    />
                    <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.3" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="fv-nav-pill fv-nav-sort"
                  title="切换排序方式（名称 / 类型）"
                  onClick={() => setSortBy((s) => (s === 'name' ? 'type' : 'name'))}
                >
                  {sortBy === 'name' ? '名称' : '类型'}
                </button>
                <button
                  type="button"
                  className="fv-nav-btn fv-nav-dir-sort"
                  title={sortAsc ? '当前升序（点击降序）' : '当前降序（点击升序）'}
                  onClick={() => setSortAsc((v) => !v)}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                    {sortAsc ? (
                      <path d="M4 7.5 8 3.5l4 4M8 3.5v9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    ) : (
                      <path d="M4 8.5 8 12.5l4-4M8 12.5v-9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    )}
                  </svg>
                </button>
              </div>
            </div>

            <div className="fv-tree-scroll">
              {!dirEntries ? (
                <div className="fv-tree-empty">加载中…</div>
              ) : dirEntries.length === 0 ? (
                <div className="fv-tree-empty">{onlyModified ? '本目录暂无修改记录' : q ? '无匹配文件' : '空目录'}</div>
              ) : (
                dirEntries.map((entry) => {
                  const active = !entry.isDir && file?.path === entry.path
                  const fBadge = entry.isDir ? null : fileBadge(entry.ext)
                  const isTaskMod = entry.changeSource === 'task'
                  const isGitMod = entry.changeSource === 'git'
                  const modCls = isTaskMod
                    ? entry.changeKind === 'A'
                      ? ' is-task-add'
                      : ' is-task-mod'
                    : isGitMod
                      ? ' is-git-mod'
                      : ''
                  const rowTitle = entry.changeNote ? `${entry.path}\n${entry.changeNote}` : entry.path
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      className={`fv-tree-row${active ? ' active' : ''}${modCls}`}
                      title={rowTitle}
                      onClick={() => {
                        if (entry.isDir) {
                          navigateTo(entry.path, true)
                        } else {
                          if (showTree) setTreeOpen(true)
                          onOpenFile(entry.path)
                        }
                      }}
                    >
                      {entry.isDir ? (
                        <span className="fv-tree-folder" aria-hidden>
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                            <path
                              d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.2 1.2h5.4A1.2 1.2 0 0 1 14 5.4v6.4A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z"
                              stroke="currentColor"
                              strokeWidth="1.25"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                      ) : fBadge ? (
                        <span className="fv-tree-ico" style={{ color: fBadge.color }}>
                          {fBadge.label}
                        </span>
                      ) : (
                        <span className="fv-tree-ico fv-generic-ico">
                          <GenericFileIcon />
                        </span>
                      )}
                      <span className="fv-tree-name">{entry.name}</span>
                      {!entry.isDir && entry.changeSource && (
                        <span
                          className={`fv-tree-badge ${entry.changeSource === 'task' ? (entry.changeKind === 'A' ? 'task-add' : 'task-mod') : 'git-mod'}`}
                          title={entry.changeNote}
                        >
                          {entry.changeKind === 'A' ? 'A' : 'M'}
                        </span>
                      )}
                      {entry.isDir && entry.changeSource && (entry.changedCount ?? 0) > 0 && (
                        <span
                          className={`fv-tree-dir-badge ${entry.changeSource === 'task' ? 'task' : 'git'}`}
                          title={entry.changeNote}
                        >
                          <span className="fv-tree-dir-dot" />
                          <span>{entry.changedCount}</span>
                        </span>
                      )}
                    </button>
                  )
                })
              )}
            </div>
          </div>
        )}

        {hasFileView && (
        <div
          className="fv-content"
          ref={codeBodyRef}
          style={{ ['--fv-font-size' as string]: `${fontSize}px` }}
          onWheel={(e) => {
            if (!e.ctrlKey) return
            e.preventDefault()
            e.stopPropagation()
            changeFontSize(fontSize + (e.deltaY < 0 ? 1 : -1))
          }}
        >
          {loading ? (
            <div className="fv-state">正在读取文件…</div>
          ) : !file ? (
            <div className="fv-state">
              <div className="fv-state-title">选择文件开始查看</div>
              <div className="fv-state-sub">可从左侧目录树挑选代码或 Markdown 文件，或直接点击对话中的文件路径链接。</div>
            </div>
          ) : file.error ? (
            <div className="fv-state error">{file.error}</div>
          ) : file.binary ? (
            <div className="fv-state">二进制文件暂不支持文本预览（{file.name}）</div>
          ) : effectiveMode === 'diff' && file.diff ? (
            <div className="fv-diff-wrap">
              <div className="fv-diff-meta">
                <span>{file.diff.label}</span>
                <span className="fv-diff-sep">·</span>
                <span className="fv-diff-add">+{file.diff.added}</span>
                <span className="fv-diff-del">-{file.diff.removed}</span>
                {file.diff.note && <span className="fv-diff-note">（{file.diff.note}）</span>}
              </div>
              {diffRows.length === 0 ? (
                <div className="fv-state">{file.diff.note || '暂无可展示的行级改动'}</div>
              ) : (
                <div className="fv-diff-code mono">
                  {diffRows.map((row, idx) =>
                    row.kind === 'hunk' ? (
                      <div className="fv-diff-row hunk" key={idx}>
                        <span className="fv-diff-ln" />
                        <span className="fv-diff-sign" />
                        <span className="fv-diff-text">{row.text}</span>
                      </div>
                    ) : row.kind === 'note' ? (
                      <div className="fv-diff-row note" key={idx}>
                        <span className="fv-diff-ln" />
                        <span className="fv-diff-sign" />
                        <span className="fv-diff-text">{row.text}</span>
                      </div>
                    ) : (
                      <div className={`fv-diff-row ${row.kind}`} key={idx}>
                        <span className="fv-diff-ln">{row.lineNo ?? ''}</span>
                        <span className="fv-diff-sign">{row.sign}</span>
                        <span className="fv-diff-text">{row.text.length > 0 ? row.text : '\u00A0'}</span>
                      </div>
                    ),
                  )}
                </div>
              )}
            </div>
          ) : effectiveMode === 'edit' ? (
            <textarea
              ref={editorRef}
              className="fv-editor mono"
              value={draft}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault()
                  triggerSave()
                  return
                }
                if (e.key === 'Tab') {
                  e.preventDefault()
                  const el = e.currentTarget
                  const start = el.selectionStart
                  const end = el.selectionEnd
                  const next = `${draft.slice(0, start)}  ${draft.slice(end)}`
                  setDraft(next)
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2
                  })
                }
              }}
            />
          ) : isMd && effectiveMode === 'preview' ? (
            <div className="fv-md-body">
              <Markdown text={displayContent} baseDir={fileBaseDir} />
            </div>
          ) : (
            <div className="fv-code mono">
              {tokenLines.map((tokens, idx) => {
                const ln = idx + 1
                const hl =
                  highlightRange && ln >= highlightRange.start && ln <= highlightRange.end
                return (
                  <div className={`fv-line${hl ? ' hl' : ''}`} key={ln} data-line={ln}>
                    <span className="fv-ln">{ln}</span>
                    <span className="fv-code-text">
                      {tokens.length === 0 ? (
                        '\u00A0'
                      ) : (
                        tokens.map((tok, ti) =>
                          tok.kind === 'plain' ? (
                            <span key={ti}>{tok.text}</span>
                          ) : (
                            <span key={ti} className={`tok-${tok.kind}`}>
                              {tok.text}
                            </span>
                          ),
                        )
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
        )}

        {hasFileView && isMd && effectiveMode === 'preview' && tocOpen && tocItems.length >= 2 && (
          <aside className="fv-toc" aria-label="章节大纲">
            <div className="fv-toc-head">章节大纲</div>
            <div className="fv-toc-list">
              {tocItems.map((h) => (
                <button
                  key={`${h.index}-${h.text}`}
                  type="button"
                  className={`fv-toc-item lv-${h.level}`}
                  title={h.text}
                  onClick={() => scrollToHeading(h.index)}
                >
                  {h.text}
                </button>
              ))}
            </div>
          </aside>
        )}
      </div>
    </aside>
  )
}
