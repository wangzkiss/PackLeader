import { useCallback, useEffect, useRef, useState } from 'react'
import { onHostLine, onShellMessage, postViewerShellMsg, sendCmd } from '../bridge'
import { FileViewerPane, type FsTreeEntry, type ViewedFile } from './FileViewerPane'

const sameFilePath = (a?: string, b?: string): boolean => {
  if (!a || !b) return false
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
}

export function DetachedViewerApp() {
  const [cwd, setCwd] = useState('')
  const [tabs, setTabs] = useState<ViewedFile[]>([])
  const [activePath, setActivePath] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [savedAt, setSavedAt] = useState(0)
  const [highlight, setHighlight] = useState<{ start: number; end: number } | null>(null)
  const [treeCache, setTreeCache] = useState<Record<string, FsTreeEntry[]>>({})
  const [drives, setDrives] = useState<string[]>([])
  const [shortcuts, setShortcuts] = useState<Array<{ label: string; path: string }>>([])
  const [pinned, setPinned] = useState(false)
  const reqRef = useRef(0)
  const activePathRef = useRef('')
  activePathRef.current = activePath

  const file = tabs.find((t) => sameFilePath(t.path, activePath)) ?? tabs[tabs.length - 1] ?? null

  const upsertTab = useCallback((next: ViewedFile) => {
    if (!next.path) return
    setTabs((prev) => {
      const idx = prev.findIndex((t) => sameFilePath(t.path, next.path))
      if (idx >= 0) {
        const copy = [...prev]
        copy[idx] = next
        return copy
      }
      return [...prev, next].slice(-12)
    })
    setActivePath(next.path)
  }, [])

  useEffect(() => {
    const offShell = onShellMessage((m) => {
      if (m.t === 'detached-viewer') {
        if (typeof m.cwd === 'string') setCwd(m.cwd)
        if (m.file && typeof m.file === 'object') {
          const next = m.file as ViewedFile
          upsertTab(next)
          setLoading(false)
          setSaving(false)
          setSaveError('')
        }
        if (m.highlight && typeof m.highlight === 'object') {
          setHighlight(m.highlight as { start: number; end: number })
        } else if (m.highlight === null) {
          setHighlight(null)
        }
      }
    })
    const offHost = onHostLine((line) => {
      let e: Record<string, unknown>
      try {
        e = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (e.type === 'cwd' && typeof e.cwd === 'string') {
        setCwd(e.cwd)
        setTreeCache({})
        return
      }
      if (e.type === 'file-changed' && typeof e.path === 'string') {
        if (sameFilePath(e.path, activePathRef.current)) {
          void sendCmd({ cmd: 'fs-read', path: e.path, requestId: ++reqRef.current })
        }
        return
      }
      if (e.type === 'fs-tree') {
        const dir = String(e.dir ?? '')
        if (Array.isArray(e.drives)) setDrives(e.drives as string[])
        if (Array.isArray(e.shortcuts)) setShortcuts(e.shortcuts as Array<{ label: string; path: string }>)
        if (dir && Array.isArray(e.entries)) {
          setTreeCache((prev) => ({ ...prev, [dir]: e.entries as FsTreeEntry[] }))
        }
        return
      }
      if (e.type === 'fs-read') {
        setLoading(false)
        setSaving(false)
        setSaveError('')
        const rawDiff = e.diff as Record<string, unknown> | undefined
        const diff =
          rawDiff && typeof rawDiff === 'object' && typeof rawDiff.text === 'string'
            ? {
                label: typeof rawDiff.label === 'string' ? rawDiff.label : '本轮改动',
                text: rawDiff.text,
                added: typeof rawDiff.added === 'number' ? rawDiff.added : 0,
                removed: typeof rawDiff.removed === 'number' ? rawDiff.removed : 0,
                truncated: Boolean(rawDiff.truncated),
                note: typeof rawDiff.note === 'string' ? rawDiff.note : undefined,
              }
            : undefined
        upsertTab({
          path: String(e.path ?? ''),
          relPath: String(e.relPath ?? e.path ?? ''),
          name: String(e.name ?? ''),
          ext: String(e.ext ?? ''),
          size: typeof e.size === 'number' ? e.size : undefined,
          mtimeMs: typeof e.mtimeMs === 'number' ? e.mtimeMs : undefined,
          content: typeof e.content === 'string' ? e.content : '',
          binary: Boolean(e.binary),
          error: typeof e.error === 'string' && e.error ? e.error : undefined,
          diff,
        })
        return
      }
      if (e.type === 'fs-write') {
        setSaving(false)
        if (e.ok === true) {
          const savedPath = String(e.path ?? '')
          const savedContent = typeof e.content === 'string' ? e.content : undefined
          setSaveError('')
          setSavedAt(Date.now())
          setTabs((prev) =>
            prev.map((t) =>
              sameFilePath(t.path, savedPath)
                ? {
                    ...t,
                    content: savedContent ?? t.content,
                    size: typeof e.size === 'number' ? e.size : t.size,
                    mtimeMs: typeof e.mtimeMs === 'number' ? e.mtimeMs : t.mtimeMs,
                  }
                : t,
            ),
          )
        } else {
          setSaveError(String(e.error ?? '保存失败'))
        }
      }
    })
    postViewerShellMsg({ t: 'viewer-ready' })
    return () => {
      offShell()
      offHost()
    }
  }, [upsertTab])

  useEffect(() => {
    const title = file?.name || '文件查看器'
    document.title = `${title} - PackLeader`
    postViewerShellMsg({ t: 'viewer-title', title })
  }, [file?.name])

  const openFile = useCallback((path: string, line?: number, endLine?: number) => {
    setLoading(true)
    setSaving(false)
    setSaveError('')
    setHighlight(line && line > 0 ? { start: line, end: Math.max(line, endLine ?? line) } : null)
    void sendCmd({ cmd: 'fs-read', path, requestId: ++reqRef.current })
  }, [])

  const saveFile = useCallback((path: string, content: string) => {
    setSaving(true)
    setSaveError('')
    void sendCmd({ cmd: 'fs-write', path, content, requestId: ++reqRef.current })
  }, [])

  const requestDir = useCallback((dir: string) => {
    void sendCmd({ cmd: 'fs-tree', dir, requestId: ++reqRef.current })
  }, [])

  const togglePin = () => {
    const next = !pinned
    setPinned(next)
    postViewerShellMsg({ t: 'viewer-pin', pinned: next })
  }

  const closeTab = (path: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => !sameFilePath(t.path, path))
      if (sameFilePath(activePath, path)) {
        setActivePath(next[next.length - 1]?.path ?? '')
      }
      return next
    })
  }

  return (
    <div className="fv-detached-root">
      {tabs.length > 1 && (
        <div className="fv-tabs-bar" role="tablist" aria-label="已打开的文件标签">
          {tabs.map((t) => {
            const active = sameFilePath(t.path, file?.path)
            return (
              <div
                key={t.path}
                role="tab"
                aria-selected={active}
                className={`fv-tab-item${active ? ' active' : ''}`}
                title={t.path}
                onClick={() => setActivePath(t.path)}
              >
                <span className="fv-tab-name">{t.name}</span>
                <button
                  type="button"
                  className="fv-tab-close"
                  aria-label={`关闭 ${t.name}`}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    closeTab(t.path)
                  }}
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>
      )}
      <FileViewerPane
        cwd={cwd}
        file={file}
        loading={loading}
        saving={saving}
        saveError={saveError}
        savedAt={savedAt}
        highlightRange={highlight}
        treeCache={treeCache}
        drives={drives}
        shortcuts={shortcuts}
        detached
        pinned={pinned}
        onTogglePin={togglePin}
        onDock={() => postViewerShellMsg({ t: 'viewer-dock', path: file?.path ?? '' })}
        onRequestDir={requestDir}
        onOpenFile={(p) => openFile(p)}
        onSaveFile={saveFile}
        onSetCwd={(dir) => void sendCmd({ cmd: 'cwd', dir })}
        onRefresh={() => {
          if (file?.path) openFile(file.path, highlight?.start, highlight?.end)
        }}
        onClose={() => postViewerShellMsg({ t: 'viewer-close' })}
      />
    </div>
  )
}
