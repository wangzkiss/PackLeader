import { useEffect, useMemo, useRef, useState } from 'react'
import { highlightLines } from '../highlight'
import { Markdown } from './Markdown'

export interface FsTreeEntry {
  name: string
  path: string
  isDir: boolean
  ext: string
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
}

function fileBadge(ext: string): { label: string; color: string } {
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
  return { label: '📄', color: '#94a3b8' }
}

function isMarkdownExt(ext: string): boolean {
  const e = ext.toLowerCase()
  return e === '.md' || e === '.markdown'
}

const FV_FONT_KEY = 'pl.fv.fontSize'
const FV_FONT_DEFAULT = 13
const FV_FONT_MIN = 11
const FV_FONT_MAX = 24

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
  onRequestDir,
  onOpenFile,
  onSaveFile,
  onPickFolder,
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
  onRequestDir: (dir: string) => void
  onOpenFile: (path: string) => void
  onSaveFile?: (path: string, content: string) => void
  onPickFolder?: () => void
  onRefresh: () => void
  onClose: () => void
}) {
  const [treeOpen, setTreeOpen] = useState(!file)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [filter, setFilter] = useState('')
  const [viewMode, setViewMode] = useState<'preview' | 'source' | 'edit'>('preview')
  const [draft, setDraft] = useState('')
  const [fontSize, setFontSize] = useState<number>(loadFvFontSize)
  const [copied, setCopied] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const codeBodyRef = useRef<HTMLDivElement>(null)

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
  const effectiveMode: 'preview' | 'source' | 'edit' =
    viewMode === 'edit' && canEdit
      ? 'edit'
      : isMd && viewMode === 'preview'
        ? 'preview'
        : 'source'
  const dirty = Boolean(canEdit && file && draft !== file.content)

  // 切换文件或文件内容更新后同步草稿；换新文件时退出编辑态
  useEffect(() => {
    setDraft(file?.content ?? '')
    setViewMode((prev) => (prev === 'edit' ? (file && isMarkdownExt(file.ext) ? 'preview' : 'source') : prev))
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

  // 切换到新目录时自动拉根目录文件树
  useEffect(() => {
    if (cwd && treeOpen && !treeCache[cwd]) {
      onRequestDir(cwd)
    }
  }, [cwd, treeOpen, treeCache, onRequestDir])

  // 滚动到高亮行
  useEffect(() => {
    if (!highlightRange?.start || !codeBodyRef.current) return
    if (effectiveMode !== 'source') return
    const row = codeBodyRef.current.querySelector(`[data-line="${highlightRange.start}"]`) as HTMLElement | null
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [file?.path, highlightRange?.start, highlightRange?.end, effectiveMode])

  const displayContent = dirty ? draft : (file?.content ?? '')

  const tokenLines = useMemo(() => {
    if (!file || file.binary || file.error) return []
    if (effectiveMode !== 'source') return []
    return highlightLines(displayContent, file.ext)
  }, [file, effectiveMode, displayContent])

  const breadcrumbs = useMemo(() => {
    if (!file) return []
    const rootName = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
    const parts = file.relPath.split('/').filter(Boolean)
    if (rootName && !file.relPath.includes(':') && !file.relPath.startsWith('/')) {
      return [rootName, ...parts]
    }
    return parts
  }, [file, cwd])

  const toggleDir = (dirPath: string) => {
    setExpanded((prev) => {
      const next = !prev[dirPath]
      if (next && !treeCache[dirPath]) onRequestDir(dirPath)
      return { ...prev, [dirPath]: next }
    })
  }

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

  const renderTree = (dirPath: string, depth: number) => {
    const list = treeCache[dirPath]
    if (!list) {
      return (
        <div className="fv-tree-empty" style={{ paddingLeft: 12 + depth * 14 }}>
          加载中…
        </div>
      )
    }
    const visible = q
      ? list.filter((e) => e.isDir || e.name.toLowerCase().includes(q))
      : list
    if (visible.length === 0) {
      return (
        <div className="fv-tree-empty" style={{ paddingLeft: 12 + depth * 14 }}>
          {q ? '无匹配文件' : '空目录'}
        </div>
      )
    }
    return visible.map((entry) => {
      const isExp = Boolean(expanded[entry.path])
      const active = !entry.isDir && file?.path === entry.path
      const badge = entry.isDir ? null : fileBadge(entry.ext)
      return (
        <div key={entry.path}>
          <button
            type="button"
            className={`fv-tree-row${active ? ' active' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            title={entry.path}
            onClick={() => {
              if (entry.isDir) toggleDir(entry.path)
              else onOpenFile(entry.path)
            }}
          >
            {entry.isDir ? (
              <span className="fv-tree-chev">{isExp ? '▾' : '▸'}</span>
            ) : (
              <span className="fv-tree-ico" style={{ color: badge?.color }}>
                {badge?.label}
              </span>
            )}
            <span className="fv-tree-name">{entry.name}</span>
          </button>
          {entry.isDir && isExp && renderTree(entry.path, depth + 1)}
        </div>
      )
    })
  }

  const badge = file ? fileBadge(file.ext) : null

  return (
    <aside className="fv-pane" aria-label="代码与文档查看器">
      <div className="fv-head">
        {onPickFolder && (
          <button
            type="button"
            className="fv-dir-btn"
            title={cwd ? `切换工作目录（当前：${cwd}）` : '切换工作目录'}
            aria-label="切换工作目录"
            onClick={onPickFolder}
          >
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none" aria-hidden>
              <path
                d="M2.5 5.4A1.7 1.7 0 0 1 4.2 3.7h3.4c.44 0 .86.17 1.18.48l1.14 1.12h5.88A1.7 1.7 0 0 1 17.5 7v7.3A1.7 1.7 0 0 1 15.8 16H4.2a1.7 1.7 0 0 1-1.7-1.7V5.4Z"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        <div className="fv-crumbs" title={file?.path || cwd}>
          {file ? (
            breadcrumbs.map((seg, i) => {
              const isLast = i === breadcrumbs.length - 1
              return (
                <span className="fv-crumb-seg" key={`${seg}-${i}`}>
                  {i > 0 && <span className="fv-crumb-sep">›</span>}
                  {isLast && badge && (
                    <span className="fv-crumb-ico" style={{ color: badge.color }}>
                      {badge.label}
                    </span>
                  )}
                  <span className={isLast ? 'fv-crumb-file' : 'fv-crumb-dir'}>{seg}</span>
                  {isLast && dirty && <span className="fv-dirty-dot" title="有未保存的修改" />}
                </span>
              )
            })
          ) : (
            <span className="fv-crumb-dir">{cwd || '工作区文件查看器'}</span>
          )}
        </div>

        <div className="fv-acts">
          {(isMd || canEdit) && (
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
            title="刷新文件与目录"
            onClick={() => {
              if (cwd) onRequestDir(cwd)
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
              if (next && cwd && !treeCache[cwd]) onRequestDir(cwd)
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M2.5 4h11M2.5 8h7.5M2.5 12h9.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            </svg>
          </button>
          <button type="button" className="fv-icon-btn" title="关闭右侧查看器" onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>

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
        {treeOpen && (
          <div className="fv-tree">
            <div className="fv-tree-search">
              <input
                type="text"
                value={filter}
                placeholder="筛选当前层文件…"
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <div className="fv-tree-scroll">{cwd ? renderTree(cwd, 0) : <div className="fv-tree-empty">未选择工作目录</div>}</div>
          </div>
        )}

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
          ) : effectiveMode === 'edit' ? (
            <textarea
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
              <Markdown text={displayContent} />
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
      </div>
    </aside>
  )
}
