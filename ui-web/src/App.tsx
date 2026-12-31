import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { createStickController, type StickController } from './stick'
import { extractFollowUpSuggestion } from './suggestion'
import {
  closeWebPlugin,
  hasBridge,
  hasWebView,
  notifyWebReady,
  onHostLine,
  onShellMessage,
  openDetachedDataRepair,
  openDetachedProxyWindow,
  openDetachedViewer,
  openWebPlugin,
  pasteImage,
  type LastPlaybackRecord,
  pickFiles,
  pickKnowledge,
  queryWebPluginState,
  reportPerf,
  requestFile,
  sendCmd,
  sendFiles,
  windowResize,
  type ResizeEdge,
} from './bridge'
import { applyAppearance, loadAppearance, stepAppearanceFontSize } from './theme'
import { loadShortcuts, matchesShortcut, SHORTCUTS_CHANGE_EVENT, type ShortcutMap } from './shortcuts'
import { loadWebPlugins, saveWebPlugins, type WebPluginItem } from './webPlugins'
import { initialState, reducer, type QueuedMessage } from './store'
import { getAgyModelFamily } from '../../src/shared/protocol.ts'
import type { HostEvent, Mode, NovelProjectSummary, NovelStatusReport, ReasoningEffort, SessionItem, UsageRange, UsageReport } from './types'
import { TitleBar } from './components/TitleBar'
import { GeneralSettingsPanel } from './components/GeneralSettingsPanel'
import { UpdatePanel } from './components/UpdatePanel'
import { Sidebar } from './components/Sidebar'
import { ScheduledTasksView, type ScheduledTaskItem } from './components/ScheduledTasksView'
import { ProxyModal, type ProxyStatusView } from './components/ProxyModal'
import { DailyReportModal } from './components/DailyReportModal'
import { DataRepairModal } from './components/DataRepairModal'
import { IndexRail } from './components/IndexRail'
import { TurnCard } from './components/TurnCard'
import { LiveTurnCard } from './components/LiveTurnCard'
import { Composer } from './components/Composer'
import { ApprovalCard, PlanCard, QuestionCard } from './components/Cards'
import { SettingsPanel } from './components/SettingsPanel'
import { SkillsPanel } from './components/SkillsPanel'
import { UsagePanel } from './components/UsagePanel'
import { NovelPanel } from './components/NovelPanel'
import { MemoryPanel } from './components/MemoryPanel'
import type { SettingsSave } from './components/SettingsPanel'
import { SessionDialog } from './components/SessionDialog'
import { FolderPickerDialog, type DirListing } from './components/FolderPickerDialog'
import { FileViewerPane, type FsTreeEntry, type ViewedFile } from './components/FileViewerPane'
import { ContextCard, ModeMenu, ModelMenu, ReasoningMenu } from './components/Menus'
import { isImageAttachment } from './components/UserMessageAttachments'
import { isContinueUserText, mergeContinuedTurns, mergeDetailEvents } from './turnMerge'

interface MenuState {
  kind: 'model' | 'reasoning' | 'mode' | 'context'
  rect: DOMRect
}

const fmt = (n: number): string => {
  if (!n) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function ToastStack({ toasts, drop }: { toasts: { id: number; kind: 'info' | 'error'; text: string }[]; drop: (id: number) => void }) {
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <ToastItem key={t.id} t={t} drop={drop} />
      ))}
    </div>
  )
}

function ToastItem({ t, drop }: { t: { id: number; kind: string; text: string }; drop: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => drop(t.id), t.kind === 'error' ? 6000 : 3000)
    return () => window.clearTimeout(timer)
  }, [t.id, t.kind, drop])
  return (
    <div className={`toast ${t.kind}`} onClick={() => drop(t.id)}>
      {t.text}
    </div>
  )
}

/** 底部运行状态条：把 1 秒读秒定时器隔离到叶子组件，避免每秒触发整个 App 根组件与所有卡片重渲染 */
const ThinkStrip = memo(function ThinkStripView({
  verb,
  startedAt,
  fallbackMs,
}: {
  verb: string
  startedAt?: number
  fallbackMs: number
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = Math.max(0, Math.floor((startedAt ? now - startedAt : fallbackMs) / 1000))
  return (
    <div className="think-strip">
      <span className="think-strip-icon">✦</span>
      <span className="think-strip-text">
        {verb} · 用时 {elapsed} 秒
      </span>
    </div>
  )
})

export default function App() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState)
  const readySent = useRef(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [usageOpen, setUsageOpen] = useState(false)
  const [novelOpen, setNovelOpen] = useState(false)
  const [novelMinimized, setNovelMinimized] = useState(false)
  const [immersiveLaunch, setImmersiveLaunch] = useState<{ record: LastPlaybackRecord | null; seq: number } | null>(null)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [novelEnabled, setNovelEnabled] = useState(false)
  const [novelReport, setNovelReport] = useState<NovelStatusReport | null>(null)
  const [novelProjects, setNovelProjects] = useState<NovelProjectSummary[]>([])
  const [novelLoading, setNovelLoading] = useState(false)
  const [novelPreview, setNovelPreview] = useState<{ chapter: number; content: string; loading: boolean } | null>(null)
  const [novelFeedback, setNovelFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null)
  const [novelBusy, setNovelBusy] = useState(false)
  const [usageReport, setUsageReport] = useState<UsageReport | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageRange, setUsageRange] = useState<UsageRange>('today')
  const [usageMonth, setUsageMonth] = useState('')
  const [folderOpen, setFolderOpen] = useState(false)
  const [dirListing, setDirListing] = useState<DirListing | null>(null)
  const [dirLoading, setDirLoading] = useState(false)
  const [generalOpen, setGeneralOpen] = useState(false)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const [schedules, setSchedules] = useState<ScheduledTaskItem[]>([])
  const [proxyOpen, setProxyOpen] = useState(false)
  const [dailyReportOpen, setDailyReportOpen] = useState(false)
  const [dataRepairOpen, setDataRepairOpen] = useState(false)
  const [proxyStatus, setProxyStatus] = useState<ProxyStatusView | null>(null)
  const [webPlugins, setWebPlugins] = useState<WebPluginItem[]>(() => loadWebPlugins())
  const [webPluginOpenIds, setWebPluginOpenIds] = useState<string[]>([])
  const [shortcutsMap, setShortcutsMap] = useState<ShortcutMap>(() => loadShortcuts())
  const shortcutsMapRef = useRef(shortcutsMap)
  shortcutsMapRef.current = shortcutsMap
  const [viewerOpen, setViewerOpen] = useState(false)
  const viewerOpenRef = useRef(false)
  viewerOpenRef.current = viewerOpen
  const [viewerLayout, setViewerLayout] = useState<'split' | 'viewer-full' | 'chat-full'>('split')
  const [viewerFile, setViewerFile] = useState<ViewedFile | null>(null)
  const viewerFileRef = useRef<ViewedFile | null>(null)
  viewerFileRef.current = viewerFile
  const [viewerLoading, setViewerLoading] = useState(false)
  const [viewerSaving, setViewerSaving] = useState(false)
  const [viewerSaveError, setViewerSaveError] = useState('')
  const [viewerSavedAt, setViewerSavedAt] = useState(0)
  const [viewerHighlight, setViewerHighlight] = useState<{ start: number; end: number } | null>(null)
  const viewerHighlightRef = useRef(viewerHighlight)
  viewerHighlightRef.current = viewerHighlight
  const [detachedViewerOpen, setDetachedViewerOpen] = useState(false)
  const detachedViewerOpenRef = useRef(false)
  detachedViewerOpenRef.current = detachedViewerOpen
  const cwdRef = useRef(state.cwd)
  cwdRef.current = state.cwd
  const [treeCache, setTreeCache] = useState<Record<string, FsTreeEntry[]>>({})
  const [treeRefreshNonce, setTreeRefreshNonce] = useState(0)
  const [fsDrives, setFsDrives] = useState<string[]>([])
  const [fsShortcuts, setFsShortcuts] = useState<Array<{ label: string; path: string }>>([])
  const [viewerW, setViewerW] = useState(() => {
    const v = Number(localStorage.getItem('pl.viewer.w'))
    return Number.isFinite(v) && v >= 320 ? v : 500
  })
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [fileUrls, setFileUrls] = useState<Record<string, string>>({})
  const [preview, setPreview] = useState<string | null>(null)
  const [sideW, setSideW] = useState(() => {
    const v = Number(localStorage.getItem('pl.side.w'))
    return Number.isFinite(v) && v >= 180 ? v : 252
  })
  const reqRef = useRef(0)
  const requestedTurns = useRef(new Set<string>())
  const requestedFiles = useRef(new Set<string>())
  const lastSessionRef = useRef('')
  const wasRunning = useRef(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [loadingTurns, setLoadingTurns] = useState<number[]>([])
  const [composerDraft, setComposerDraft] = useState<{ id: number; text: string } | null>(null)
  const [dismissedInterruptKey, setDismissedInterruptKey] = useState('')
  const queuedBySessionRef = useRef(state.queuedBySession)
  queuedBySessionRef.current = state.queuedBySession
  const sessionIdRef = useRef(state.sessionId)
  sessionIdRef.current = state.sessionId

  useEffect(() => {
    const off = onHostLine((line) => {
      let e: HostEvent
      try {
        e = JSON.parse(line) as HostEvent
      } catch {
        return
      }
      if (e.type === 'file-changed' && typeof e.path === 'string') {
        if (viewerOpenRef.current) {
          setTreeCache({})
          setTreeRefreshNonce((n) => n + 1)
        }
        const cur = viewerFileRef.current?.path
        if (
          viewerOpenRef.current &&
          cur &&
          cur.replace(/\\/g, '/').toLowerCase() === e.path.replace(/\\/g, '/').toLowerCase()
        ) {
          void sendCmd({ cmd: 'fs-read', path: e.path, requestId: ++reqRef.current })
        }
        return
      }
      if (e.type === 'fs-tree') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        const dir = String(e.dir ?? '')
        if (Array.isArray(e.drives)) setFsDrives(e.drives as string[])
        if (Array.isArray(e.shortcuts)) setFsShortcuts(e.shortcuts as Array<{ label: string; path: string }>)
        if (dir && Array.isArray(e.entries)) {
          setTreeCache((prev) => ({ ...prev, [dir]: e.entries as FsTreeEntry[] }))
        }
        return
      }
      if (e.type === 'fs-read') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setViewerLoading(false)
        setViewerSaving(false)
        setViewerSaveError('')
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
        const nextFile: ViewedFile = {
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
        }
        setViewerFile(nextFile)
        // 独立窗口冷启动时可能晚于 fs-read 到达，这里把完整文件对象再推一次给壳（壳会缓存到 viewer-ready 后下发）
        if (detachedViewerOpenRef.current && hasWebView()) {
          openDetachedViewer({
            cwd: cwdRef.current,
            file: nextFile,
            highlight: viewerHighlightRef.current,
          })
        }
        return
      }
      if (e.type === 'fs-write') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setViewerSaving(false)
        if (e.ok === true) {
          const savedPath = String(e.path ?? '')
          const savedContent = typeof e.content === 'string' ? e.content : undefined
          setViewerSaveError('')
          setViewerSavedAt(Date.now())
          setViewerFile((prev) =>
            prev && prev.path === savedPath
              ? {
                  ...prev,
                  content: savedContent ?? prev.content,
                  size: typeof e.size === 'number' ? e.size : prev.size,
                  mtimeMs: typeof e.mtimeMs === 'number' ? e.mtimeMs : prev.mtimeMs,
                }
              : prev,
          )
        } else {
          setViewerSaveError(String(e.error ?? '保存失败'))
        }
        return
      }
      if (e.type === 'dirs-listed') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setDirLoading(false)
        setDirListing({
          path: String(e.path ?? ''),
          parent: typeof e.parent === 'string' ? e.parent : null,
          drives: Array.isArray(e.drives) ? (e.drives as string[]) : [],
          shortcuts: Array.isArray(e.shortcuts) ? (e.shortcuts as Array<{ label: string; path: string }>) : [],
          dirs: Array.isArray(e.dirs) ? (e.dirs as Array<{ name: string; path: string }>) : [],
          ...(typeof e.error === 'string' && e.error ? { error: e.error } : {}),
        })
        return
      }
      if (e.type === 'usage-report') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setUsageLoading(false)
        if (e.report && typeof e.report === 'object') {
          const rep = e.report as UsageReport
          setUsageReport(rep)
          setUsageRange(rep.range)
          setUsageMonth(rep.month)
        }
        return
      }
      if (e.type === 'git-branches') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        return
      }
      if (e.type === 'schedules') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        if (Array.isArray(e.items)) setSchedules(e.items as ScheduledTaskItem[])
        return
      }
      if (e.type === 'proxy-status') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        if (e.status && typeof e.status === 'object') setProxyStatus(e.status as ProxyStatusView)
        return
      }
      if (e.type === 'novel-status') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setNovelLoading(false)
        setNovelEnabled(e.enabled === true)
        if (e.report && typeof e.report === 'object') {
          setNovelReport(e.report as NovelStatusReport)
        }
        if (Array.isArray(e.projects)) {
          setNovelProjects(e.projects as NovelProjectSummary[])
        }
        return
      }
      if (e.type === 'novel-chapter') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setNovelPreview({
          chapter: Number(e.chapter ?? 0),
          content: String(e.content ?? e.error ?? ''),
          loading: false,
        })
        return
      }
      if (e.type === 'novel-check') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setNovelBusy(false)
        if (typeof e.error === 'string' && e.error) {
          setNovelFeedback({ kind: 'err', text: `全书检查失败：${e.error}` })
        } else {
          const issues = Array.isArray(e.issues)
            ? (e.issues as Array<{ level: string; rule: string; chapter?: string; message: string }>)
            : []
          const checked = Number(e.checked ?? 0)
          if (!issues.length) {
            setNovelFeedback({ kind: 'ok', text: `全书检查完成（共扫描 ${checked} 章）：0 问题。` })
          } else {
            const hasErr = issues.some((i) => i.level === 'error')
            const text =
              `全书检查完成（共扫描 ${checked} 章，发现 ${issues.length} 条）：\n` +
              issues
                .slice(0, 30)
                .map((i) => `[${i.level.toUpperCase()}][${i.rule}]${i.chapter ? ` ${i.chapter}` : ''} ${i.message}`)
                .join('\n')
            setNovelFeedback({ kind: hasErr ? 'err' : 'warn', text })
          }
        }
        return
      }
      if (e.type === 'novel-export') {
        if (typeof e.seq === 'number' && e.seq > 0) dispatch({ type: 'sync-seq', seq: e.seq })
        setNovelBusy(false)
        if (typeof e.error === 'string' && e.error) {
          setNovelFeedback({ kind: 'err', text: `导出失败：${e.error}` })
        } else {
          setNovelFeedback({
            kind: 'ok',
            text: `已导出全书（${Number(e.chapters ?? 0)} 章 / ${Number(e.words ?? 0).toLocaleString()} 字）→ ${String(e.path ?? '')}`,
          })
        }
        return
      }
      dispatch({ type: 'event', e })
      if (e.type === 'turn-end') {
        if (viewerOpenRef.current) {
          setTreeCache({})
          setTreeRefreshNonce((n) => n + 1)
        }
        const sid = String(e.session ?? sessionIdRef.current)
        const reason = String(e.reason ?? 'done')
        if (sid && reason !== 'cancelled' && reason !== 'error') {
          const list = queuedBySessionRef.current[sid] ?? []
          const head = list[0]
          if (head) {
            queuedBySessionRef.current = { ...queuedBySessionRef.current, [sid]: list.slice(1) }
            dispatch({ type: 'dequeue-message', sessionId: sid, id: head.id })
            const files = head.files.map((f) => f.path)
            window.setTimeout(() => {
              void sendCmd({ cmd: 'task', session: sid, text: head.text, ...(files.length ? { files } : {}) })
            }, 0)
          }
        }
      }
    })
    const offShell = onShellMessage((m) => {
      if (m.t === 'web-plugin-state' && Array.isArray(m.openIds)) {
        setWebPluginOpenIds((m.openIds as unknown[]).map(String))
        return
      }
      if (m.t === 'files' && Array.isArray(m.paths)) {
        const paths = (m.paths as unknown[]).map(String).filter(Boolean)
        if (paths.length) {
          dispatch({ type: 'add-files', paths })
          dispatch({ type: 'event', e: { type: 'notice', text: `已添加 ${paths.length} 个附件` } })
        }
      } else if (m.t === 'kb-files' && Array.isArray(m.paths)) {
        const paths = (m.paths as unknown[]).map(String).filter(Boolean)
        if (paths.length) void sendCmd({ cmd: 'kb-import', paths })
      } else if (m.t === 'toast' && typeof m.text === 'string') {
        dispatch({ type: 'event', e: { type: 'notice', text: m.text } })
      } else if (m.t === 'folder' && typeof m.path === 'string') {
        void sendCmd({ cmd: 'cwd', dir: m.path })
      } else if (m.t === 'open-settings') {
        void sendCmd({ cmd: 'load-config' })
        setSkillsOpen(false)
        setFolderOpen(false)
        setSettingsOpen(true)
      } else if (m.t === 'file-data' && typeof m.path === 'string' && typeof m.data === 'string') {
        setFileUrls((prev) => ({ ...prev, [m.path as string]: `data:${String(m.mime)};base64,${String(m.data)}` }))
      } else if (m.t === 'open-file' && typeof m.path === 'string' && m.path.trim()) {
        openViewerFile(m.path.trim())
      } else if (m.t === 'detached-viewer-state') {
        setDetachedViewerOpen(Boolean(m.open))
      } else if (m.t === 'player-open-immersive') {
        const rec = (m.record as LastPlaybackRecord | null) ?? null
        setNovelMinimized(false)
        setNovelOpen(true)
        setNovelLoading(true)
        void sendCmd({
          cmd: 'novel-status',
          ...(rec?.kind === 'novel' && rec.novelDir ? { novelDir: rec.novelDir } : {}),
          requestId: ++reqRef.current,
        })
        setImmersiveLaunch((prev) => ({ record: rec, seq: (prev?.seq ?? 0) + 1 }))
      } else if (m.t === 'detached-viewer-dock') {
        setDetachedViewerOpen(false)
        const dockPath = typeof m.path === 'string' ? m.path.trim() : ''
        if (dockPath) {
          setViewerOpen(true)
          setViewerLayout(/\.(?:md|markdown)$/i.test(dockPath) ? 'viewer-full' : 'split')
          setViewerLoading(true)
          void sendCmd({ cmd: 'fs-read', path: dockPath, requestId: ++reqRef.current })
        } else {
          setViewerOpen(true)
          setViewerLayout('split')
        }
      }
    })
    void sendCmd({ cmd: 'list-sessions' })
    void sendCmd({ cmd: 'skills-list' })
    void sendCmd({ cmd: 'schedule-list' })
    void sendCmd({ cmd: 'resync' })
    applyAppearance(loadAppearance())
    return () => {
      off()
      offShell()
    }
  }, [])

  // 告诉壳「可以显形了」的时机：等会话列表真的渲染出来，而不是 React 首帧就喊。
  // 壳收到之前窗口一直全透明（只由 splash 遮着），所以用户看到的第一眼就是完整界面，
  // 不会出现「侧栏是空的、中间是空的」那种空壳闪一下。
  useEffect(() => {
    if (!state.sessionsLoaded || readySent.current) return
    readySent.current = true
    // 两帧：第一帧 React 提交 DOM，第二帧浏览器完成绘制，此时切过去才不会再变一次
    requestAnimationFrame(() => requestAnimationFrame(() => notifyWebReady()))
  }, [state.sessionsLoaded])

  // 兜底：host 异常/列表读不出来时别把窗口永远藏住，1.5s 后照常显形
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (readySent.current) return
      readySent.current = true
      notifyWebReady()
    }, 1500)
    return () => window.clearTimeout(t)
  }, [])

  // 运行采样：仅在运行中且窗口可见时统计帧率与长帧，隐藏/空闲时停掉 rAF（避免后台空转及切回时的假 jank）
  useEffect(() => {
    if (!state.running) {
      reportPerf(0, 0)
      return
    }
    let raf = 0
    let frames = 0
    let jank = 0
    let last = performance.now()
    const tick = (t: number) => {
      frames++
      if (t - last > 50) jank++
      last = t
      raf = requestAnimationFrame(tick)
    }
    const startRaf = () => {
      if (raf || document.hidden) return
      last = performance.now()
      raf = requestAnimationFrame(tick)
    }
    const stopRaf = () => {
      if (!raf) return
      cancelAnimationFrame(raf)
      raf = 0
      frames = 0
      jank = 0
    }
    const onVis = () => {
      if (document.hidden) {
        stopRaf()
        reportPerf(0, 0)
      } else {
        startRaf()
      }
    }
    startRaf()
    document.addEventListener('visibilitychange', onVis)
    const timer = window.setInterval(() => {
      if (!document.hidden && raf) reportPerf(Math.round(frames / 5), jank)
      frames = 0
      jank = 0
    }, 5000)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      stopRaf()
      window.clearInterval(timer)
      reportPerf(0, 0)
    }
  }, [state.running])

  // 同步用户自定义快捷键映射
  useEffect(() => {
    const onScChanged = () => setShortcutsMap(loadShortcuts())
    window.addEventListener(SHORTCUTS_CHANGE_EVENT, onScChanged)
    return () => window.removeEventListener(SHORTCUTS_CHANGE_EVENT, onScChanged)
  }, [])

  // Ctrl + 滚轮与通用设置「字号」双向同步（11px ~ 18px 对应 85% ~ 130%）
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.deltaY === 0) return
      e.preventDefault()
      stepAppearanceFontSize(e.deltaY < 0 ? 1 : -1)
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

  // 会话变化 / 一轮结束：拉轮索引（读模型）
  useEffect(() => {
    if (!state.sessionId) return
    if (lastSessionRef.current !== state.sessionId) {
      lastSessionRef.current = state.sessionId
      requestedTurns.current.clear()
      setLoadingTurns([])
      setActiveIdx(0)
    }
    void sendCmd({ cmd: 'history-index', session: state.sessionId, requestId: ++reqRef.current })
  }, [state.sessionId, state.historyNonce])

  useEffect(() => {
    if (!state.resyncAt) return
    void sendCmd({ cmd: 'resync' })
    dispatch({ type: 'resync-sent' })
  }, [state.resyncAt])

  useEffect(() => {
    if (wasRunning.current && !state.running) void sendCmd({ cmd: 'list-sessions' })
    wasRunning.current = state.running
  }, [state.running])

  useEffect(() => {
    if (state.bgEndedNonce > 0) void sendCmd({ cmd: 'list-sessions' })
  }, [state.bgEndedNonce])

  // 侧边栏全文搜索（防抖 150ms）
  useEffect(() => {
    const q = state.searchQuery.trim()
    if (!q) return
    const timer = window.setTimeout(() => {
      void sendCmd({ cmd: 'search-sessions', query: q, requestId: ++reqRef.current })
    }, 150)
    return () => window.clearTimeout(timer)
  }, [state.searchQuery])

  // 图片附件 & 工具截图：壳读成 base64 才能显示缩略图 / 大图
  const ensureImageUrl = useCallback(
    (path?: string) => {
      if (!path || fileUrls[path] || requestedFiles.current.has(path)) return
      requestedFiles.current.add(path)
      requestFile(path, path)
    },
    [fileUrls],
  )
  useEffect(() => {
    for (const f of state.pendingFiles) {
      if (isImageAttachment(f)) ensureImageUrl(f.path)
    }
  }, [state.pendingFiles, ensureImageUrl])
  useEffect(() => {
    for (const f of state.live?.files ?? []) {
      if (isImageAttachment(f)) ensureImageUrl(f.path)
    }
    for (const st of state.live?.steps ?? []) {
      for (const ij of st.interjections ?? []) {
        for (const f of ij.files ?? []) {
          if (isImageAttachment(f)) ensureImageUrl(f.path)
        }
      }
    }
    for (const t of state.live?.tools ?? []) {
      for (const img of t.images ?? []) ensureImageUrl(img.path)
    }
  }, [state.live, ensureImageUrl])
  useEffect(() => {
    for (const t of state.turns) {
      for (const f of t.files ?? []) {
        if (isImageAttachment(f)) ensureImageUrl(f.path)
      }
      for (const seg of t.segments ?? []) {
        if (seg.kind !== 'interjection') continue
        for (const f of seg.files ?? []) {
          if (isImageAttachment(f)) ensureImageUrl(f.path)
        }
      }
    }
  }, [state.turns, ensureImageUrl])
  useEffect(() => {
    for (const events of Object.values(state.detail)) {
      for (const ev of events) {
        if (ev.kind === 'tool/result' && Array.isArray(ev.images)) {
          for (const img of ev.images as Array<{ path?: string }>) ensureImageUrl(img.path)
        } else if (ev.kind === 'user/message' && Array.isArray(ev.files)) {
          for (const f of ev.files as Array<{ path?: string; name?: string; mime?: string }>) {
            if (isImageAttachment(f)) ensureImageUrl(f.path)
          }
        }
      }
    }
  }, [state.detail, ensureImageUrl])
  useEffect(() => {
    if (preview) ensureImageUrl(preview)
  }, [preview, ensureImageUrl])

  // 打开设置只拉配置；CLI 检测统一由用户在「CLI 管理」里点「重新检测」手动触发
  const openSettings = useCallback(() => {
    void sendCmd({ cmd: 'load-config' })
    setSettingsOpen(true)
  }, [])

  const browseFolder = useCallback((dir: string) => {
    setDirLoading(true)
    void sendCmd({ cmd: 'list-dirs', dir, requestId: ++reqRef.current })
  }, [])

  const openFolderPicker = useCallback(() => {
    setFolderOpen(true)
    setDirLoading(true)
    void sendCmd({ cmd: 'list-dirs', dir: state.cwd || '', requestId: ++reqRef.current })
  }, [state.cwd])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (document.body.dataset.recordingShortcut === '1') return
      if (preview) { setPreview(null); return }
      if (menu) { setMenu(null); return }
      if (folderOpen) { setFolderOpen(false); return }
      if (settingsOpen) { setSettingsOpen(false); return }
      if (proxyOpen) { setProxyOpen(false); return }
      if (dailyReportOpen) { setDailyReportOpen(false); return }
      if (dataRepairOpen) { setDataRepairOpen(false); return }
      if (generalOpen) { setGeneralOpen(false); return }
      if (updateOpen) { setUpdateOpen(false); return }
      if (skillsOpen) { setSkillsOpen(false); return }
      if (usageOpen) { setUsageOpen(false); return }
      if (memoryOpen) { setMemoryOpen(false); return }
      if (state.dialog) { dispatch({ type: 'close-dialog' }); return }
      if (state.running) void sendCmd({ cmd: 'abort', session: state.sessionId })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview, menu, folderOpen, settingsOpen, proxyOpen, dailyReportOpen, dataRepairOpen, generalOpen, updateOpen, skillsOpen, usageOpen, memoryOpen, state.dialog, state.running, state.sessionId])

  const { displayTurns, liveContinuedFrom } = useMemo(() => {
    const merged = mergeContinuedTurns(state.turns)
    if (
      state.live &&
      merged.length > 0 &&
      merged[merged.length - 1]!.status !== 'done' &&
      isContinueUserText(state.live.userText) &&
      state.live.files.length === 0
    ) {
      return {
        displayTurns: merged.slice(0, -1),
        liveContinuedFrom: merged[merged.length - 1]!,
      }
    }
    return { displayTurns: merged, liveContinuedFrom: null }
  }, [state.turns, state.live])

  const items = useMemo(() => {
    const list: Array<{ k: 'turn'; turn: number } | { k: 'live' }> = displayTurns.map((t) => ({ k: 'turn' as const, turn: t.turn }))
    if (state.live) list.push({ k: 'live' })
    return list
  }, [displayTurns, state.live])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 240,
    overscan: 3,
  })
  const virtRef = useRef(virt)
  virtRef.current = virt
  const jumpLockRef = useRef<{ idx: number; until: number } | null>(null)

  const syncActiveIdx = useCallback(() => {
    const el = scrollRef.current
    if (!el || items.length === 0) return
    const lock = jumpLockRef.current
    if (lock && performance.now() < lock.until) {
      setActiveIdx((prev) => (prev === lock.idx ? prev : lock.idx))
      return
    }
    jumpLockRef.current = null
    const v = virtRef.current.getVirtualItems()
    if (!v.length) return
    const { scrollTop, clientHeight, scrollHeight } = el
    if (scrollTop <= 8) {
      setActiveIdx((prev) => (prev === 0 ? prev : 0))
      return
    }
    if (scrollHeight > clientHeight + 8 && scrollTop + clientHeight >= scrollHeight - 24) {
      const last = items.length - 1
      setActiveIdx((prev) => (prev === last ? prev : last))
      return
    }
    // 跳过 overscan 落在视口上方的项：以视口上三分之一作为当前阅读参照线
    const anchor = scrollTop + Math.min(clientHeight * 0.35, 160)
    let picked = v[0]!.index
    for (const vi of v) {
      picked = vi.index
      if (vi.end > anchor) break
    }
    setActiveIdx((prev) => (prev === picked ? prev : picked))
  }, [items.length])

  const jumpTo = useCallback((i: number) => {
    jumpLockRef.current = { idx: i, until: performance.now() + 260 }
    setActiveIdx(i)
    virtRef.current.scrollToIndex(i, { align: 'start' })
  }, [])

  const totalSize = virt.getTotalSize()
  useEffect(() => {
    const raf = requestAnimationFrame(syncActiveIdx)
    return () => cancelAnimationFrame(raf)
  }, [items.length, totalSize, syncActiveIdx])

  const liveLen = state.live
    ? state.live.steps.reduce(
        (acc, st) =>
          acc +
          st.text.length +
          st.reasoning.length +
          st.tools.length * 7 +
          (st.verifies?.length ?? 0) * 5 +
          (st.interjections?.length ?? 0) * 11,
        0,
      )
    : 0
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !state.live) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 260
    if (near) virtRef.current.scrollToIndex(items.length - 1, { align: 'end' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveLen, items.length])

  // ---- 打开会话后贴到底部（展示最新内容）----
  // 逻辑在 stick.ts（纯函数，有单测），这里只负责把 DOM 接进去。
  const itemsLenRef = useRef(0)
  itemsLenRef.current = items.length
  const scrollHeightRef = useRef(0)

  const stickRef = useRef<StickController | null>(null)
  if (!stickRef.current) {
    stickRef.current = createStickController({
      frame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
      now: () => performance.now(),
      // rAF 里拿最新的 items 长度：闭包捕获的 items.length 会是旧的
      scrollToBottom: () => virtRef.current.scrollToIndex(itemsLenRef.current - 1, { align: 'end' }),
      contentHeight: () => scrollRef.current?.scrollHeight ?? scrollHeightRef.current,
      itemCount: () => itemsLenRef.current,
    })
  }
  const stopStick = useCallback(() => stickRef.current?.stop(), [])
  const startStickBottom = useCallback(() => stickRef.current?.start(), [])

  // sessionId 一变就等于"换了一份对话"：侧栏点历史、新建会话、启动时恢复上次会话都走这里。
  // 新建会话时 items 为空，上面的 n > 0 判断自然不会乱滚。
  useEffect(() => {
    startStickBottom()
    return stopStick
  }, [state.sessionId, startStickBottom, stopStick])

  const pickSession = useCallback(
    (id: string) => {
      setSchedulesOpen(false)
      setViewerLayout((prev) => (prev === 'viewer-full' ? 'split' : prev))
      if (id === state.sessionId) return
      dispatch({ type: 'reset-for-session' })
      void sendCmd({ cmd: 'load-session', id })
    },
    [state.sessionId],
  )
  const newChat = useCallback((group?: string) => {
    setSchedulesOpen(false)
    setViewerLayout((prev) => (prev === 'viewer-full' ? 'split' : prev))
    dispatch({ type: 'reset-for-session' })
    const g = typeof group === 'string' ? group.trim() : ''
    void sendCmd(g ? { cmd: 'new-session', group: g } : { cmd: 'new-session' })
  }, [])

  const onSearch = useCallback((query: string) => dispatch({ type: 'set-search', query }), [])
  const onForkTurn = useCallback(
    (turn: number) => {
      if (!state.sessionId) return
      dispatch({ type: 'reset-for-session' })
      void sendCmd({ cmd: 'fork-session', id: state.sessionId, turn })
    },
    [state.sessionId],
  )

  const sendText = useCallback(
    (text: string) => {
      const files = state.pendingFiles.map((f) => f.path)
      const trimmed = text.trim()
      // 统一斜杠命令（不带附件时优先本地/host 分发，不浪费一次模型调用）
      if (files.length === 0 && trimmed.startsWith('/')) {
        const [rawHead, ...rest] = trimmed.split(/\s+/)
        const head = (rawHead ?? '').toLowerCase()
        const arg = rest.join(' ').trim()
        if (head === '/compact') {
          void sendCmd({ cmd: 'compact' })
          return
        }
        if (head === '/undo') {
          const turn = arg ? Number(arg) : undefined
          void sendCmd({ cmd: 'undo', ...(turn && Number.isFinite(turn) ? { turn } : {}) })
          return
        }
        if (head === '/new' || head === '/clear') {
          newChat()
          return
        }
        if (head === '/chapter') {
          void sendCmd({ cmd: 'novel-next' })
          return
        }
        if (head === '/mode') {
          if (arg === 'read-only' || arg === 'plan' || arg === 'guarded' || arg === 'full') {
            void sendCmd({ cmd: 'mode', mode: arg })
          } else {
            dispatch({ type: 'event', e: { type: 'notice', text: '用法：/mode read-only | guarded | full' } })
          }
          return
        }
        if (head === '/model') {
          if (arg) {
            warnAgyCrossModelSwitch(arg)
            void sendCmd({ cmd: 'model', model: arg })
          } else dispatch({ type: 'event', e: { type: 'notice', text: '用法：/model <模型名>' } })
          return
        }
        if (head === '/cost') {
          const u = state.usage
          dispatch({
            type: 'event',
            e: {
              type: 'notice',
              text: `本会话累计 ${u.calls} 次调用 · prompt ${fmt(u.prompt)} · 输出 ${fmt(u.completion)} · 缓存命中 ${fmt(u.cacheRead)}`,
            },
          })
          return
        }
        if (head === '/help') {
          dispatch({
            type: 'event',
            e: { type: 'notice', text: '斜杠命令：/compact（压缩上下文） /undo（撤销改动） /new（新对话） /mode /model /cost' },
          })
          return
        }
      }
      if (state.running && state.sessionId) {
        const item: QueuedMessage = {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          files: [...state.pendingFiles],
          at: Date.now(),
        }
        dispatch({ type: 'enqueue-message', sessionId: state.sessionId, item })
        if (state.pendingFiles.length) dispatch({ type: 'clear-files' })
        return
      }
      void sendCmd({ cmd: 'task', text, ...(files.length ? { files } : {}) })
      if (files.length) dispatch({ type: 'clear-files' })
    },
    [state.running, state.sessionId, state.pendingFiles, state.usage, newChat],
  )

  const currentQueued = useMemo(
    () => (state.sessionId ? state.queuedBySession[state.sessionId] ?? [] : []),
    [state.sessionId, state.queuedBySession],
  )

  const currentInterruptKey = useMemo(() => {
    if (state.running) return ''
    if (state.live && state.live.status !== 'running' && state.live.status !== 'done') {
      return `${state.sessionId}:live:${state.live.startedAt}:${state.live.status}`
    }
    const lastTurn = state.turns.length > 0 ? state.turns[state.turns.length - 1] : undefined
    if (lastTurn && lastTurn.status !== 'done') {
      return `${state.sessionId}:turn:${lastTurn.turn}:${lastTurn.status}`
    }
    return ''
  }, [state.running, state.sessionId, state.live, state.turns])

  const interruptDismissed = Boolean(currentInterruptKey && dismissedInterruptKey === currentInterruptKey)

  const followUpSuggestion = useMemo(() => {
    if (state.running) return ''
    if (state.live && state.live.status !== 'running') {
      if (state.live.status !== 'done') return interruptDismissed ? '' : '继续完成刚才未完成的任务'
      if (state.live.text) return extractFollowUpSuggestion(state.live.text)
    }
    const lastTurn = state.turns.length > 0 ? state.turns[state.turns.length - 1] : undefined
    if (lastTurn && lastTurn.status !== 'done') return interruptDismissed ? '' : '继续完成刚才未完成的任务'
    return extractFollowUpSuggestion(lastTurn?.finalText)
  }, [state.running, state.live, state.turns, interruptDismissed])

  const sendQueuedNow = useCallback(
    (id: string) => {
      const sid = state.sessionId
      if (!sid) return
      const item = (state.queuedBySession[sid] ?? []).find((x) => x.id === id)
      if (!item) return
      dispatch({ type: 'dequeue-message', sessionId: sid, id })
      const files = item.files.map((f) => f.path)
      const cmd = state.running ? 'insert' : 'task'
      void sendCmd({ cmd, session: sid, text: item.text, ...(files.length ? { files } : {}) })
    },
    [state.sessionId, state.queuedBySession, state.running],
  )

  const editQueued = useCallback(
    (id: string) => {
      const sid = state.sessionId
      if (!sid) return
      const item = (state.queuedBySession[sid] ?? []).find((x) => x.id === id)
      if (!item) return
      dispatch({ type: 'dequeue-message', sessionId: sid, id })
      if (item.files.length) dispatch({ type: 'set-files', files: item.files })
      setComposerDraft({ id: Date.now(), text: item.text })
    },
    [state.sessionId, state.queuedBySession],
  )

  const deleteQueued = useCallback(
    (id: string) => {
      const sid = state.sessionId
      if (!sid) return
      dispatch({ type: 'dequeue-message', sessionId: sid, id })
    },
    [state.sessionId],
  )

  const ensureTurnDetail = useCallback(
    (turn: number) => {
      if (state.detail[turn]) return
      const key = `${state.sessionId}:${turn}`
      if (!requestedTurns.current.has(key)) {
        requestedTurns.current.add(key)
        setLoadingTurns((prev) => (prev.includes(turn) ? prev : [...prev, turn]))
        void sendCmd({ cmd: 'history-turn', session: state.sessionId, turn, requestId: ++reqRef.current })
      }
    },
    [state.detail, state.sessionId],
  )

  const openMenu = useCallback(
    (kind: MenuState['kind'], rect: DOMRect) => {
      setMenu({ kind, rect })
      if (kind === 'model') {
        const need = state.providers.some((p) => !(p.models?.length))
        if (need || state.providers.length === 0) void sendCmd({ cmd: 'list-models', all: true })
      }
    },
    [state.providers],
  )

  const openModeMenu = useCallback((rect: DOMRect) => openMenu('mode', rect), [openMenu])
  const openModelMenu = useCallback((rect: DOMRect) => openMenu('model', rect), [openMenu])

  // 长会话中途跨模型切换提醒：Antigravity 切到不同模型系列会使 Prompt Cache 失效，明显增加额度消耗
  const warnAgyCrossModelSwitch = useCallback(
    (nextModel: string, nextProviderId?: string) => {
      const ctxTokens = state.usage.latestPrompt
      if (ctxTokens < 50_000 || !state.model || !nextModel) return
      const curProvider = state.providers.find((p) => p.id === state.activeProvider)
      const targetProvider = nextProviderId
        ? state.providers.find((p) => p.id === nextProviderId)
        : curProvider
      const isAgy = (p?: typeof curProvider) => Boolean(p && (p.api === 'agy-cli' || /^agy:\/\//i.test(p.baseURL)))
      if (!isAgy(curProvider) || !isAgy(targetProvider)) return
      if (getAgyModelFamily(state.model) === getAgyModelFamily(nextModel)) return
      dispatch({
        type: 'event',
        e: {
          type: 'notice',
          text: `省额度提醒：当前 Antigravity 会话上下文已达 ~${Math.round(ctxTokens / 1000)}k，中途跨模型切换（${state.model} → ${nextModel}）会导致 Prompt Cache 失效并显著增加额度消耗；如非必须建议新建对话。`,
        },
      })
    },
    [state.activeProvider, state.model, state.providers, state.usage.latestPrompt],
  )
  const openReasoningMenu = useCallback((rect: DOMRect) => openMenu('reasoning', rect), [openMenu])
  const openContextMenu = useCallback((rect: DOMRect) => openMenu('context', rect), [openMenu])
  const onRemoveFile = useCallback((path: string) => dispatch({ type: 'remove-file', path }), [])
  const onOpenSkills = useCallback(() => setSkillsOpen(true), [])

  const saveSettings = useCallback((p: SettingsSave) => {
    if (p.mode === 'add') {
      void sendCmd({
        cmd: 'provider-add',
        ...(p.requestId !== undefined ? { requestId: p.requestId } : {}),
        ...(p.silent ? { silent: true } : {}),
        name: p.name,
        baseURL: p.baseURL,
        api: p.api,
        apiKey: p.apiKey,
        ...(p.clearApiKey ? { clearApiKey: true } : {}),
        model: p.model,
        models: p.models,
        modelContextWindows: p.modelContextWindows,
        contextWindow: null,
        vision: p.vision,
        verify: p.verify,
        logsDir: p.logsDir,
      })
    } else {
      void sendCmd({
        cmd: 'config-active',
        ...(p.requestId !== undefined ? { requestId: p.requestId } : {}),
        ...(p.silent ? { silent: true } : {}),
        id: p.id,
        name: p.name,
        baseURL: p.baseURL,
        api: p.api,
        apiKey: p.apiKey,
        ...(p.clearApiKey ? { clearApiKey: true } : {}),
        model: p.model,
        models: p.models,
        modelContextWindows: p.modelContextWindows,
        contextWindow: null,
        vision: p.vision,
        verify: p.verify,
        logsDir: p.logsDir,
      })
    }
  }, [])

  const onRenameDialog = useCallback((s: SessionItem) => dispatch({ type: 'open-dialog', kind: 'rename', session: s }), [])
  const onGroupDialog = useCallback((s: SessionItem) => dispatch({ type: 'open-dialog', kind: 'group', session: s }), [])
  const onUngroup = useCallback((s: SessionItem) => void sendCmd({ cmd: 'group-session', id: s.id, group: '' }), [])
  const onMoveToGroup = useCallback((id: string, group: string) => void sendCmd({ cmd: 'group-session', id, group }), [])
  const onDeleteDialog = useCallback((s: SessionItem) => dispatch({ type: 'open-dialog', kind: 'delete', session: s }), [])

  const confirmDialog = useCallback(() => {
    const d = state.dialog
    if (!d) return
    if (d.kind === 'rename') void sendCmd({ cmd: 'rename-session', id: d.session.id, title: d.value.trim() })
    else if (d.kind === 'group') void sendCmd({ cmd: 'group-session', id: d.session.id, group: d.value.trim() })
    else void sendCmd({ cmd: 'delete-session', id: d.session.id })
    dispatch({ type: 'close-dialog' })
  }, [state.dialog])

  const onUndoMemory = useCallback((ids: string[]) => void sendCmd({ cmd: 'undo-memory', ids }), [])
  const onStop = useCallback(() => void sendCmd({ cmd: 'abort', session: state.sessionId }), [state.sessionId])
  const onKillJob = useCallback((id: string) => void sendCmd({ cmd: 'job-kill', job: id }), [])
  const onClearJobs = useCallback(
    (ids?: string[]) => void sendCmd(ids && ids.length ? { cmd: 'job-clear', ids } : { cmd: 'job-clear' }),
    [],
  )

  const startSplit = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sideW
    let latestW = startW
    const move = (ev: MouseEvent) => {
      latestW = Math.max(180, Math.min(ev.clientX - startX + startW, Math.min(460, window.innerWidth - 420)))
      setSideW(latestW)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      localStorage.setItem('pl.side.w', String(latestW))
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up, { once: true })
  }

  const acceptDropped = (list: FileList) => {
    const files = Array.from(list)
    if (!files.length) return
    if (!sendFiles(files)) pickFiles(state.cwd)
  }
  const onDragOver = (e: DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) e.preventDefault()
  }
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    acceptDropped(e.dataTransfer.files)
  }
  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (!files.length) return
    e.preventDefault()
    if (files.some((f) => f.type.startsWith('image/'))) pasteImage()
    else if (!sendFiles(files)) pickFiles(state.cwd)
  }

  const runningTool = state.live ? [...state.live.tools].reverse().find((t) => t.status === 'run') : undefined
  const lastLiveStep = state.live?.steps[state.live.steps.length - 1]
  const verb = runningTool
    ? `执行 ${runningTool.name}`
    : lastLiveStep?.text && !lastLiveStep.textDone
      ? '回答中'
      : '思考中'
  // 底栏只留「进度环 + 百分比」（明细都在点开的「上下文窗口」卡片里，与设计稿一致）
  const contextPct = state.contextWindow
    ? Math.min(100, Math.round((state.usage.latestPrompt / state.contextWindow) * 100))
    : null

  if (!hasBridge()) {
    return (
      <div className="no-bridge">
        <h2>没有连上 host</h2>
        <p>这是桌面壳里的界面。开发时用 `npm run dev` 并加 `?bridge=ws://127.0.0.1:4399`。</p>
      </div>
    )
  }

  const RESIZE_EDGES: ResizeEdge[] = ['top', 'bottom', 'left', 'right', 'topleft', 'topright', 'bottomleft', 'bottomright']

  const requestFsDir = useCallback((dir: string) => {
    void sendCmd({ cmd: 'fs-tree', dir, requestId: ++reqRef.current })
  }, [])

  const openViewerFile = useCallback((path: string, line?: number, endLine?: number, options?: { preserveLayout?: boolean }) => {
    const hl = line && line > 0 ? { start: line, end: Math.max(line, endLine ?? line) } : null
    const isMdPath = /\.(?:md|markdown)$/i.test(path.trim())
    const useDetached = hasWebView() && detachedViewerOpenRef.current
    if (useDetached) {
      detachedViewerOpenRef.current = true
      setDetachedViewerOpen(true)
      openDetachedViewer({ cwd: state.cwd, file: null, highlight: hl })
    } else {
      setViewerOpen(true)
      if (!options?.preserveLayout) {
        if (isMdPath) {
          setViewerLayout('viewer-full')
        } else {
          setViewerLayout((prev) => (prev === 'chat-full' ? 'split' : prev))
        }
      }
    }
    setViewerLoading(true)
    setViewerSaving(false)
    setViewerSaveError('')
    setViewerHighlight(hl)
    void sendCmd({ cmd: 'fs-read', path, requestId: ++reqRef.current })
  }, [state.cwd])

  const detachViewer = useCallback(() => {
    const ok = openDetachedViewer({
      cwd: state.cwd,
      file: viewerFile,
      highlight: viewerHighlight,
    })
    if (ok) {
      setDetachedViewerOpen(true)
      setViewerOpen(false)
    }
  }, [state.cwd, viewerFile, viewerHighlight])

  const saveViewerFile = useCallback((path: string, content: string) => {
    setViewerSaving(true)
    setViewerSaveError('')
    void sendCmd({ cmd: 'fs-write', path, content, requestId: ++reqRef.current })
  }, [])

  useEffect(() => {
    const onOpenFileEv = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string; line?: number; endLine?: number }>).detail
      if (detail?.path) openViewerFile(detail.path, detail.line, detail.endLine)
    }
    window.addEventListener('pl:open-file', onOpenFileEv)
    return () => window.removeEventListener('pl:open-file', onOpenFileEv)
  }, [openViewerFile])

  // 切换工作目录或切换会话时清空旧目录树缓存并刷新修改标识
  useEffect(() => {
    setTreeCache({})
    if (viewerOpenRef.current) {
      setTreeRefreshNonce((n) => n + 1)
    }
  }, [state.cwd, state.sessionId])

  const toggleViewerPane = useCallback(() => {
    if (viewerOpen && viewerLayout === 'chat-full') {
      setViewerLayout('split')
      if (state.cwd && !treeCache[state.cwd]) requestFsDir(state.cwd)
      return
    }
    setViewerOpen((v) => {
      const next = !v
      if (next) {
        setViewerLayout('split')
        if (state.cwd && !treeCache[state.cwd]) {
          requestFsDir(state.cwd)
        }
      }
      return next
    })
  }, [viewerOpen, viewerLayout, state.cwd, treeCache, requestFsDir])

  // 全局自定义快捷键统一分发（快捷键录制中自动暂停，不干扰录键）
  useEffect(() => {
    const onShortcutKey = (e: KeyboardEvent) => {
      if (document.body.dataset.recordingShortcut === '1') return
      const sc = shortcutsMapRef.current
      if (matchesShortcut(e, sc['font-increase'])) {
        e.preventDefault()
        stepAppearanceFontSize(1)
      } else if (matchesShortcut(e, sc['font-decrease'])) {
        e.preventDefault()
        stepAppearanceFontSize(-1)
      } else if (matchesShortcut(e, sc['font-reset'])) {
        e.preventDefault()
        stepAppearanceFontSize('reset')
      } else if (matchesShortcut(e, sc['new-chat'])) {
        e.preventDefault()
        newChat()
      } else if (matchesShortcut(e, sc['focus-composer'])) {
        e.preventDefault()
        setSchedulesOpen(false)
        const ta = document.querySelector<HTMLTextAreaElement>('.composer-input-row textarea')
        ta?.focus()
      } else if (matchesShortcut(e, sc['search-sessions'])) {
        e.preventDefault()
        const inp = document.querySelector<HTMLInputElement>('input.side-search')
        inp?.focus()
        inp?.select()
      } else if (matchesShortcut(e, sc['stop-run'])) {
        if (state.running) {
          e.preventDefault()
          void sendCmd({ cmd: 'abort', session: state.sessionId })
        }
      } else if (matchesShortcut(e, sc['toggle-viewer'])) {
        e.preventDefault()
        toggleViewerPane()
      } else if (matchesShortcut(e, sc['open-settings'])) {
        e.preventDefault()
        if (settingsOpen) setSettingsOpen(false)
        else openSettings()
      } else if (matchesShortcut(e, sc['open-general'])) {
        e.preventDefault()
        setGeneralOpen((v) => !v)
      } else if (matchesShortcut(e, sc['open-skills'])) {
        e.preventDefault()
        setSkillsOpen((v) => !v)
      } else if (matchesShortcut(e, sc['open-proxy'])) {
        e.preventDefault()
        setProxyOpen((v) => {
          const next = !v
          if (next) void sendCmd({ cmd: 'proxy-status', withTraffic: true })
          return next
        })
      } else if (matchesShortcut(e, sc['open-memory'])) {
        e.preventDefault()
        setMemoryOpen((v) => !v)
      } else if (matchesShortcut(e, sc['open-usage'])) {
        e.preventDefault()
        setUsageOpen((v) => {
          const next = !v
          if (next) {
            setUsageLoading(true)
            void sendCmd({
              cmd: 'query-usage',
              range: usageRange,
              ...(usageRange === 'month' && usageMonth ? { month: usageMonth } : {}),
            })
          }
          return next
        })
      } else if (matchesShortcut(e, sc['open-schedules'])) {
        e.preventDefault()
        setSchedulesOpen((v) => {
          const next = !v
          if (next) void sendCmd({ cmd: 'schedule-list' })
          return next
        })
      } else if (matchesShortcut(e, sc['open-novel']) || matchesShortcut(e, sc['open-txt-reader'])) {
        e.preventDefault()
        if (novelOpen && !novelMinimized) {
          setNovelOpen(false)
        } else {
          setNovelMinimized(false)
          setNovelOpen(true)
          setNovelLoading(true)
          void sendCmd({ cmd: 'novel-status', requestId: ++reqRef.current })
        }
      }
    }
    window.addEventListener('keydown', onShortcutKey)
    return () => window.removeEventListener('keydown', onShortcutKey)
  }, [
    newChat,
    state.running,
    state.sessionId,
    toggleViewerPane,
    settingsOpen,
    openSettings,
    usageRange,
    usageMonth,
    novelOpen,
    novelMinimized,
  ])

  const startViewerResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = viewerW
    const onMove = (me: MouseEvent) => {
      const maxW = Math.max(360, Math.floor(window.innerWidth * 0.68))
      const next = Math.max(320, Math.min(maxW, startW + (startX - me.clientX)))
      setViewerW(next)
      localStorage.setItem('pl.viewer.w', String(next))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div className="app" onDragOver={onDragOver} onDrop={onDrop} onPaste={onPaste}>
      {hasWebView() &&
        RESIZE_EDGES.map((edge) => (
          <div
            key={edge}
            className={`win-resize win-resize-${edge}`}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.preventDefault()
              windowResize(edge)
            }}
          />
        ))}
      <TitleBar
        title={state.title}
        version={state.version}
        nodeVersion={state.nodeVersion}
        connected={state.connected}
        hasUpdate={state.update.status === 'available' || state.update.status === 'ready'}
        updateVersion={state.update.latest?.version}
        updateBusy={
          state.update.status === 'checking' || state.update.status === 'downloading' || state.update.status === 'installing'
        }
        onUpdate={() => setUpdateOpen(true)}
        onMemory={() => setMemoryOpen(true)}
        onUsage={() => {
          setUsageOpen(true)
          setUsageLoading(true)
          void sendCmd({
            cmd: 'query-usage',
            range: usageRange,
            ...(usageRange === 'month' && usageMonth ? { month: usageMonth } : {}),
          })
        }}
        onNovel={() => {
          if (novelOpen && novelMinimized) {
            setNovelMinimized(false)
            return
          }
          setNovelMinimized(false)
          setNovelOpen(true)
          setNovelLoading(true)
          void sendCmd({ cmd: 'novel-status', requestId: ++reqRef.current })
        }}
        onDailyReport={
          state.skills.some((sk) => sk.id === 'daily-report' && sk.enabled)
            ? () => setDailyReportOpen(true)
            : undefined
        }
        onDataRepair={
          state.skills.some((sk) => (sk.id === 'data-repair' || sk.id === 'archery') && sk.enabled)
            ? () => {
                if (!openDetachedDataRepair()) setDataRepairOpen(true)
              }
            : undefined
        }
        onProxy={
          state.skills.some((sk) => sk.id === 'clash-proxy' && sk.enabled)
            ? () => {
                if (!openDetachedProxyWindow()) {
                  setProxyOpen(true)
                  void sendCmd({ cmd: 'proxy-status', withTraffic: true })
                }
              }
            : undefined
        }
        proxyRunning={Boolean(proxyStatus?.running)}
        webPlugins={webPlugins}
        webPluginOpenIds={webPluginOpenIds}
        onToggleWebPlugin={(item) => openWebPlugin(item, 'toggle')}
        onManageWebPlugins={() => {
          queryWebPluginState()
          setGeneralOpen(true)
        }}
        viewerOpen={viewerOpen && viewerLayout !== 'chat-full'}
        onToggleViewer={toggleViewerPane}
      />
      <div className="body">
        <Sidebar
          sessions={state.sessions}
          activeId={state.sessionId}
          runningSessions={state.runningSessions}
          searchQuery={state.searchQuery}
          searchHits={state.searchHits}
          onSearch={onSearch}
          onPick={pickSession}
          onNew={newChat}
          onRename={onRenameDialog}
          onGroup={onGroupDialog}
          onUngroup={onUngroup}
          onMoveToGroup={onMoveToGroup}
          onDelete={onDeleteDialog}
          onSettings={openSettings}
          onGeneral={() => setGeneralOpen(true)}
          onSkills={onOpenSkills}
          schedulesOpen={schedulesOpen}
          scheduleCount={schedules.filter((t) => t.enabled).length}
          onSchedules={() => {
            setSchedulesOpen((v) => {
              const next = !v
              if (next) void sendCmd({ cmd: 'schedule-list' })
              return next
            })
          }}
          busy={state.running}
          width={sideW}
        />
        <div
          className="splitter"
          onMouseDown={startSplit}
          onDoubleClick={() => {
            setSideW(252)
            localStorage.setItem('pl.side.w', '252')
          }}
          title="拖动调整宽度（双击复位）"
        />
        <main className={`main${viewerOpen && viewerLayout === 'viewer-full' ? ' main-hidden' : ''}`}>
          {schedulesOpen ? (
            <ScheduledTasksView
              tasks={schedules}
              sessions={state.sessions}
              providers={state.providers}
              currentCwd={state.cwd}
              onBackToChat={() => setSchedulesOpen(false)}
              onOpenSession={pickSession}
            />
          ) : (
            <>
          <div className="transcript">
            <IndexRail
              turns={displayTurns}
              live={state.live ? (liveContinuedFrom ? { ...state.live, userText: liveContinuedFrom.userText } : state.live) : null}
              active={activeIdx}
              onJump={jumpTo}
            />
            <div
          className="stream"
          ref={scrollRef}
          onScroll={syncActiveIdx}
          // 用户一动手就放弃贴底：只认明确的用户意图（滚轮/拖动/触摸），
          // 不监听 scroll 事件本身——程序滚动也会触发 scroll，那会把自己停掉
          onWheel={stopStick}
          onPointerDown={stopStick}
          onTouchStart={stopStick}
        >
              {items.length === 0 && (
                <div className="empty">
                  <h2>开始对话</h2>
                  <p>读文件、改代码、跑命令。每个写操作都会先问你。</p>
                  {['这个项目的入口在哪里？', '帮我改掉 src 里的 bug', '把 README 里过时的部分更新一下'].map((s) => (
                    <button key={s} onClick={() => sendText(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              )}
              <div className="stream-inner" style={{ height: virt.getTotalSize(), position: 'relative' }}>
                {virt.getVirtualItems().map((vi) => {
                  const item = items[vi.index]!
                  return (
                    <div
                      key={vi.key}
                      data-index={vi.index}
                      ref={virt.measureElement}
                      className="vrow"
                      style={{ transform: `translateY(${vi.start}px)` }}
                    >
                      {item.k === 'live' && state.live ? (
                        <LiveTurnCard
                          live={state.live}
                          continuedFrom={liveContinuedFrom}
                          onUndoMemory={onUndoMemory}
                          onEdit={(text) => setComposerDraft({ id: Date.now(), text })}
                          onContinue={() => sendText('继续完成刚才未完成的任务')}
                          interruptDismissed={interruptDismissed}
                          onDismissInterrupt={() => {
                            if (currentInterruptKey) setDismissedInterruptKey(currentInterruptKey)
                          }}
                          onRetryOriginal={sendText}
                          fileUrls={fileUrls}
                          onPreview={setPreview}
                        />
                      ) : (
                        (() => {
                          const t = displayTurns.find((x) => x.turn === (item as { turn: number }).turn)
                          if (!t) return null
                          const isLast = !state.live && displayTurns[displayTurns.length - 1]?.turn === t.turn
                          const turnNums = t.mergedTurns ?? [t.turn]
                          const mergedEvs =
                            turnNums.length > 1
                              ? mergeDetailEvents(turnNums, state.detail)
                              : state.detail[t.turn]
                          const isLoadingDetail = turnNums.some((n) => loadingTurns.includes(n) && !state.detail[n])
                          return (
                            <TurnCard
                              t={t}
                              events={mergedEvs}
                              loading={isLoadingDetail}
                              onEnsureDetail={() => {
                                for (const n of turnNums) ensureTurnDetail(n)
                              }}
                              onFork={onForkTurn ? () => onForkTurn(turnNums[turnNums.length - 1]!) : undefined}
                              onRetry={sendText}
                              onEdit={(text) => setComposerDraft({ id: Date.now(), text })}
                              running={state.running}
                              isLast={isLast}
                              interruptDismissed={interruptDismissed}
                              onDismissInterrupt={() => {
                                if (currentInterruptKey) setDismissedInterruptKey(currentInterruptKey)
                              }}
                              fileUrls={fileUrls}
                              onPreview={setPreview}
                            />
                          )
                        })()
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          <div className="think-strip-wrap">
            {state.running && state.live && (
              <ThinkStrip verb={verb} startedAt={state.live.startedAt} fallbackMs={state.live.ms} />
            )}
          </div>

          <div className="dock">
            {state.approval && (
              <ApprovalCard
                a={state.approval}
                onDecide={(decision) => {
                  void sendCmd({ cmd: 'approve', reqId: state.approval!.reqId, decision })
                  dispatch({ type: 'clear-approval' })
                }}
                onAllowRule={(expr) => {
                  void sendCmd({ cmd: 'permission-rule-add', scope: 'allow', expr, persist: 'project' })
                  void sendCmd({ cmd: 'approve', reqId: state.approval!.reqId, decision: 'allowed-session' })
                  dispatch({ type: 'clear-approval' })
                }}
              />
            )}
            {state.pendingPlan && !state.approval && !state.question && (
              <PlanCard
                plan={state.pendingPlan}
                onApprove={(targetMode) => {
                  const title = state.pendingPlan!.title
                  void sendCmd({ cmd: 'plan-approve', targetMode })
                  dispatch({ type: 'clear-plan' })
                  sendText(`已批准计划《${title}》，请按计划步骤开始执行。`)
                }}
                onDismiss={() => dispatch({ type: 'clear-plan' })}
              />
            )}
            {state.question && (
              <QuestionCard
                q={state.question}
                onAnswer={(value) => {
                  void sendCmd({ cmd: 'answer', reqId: state.question!.reqId, value })
                  dispatch({ type: 'clear-question' })
                }}
              />
            )}
            <Composer
              running={state.running}
              mode={state.mode}
              onMode={openModeMenu}
              onSend={sendText}
              onStop={onStop}
              model={state.model}
              onModel={openModelMenu}
              reasoning={state.reasoning}
              onReasoning={openReasoningMenu}
              onSettings={openSettings}
              files={state.pendingFiles}
              fileUrls={fileUrls}
              onAttach={() => pickFiles(state.cwd)}
              onRemoveFile={onRemoveFile}
              onPreview={setPreview}
              cwd={state.cwd}
              onPickFolder={openFolderPicker}
              contextPct={contextPct}
              onContext={openContextMenu}
              queuedMessages={currentQueued}
              onSendQueuedNow={sendQueuedNow}
              onEditQueued={editQueued}
              onDeleteQueued={deleteQueued}
              jobs={state.jobs}
              onKillJob={onKillJob}
              onClearJobs={onClearJobs}
              subagents={state.subagents}
              onCancelSubagent={(id) => void sendCmd({ cmd: 'subagent-cancel', id })}
              onClearSubagents={(ids) => void sendCmd({ cmd: 'subagent-clear', ...(ids ? { ids } : {}) })}
              customCommands={state.customCommands}
              draft={composerDraft}
              suggestion={followUpSuggestion}
              modalOpen={
                settingsOpen ||
                skillsOpen ||
                folderOpen ||
                (novelOpen && !novelMinimized) ||
                dailyReportOpen ||
                dataRepairOpen ||
                memoryOpen ||
                Boolean(state.dialog) ||
                Boolean(preview)
              }
            />
          </div>
            </>
          )}
        </main>
        {viewerOpen && (
          <>
            <div
              className={`fv-splitter is-${viewerLayout}`}
              onMouseDown={viewerLayout === 'split' ? startViewerResize : undefined}
              title={viewerLayout === 'split' ? '拖动调整代码查看器宽度' : undefined}
            >
              <div className="fv-split-controls" onMouseDown={(e) => e.stopPropagation()}>
                {viewerLayout !== 'viewer-full' && (
                  <button
                    type="button"
                    className="fv-split-btn"
                    title={viewerLayout === 'chat-full' ? '向左展开：恢复分屏' : '向左展开：文件目录占满'}
                    aria-label={viewerLayout === 'chat-full' ? '向左展开：恢复分屏' : '向左展开：文件目录占满'}
                    onClick={() => setViewerLayout((prev) => (prev === 'chat-full' ? 'split' : 'viewer-full'))}
                  >
                    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden>
                      <path
                        d="M7.5 2.5L4 6l3.5 3.5"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
                {viewerLayout !== 'chat-full' && (
                  <button
                    type="button"
                    className="fv-split-btn"
                    title={viewerLayout === 'viewer-full' ? '向右展开：恢复分屏' : '向右展开：聊天窗口占满'}
                    aria-label={viewerLayout === 'viewer-full' ? '向右展开：恢复分屏' : '向右展开：聊天窗口占满'}
                    onClick={() => setViewerLayout((prev) => (prev === 'viewer-full' ? 'split' : 'chat-full'))}
                  >
                    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden>
                      <path
                        d="M4.5 2.5L8 6l-3.5 3.5"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            </div>
            <div
              className={`fv-wrap${viewerLayout === 'viewer-full' ? ' fv-wrap-full' : ''}${viewerLayout === 'chat-full' ? ' fv-wrap-hidden' : ''}`}
              style={viewerLayout === 'split' ? { width: viewerW } : undefined}
            >
              <FileViewerPane
                cwd={state.cwd}
                file={viewerFile}
                loading={viewerLoading}
                saving={viewerSaving}
                saveError={viewerSaveError}
                savedAt={viewerSavedAt}
                highlightRange={viewerHighlight}
                treeCache={treeCache}
                treeRefreshNonce={treeRefreshNonce}
                drives={fsDrives}
                shortcuts={fsShortcuts}
                onRequestDir={requestFsDir}
                onOpenFile={(p) => openViewerFile(p)}
                onSaveFile={saveViewerFile}
                onSetCwd={(dir) => void sendCmd({ cmd: 'cwd', dir })}
                onDetach={hasWebView() ? detachViewer : undefined}
                onRefresh={() => {
                  if (viewerFile?.path) {
                    openViewerFile(viewerFile.path, viewerHighlight?.start, viewerHighlight?.end, { preserveLayout: true })
                  }
                }}
                onClose={() => {
                  setViewerOpen(false)
                  setViewerLayout('split')
                }}
              />
            </div>
          </>
        )}
      </div>

      {menu?.kind === 'model' && (
        <ModelMenu
          anchor={{ rect: menu.rect }}
          providers={state.providers}
          activeProvider={state.activeProvider}
          model={state.model}
          onPick={(providerId, m) => {
            warnAgyCrossModelSwitch(m, providerId)
            void sendCmd({ cmd: 'use-model', providerId, model: m })
          }}
          onSettings={openSettings}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === 'reasoning' && (
        <ReasoningMenu
          anchor={{ rect: menu.rect }}
          reasoning={state.reasoning}
          onPick={(r: ReasoningEffort) => void sendCmd({ cmd: 'set-reasoning', reasoning: r })}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === 'mode' && (
        <ModeMenu
          anchor={{ rect: menu.rect }}
          mode={state.mode}
          onPick={(m: Mode) => void sendCmd({ cmd: 'mode', mode: m })}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === 'context' && (
        <ContextCard
          anchor={{ rect: menu.rect }}
          usage={state.usage}
          contextWindow={state.contextWindow}
          isExternalCli={(() => {
            const p = state.providers.find((x) => x.id === state.activeProvider)
            const u = (p?.baseURL ?? '').trim().toLowerCase()
            return p?.api === 'agy-cli' || p?.api === 'codex-cli' || u.startsWith('agy://') || u.startsWith('codex://')
          })()}
          onClose={() => setMenu(null)}
        />
      )}

      {settingsOpen && (
        <SettingsPanel
          providers={state.providers}
          activeProvider={state.defaultProvider || state.activeProvider}
          models={state.models}
          modelsOwner={state.modelsOwner}
          upstreamModels={state.upstreamModels}
          modelsResult={state.modelsResult}
          configLoadedNonce={state.configLoadedNonce}
          configSavedNonce={state.configSavedNonce}
          lastConfigRequestId={state.lastConfigRequestId}
          codexStatus={state.codexStatus}
          verify={state.verify}
          vision={state.vision}
          logsDir={state.logsDir}
          version={state.version}
          nodeVersion={state.nodeVersion}
          onSave={saveSettings}
          onToggleVision={(nextVision) =>
            void sendCmd({ cmd: 'config-active', id: state.defaultProvider || state.activeProvider, vision: nextVision, silent: true })
          }
          onCheckCodex={() => void sendCmd({ cmd: 'codex-status' })}
          onInstallCodex={() => void sendCmd({ cmd: 'codex-install' })}
          onSelect={(id) => void sendCmd({ cmd: 'provider-use', id })}
          onRemove={(id) => void sendCmd({ cmd: 'provider-remove', id })}
          onEnableAgy={(ms, defModel) => {
            void sendCmd({
              cmd: 'provider-add',
              name: 'Antigravity CLI',
              baseURL: 'agy://local',
              api: 'agy-cli',
              apiKey: '',
              model: defModel,
              models: ms,
            })
          }}
          onNewAgyChat={(pid, m) => {
            setSettingsOpen(false)
            void sendCmd({ cmd: 'provider-use', id: pid })
            if (m) void sendCmd({ cmd: 'model', model: m })
            void sendCmd({ cmd: 'new-session' })
          }}
          onResumeAgyConv={(cid, t, pid, m) => {
            setSettingsOpen(false)
            void sendCmd({ cmd: 'agy-resume-conv', conversationId: cid, title: t, providerId: pid, model: m })
          }}
          onNeedModels={(req) =>
            void sendCmd({
              cmd: 'list-models',
              requestId: req.requestId,
              timeoutMs: req.timeoutMs,
              ...(req.providerId ? { providerId: req.providerId } : {}),
              ...(req.baseURL ? { baseURL: req.baseURL } : {}),
              ...(req.api ? { api: req.api } : {}),
              ...(req.apiKey ? { apiKey: req.apiKey } : {}),
            })
          }
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {proxyOpen && (
        <ProxyModal
          initialStatus={proxyStatus}
          onClose={() => setProxyOpen(false)}
        />
      )}
      {dailyReportOpen && <DailyReportModal onClose={() => setDailyReportOpen(false)} />}
      {dataRepairOpen && <DataRepairModal onClose={() => setDataRepairOpen(false)} />}
      {generalOpen && (
        <div className="settings-mask" onClick={() => setGeneralOpen(false)}>
          <div className="settings general-modal" onClick={(e) => e.stopPropagation()}>
            <div className="settings-title">
              <div className="plg-modal-head-left">
                <span>通用设置</span>
              </div>
              <button
                type="button"
                className="settings-close"
                title="关闭（Esc）"
                aria-label="关闭"
                onClick={() => setGeneralOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="settings-scroll">
              <GeneralSettingsPanel
                webPlugins={webPlugins}
                webPluginOpenIds={webPluginOpenIds}
                onWebPluginsChange={(next) => {
                  setWebPlugins(next)
                  saveWebPlugins(next)
                }}
                onToggleWebPlugin={(item) => openWebPlugin(item, 'toggle')}
                onDestroyWebPlugin={(id) => closeWebPlugin(id, true)}
                governance={state.governance}
                onSaveGovernance={(next) => void sendCmd({ cmd: 'governance-save', ...next })}
              />
            </div>
            <div className="settings-foot">
              <span className="skills-foot-status">点击任意卡片展开配置，外观与快捷键修改即时生效</span>
              <span className="grow" />
              <button type="button" className="ghost" onClick={() => setGeneralOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {updateOpen && (
        <div className="settings-mask" onClick={() => setUpdateOpen(false)}>
          <div className="settings" onClick={(e) => e.stopPropagation()}>
            <div className="settings-scroll">
              <UpdatePanel
                update={state.update}
                version={state.version}
                nodeVersion={state.nodeVersion}
                onCheck={() => void sendCmd({ cmd: 'update-check' })}
                onDownload={() => void sendCmd({ cmd: 'update-download', autoInstall: true })}
                onInstall={() => void sendCmd({ cmd: 'update-install', silent: true })}
                onSaveConfig={(cfg) => void sendCmd({ cmd: 'update-config', feedUrl: cfg.feedUrl, mode: cfg.mode })}
              />
            </div>
            <div className="settings-foot">
              <span className="grow" />
              <button type="button" className="ghost" onClick={() => setUpdateOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {skillsOpen && (
        <SkillsPanel
          skills={state.skills}
          mcpServers={state.mcpServers}
          mcpConfigJson={state.mcpConfigJson}
          onLoad={() => void sendCmd({ cmd: 'skills-list' })}
          onSave={(skills) => {
            void sendCmd({ cmd: 'skills-save', skills })
            setSkillsOpen(false)
          }}
          onImportKb={() => {
            if (hasBridge()) pickKnowledge()
            else dispatch({ type: 'event', e: { type: 'notice', text: '请在桌面端使用导入；或把 .md 文件放进数据目录 knowledge/ 后刷新清单' } })
          }}
          onRemoveKb={(name) => void sendCmd({ cmd: 'kb-remove', name })}
          onLoadMcp={() => void sendCmd({ cmd: 'mcp-list' })}
          onSaveMcp={(configJson) => void sendCmd({ cmd: 'mcp-save', configJson })}
          onReconnectMcp={(name) => void sendCmd({ cmd: 'mcp-reconnect', ...(name ? { name } : {}) })}
          onClose={() => setSkillsOpen(false)}
        />
      )}
      {usageOpen && (
        <UsagePanel
          report={usageReport}
          loading={usageLoading}
          range={usageRange}
          month={usageMonth}
          onQuery={(range, month) => {
            setUsageRange(range)
            if (month) setUsageMonth(month)
            setUsageLoading(true)
            void sendCmd({
              cmd: 'query-usage',
              range,
              ...(month ? { month } : {}),
            })
          }}
          onOpenSession={pickSession}
          onClose={() => setUsageOpen(false)}
        />
      )}
      {novelOpen && (
        <NovelPanel
          enabled={novelEnabled}
          report={novelReport}
          projects={novelProjects}
          loading={novelLoading}
          chapterPreview={novelPreview}
          actionFeedback={novelFeedback}
          actionBusy={novelBusy}
          onRefresh={() => {
            setNovelLoading(true)
            setNovelFeedback(null)
            void sendCmd({ cmd: 'novel-status', requestId: ++reqRef.current })
          }}
          onSelectProject={(novelDir) => {
            setNovelLoading(true)
            setNovelPreview(null)
            setNovelFeedback(null)
            void sendCmd({ cmd: 'novel-status', novelDir, requestId: ++reqRef.current })
          }}
          onReadChapter={(chapter) => {
            setNovelPreview({ chapter, content: '', loading: true })
            void sendCmd({ cmd: 'novel-chapter', chapter, requestId: ++reqRef.current })
          }}
          onWriteNext={() => void sendCmd({ cmd: 'novel-next' })}
          onCheckAll={() => {
            setNovelBusy(true)
            setNovelFeedback(null)
            void sendCmd({ cmd: 'novel-check', requestId: ++reqRef.current })
          }}
          onExport={(format) => {
            setNovelBusy(true)
            setNovelFeedback(null)
            void sendCmd({ cmd: 'novel-export', format, requestId: ++reqRef.current })
          }}
          minimized={novelMinimized}
          immersiveLaunch={immersiveLaunch}
          onMinimize={() => setNovelMinimized(true)}
          onRestore={() => setNovelMinimized(false)}
          onOpenSkills={() => setSkillsOpen(true)}
          onClose={() => {
            setNovelMinimized(false)
            setNovelOpen(false)
          }}
        />
      )}
      {memoryOpen && <MemoryPanel onClose={() => setMemoryOpen(false)} />}
      {folderOpen && (
        <FolderPickerDialog
          currentCwd={state.cwd}
          listing={dirListing}
          loading={dirLoading}
          onBrowse={browseFolder}
          onPick={(dir) => {
            setFolderOpen(false)
            void sendCmd({ cmd: 'cwd', dir })
          }}
          onClose={() => setFolderOpen(false)}
        />
      )}
      {state.dialog && (
        <SessionDialog
          d={state.dialog}
          groups={[...new Set(state.sessions.map((session) => session.group.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))}
          onValue={(value) => dispatch({ type: 'dialog-value', value })}
          onConfirm={confirmDialog}
          onClose={() => dispatch({ type: 'close-dialog' })}
        />
      )}
      {preview && fileUrls[preview] && (
        <div className="img-preview" onClick={() => setPreview(null)}>
          <img src={fileUrls[preview]} alt={preview} onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      <ToastStack toasts={state.toasts} drop={(id) => dispatch({ type: 'drop-toast', id })} />
    </div>
  )
}
