import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NovelChapterBrief, NovelProjectSummary, NovelStatusReport } from '../types'
import {
  handoffStandalonePlayer,
  hasWebView,
  onHostLine,
  onShellMessage,
  pickTxtBook,
  queryLastPlaybackShell,
  saveLastPlaybackShell,
  sendCmd,
  sendStandalonePlayerCmd,
  stopStandalonePlayer,
  syncMiniPlayer,
  type LastPlaybackRecord,
} from '../bridge'
import {
  CloudSyncConfigModal,
  UnifiedShelfView,
  type CloudBookIndexItem,
  type CloudNovelIndexItem,
  type CloudSyncConfigView,
  type LocalBookItem,
} from './CloudSyncDrawer'

type SleepMode = 'off' | 'chapter' | '15' | '30' | '60'
type SideMode = 'toc' | 'bookmarks' | 'search'

interface BookSearchHit {
  chapter: number
  title: string
  snippet: string
}

const DEFAULT_SYNC_CONFIG: CloudSyncConfigView = {
  enabled: false,
  configured: false,
  endpoint: 'http://47.119.57.113:9000',
  bucket: 'packleader',
  prefix: 'sync/default',
  region: 'us-east-1',
  accessKey: '',
  secretKeyMasked: '',
  hasSecretKey: false,
  pathStyle: true,
  autoSync: true,
  defaultNovelRoot: '',
}

let bookReqSeq = 1
function callBookHost<T>(cmd: Record<string, unknown>, expectType: string, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const reqId = `bk-${Date.now()}-${bookReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      reject(new Error('操作超时'))
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as { type?: string; requestId?: string } & Record<string, unknown>
        if (ev.type !== expectType || ev.requestId !== reqId) return
        window.clearTimeout(timer)
        off()
        resolve(ev as unknown as T)
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ ...cmd, requestId: reqId })
  })
}
import {
  DEFAULT_CLOUD_TTS_VOICES,
  buildParagraphLyricModel,
  getChunkWeightSpan,
  listReaderVoices,
  pickDefaultVoice,
  pickOfflineFallbackVoice,
  queryEdgeTtsStatus,
  requestBackendTts,
  requestInstallSapiAdapter,
  resolveLyricProgressAtWeight,
  sanitizeTtsText,
  saveCloudTtsConfig,
  splitParagraphForTtsWithOffsets,
  testCloudTtsConfig,
  trackAudioElementProgress,
  trackUtteranceProgress,
  type CloudTtsConfigView,
  type CloudTtsProviderView,
  type CloudTtsVoice,
  type ReaderVoice,
  type TtsProtocol,
} from '../tts'
import { FloatingLyricBar } from './FloatingLyricBar'

interface Props {
  enabled: boolean
  report: NovelStatusReport | null
  projects?: NovelProjectSummary[]
  loading: boolean
  chapterPreview: { chapter: number; content: string; loading: boolean } | null
  actionFeedback?: { kind: 'ok' | 'warn' | 'err'; text: string } | null
  actionBusy?: boolean
  minimized?: boolean
  immersiveLaunch?: { record: LastPlaybackRecord | null; seq: number } | null
  onMinimize?: () => void
  onRestore?: () => void
  onRefresh: () => void
  onSelectProject?: (novelDir: string) => void
  onReadChapter: (chapter: number) => void
  onWriteNext: () => void
  onCheckAll: () => void
  onExport: (format: 'md' | 'txt') => void
  onOpenSkills: () => void
  onClose: () => void
}

type TabKey = 'chapters' | 'threads' | 'characters'
type ReaderPaper = 'dark' | 'sepia' | 'light'

const GENRE_STYLE_LABEL: Record<string, string> = {
  general: '通用网文',
  lowkey: '幕后低调流',
  reversal: '反套路流',
  farming: '种田经营流',
  epic: '热血战斗流',
  daily: '轻松日常流',
}

const READER_FONT_SIZES = [14, 15, 16, 18, 20, 22] as const
const TTS_RATES = [0.8, 1.0, 1.2, 1.4, 1.6, 1.8] as const
const PAPER_LABELS: Record<ReaderPaper, string> = {
  dark: '深曜',
  sepia: '暖纸',
  light: '柔白',
}

function loadTtsRate(): number {
  try {
    const n = Number(localStorage.getItem('pl.novel.ttsRate'))
    if (TTS_RATES.includes(n as (typeof TTS_RATES)[number])) return n
  } catch {
    /* ignore */
  }
  return 1.0
}

function loadTtsVoiceId(): string {
  try {
    return localStorage.getItem('pl.novel.ttsVoice') || ''
  } catch {
    return ''
  }
}

function loadTtsAutoNext(): boolean {
  try {
    const raw = localStorage.getItem('pl.novel.ttsAutoNext')
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

function loadReaderFont(): number {
  try {
    const n = Number(localStorage.getItem('pl.novel.readerFont'))
    if (READER_FONT_SIZES.includes(n as (typeof READER_FONT_SIZES)[number])) return n
  } catch {
    /* ignore */
  }
  return 16
}

function loadReaderPaper(): ReaderPaper {
  try {
    const v = localStorage.getItem('pl.novel.readerPaper')
    if (v === 'dark' || v === 'sepia' || v === 'light') return v
  } catch {
    /* ignore */
  }
  return 'dark'
}

function fmtWan(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 10_000) return `${(n / 10_000).toFixed(2)}万字`
  return `${Math.round(n).toLocaleString()} 字`
}

function fmtShortWords(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

interface ParsedChapter {
  title: string
  storyTime: string
  volume: string
  words: number
  status: string
  paragraphs: Array<{ kind: 'p' | 'hr' | 'h'; text: string }>
}

/** 解析 readChapter 返回的带行号与 frontmatter 文本，还原为干净的小说阅读段落 */
function parseReadableChapter(raw: string, fallback?: NovelChapterBrief | null): ParsedChapter {
  let lines = raw.split(/\r?\n/)
  // 去掉首行 === v01/c0002.md（第 1-339 行）===（兼容 === 前后有无空格）
  while (lines.length && !lines[0]!.trim()) lines.shift()
  if (lines.length && /^===\s*.+?\s*===$/.test(lines[0]!.trim())) {
    lines = lines.slice(1)
  }
  // 去掉末尾续读提示
  if (lines.length && /^…（共\s+\d+\s+行/.test(lines[lines.length - 1]!.trim())) {
    lines = lines.slice(0, -1)
  }
  // 去掉每行开头的 "12| " 行号前缀
  const stripped = lines.map((l) => l.replace(/^\d+\|\s?/, ''))
  const joined = stripped.join('\n').trimStart()

  const fm: Record<string, string> = {}
  let body = joined
  const fmMatch = joined.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (fmMatch) {
    for (const line of fmMatch[1]!.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const k = line.slice(0, idx).trim()
      let v = line.slice(idx + 1).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (k) fm[k] = v
    }
    body = fmMatch[2]!
  }

  const bodyLines = body.trim().split(/\r?\n/)
  let headingTitle = ''
  if (bodyLines.length && /^#\s+/.test(bodyLines[0]!.trim())) {
    headingTitle = bodyLines[0]!.trim().replace(/^#+\s+/, '')
    bodyLines.shift()
  }

  const paragraphs: ParsedChapter['paragraphs'] = []
  for (const line of bodyLines) {
    const t = line.trim()
    if (!t) continue
    if (/^([-*_]){3,}$/.test(t)) {
      paragraphs.push({ kind: 'hr', text: '' })
    } else if (/^#{2,4}\s+/.test(t)) {
      paragraphs.push({ kind: 'h', text: t.replace(/^#+\s+/, '') })
    } else {
      paragraphs.push({ kind: 'p', text: t })
    }
  }

  return {
    title: fm.title || fallback?.title || headingTitle || (fallback ? `第 ${fallback.num} 章` : ''),
    storyTime: fm.storyTime || fallback?.storyTime || '',
    volume: fm.volume || fallback?.volume || '',
    words: Number(fm.words) || fallback?.words || 0,
    status: fm.status || fallback?.status || 'draft',
    paragraphs,
  }
}

export function NovelPanel({
  enabled,
  report,
  projects = [],
  loading,
  chapterPreview,
  actionFeedback,
  actionBusy,
  minimized = false,
  immersiveLaunch = null,
  onMinimize,
  onRestore,
  onRefresh,
  onSelectProject,
  onReadChapter,
  onWriteNext,
  onCheckAll,
  onExport,
  onOpenSkills,
  onClose,
}: Props) {
  const [tab, setTab] = useState<TabKey>('chapters')
  const [selectedChapter, setSelectedChapter] = useState<NovelChapterBrief | null>(null)
  const [immersive, setImmersive] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const [showChart, setShowChart] = useState(true)
  const [readerFont, setReaderFont] = useState<number>(loadReaderFont)
  const [readerPaper, setReaderPaper] = useState<ReaderPaper>(loadReaderPaper)
  const readerScrollRef = useRef<HTMLDivElement>(null)

  // ---------- 语音朗读（TTS）状态 ----------
  const [ttsOpen, setTtsOpen] = useState(false)
  const [ttsState, setTtsState] = useState<'idle' | 'playing' | 'paused' | 'loading'>('idle')
  const [ttsParaIdx, setTtsParaIdx] = useState<number>(-1)
  const [ttsSource, setTtsSource] = useState<{
    bookId: string | null
    novelDir?: string
    bookTitle: string
    chapterNum: number
    chapterTitle: string
    paragraphs: ParsedChapter['paragraphs']
  } | null>(null)
  const ttsSourceRef = useRef<{
    bookId: string | null
    novelDir?: string
    bookTitle: string
    chapterNum: number
    chapterTitle: string
    paragraphs: ParsedChapter['paragraphs']
  } | null>(null)
  const [lastPlayback, setLastPlayback] = useState<LastPlaybackRecord | null>(() => {
    try {
      const raw = localStorage.getItem('pl.novel.lastPlayback')
      if (raw) {
        const rec = JSON.parse(raw) as Partial<LastPlaybackRecord>
        if (rec && typeof rec.chapterNum === 'number' && typeof rec.paraIdx === 'number' && rec.bookTitle) {
          return rec as LastPlaybackRecord
        }
      }
    } catch {
      /* ignore */
    }
    return null
  })
  const pendingResumeRef = useRef<{
    bookId: string | null
    novelDir?: string
    chapterNum: number
    paraIdx: number
  } | null>(null)
  const pendingImmersiveSeqRef = useRef<number>(0)
  const pendingImmersiveViewRef = useRef<{
    kind: 'book' | 'novel'
    bookId: string | null
    novelDir?: string
    chapterNum: number
    paraIdx: number
  } | null>(null)
  const pendingImmersiveScrollRef = useRef<{
    bookId: string | null
    chapterNum: number
    paraIdx: number
  } | null>(null)
  const viewingKeyRef = useRef<string>('')
  const [ttsNotice, setTtsNotice] = useState('')
  const [voices, setVoices] = useState<ReaderVoice[]>(() => listReaderVoices())
  const [voiceId, setVoiceId] = useState<string>(loadTtsVoiceId)
  const [ttsRate, setTtsRate] = useState<number>(loadTtsRate)
  const ttsRateRef = useRef<number>(ttsRate)
  ttsRateRef.current = ttsRate
  const [ttsAutoNext, setTtsAutoNext] = useState<boolean>(loadTtsAutoNext)
  const [cloudTtsConfig, setCloudTtsConfig] = useState<CloudTtsConfigView>({
    configured: false,
    endpoint: 'https://api.deepseek.com/v1/tools/tts',
    hasApiKey: false,
    apiKeyMasked: '',
    model: '',
    voices: '',
    protocol: 'deepseek',
    activeProvider: 'deepseek',
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        protocol: 'deepseek',
        endpoint: 'https://api.deepseek.com/v1/tools/tts',
        hasApiKey: false,
        apiKeyMasked: '',
        model: '',
        voices: '',
      },
      {
        id: 'doubao',
        name: '豆包语音',
        protocol: 'doubao',
        endpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
        hasApiKey: false,
        apiKeyMasked: '',
        model: 'doubao-seed-tts-3.0',
        voices: '',
      },
    ],
  })
  const [cloudTtsVoices, setCloudTtsVoices] = useState<CloudTtsVoice[]>(DEFAULT_CLOUD_TTS_VOICES)
  const [ttsConfigModalOpen, setTtsConfigModalOpen] = useState(false)
  const [ttsCfgDrafts, setTtsCfgDrafts] = useState<Array<CloudTtsProviderView & { newApiKey: string }>>([])
  const [ttsCfgActiveId, setTtsCfgActiveId] = useState('deepseek')
  const [ttsCfgSaving, setTtsCfgSaving] = useState(false)
  const [ttsCfgTesting, setTtsCfgTesting] = useState(false)
  const [ttsCfgTestResult, setTtsCfgTestResult] = useState<{ ok: boolean; msg: string } | null>(null)
  const [ttsCfgError, setTtsCfgError] = useState('')
  const testAudioRef = useRef<HTMLAudioElement | null>(null)
  const [sapiVoices, setSapiVoices] = useState<Array<{ id: string; label: string; lang: string }>>([])
  const [win11NaturalVoices, setWin11NaturalVoices] = useState<string[]>([])
  const [needsSapiBridge, setNeedsSapiBridge] = useState<boolean>(false)
  const [installingSapi, setInstallingSapi] = useState<boolean>(false)
  const autoBridgeTriedRef = useRef<boolean>(false)
  const [ttsMenu, setTtsMenu] = useState<'voice' | 'rate' | 'paper' | 'more' | null>(null)
  const [miniShowLyric, setMiniShowLyric] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pl.novel.miniLyric') === '1'
    } catch {
      return false
    }
  })
  const toggleMiniLyric = useCallback(() => {
    setMiniShowLyric((prev) => {
      const next = !prev
      try {
        localStorage.setItem('pl.novel.miniLyric', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])
  const [webLyricLocked, setWebLyricLocked] = useState(false)
  const [lyricFrame, setLyricFrame] = useState<{ lineIdx: number; lineProgress: number; paraProgress: number }>({
    lineIdx: 0,
    lineProgress: 0,
    paraProgress: 0,
  })
  const lyricTrackerOffRef = useRef<(() => void) | null>(null)
  const [miniPos, setMiniPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = localStorage.getItem('pl.novel.miniPos')
      if (raw) {
        const p = JSON.parse(raw) as { x?: number; y?: number }
        if (typeof p.x === 'number' && typeof p.y === 'number') return { x: p.x, y: p.y }
      }
    } catch {
      /* ignore */
    }
    return null
  })
  const [miniDragging, setMiniDragging] = useState(false)
  const miniRef = useRef<HTMLDivElement>(null)
  const miniDragRef = useRef<{
    startX: number
    startY: number
    origX: number
    origY: number
    moved: boolean
  } | null>(null)
  const ttsRunIdRef = useRef(0)
  const lastHandoffAtRef = useRef(0)
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null)
  const autoStartNextRef = useRef(false)
  const paraRefs = useRef<Map<number, HTMLElement>>(new Map())
  const readerBarRef = useRef<HTMLDivElement>(null)
  const ttsBarRef = useRef<HTMLDivElement>(null)
  const prevMinimizedRef = useRef(minimized)
  // 后台迷你播放器驻留开关：开启后台播放后，即使点击「查看面板」展开阅读界面，后台播放器仍持续保留，直到手动点迷你播放器上的关闭按钮
  const [miniPlayerActive, setMiniPlayerActive] = useState(minimized)
  useEffect(() => {
    if (minimized) setMiniPlayerActive(true)
  }, [minimized])
  const showMiniPlayer = minimized || miniPlayerActive

  // 从后台迷你播放器恢复展开时，若正在朗读则自动进入沉浸式阅读并定位到当前朗读段落
  useEffect(() => {
    const wasMin = prevMinimizedRef.current
    prevMinimizedRef.current = minimized
    if (wasMin && !minimized && ttsState !== 'idle') {
      setTab('chapters')
      setShowRaw(false)
      setImmersive(true)
      const targetIdx = ttsParaIdx
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (targetIdx >= 0) {
            paraRefs.current.get(targetIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          }
        })
      })
    }
  }, [minimized, ttsState, ttsParaIdx])

  const restoreToImmersive = useCallback(() => {
    const src = ttsSourceRef.current
    if (src) {
      setShelfViewOpen(false)
      setActiveBookId(src.bookId)
    }
    setTab('chapters')
    setShowRaw(false)
    setImmersive(true)
    onRestore?.()
    const targetIdx = ttsParaIdx
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (targetIdx >= 0) {
          paraRefs.current.get(targetIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      })
    })
  }, [onRestore, ttsParaIdx])

  const [books, setBooks] = useState<LocalBookItem[]>([])
  const [activeBookId, setActiveBookId] = useState<string | null>(null)
  const [shelfViewOpen, setShelfViewOpen] = useState<boolean>(false)
  const [bookPreview, setBookPreview] = useState<{ bookId: string; chapter: number; content: string; loading: boolean } | null>(null)
  const [bookNotice, setBookNotice] = useState<string>('')
  const [importingBook, setImportingBook] = useState<boolean>(false)

  // ---------- 目录筛选 / 书签 / 全书搜索 / 定时停止 ----------
  const [sideMode, setSideMode] = useState<SideMode>('toc')
  const [tocFilter, setTocFilter] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<BookSearchHit[]>([])
  const [searchingBook, setSearchingBook] = useState(false)
  const [sleepMode, setSleepMode] = useState<SleepMode>('off')
  const [sleepEndAt, setSleepEndAt] = useState<number | null>(null)
  const [sleepLeftSec, setSleepLeftSec] = useState<number>(0)
  const sleepModeRef = useRef<SleepMode>('off')
  sleepModeRef.current = sleepMode
  const sleepEndAtRef = useRef<number | null>(null)
  sleepEndAtRef.current = sleepEndAt
  const pausedVoiceChangedRef = useRef(false)
  const pausedDuringLoadingRef = useRef(false)

  // ---------- S3 / MinIO 云同步状态 ----------
  const [syncConfig, setSyncConfig] = useState<CloudSyncConfigView>(DEFAULT_SYNC_CONFIG)
  const [cloudBooks, setCloudBooks] = useState<CloudBookIndexItem[]>([])
  const [cloudNovels, setCloudNovels] = useState<CloudNovelIndexItem[]>([])
  const [syncModalOpen, setSyncModalOpen] = useState(false)
  const [syncBusyId, setSyncBusyId] = useState('')
  const [syncProgress, setSyncProgress] = useState<{ percent: number; label: string } | null>(null)
  const syncWatchdogRef = useRef<number | null>(null)
  const pendingJumpParaRef = useRef<{ bookId: string | null; chapterNum: number; paraIdx: number } | null>(null)
  const [syncTesting, setSyncTesting] = useState(false)
  const [syncTestResult, setSyncTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [syncSaving, setSyncSaving] = useState(false)

  const clearSyncWatchdog = useCallback(() => {
    if (syncWatchdogRef.current !== null) {
      window.clearTimeout(syncWatchdogRef.current)
      syncWatchdogRef.current = null
    }
  }, [])

  const armSyncWatchdog = useCallback(
    (label: string) => {
      clearSyncWatchdog()
      syncWatchdogRef.current = window.setTimeout(() => {
        syncWatchdogRef.current = null
        setSyncBusyId('')
        setSyncProgress(null)
        setBookNotice(`云同步超时（${label}），请检查网络或 S3/MinIO 服务器连接后重试`)
      }, 120_000)
    },
    [clearSyncWatchdog],
  )

  useEffect(() => clearSyncWatchdog, [clearSyncWatchdog])

  const activeBook = useMemo(
    () => (activeBookId ? books.find((b) => b.id === activeBookId) ?? null : null),
    [books, activeBookId],
  )

  const refreshCloudCatalog = useCallback(() => {
    void sendCmd({ cmd: 'sync-catalog', requestId: `sc-${Date.now()}` })
  }, [])

  const saveBookProgress = useCallback(
    (
      bookId: string,
      patch: {
        lastChapter?: number
        lastPara?: number
        bookmarks?: LocalBookItem['bookmarks']
      },
    ) => {
      setBooks((prev) =>
        prev.map((b) =>
          b.id === bookId
            ? {
                ...b,
                ...(patch.lastChapter !== undefined ? { lastChapter: patch.lastChapter } : {}),
                ...(patch.lastPara !== undefined ? { lastPara: patch.lastPara } : {}),
                ...(patch.bookmarks !== undefined ? { bookmarks: patch.bookmarks } : {}),
                lastReadAt: Date.now(),
              }
            : b,
        ),
      )
      void sendCmd({
        cmd: 'book-progress',
        bookId,
        ...(patch.lastChapter !== undefined ? { lastChapter: patch.lastChapter } : {}),
        ...(patch.lastPara !== undefined ? { lastPara: patch.lastPara } : {}),
        ...(patch.bookmarks !== undefined ? { bookmarks: patch.bookmarks } : {}),
      })
    },
    [],
  )

  const chapters: NovelChapterBrief[] = useMemo(() => {
    if (activeBook) {
      return activeBook.chapters.map((c) => ({
        num: c.num,
        id: c.id,
        title: c.title,
        volume: '',
        storyTime: '',
        relPath: '',
        status: 'committed' as const,
        words: c.chars,
        updatedAt: activeBook.importedAt,
      }))
    }
    return report?.chapters ?? []
  }, [activeBook, report?.chapters])

  const filteredChapters = useMemo(() => {
    const q = tocFilter.trim().toLowerCase()
    if (!q) return chapters
    return chapters.filter((c) => c.title.toLowerCase().includes(q) || c.id.toLowerCase().includes(q) || String(c.num).includes(q))
  }, [chapters, tocFilter])

  const effectivePreview = useMemo(() => {
    if (activeBook) {
      if (!bookPreview || bookPreview.bookId !== activeBook.id) return null
      return { chapter: bookPreview.chapter, content: bookPreview.content, loading: bookPreview.loading }
    }
    return chapterPreview
  }, [activeBook, bookPreview, chapterPreview])

  const loadBookChapter = useCallback(
    (bookId: string, num: number) => {
      setBookPreview({ bookId, chapter: num, content: '', loading: true })
      try {
        localStorage.setItem(`pl.novel.bookLastCh.${bookId}`, String(num))
      } catch {
        /* ignore */
      }
      saveBookProgress(bookId, { lastChapter: num })
      void callBookHost<{ bookId: string; chapter: number; content: string; error?: string }>(
        { cmd: 'book-chapter', bookId, chapter: num },
        'book-chapter',
      )
        .then((res) => {
          setBookPreview((cur) =>
            cur && cur.bookId === bookId && cur.chapter === num
              ? { bookId, chapter: num, content: res.error ? `读取失败：${res.error}` : res.content, loading: false }
              : cur,
          )
        })
        .catch((e) => {
          setBookPreview((cur) =>
            cur && cur.bookId === bookId && cur.chapter === num
              ? { bookId, chapter: num, content: `读取失败：${(e as Error).message}`, loading: false }
              : cur,
          )
        })
    },
    [saveBookProgress],
  )

  // 启动时加载本地书架 + 云端配置与目录
  useEffect(() => {
    let alive = true
    void callBookHost<{ books?: LocalBookItem[] }>({ cmd: 'book-list' }, 'book-list')
      .then((res) => {
        if (!alive) return
        const list = Array.isArray(res.books) ? res.books : []
        setBooks(list)
      })
      .catch(() => {})
    void sendCmd({ cmd: 'sync-config-get', requestId: `scg-${Date.now()}` })
    return () => {
      alive = false
    }
  }, [])

  // 仅在 novel-status 加载完成且确认当前无本地创作工程时，才自动回退到第一本导入书籍或全部书架
  useEffect(() => {
    if (loading || !report) return
    if (!report.exists && !activeBookId) {
      if (books.length > 0) setActiveBookId(books[0]!.id)
      else setShelfViewOpen(true)
    }
  }, [loading, report, activeBookId, books])

  // 监听后端 sync-* 事件
  useEffect(() => {
    return onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(ev.type ?? '')
      if (!type.startsWith('sync-')) return

      if (type === 'sync-config') {
        setSyncSaving(false)
        const cfg = ev.config as CloudSyncConfigView | undefined
        if (cfg) {
          setSyncConfig(cfg)
          if (cfg.configured && cfg.enabled) {
            void sendCmd({ cmd: 'sync-catalog', requestId: `sc-${Date.now()}` })
          }
        }
        if (ev.error) setBookNotice(`保存云同步配置失败：${String(ev.error)}`)
        else if (ev.ok) {
          if (syncSaving) setBookNotice('云同步配置已保存')
          onRefresh()
        }
        return
      }

      if (type === 'sync-test') {
        setSyncTesting(false)
        setSyncTestResult({
          ok: Boolean(ev.ok),
          message: String(ev.message || ev.error || (ev.ok ? '连接成功' : '连接失败')),
        })
        return
      }

      if (type === 'sync-catalog') {
        if (ev.ok) {
          if (Array.isArray(ev.books)) setCloudBooks(ev.books as CloudBookIndexItem[])
          if (Array.isArray(ev.novels)) setCloudNovels(ev.novels as CloudNovelIndexItem[])
        }
        return
      }

      if (type === 'sync-progress') {
        const pct = Math.max(0, Math.min(100, Number(ev.percent ?? 0)))
        const label = String(ev.label ?? '正在同步…')
        setSyncProgress({ percent: pct, label })
        armSyncWatchdog(label)
        return
      }

      if (type === 'sync-book-upload') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (Array.isArray(ev.books)) setBooks(ev.books as LocalBookItem[])
        if (ev.ok) {
          setBookNotice(ev.uploadedBundle === false ? '已同步最新阅读进度与书签到云端' : '已上传书籍正文与阅读进度到云端')
          refreshCloudCatalog()
        } else {
          setBookNotice(`上传失败：${String(ev.error || '未知错误')}`)
        }
        return
      }

      if (type === 'sync-book-download') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (Array.isArray(ev.books)) setBooks(ev.books as LocalBookItem[])
        const book = ev.book as LocalBookItem | undefined
        if (ev.ok && book) {
          setActiveBookId(book.id)
          setShelfViewOpen(false)
          setTab('chapters')
          setSelectedChapter(null)
          setBookNotice(`已从云端下载《${book.title}》（${book.chapterCount} 章）`)
          refreshCloudCatalog()
        } else {
          setBookNotice(`下载失败：${String(ev.error || '未知错误')}`)
        }
        return
      }

      if (type === 'sync-book-delete') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (ev.ok) {
          setBookNotice('已从云端删除该文档')
          refreshCloudCatalog()
        } else {
          setBookNotice(`删除云端文档失败：${String(ev.error || '未知错误')}`)
        }
        return
      }

      if (type === 'sync-novel-upload') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (ev.ok) {
          const uploaded = Number(ev.uploaded ?? 0)
          const skipped = Number(ev.skipped ?? 0)
          setBookNotice(
            uploaded === 0
              ? `创作工程已是最新（跳过未改动 ${skipped} 个文件）`
              : `创作工程已上传云端（新增/更新 ${uploaded} 个文件，跳过未改动 ${skipped} 个）`,
          )
          refreshCloudCatalog()
        } else {
          setBookNotice(`工程上传失败：${String(ev.error || '未知错误')}`)
        }
        return
      }

      if (type === 'sync-novel-pull') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (ev.ok) {
          const updated = Number(ev.downloaded ?? 0)
          const conflicts = Array.isArray(ev.conflicts) ? ev.conflicts.length : 0
          const pulledDir = typeof ev.novelDir === 'string' && ev.novelDir ? ` 到 ${ev.novelDir}` : ''
          setBookNotice(
            `已拉取云端工程${pulledDir}（更新 ${updated} 个文件${conflicts > 0 ? `，${conflicts} 个冲突文件已保留 .conflict 备份` : ''}）`,
          )
          setShelfViewOpen(false)
          setActiveBookId(null)
          onRefresh()
        } else {
          setBookNotice(`拉取云端工程失败：${String(ev.error || '未知错误')}`)
        }
        return
      }

      if (type === 'sync-all') {
        clearSyncWatchdog()
        setSyncBusyId('')
        setSyncProgress(null)
        if (Array.isArray(ev.localBooks)) setBooks(ev.localBooks as LocalBookItem[])
        if (Array.isArray(ev.cloudBooks)) setCloudBooks(ev.cloudBooks as CloudBookIndexItem[])
        if (Array.isArray(ev.cloudNovels)) setCloudNovels(ev.cloudNovels as CloudNovelIndexItem[])
        if (ev.ok) {
          const parts: string[] = []
          const novelInfo = ev.novel as { uploaded?: number; skipped?: number } | undefined
          if (novelInfo) {
            if ((novelInfo.uploaded ?? 0) > 0) parts.push(`工程更新 ${novelInfo.uploaded} 个文件`)
            else parts.push('工程无改动已跳过')
          }
          const up = Number(ev.booksUploaded ?? 0)
          const prog = Number(ev.progressSynced ?? 0)
          const skp = Number(ev.booksSkipped ?? 0)
          if (up > 0) parts.push(`上传 ${up} 本书`)
          if (prog > 0) parts.push(`进度同步 ${prog} 本`)
          if (skp > 0) parts.push(`跳过已同步 ${skp} 本`)
          setBookNotice(parts.length > 0 ? `云端同步完成：${parts.join(' · ')}` : '云端已是最新状态')
        } else {
          setBookNotice(`全量同步失败：${String(ev.error || '未知错误')}`)
        }
      }
    })
  }, [armSyncWatchdog, clearSyncWatchdog, onRefresh, refreshCloudCatalog, syncSaving])

  // 监听桌面壳选中的 TXT / MD 文件路径并批量导入
  useEffect(() => {
    return onShellMessage((m) => {
      if (m.t !== 'txt-picked') return
      const pickedPaths: string[] = Array.isArray(m.paths)
        ? m.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : typeof m.path === 'string' && m.path.trim()
          ? [m.path.trim()]
          : []
      if (!pickedPaths.length) return
      setImportingBook(true)
      setBookNotice(`正在解析并导入 ${pickedPaths.length} 个本地文档…`)
      void callBookHost<{
        ok?: boolean
        book?: LocalBookItem
        imported?: LocalBookItem[]
        books?: LocalBookItem[]
        errors?: string[]
        error?: string
      }>({ cmd: 'book-import', paths: pickedPaths, path: pickedPaths[0] }, 'book-import', 90_000)
        .then((res) => {
          setImportingBook(false)
          if (!res.ok) {
            setBookNotice(`导入失败：${res.error || res.errors?.join('；') || '未知错误'}`)
            return
          }
          if (Array.isArray(res.books)) setBooks(res.books)
          const first = res.book ?? res.imported?.[0]
          if (first) {
            setActiveBookId(first.id)
            setShelfViewOpen(false)
            setTab('chapters')
            setSelectedChapter(null)
            const count = res.imported?.length ?? 1
            setBookNotice(
              count > 1
                ? `已批量导入 ${count} 个文档，当前打开《${first.title}》`
                : `已导入《${first.title}》（共 ${first.chapterCount} 章 · ${fmtWan(first.totalChars)} · ${first.encoding.toUpperCase()}）`,
            )
            if (syncConfig.configured && syncConfig.enabled && syncConfig.autoSync) {
              window.setTimeout(refreshCloudCatalog, 1500)
            }
          }
        })
        .catch((e) => {
          setImportingBook(false)
          setBookNotice(`导入失败：${(e as Error).message}`)
        })
    })
  }, [refreshCloudCatalog, syncConfig.autoSync, syncConfig.configured, syncConfig.enabled])

  const handleRenameBook = useCallback((bookId: string, nextTitle: string) => {
    void callBookHost<{ ok?: boolean; books?: LocalBookItem[] }>(
      { cmd: 'book-rename', bookId, title: nextTitle },
      'book-rename',
    )
      .then((res) => {
        if (Array.isArray(res.books)) setBooks(res.books)
      })
      .catch(() => {})
  }, [])

  const handleDeleteBook = useCallback(
    (bookId: string) => {
      void callBookHost<{ ok?: boolean; books?: LocalBookItem[] }>({ cmd: 'book-delete', bookId }, 'book-delete')
        .then((res) => {
          const next = Array.isArray(res.books) ? res.books : books.filter((b) => b.id !== bookId)
          setBooks(next)
          if (activeBookId === bookId) {
            setSelectedChapter(null)
            setBookPreview(null)
            setActiveBookId(report?.exists ? null : (next[0]?.id ?? null))
          }
        })
        .catch(() => {})
    },
    [activeBookId, books, report?.exists],
  )

  const handleSaveSyncConfig = useCallback(
    (patch: {
      enabled: boolean
      endpoint: string
      bucket: string
      prefix: string
      region: string
      accessKey: string
      secretKey?: string
      pathStyle: boolean
      autoSync: boolean
      defaultNovelRoot?: string
    }) => {
      setSyncSaving(true)
      setSyncTestResult(null)
      void sendCmd({ cmd: 'sync-config-save', ...patch, requestId: `scs-${Date.now()}` })
    },
    [],
  )

  const handleTestSync = useCallback(() => {
    setSyncTesting(true)
    setSyncTestResult(null)
    void sendCmd({ cmd: 'sync-test', requestId: `st-${Date.now()}` })
  }, [])

  const handleSyncAll = useCallback(() => {
    if (!syncConfig.configured) {
      setSyncModalOpen(true)
      return
    }
    setSyncBusyId('all')
    setSyncProgress({ percent: 5, label: '正在连接云端并比对差异…' })
    armSyncWatchdog('全量同步')
    void sendCmd({ cmd: 'sync-all', requestId: `sa-${Date.now()}` })
  }, [armSyncWatchdog, syncConfig.configured])

  const handleUploadNovel = useCallback(
    (novelDir?: string) => {
      if (!syncConfig.configured) {
        setSyncModalOpen(true)
        return
      }
      setSyncBusyId(novelDir ? `novel-upload:${novelDir}` : 'novel-upload')
      setSyncProgress({ percent: 5, label: '正在比对本地创作工程差异…' })
      armSyncWatchdog('上传创作工程')
      void sendCmd({
        cmd: 'sync-novel-upload',
        ...(novelDir ? { novelDir } : {}),
        requestId: `snu-${Date.now()}`,
      })
    },
    [armSyncWatchdog, syncConfig.configured],
  )

  const handlePullNovel = useCallback(
    (slug: string) => {
      if (!syncConfig.configured) {
        setSyncModalOpen(true)
        return
      }
      setSyncBusyId(`novel-pull:${slug}`)
      setSyncProgress({ percent: 15, label: '正在从云端拉取创作工程…' })
      armSyncWatchdog('拉取创作工程')
      void sendCmd({ cmd: 'sync-novel-pull', slug, requestId: `snp-${Date.now()}` })
    },
    [armSyncWatchdog, syncConfig.configured],
  )

  const handleUploadBook = useCallback(
    (bookId: string) => {
      if (!syncConfig.configured) {
        setSyncModalOpen(true)
        return
      }
      setSyncBusyId(`book-up:${bookId}`)
      setSyncProgress({ percent: 10, label: '正在同步书籍与阅读进度…' })
      armSyncWatchdog('上传书籍')
      void sendCmd({ cmd: 'sync-book-upload', bookId, requestId: `sbu-${Date.now()}` })
    },
    [armSyncWatchdog, syncConfig.configured],
  )

  const handleDownloadBook = useCallback(
    (contentHash: string) => {
      if (!syncConfig.configured) {
        setSyncModalOpen(true)
        return
      }
      setSyncBusyId(`book-dl:${contentHash}`)
      setSyncProgress({ percent: 20, label: '正在从云端下载书籍正文…' })
      armSyncWatchdog('下载云端书籍')
      void sendCmd({ cmd: 'sync-book-download', contentHash, requestId: `sbd-${Date.now()}` })
    },
    [armSyncWatchdog, syncConfig.configured],
  )

  const handleDeleteCloudBook = useCallback(
    (contentHash: string) => {
      if (!syncConfig.configured) return
      setSyncBusyId(`book-del:${contentHash}`)
      void sendCmd({ cmd: 'sync-book-delete', contentHash, requestId: `sbdel-${Date.now()}` })
    },
    [syncConfig.configured],
  )

  const runBookSearch = useCallback(() => {
    if (!activeBook || !searchQuery.trim()) {
      setSearchHits([])
      return
    }
    setSearchingBook(true)
    void callBookHost<{ hits?: BookSearchHit[] }>(
      { cmd: 'book-search', bookId: activeBook.id, query: searchQuery.trim() },
      'book-search',
    )
      .then((res) => {
        setSearchingBook(false)
        setSearchHits(Array.isArray(res.hits) ? res.hits : [])
      })
      .catch(() => {
        setSearchingBook(false)
      })
  }, [activeBook, searchQuery])

  const changeSleepMode = useCallback((mode: SleepMode) => {
    setSleepMode(mode)
    let nextEnd = 0
    if (mode === 'off' || mode === 'chapter') {
      setSleepEndAt(null)
      setSleepLeftSec(0)
    } else {
      const mins = Number(mode)
      const end = Date.now() + mins * 60_000
      nextEnd = end
      setSleepEndAt(end)
      setSleepLeftSec(mins * 60)
    }
    if (hasWebView()) {
      sendStandalonePlayerCmd(`sleep:${mode}:${nextEnd}`)
    }
  }, [])

  // 检测后端收费在线 TTS 配置与 Windows SAPI5 离线自然语音状态
  useEffect(() => {
    let alive = true
    void queryEdgeTtsStatus().then((st) => {
      if (!alive) return
      setCloudTtsConfig(st.cloudConfig)
      setCloudTtsVoices(st.cloudVoices)
      setSapiVoices(st.sapiVoices)
      setWin11NaturalVoices(st.win11NaturalVoices)
      setNeedsSapiBridge(st.needsSapiBridge)
      const list = listReaderVoices(st.sapiVoices, st.cloudVoices)
      setVoices(list)
      setVoiceId((cur) => {
        if (cur && !cur.startsWith('edge:') && !cur.startsWith('kokoro:') && list.some((v) => v.id === cur)) {
          return cur
        }
        const picked = pickDefaultVoice(list, undefined, { cloudConfigured: st.cloudConfig.configured })
        return picked ? picked.id : cur
      })
    })
    return () => {
      alive = false
    }
  }, [])

  // 点击外部收起自定义音色/语速下拉
  useEffect(() => {
    if (!ttsMenu) return
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node
      const inTts = ttsBarRef.current?.contains(target) ?? false
      const inReader = readerBarRef.current?.contains(target) ?? false
      if (!inTts && !inReader) {
        setTtsMenu(null)
      }
    }
    window.addEventListener('mousedown', onDocDown)
    return () => window.removeEventListener('mousedown', onDocDown)
  }, [ttsMenu])

  // 监听本机系统离线语音列表变化
  useEffect(() => {
    const refreshVoices = () => {
      const list = listReaderVoices(sapiVoices, cloudTtsVoices)
      setVoices(list)
      setVoiceId((cur) => {
        const picked = pickDefaultVoice(list, cur, { cloudConfigured: cloudTtsConfig.configured })
        return picked ? picked.id : cur
      })
    }
    refreshVoices()
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (synth) {
      synth.addEventListener?.('voiceschanged', refreshVoices)
      return () => synth.removeEventListener?.('voiceschanged', refreshVoices)
    }
  }, [cloudTtsConfig.configured, cloudTtsVoices, sapiVoices])

  const stopTts = useCallback(() => {
    ttsRunIdRef.current++
    autoStartNextRef.current = false
    if (lyricTrackerOffRef.current) {
      lyricTrackerOffRef.current()
      lyricTrackerOffRef.current = null
    }
    setLyricFrame({ lineIdx: 0, lineProgress: 0, paraProgress: 0 })
    try {
      window.speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    if (ttsAudioRef.current) {
      const a = ttsAudioRef.current
      ttsAudioRef.current = null
      try {
        a.onended = null
        a.onerror = null
        a.pause()
        a.removeAttribute('src')
        a.load()
      } catch {
        /* ignore */
      }
    }
    setTtsState('idle')
    setTtsParaIdx(-1)
    ttsSourceRef.current = null
    setTtsSource(null)
  }, [])

  // 卸载/关窗时务必停止朗读
  useEffect(() => stopTts, [stopTts])

  // 定时停止倒计时（桌面端由独立进程 PackLeaderPlayer.exe 负责真实到点停止，此处仅同步 UI 倒计时显示）
  useEffect(() => {
    if (!sleepEndAt || ttsState === 'idle') return
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((sleepEndAt - Date.now()) / 1000))
      setSleepLeftSec(left)
      if (left <= 0) {
        if (!hasWebView()) {
          stopStandalonePlayer()
          stopTts()
        }
        setSleepMode('off')
        setSleepEndAt(null)
        setTtsNotice('定时停止已到，已自动停止朗读')
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [sleepEndAt, ttsState, stopTts])

  // 打开看板或切换书籍时，自动加载上次阅读章节（优先使用后端同步的 lastChapter，其次本地缓存）
  useEffect(() => {
    if (!chapters.length) return
    if (selectedChapter && chapters.some((c) => c.id === selectedChapter.id && c.title === selectedChapter.title)) {
      return
    }
    let target = activeBook ? chapters[0]! : chapters[chapters.length - 1]!
    if (activeBook) {
      let savedNum = activeBook.lastChapter ?? 0
      if (!savedNum) {
        try {
          savedNum = Number(localStorage.getItem(`pl.novel.bookLastCh.${activeBook.id}`)) || 0
        } catch {
          /* ignore */
        }
      }
      const found = chapters.find((c) => c.num === savedNum)
      if (found) target = found
    }
    setSelectedChapter(target)
    if (activeBook) loadBookChapter(activeBook.id, target.num)
    else onReadChapter(target.num)
  }, [chapters, selectedChapter, activeBook, loadBookChapter, onReadChapter])

  // 切换章节时阅读区滚回顶部
  useEffect(() => {
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
  }, [selectedChapter?.id, effectivePreview?.chapter, activeBookId])

  const selectChapter = useCallback(
    (c: NovelChapterBrief, _keepAutoPlay = false) => {
      // 切换章节浏览时不打断后台朗读；仅当用户主动在新章节/新书点击朗读时才切换
      setSelectedChapter(c)
      if (activeBook) loadBookChapter(activeBook.id, c.num)
      else onReadChapter(c.num)
    },
    [activeBook, loadBookChapter, onReadChapter],
  )

  const selectedIdx = useMemo(
    () => (selectedChapter ? chapters.findIndex((c) => c.id === selectedChapter.id) : -1),
    [chapters, selectedChapter],
  )
  const prevChapter = selectedIdx > 0 ? chapters[selectedIdx - 1]! : null
  const nextChapter = selectedIdx >= 0 && selectedIdx < chapters.length - 1 ? chapters[selectedIdx + 1]! : null

  useEffect(() => {
    if (minimized) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (immersive) setImmersive(false)
        else if ((ttsState !== 'idle' || miniPlayerActive) && onMinimize) onMinimize()
        else onClose()
        return
      }
      if (immersive && e.key === 'ArrowLeft' && prevChapter) {
        e.preventDefault()
        selectChapter(prevChapter)
      } else if (immersive && e.key === 'ArrowRight' && nextChapter) {
        e.preventDefault()
        selectChapter(nextChapter)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [minimized, immersive, ttsState, onMinimize, prevChapter, nextChapter, selectChapter, onClose])

  const changeFont = (delta: -1 | 1) => {
    const idx = READER_FONT_SIZES.indexOf(readerFont as (typeof READER_FONT_SIZES)[number])
    const cur = idx >= 0 ? idx : 2
    const next = READER_FONT_SIZES[Math.max(0, Math.min(READER_FONT_SIZES.length - 1, cur + delta))]!
    setReaderFont(next)
    try {
      localStorage.setItem('pl.novel.readerFont', String(next))
    } catch {
      /* ignore */
    }
  }

  const changePaper = (p: ReaderPaper) => {
    setReaderPaper(p)
    try {
      localStorage.setItem('pl.novel.readerPaper', p)
    } catch {
      /* ignore */
    }
  }

  const meta = report?.meta ?? null
  const effectiveProjects = useMemo<NovelProjectSummary[]>(() => {
    if (projects.length > 0) return projects
    if (report?.exists && meta) {
      return [
        {
          novelDir: report.novelDir,
          relDir: report.novelDir,
          title: meta.title,
          chapterCount: report.chapterCount,
          totalWords: report.totalWords,
          currentVolume: meta.currentVolume,
          currentChapter: meta.currentChapter,
          updatedAt: meta.updatedAt || Date.now(),
        },
      ]
    }
    return []
  }, [projects, report, meta])

  const openLocalProject = useCallback(
    (novelDir: string) => {
      setShelfViewOpen(false)
      setActiveBookId(null)
      setTab('chapters')
      if (report?.novelDir && report.novelDir.toLowerCase() === novelDir.toLowerCase()) {
        return
      }
      setSelectedChapter(null)
      onSelectProject?.(novelDir)
    },
    [onSelectProject, report?.novelDir],
  )
  const pct = meta && meta.targetWords > 0 ? Math.min(100, (report!.totalWords / meta.targetWords) * 100) : 0
  const recentChapters = useMemo(() => chapters.slice(-24), [chapters])
  const maxChWords = useMemo(
    () => recentChapters.reduce((m, c) => (c.words > m ? c.words : m), 0),
    [recentChapters],
  )
  const overdueSet = useMemo(() => new Set((report?.overdueThreads ?? []).map((t) => t.id)), [report?.overdueThreads])

  const parsed = useMemo(() => {
    if (!effectivePreview?.content) return null
    return parseReadableChapter(effectivePreview.content, selectedChapter)
  }, [effectivePreview?.content, selectedChapter])

  const currentViewingKey = `${activeBookId ?? '__project__'}::${selectedChapter?.num ?? 0}`
  viewingKeyRef.current = currentViewingKey
  const isViewingTtsTarget = Boolean(
    ttsSource &&
      ttsSource.bookId === (activeBookId ?? null) &&
      selectedChapter?.num === ttsSource.chapterNum,
  )

  /** 边听边读：一键定位并跳转回当前正在朗读的书籍、章节与段落 */
  const jumpToTtsPosition = useCallback(() => {
    const src = ttsSourceRef.current
    if (!src) return
    const targetIdx = Math.max(0, ttsParaIdx)
    setShelfViewOpen(false)
    setTab('chapters')
    setShowRaw(false)
    if ((activeBookId ?? null) === src.bookId && selectedChapter?.num === src.chapterNum) {
      requestAnimationFrame(() => {
        paraRefs.current.get(targetIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
      return
    }
    pendingJumpParaRef.current = { bookId: src.bookId, chapterNum: src.chapterNum, paraIdx: targetIdx }
    if ((activeBookId ?? null) !== src.bookId) {
      setActiveBookId(src.bookId)
      setSelectedChapter(null)
    }
    const targetChapters: NovelChapterBrief[] = src.bookId
      ? (books.find((b) => b.id === src.bookId)?.chapters ?? []).map((c) => ({
          num: c.num,
          id: c.id,
          title: c.title,
          volume: '',
          storyTime: '',
          relPath: '',
          status: 'committed' as const,
          words: c.chars,
          updatedAt: 0,
        }))
      : (report?.chapters ?? [])
    const targetCh = targetChapters.find((c) => c.num === src.chapterNum)
    if (targetCh) {
      setSelectedChapter(targetCh)
      if (src.bookId) loadBookChapter(src.bookId, targetCh.num)
      else onReadChapter(targetCh.num)
    }
  }, [activeBookId, books, loadBookChapter, onReadChapter, report?.chapters, selectedChapter?.num, ttsParaIdx])

  // 当通过「定位朗读」跨书/跨章切回目标章节并加载完成后，自动平滑滚动到正在朗读的段落
  useEffect(() => {
    const pend = pendingJumpParaRef.current
    if (!pend) return
    if ((activeBookId ?? null) !== pend.bookId) return
    if (selectedChapter?.num !== pend.chapterNum) return
    if (effectivePreview?.loading || effectivePreview?.chapter !== pend.chapterNum) return
    pendingJumpParaRef.current = null
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        paraRefs.current.get(pend.paraIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    })
  }, [activeBookId, selectedChapter?.num, effectivePreview?.loading, effectivePreview?.chapter])

  const activeVoice = useMemo(
    () => pickDefaultVoice(voices, voiceId, { cloudConfigured: cloudTtsConfig.configured }),
    [voices, voiceId, cloudTtsConfig.configured],
  )

  /** 用本机 speechSynthesis 朗读一段子句 */
  const speakViaNative = useCallback(
    (
      text: string,
      voice: SpeechSynthesisVoice | undefined,
      rate: number,
      runId: number,
      onRatio?: (ratio: number) => void,
    ): Promise<void> =>
      new Promise((resolve, reject) => {
        const synth = window.speechSynthesis
        if (!synth) {
          reject(new Error('当前环境不支持语音合成'))
          return
        }
        const speakText = sanitizeTtsText(text)
        if (!speakText) {
          onRatio?.(1)
          resolve()
          return
        }
        const u = new SpeechSynthesisUtterance(speakText)
        if (voice) {
          u.voice = voice
          u.lang = voice.lang
        } else {
          u.lang = 'zh-CN'
        }
        u.rate = rate
        if (lyricTrackerOffRef.current) lyricTrackerOffRef.current()
        const offTrack = onRatio ? trackUtteranceProgress(u, speakText, rate, onRatio) : null
        lyricTrackerOffRef.current = offTrack
        const cleanup = () => {
          if (offTrack) {
            offTrack()
            if (lyricTrackerOffRef.current === offTrack) lyricTrackerOffRef.current = null
          }
        }
        u.onend = () => {
          cleanup()
          onRatio?.(1)
          resolve()
        }
        u.onerror = (ev) => {
          cleanup()
          if (ttsRunIdRef.current !== runId || ev.error === 'canceled' || ev.error === 'interrupted') {
            resolve()
          } else {
            reject(new Error(ev.error || '语音合成失败'))
          }
        }
        synth.speak(u)
      }),
    [],
  )

  /** 播放已预解码的 Audio 元素 */
  const playAudioEl = useCallback(
    (audio: HTMLAudioElement, runId: number, onRatio?: (ratio: number) => void): Promise<void> =>
      new Promise((resolve, reject) => {
        if (ttsRunIdRef.current !== runId) {
          resolve()
          return
        }
        if (audio.dataset.plRateMode === 'client') {
          audio.playbackRate = ttsRateRef.current
        } else if (audio.dataset.plBaseRate) {
          const baseRate = Number(audio.dataset.plBaseRate) || 1
          audio.playbackRate = Math.max(0.5, Math.min(3.0, ttsRateRef.current / baseRate))
        }
        ttsAudioRef.current = audio
        if (lyricTrackerOffRef.current) lyricTrackerOffRef.current()
        const offTrack = onRatio ? trackAudioElementProgress(audio, onRatio) : null
        lyricTrackerOffRef.current = offTrack
        const cleanup = () => {
          if (offTrack) {
            offTrack()
            if (lyricTrackerOffRef.current === offTrack) lyricTrackerOffRef.current = null
          }
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
        }
        audio.onended = () => {
          cleanup()
          onRatio?.(1)
          resolve()
        }
        audio.onerror = () => {
          cleanup()
          if (ttsRunIdRef.current !== runId) {
            resolve()
            return
          }
          const code = audio.error?.code
          reject(new Error(code ? `音频播放失败（code=${code}）` : '音频播放失败'))
        }
        void audio.play().catch((e) => {
          cleanup()
          if (ttsRunIdRef.current !== runId) {
            resolve()
            return
          }
          reject(e instanceof Error ? e : new Error(String(e)))
        })
      }),
    [],
  )

  /** 从指定段落索引开始朗读（支持直接传入覆盖的音色/语速，以及 keepSource 保留当前正在播放的书源） */
  const startTtsFrom = useCallback(
    (startIdx = 0, override?: { voiceId?: string; rate?: number; keepSource?: boolean }) => {
      const targetSource =
        override?.keepSource && ttsSourceRef.current
          ? ttsSourceRef.current
          : parsed && parsed.paragraphs.length
            ? {
                bookId: activeBookId ?? null,
                novelDir: !activeBookId ? report?.novelDir : undefined,
                bookTitle: activeBook ? activeBook.title : meta?.title || '当前工程',
                chapterNum: selectedChapter?.num ?? 0,
                chapterTitle: selectedChapter?.title || parsed.title || '',
                paragraphs: parsed.paragraphs,
              }
            : null
      if (!targetSource || !targetSource.paragraphs.length) return
      const chosenVoice = override?.voiceId
        ? pickDefaultVoice(voices, override.voiceId, { cloudConfigured: cloudTtsConfig.configured })
        : activeVoice
      const chosenRate = override?.rate ?? ttsRate
      const safeStart = Math.max(0, Math.min(startIdx, targetSource.paragraphs.length - 1))

      // 若选中收费在线语音但尚未配置 Key，直接弹出配置窗口
      if (chosenVoice?.group === 'cloud' && !cloudTtsConfig.configured) {
        setTtsOpen(true)
        setTtsNotice('尚未配置在线语音 API Key，请先填写服务商地址与 Key')
        setTtsConfigModalOpen(true)
        return
      }

      // 桌面壳模式下，所有离线语音（SAPI / 系统离线）与在线语音（cloud:*）统一交由唯一独立进程 PackLeaderPlayer.exe 播放（主程序关闭不中断）
      const isCloudVoice = chosenVoice?.group === 'cloud' || (override?.voiceId ?? '').startsWith('cloud:')
      if (hasWebView()) {
        stopTts()
        ttsSourceRef.current = targetSource
        setTtsSource(targetSource)
        setTtsParaIdx(safeStart)
        setTtsOpen(true)
        setTtsNotice('')
        setTtsState('playing')
        syncMiniPlayer({ visible: false })
        const voiceStr = chosenVoice?.id || override?.voiceId || voiceId
        const engine: 'cloud' | 'sapi' = isCloudVoice ? 'cloud' : 'sapi'
        const rec: LastPlaybackRecord = {
          kind: targetSource.bookId ? 'book' : 'novel',
          ...(targetSource.bookId ? { bookId: targetSource.bookId } : {}),
          ...(targetSource.novelDir ? { novelDir: targetSource.novelDir } : {}),
          bookTitle: targetSource.bookTitle,
          chapterNum: targetSource.chapterNum,
          chapterTitle: targetSource.chapterTitle,
          paraIdx: safeStart,
          totalParas: targetSource.paragraphs.length,
          rate: chosenRate,
          voiceId: voiceStr,
          updatedAt: Date.now(),
        }
        setLastPlayback(rec)
        try {
          localStorage.setItem('pl.novel.lastPlayback', JSON.stringify(rec))
        } catch {
          /* ignore */
        }
        saveLastPlaybackShell(rec)
        lastHandoffAtRef.current = Date.now()
        const voiceOptions = voices
          .filter((v) => v.group !== 'cloud' || cloudTtsConfig.configured)
          .map((v) => `${v.id}\t${v.group === 'cloud' ? 'cloud' : 'sapi'}\t${v.label}\t${v.group}`)
        handoffStandalonePlayer({
          ...rec,
          voiceEngine: engine,
          paragraphs: targetSource.paragraphs.map((p) => (p.kind === 'hr' ? '' : sanitizeTtsText(p.text))),
          voiceOptions,
          autoNext: ttsAutoNext,
          sleepMode: sleepModeRef.current,
          sleepEndAt: sleepEndAtRef.current ?? 0,
          startInTray: false,
          showLyric: miniShowLyric,
        })
        return
      }

      stopStandalonePlayer()
      stopTts()
      pausedVoiceChangedRef.current = false
      pausedDuringLoadingRef.current = false
      ttsSourceRef.current = targetSource
      setTtsSource(targetSource)
      const targetKey = `${targetSource.bookId ?? '__project__'}::${targetSource.chapterNum}`
      const runId = ++ttsRunIdRef.current
      setTtsOpen(true)
      setTtsNotice('')
      setTtsState('playing')

      const run = async () => {
        let curVoice = chosenVoice
        let didFallback = false
        // 方案 1 + 2：滑动预取窗口 + 预解码 HTMLAudioElement，彻底消除换行停顿（含连续短对话）
        const isSpeakable = (s: string) => /[\p{L}\p{N}]/u.test(sanitizeTtsText(s))
        const prefetchMap = new Map<number, Promise<HTMLAudioElement>>()
        const schedulePrefetch = (fromIdx: number, voiceName: string) => {
          const limit = voiceName.startsWith('sapi:') ? 2 : 3
          let queued = 0
          for (let j = fromIdx; j < targetSource.paragraphs.length && queued < limit; j++) {
            const cand = targetSource.paragraphs[j]!
            if (cand.kind === 'hr' || !isSpeakable(cand.text)) continue
            queued++
            if (prefetchMap.has(j)) continue
            const reqRate = ttsRateRef.current
            const p = requestBackendTts(sanitizeTtsText(cand.text), voiceName, reqRate).then(({ dataUrl }) => {
              const audio = new Audio(dataUrl)
              audio.preload = 'auto'
              // DeepSeek / 豆包等接口返回标准语速音频，通过 playbackRate 精确实时控制播放语速；其他引擎记录合成基准语速，调速时按相对倍率原地无缝变速
              if (voiceName.startsWith('cloud:') && (cloudTtsConfig.protocol === 'deepseek' || cloudTtsConfig.protocol === 'doubao')) {
                audio.dataset.plRateMode = 'client'
                audio.dataset.plBaseRate = '1'
                audio.playbackRate = ttsRateRef.current
              } else {
                audio.dataset.plBaseRate = String(reqRate)
              }
              try {
                audio.load()
              } catch {
                /* ignore */
              }
              return audio
            })
            // 提前挂载 noop catch，避免中途切章/停止时产生未捕获 rejection
            p.catch(() => {})
            prefetchMap.set(j, p)
          }
        }

        for (let i = Math.max(0, startIdx); i < targetSource.paragraphs.length; i++) {
          if (ttsRunIdRef.current !== runId) return
          const item = targetSource.paragraphs[i]!
          if (item.kind === 'hr' || !isSpeakable(item.text)) continue

          setTtsParaIdx(i)
          const paraModel = buildParagraphLyricModel(item.text)
          setLyricFrame({ lineIdx: 0, lineProgress: 0, paraProgress: 0 })
          const updateWeightProgress = (startW: number, spanW: number, ratio: number) => {
            if (ttsRunIdRef.current !== runId) return
            const targetW = startW + ratio * spanW
            const next = resolveLyricProgressAtWeight(paraModel, targetW)
            const paraProgress = Math.min(1, Math.max(0, targetW / (paraModel.totalWeight || 1)))
            setLyricFrame((prev) =>
              prev.lineIdx === next.lineIdx &&
              Math.abs(prev.lineProgress - next.lineProgress) < 0.006 &&
              Math.abs(prev.paraProgress - paraProgress) < 0.004
                ? prev
                : { ...next, paraProgress },
            )
          }
          if (viewingKeyRef.current === targetKey) {
            const el = paraRefs.current.get(i)
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          }

          // 后端合成模式（支持收费在线 TTS 与 Windows 离线 SAPI5 自然语音，提前预取并预解码 Audio）
          const backendVoice = curVoice?.backendVoiceId
          if (backendVoice) {
            try {
              const hadPrefetch = prefetchMap.has(i)
              schedulePrefetch(i, backendVoice)
              if (!hadPrefetch) setTtsState('loading')
              const audio = await prefetchMap.get(i)!
              prefetchMap.delete(i)
              if (ttsRunIdRef.current !== runId) return
              // 播放本段的同时立刻把后续段落挂进预取队列
              schedulePrefetch(i + 1, backendVoice)
              setTtsState('playing')
              await playAudioEl(audio, runId, (r) => updateWeightProgress(0, paraModel.totalWeight, r))
              continue
            } catch (err) {
              if (ttsRunIdRef.current !== runId) return
              prefetchMap.clear()
              const reason = err instanceof Error && err.message ? `：${err.message}` : ''
              const fb = pickOfflineFallbackVoice(voices)
              if (!didFallback) {
                didFallback = true
                setTtsNotice(`当前在线语音暂不可用（${reason.replace(/^：/, '') || '合成异常'}），已切换系统离线语音（${fb?.label ?? '默认'}）`)
              }
              curVoice = fb
              setTtsState('playing')
            }
          }

          // WebView2 原生 Edge Online Natural 神经语音 / 本机离线语音（按短句分段防长句截断）
          const chunks = splitParagraphForTtsWithOffsets(item.text)
          for (const chunkObj of chunks) {
            if (ttsRunIdRef.current !== runId) return
            const { startWeight, spanWeight } = getChunkWeightSpan(paraModel, chunkObj.startChar, chunkObj.endChar)
            updateWeightProgress(startWeight, spanWeight, 0)
            try {
              await speakViaNative(chunkObj.text, curVoice?.nativeVoice, chosenRate, runId, (r) =>
                updateWeightProgress(startWeight, spanWeight, r),
              )
            } catch {
              if (ttsRunIdRef.current !== runId) return
              const fb = pickOfflineFallbackVoice(voices)
              if (fb && fb.id !== curVoice?.id) {
                curVoice = fb
                if (!didFallback) {
                  didFallback = true
                  setTtsNotice(`在线神经语音暂不可用，已自动切换离线语音（${fb.label}）`)
                }
                await speakViaNative(chunkObj.text, fb.nativeVoice, chosenRate, runId, (r) =>
                  updateWeightProgress(startWeight, spanWeight, r),
                ).catch(() => {})
              } else {
                setTtsNotice('当前环境无可用语音包，请在 Windows 设置中安装中文语音')
                stopTts()
                return
              }
            }
          }
        }

        if (ttsRunIdRef.current !== runId) return
        setTtsState('idle')
        setTtsParaIdx(-1)
        ttsSourceRef.current = null
        setTtsSource(null)
        if (sleepModeRef.current === 'chapter') {
          setSleepMode('off')
          setTtsNotice('本章朗读完毕，已按「读完本章」定时停止')
          return
        }
        if (ttsAutoNext && viewingKeyRef.current === targetKey && nextChapter) {
          autoStartNextRef.current = true
          selectChapter(nextChapter, true)
        }
      }

      void run()
    },
    [
      parsed,
      activeBookId,
      activeBook,
      meta?.title,
      selectedChapter,
      stopTts,
      activeVoice,
      cloudTtsConfig,
      ttsRate,
      voices,
      playAudioEl,
      speakViaNative,
      ttsAutoNext,
      nextChapter,
      selectChapter,
    ],
  )

  const persistLastPlayback = useCallback(
    (rec: LastPlaybackRecord) => {
      setLastPlayback(rec)
      try {
        localStorage.setItem('pl.novel.lastPlayback', JSON.stringify(rec))
      } catch {
        /* ignore */
      }
      saveLastPlaybackShell(rec)
    },
    [],
  )

  // 启动时向桌面壳查询独立播放器的最新进度与运行状态，并实时同步播放高亮
  useEffect(() => {
    if (!hasWebView()) return
    queryLastPlaybackShell()
    return onShellMessage((m) => {
      if (m.t === 'player-progress') {
        const rec = m.record as LastPlaybackRecord | null | undefined
        if (!rec || typeof rec.chapterNum !== 'number' || typeof rec.paraIdx !== 'number' || !rec.bookTitle) return
        setLastPlayback((prev) => {
          if (prev && prev.updatedAt >= (rec.updatedAt || 0)) return prev
          try {
            localStorage.setItem('pl.novel.lastPlayback', JSON.stringify(rec))
          } catch {
            /* ignore */
          }
          if (rec.kind === 'book' && rec.bookId && rec.chapterNum > 0) {
            saveBookProgress(rec.bookId, { lastChapter: rec.chapterNum, lastPara: rec.paraIdx })
          }
          return rec
        })
        return
      }
      if (m.t === 'player-state') {
        const running = Boolean(m.running)
        const rec = m.record as (LastPlaybackRecord & { playing?: boolean; paused?: boolean }) | null | undefined
        if (!running) {
          // 刚移交独立进程启动的 2 秒窗口内忽略尚未拉起时的 running:false 竞态回报
          if (Date.now() - lastHandoffAtRef.current < 2000) return
          setTtsState('idle')
          setTtsParaIdx(-1)
          return
        }
        lastHandoffAtRef.current = 0
        if (rec && typeof rec.paraIdx === 'number' && rec.bookTitle) {
          if (typeof rec.paused === 'boolean' || typeof rec.playing === 'boolean' || typeof rec.loading === 'boolean') {
            const nextState = rec.paused ? 'paused' : rec.loading ? 'loading' : rec.playing === false ? 'idle' : 'playing'
            setTtsState(nextState)
            if (nextState !== 'idle') setTtsOpen(true)
          }
          setTtsParaIdx(rec.paraIdx)
          if (typeof rec.voiceId === 'string' && rec.voiceId.trim()) {
            const vid = rec.voiceId.trim()
            setVoiceId((prev) => {
              if (prev === vid) return prev
              try {
                localStorage.setItem('pl.novel.ttsVoice', vid)
              } catch {
                /* ignore */
              }
              return vid
            })
          }
          if (typeof rec.autoNext === 'boolean') {
            setTtsAutoNext(rec.autoNext)
          }
          if (typeof rec.sleepMode === 'string') {
            const sm = rec.sleepMode as SleepMode
            if (sm === 'off' || sm === 'chapter' || sm === '15' || sm === '30' || sm === '60') {
              setSleepMode(sm)
              if (sm === 'off' || sm === 'chapter') {
                setSleepEndAt(null)
                setSleepLeftSec(0)
              } else if (typeof rec.sleepEndAt === 'number' && rec.sleepEndAt > Date.now()) {
                setSleepEndAt(rec.sleepEndAt)
                setSleepLeftSec(Math.max(0, Math.ceil((rec.sleepEndAt - Date.now()) / 1000)))
              }
            }
          }
          setLastPlayback(rec)
          try {
            localStorage.setItem('pl.novel.lastPlayback', JSON.stringify(rec))
          } catch {
            /* ignore */
          }
          if (rec.kind === 'book' && rec.bookId && rec.chapterNum > 0) {
            saveBookProgress(rec.bookId, { lastChapter: rec.chapterNum, lastPara: rec.paraIdx })
          }
          const sameTarget =
            ttsSourceRef.current &&
            ttsSourceRef.current.chapterNum === rec.chapterNum &&
            ttsSourceRef.current.bookTitle === rec.bookTitle
          if (!sameTarget) {
            const synthSrc = {
              bookId: rec.kind === 'book' ? (rec.bookId ?? null) : null,
              novelDir: rec.novelDir,
              bookTitle: rec.bookTitle,
              chapterNum: rec.chapterNum,
              chapterTitle: rec.chapterTitle || `第 ${rec.chapterNum} 章`,
              paragraphs: [],
            }
            ttsSourceRef.current = synthSrc
            setTtsSource(synthSrc)
          }
        }
      }
    })
  }, [saveBookProgress])

  // 当阅读区正文加载就绪且与独立播放器当前章一致时，自动补全 ttsSource.paragraphs（修复重开面板或跨章连播后段落总数与歌词丢失）
  useEffect(() => {
    if (!parsed?.paragraphs?.length || !selectedChapter) return
    const cur = ttsSourceRef.current
    if (!cur) return
    const sameBook = cur.bookId ? cur.bookId === activeBookId : !activeBookId
    if (!sameBook || cur.chapterNum !== selectedChapter.num) return
    if (cur.paragraphs.length === parsed.paragraphs.length) return
    const hydrated = {
      ...cur,
      chapterTitle: selectedChapter.title || parsed.title || cur.chapterTitle,
      paragraphs: parsed.paragraphs,
    }
    ttsSourceRef.current = hydrated
    setTtsSource(hydrated)
  }, [parsed, selectedChapter, activeBookId, ttsSource])

  // 朗读段落推进时节流保存正在朗读书籍/工程的段落进度（桌面端由独立进程维护 last-playback.json，避免前端覆写冲掉 paused/playing 状态）
  useEffect(() => {
    if (!ttsSource || ttsParaIdx < 0 || !ttsSource.chapterNum) return
    const bid = ttsSource.bookId
    const chNum = ttsSource.chapterNum
    const rec: LastPlaybackRecord = {
      kind: bid ? 'book' : 'novel',
      ...(bid ? { bookId: bid } : {}),
      ...(ttsSource.novelDir ? { novelDir: ttsSource.novelDir } : {}),
      bookTitle: ttsSource.bookTitle,
      chapterNum: chNum,
      chapterTitle: ttsSource.chapterTitle,
      paraIdx: ttsParaIdx,
      totalParas: ttsSource.paragraphs.length,
      rate: ttsRate,
      voiceId: activeVoice?.id || voiceId,
      updatedAt: Date.now(),
    }
    const timer = window.setTimeout(() => {
      if (hasWebView()) {
        // 桌面端仅同步书架云进度，不覆写独立播放器维护的 last-playback.json
        if (bid) saveBookProgress(bid, { lastChapter: chNum, lastPara: ttsParaIdx })
      } else {
        persistLastPlayback(rec)
        if (bid) saveBookProgress(bid, { lastChapter: chNum, lastPara: ttsParaIdx })
      }
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [ttsSource, ttsParaIdx, ttsRate, activeVoice?.id, voiceId, persistLastPlayback, saveBookProgress])

  const currentChapterBookmarked = useMemo(() => {
    if (!activeBook || !selectedChapter) return false
    return (activeBook.bookmarks ?? []).some((b) => b.chapter === selectedChapter.num)
  }, [activeBook, selectedChapter])

  const toggleBookmark = useCallback(() => {
    if (!activeBook || !selectedChapter) return
    const list = [...(activeBook.bookmarks ?? [])]
    const idx = list.findIndex((b) => b.chapter === selectedChapter.num)
    if (idx >= 0) {
      list.splice(idx, 1)
    } else {
      const excerpt = parsed?.paragraphs.find((p) => p.kind === 'p')?.text.slice(0, 60) || selectedChapter.title
      list.unshift({
        id: `bm-${Date.now()}`,
        chapter: selectedChapter.num,
        chapterTitle: selectedChapter.title,
        paraIdx: ttsParaIdx >= 0 ? ttsParaIdx : undefined,
        excerpt,
        createdAt: Date.now(),
      })
    }
    saveBookProgress(activeBook.id, { bookmarks: list })
  }, [activeBook, selectedChapter, parsed, ttsParaIdx, saveBookProgress])

  const removeBookmark = useCallback(
    (bmId: string) => {
      if (!activeBook) return
      const next = (activeBook.bookmarks ?? []).filter((b) => b.id !== bmId)
      saveBookProgress(activeBook.id, { bookmarks: next })
    },
    [activeBook, saveBookProgress],
  )

  // 自动连播：切到下一章且正文加载完毕后自动从第 0 段续读
  useEffect(() => {
    if (!autoStartNextRef.current) return
    if (effectivePreview?.loading || !parsed || !selectedChapter) return
    if (effectivePreview?.chapter !== selectedChapter.num) return
    autoStartNextRef.current = false
    startTtsFrom(0)
  }, [effectivePreview?.loading, effectivePreview?.chapter, parsed, selectedChapter, startTtsFrom])

  // 独立播放器点击「⤢」进入沉浸式阅读界面：记录目标书/章/段（不打断正在播放的音频）
  useEffect(() => {
    if (!immersiveLaunch || immersiveLaunch.seq <= pendingImmersiveSeqRef.current) return
    pendingImmersiveSeqRef.current = immersiveLaunch.seq
    setShelfViewOpen(false)
    setTab('chapters')
    setShowRaw(false)
    setImmersive(true)
    setTtsOpen(true)
    const rec = immersiveLaunch.record ?? lastPlayback
    if (!rec || !rec.chapterNum) return
    pendingImmersiveViewRef.current = {
      kind: rec.kind === 'book' ? 'book' : 'novel',
      bookId: rec.kind === 'book' ? (rec.bookId ?? null) : null,
      novelDir: rec.novelDir,
      chapterNum: rec.chapterNum,
      paraIdx: Math.max(0, rec.paraIdx ?? 0),
    }
  }, [immersiveLaunch, lastPlayback])

  // 当书架或工程元数据加载就绪后，切换到独立播放器正在朗读的书与章节
  useEffect(() => {
    const req = pendingImmersiveViewRef.current
    if (!req) return
    if (req.kind === 'book' && req.bookId) {
      const book = books.find((b) => b.id === req.bookId)
      if (!book) return
      pendingImmersiveViewRef.current = null
      setShelfViewOpen(false)
      setTab('chapters')
      setShowRaw(false)
      setImmersive(true)
      setActiveBookId(req.bookId)
      const ch = book.chapters.find((c) => c.num === req.chapterNum) ?? book.chapters[0]
      if (ch) {
        setSelectedChapter({ num: ch.num, id: ch.id, title: ch.title, volume: 'txt', storyTime: '', status: 'committed', words: ch.chars, relPath: '' })
        loadBookChapter(req.bookId, ch.num)
        pendingImmersiveScrollRef.current = { bookId: req.bookId, chapterNum: ch.num, paraIdx: req.paraIdx }
      }
      return
    }
    if (req.kind === 'novel') {
      if (req.novelDir && report?.novelDir && report.novelDir.toLowerCase() !== req.novelDir.toLowerCase()) {
        onSelectProject?.(req.novelDir)
        return
      }
      if (!report?.chapters?.length) return
      pendingImmersiveViewRef.current = null
      setShelfViewOpen(false)
      setTab('chapters')
      setShowRaw(false)
      setImmersive(true)
      setActiveBookId(null)
      const ch = report.chapters.find((c) => c.num === req.chapterNum) ?? report.chapters[0]
      if (ch) {
        setSelectedChapter(ch)
        onReadChapter(ch.num)
        pendingImmersiveScrollRef.current = { bookId: null, chapterNum: ch.num, paraIdx: req.paraIdx }
      }
    }
  }, [books, report?.novelDir, report?.chapters, loadBookChapter, onSelectProject, onReadChapter, immersiveLaunch])

  // 沉浸式阅读目标章节正文加载完毕后，平滑滚动定位到当前正在朗读的段落
  useEffect(() => {
    const req = pendingImmersiveScrollRef.current
    if (!req) return
    if (req.bookId !== (activeBookId ?? null)) return
    if (effectivePreview?.loading || !parsed || !selectedChapter) return
    if (effectivePreview?.chapter !== req.chapterNum || selectedChapter.num !== req.chapterNum) return
    pendingImmersiveScrollRef.current = null
    const safeIdx = Math.max(0, Math.min(req.paraIdx, Math.max(0, parsed.paragraphs.length - 1)))
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        paraRefs.current.get(safeIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    })
  }, [activeBookId, effectivePreview?.loading, effectivePreview?.chapter, parsed, selectedChapter])

  // 一键恢复上次播放位置：目标书籍/章节加载完毕后自动定位段落并开始朗读
  useEffect(() => {
    const req = pendingResumeRef.current
    if (!req) return
    if (req.bookId !== (activeBookId ?? null)) return
    if (effectivePreview?.loading || !parsed || !selectedChapter) return
    if (effectivePreview?.chapter !== req.chapterNum || selectedChapter.num !== req.chapterNum) return
    pendingResumeRef.current = null
    const safeIdx = Math.max(0, Math.min(req.paraIdx, Math.max(0, parsed.paragraphs.length - 1)))
    setTab('chapters')
    setShowRaw(false)
    setImmersive(true)
    startTtsFrom(safeIdx)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        paraRefs.current.get(safeIdx)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    })
  }, [activeBookId, effectivePreview?.loading, effectivePreview?.chapter, parsed, selectedChapter, startTtsFrom])

  const resumeLastPlayback = useCallback(() => {
    if (!lastPlayback) return
    const targetBookId = lastPlayback.kind === 'book' ? (lastPlayback.bookId ?? null) : null
    pendingResumeRef.current = {
      bookId: targetBookId,
      novelDir: lastPlayback.novelDir,
      chapterNum: lastPlayback.chapterNum,
      paraIdx: lastPlayback.paraIdx,
    }
    setShelfViewOpen(false)
    setTab('chapters')
    setShowRaw(false)
    setImmersive(true)
    if (targetBookId) {
      const book = books.find((b) => b.id === targetBookId)
      if (!book) {
        pendingResumeRef.current = null
        setBookNotice(`未找到上次播放的书籍《${lastPlayback.bookTitle}》`)
        return
      }
      setActiveBookId(targetBookId)
      const ch = book.chapters.find((c) => c.num === lastPlayback.chapterNum) ?? book.chapters[0]
      if (ch) {
        setSelectedChapter({ num: ch.num, id: ch.id, title: ch.title, volume: 'txt', storyTime: '', status: 'committed', words: ch.chars, relPath: '' })
        loadBookChapter(targetBookId, ch.num)
      }
    } else {
      setActiveBookId(null)
      if (lastPlayback.novelDir && report?.novelDir?.toLowerCase() !== lastPlayback.novelDir.toLowerCase()) {
        onSelectProject?.(lastPlayback.novelDir)
      }
      const ch = report?.chapters.find((c) => c.num === lastPlayback.chapterNum)
      if (ch) setSelectedChapter(ch)
      onReadChapter(lastPlayback.chapterNum)
    }
  }, [lastPlayback, books, loadBookChapter, onSelectProject, report?.novelDir, report?.chapters, onReadChapter])

  const togglePlayPause = () => {
    if (ttsState === 'idle') {
      let resumeIdx = ttsParaIdx >= 0 ? ttsParaIdx : 0
      if (resumeIdx === 0 && selectedChapter && parsed && parsed.paragraphs.length > 0) {
        if (activeBook && activeBook.lastChapter === selectedChapter.num && typeof activeBook.lastPara === 'number' && activeBook.lastPara > 0) {
          resumeIdx = Math.min(activeBook.lastPara, parsed.paragraphs.length - 1)
        } else if (
          lastPlayback &&
          lastPlayback.chapterNum === selectedChapter.num &&
          ((activeBookId && lastPlayback.bookId === activeBookId) || (!activeBookId && lastPlayback.kind === 'novel')) &&
          lastPlayback.paraIdx > 0
        ) {
          resumeIdx = Math.min(lastPlayback.paraIdx, parsed.paragraphs.length - 1)
        }
      }
      void startReadingWithAutoBridge(resumeIdx)
      return
    }
    if (hasWebView()) {
      // 不做乐观翻转，等待独立播放器写回 player-state 后同步真实状态，避免进程已退出/启动中导致界面脱节
      sendStandalonePlayerCmd('toggle')
      return
    }
    if (ttsState === 'loading') {
      // 网页端缓冲中点击暂停：中止本次等待并进入 paused，点继续时从当前段恢复
      ttsRunIdRef.current += 1
      pausedDuringLoadingRef.current = true
      setTtsState('paused')
      return
    }
    if (ttsState === 'playing') {
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause()
      } else {
        window.speechSynthesis?.pause()
      }
      setTtsState('paused')
      if (ttsSource && ttsParaIdx >= 0 && ttsSource.chapterNum) {
        const rec: LastPlaybackRecord = {
          kind: ttsSource.bookId ? 'book' : 'novel',
          ...(ttsSource.bookId ? { bookId: ttsSource.bookId } : {}),
          ...(ttsSource.novelDir ? { novelDir: ttsSource.novelDir } : {}),
          bookTitle: ttsSource.bookTitle,
          chapterNum: ttsSource.chapterNum,
          chapterTitle: ttsSource.chapterTitle,
          paraIdx: ttsParaIdx,
          totalParas: ttsSource.paragraphs.length,
          rate: ttsRate,
          voiceId: activeVoice?.id || voiceId,
          updatedAt: Date.now(),
        }
        persistLastPlayback(rec)
        if (ttsSource.bookId) saveBookProgress(ttsSource.bookId, { lastChapter: ttsSource.chapterNum, lastPara: ttsParaIdx })
      }
      return
    }
    if (ttsState === 'paused') {
      if (pausedVoiceChangedRef.current || pausedDuringLoadingRef.current) {
        pausedVoiceChangedRef.current = false
        pausedDuringLoadingRef.current = false
        startTtsFrom(Math.max(0, ttsParaIdx), { keepSource: true })
        return
      }
      if (ttsAudioRef.current) {
        void ttsAudioRef.current.play()
      } else {
        window.speechSynthesis?.resume()
      }
      setTtsState('playing')
    }
  }

  const handleVoiceChange = (nextId: string) => {
    setVoiceId(nextId)
    setTtsMenu(null)
    try {
      localStorage.setItem('pl.novel.ttsVoice', nextId)
    } catch {
      /* ignore */
    }
    if (ttsState === 'playing' || ttsState === 'paused' || ttsState === 'loading') {
      const chosen = pickDefaultVoice(voices, nextId, { cloudConfigured: cloudTtsConfig.configured })
      if (chosen?.group === 'cloud' && !cloudTtsConfig.configured) {
        setTtsOpen(true)
        setTtsNotice('尚未配置在线语音 API Key，请先填写服务商地址与 Key')
        setTtsConfigModalOpen(true)
        return
      }
      // 桌面壳模式下直接发 voice: 指令给独立播放器（重开面板/跨章后也生效，且天然保留 paused 状态不自动恢复）
      if (hasWebView()) {
        sendStandalonePlayerCmd(`voice:${nextId}`)
        return
      }
      // 网页端暂停时切换音色：仅记住新音色，保持暂停不自动恢复，待点继续时生效
      if (ttsState === 'paused') {
        pausedVoiceChangedRef.current = true
        return
      }
      const idx = Math.max(0, ttsParaIdx)
      startTtsFrom(idx, { voiceId: nextId, keepSource: true })
    }
  }

  const handleRateChange = (nextRate: number) => {
    setTtsRate(nextRate)
    ttsRateRef.current = nextRate
    setTtsMenu(null)
    try {
      localStorage.setItem('pl.novel.ttsRate', String(nextRate))
    } catch {
      /* ignore */
    }
    if (ttsState === 'playing' || ttsState === 'paused' || ttsState === 'loading') {
      // 桌面壳模式下统一由独立进程 PackLeaderPlayer.exe 播放，实时原地变速
      if (hasWebView()) {
        sendStandalonePlayerCmd(`rate:${nextRate}`)
        return
      }
      // 网页端后端音频（Cloud/SAPI/Edge）统一按基准语速实时计算 playbackRate，0 延迟原地无缝变速不断句
      if (ttsAudioRef.current) {
        const baseRate = Number(ttsAudioRef.current.dataset.plBaseRate || '1') || 1
        ttsAudioRef.current.playbackRate = Math.max(0.5, Math.min(3.0, nextRate / baseRate))
        return
      }
      if (ttsState === 'paused') return
      const idx = Math.max(0, ttsParaIdx)
      startTtsFrom(idx, { rate: nextRate, keepSource: true })
    }
  }

  const handleInstallSapiAdapter = async (autoPlayIdx?: number): Promise<string | null> => {
    if (installingSapi) return null
    setInstallingSapi(true)
    setTtsMenu(null)
    setTtsNotice('正在检查并从更新服务器下载 Win11 语音桥接组件 (v0.2.11)…')
    const res = await requestInstallSapiAdapter((msg) => setTtsNotice(msg))
    setInstallingSapi(false)
    if (res.ok) {
      setSapiVoices(res.sapiVoices)
      if (res.sapiVoices.length > 0) {
        setNeedsSapiBridge(false)
        const list = listReaderVoices(res.sapiVoices)
        setVoices(list)
        const firstSapi = res.sapiVoices[0]!.id
        setVoiceId(firstSapi)
        try {
          localStorage.setItem('pl.novel.ttsVoice', firstSapi)
        } catch {
          /* ignore */
        }
        setTtsNotice(res.message || 'Win11 本机离线自然音色已启用')
        if (typeof autoPlayIdx === 'number') {
          startTtsFrom(autoPlayIdx, { voiceId: firstSapi })
        }
        return firstSapi
      }
      setTtsNotice(res.message || 'Win11 本机离线自然音色已启用')
      if (typeof autoPlayIdx === 'number') startTtsFrom(autoPlayIdx)
      return null
    }
    setTtsNotice(`启用失败：${res.message}`)
    if (typeof autoPlayIdx === 'number') startTtsFrom(autoPlayIdx)
    return null
  }

  /** 点击朗读时：若检测到本机已装 Win11 自然语音但尚未注册桥接，自动按需下载并注册；已注册过则直接秒播 */
  const startReadingWithAutoBridge = async (startIdx: number) => {
    if (needsSapiBridge && !autoBridgeTriedRef.current) {
      autoBridgeTriedRef.current = true
      await handleInstallSapiAdapter(startIdx)
      return
    }
    startTtsFrom(startIdx)
  }

  const openTtsConfigModal = () => {
    setTtsMenu(null)
    const srcList: CloudTtsProviderView[] =
      cloudTtsConfig.providers && cloudTtsConfig.providers.length > 0
        ? cloudTtsConfig.providers
        : [
            {
              id: cloudTtsConfig.activeProvider || 'deepseek',
              name: cloudTtsConfig.protocol === 'doubao' ? '豆包语音' : cloudTtsConfig.protocol === 'deepseek' ? 'DeepSeek' : '自定义服务',
              protocol: cloudTtsConfig.protocol,
              endpoint: cloudTtsConfig.endpoint || 'https://api.deepseek.com/v1/tools/tts',
              hasApiKey: cloudTtsConfig.hasApiKey,
              apiKeyMasked: cloudTtsConfig.apiKeyMasked,
              model: cloudTtsConfig.model || '',
              voices: cloudTtsConfig.voices || '',
            },
          ]
    setTtsCfgDrafts(srcList.map((p) => ({ ...p, newApiKey: '' })))
    setTtsCfgActiveId(
      srcList.some((p) => p.id === cloudTtsConfig.activeProvider)
        ? cloudTtsConfig.activeProvider
        : srcList[0]!.id,
    )
    setTtsCfgError('')
    setTtsCfgTestResult(null)
    setTtsConfigModalOpen(true)
  }

  const handleTestCloudTts = async () => {
    const activeDraft = ttsCfgDrafts.find((p) => p.id === ttsCfgActiveId) ?? ttsCfgDrafts[0]
    if (!activeDraft || ttsCfgTesting) return
    if (!activeDraft.endpoint.trim()) {
      setTtsCfgTestResult({ ok: false, msg: '请先填写服务商接口地址（Endpoint）' })
      return
    }
    if (!activeDraft.hasApiKey && !activeDraft.newApiKey.trim()) {
      setTtsCfgTestResult({ ok: false, msg: '请先填写 API Key 再测试' })
      return
    }
    if (testAudioRef.current) {
      try {
        testAudioRef.current.pause()
      } catch {
        /* ignore */
      }
      testAudioRef.current = null
    }
    setTtsCfgTesting(true)
    setTtsCfgTestResult(null)
    const res = await testCloudTtsConfig({
      providerId: activeDraft.id,
      endpoint: activeDraft.endpoint.trim(),
      ...(activeDraft.newApiKey.trim() ? { apiKey: activeDraft.newApiKey.trim() } : {}),
      protocol: activeDraft.protocol,
      model: activeDraft.model.trim(),
      voices: activeDraft.voices.trim(),
    })
    setTtsCfgTesting(false)
    if (!res.ok || !res.dataUrl) {
      setTtsCfgTestResult({ ok: false, msg: res.error || '试听失败' })
      return
    }
    const kb = Math.max(1, Math.round((res.bytes ?? 0) / 1024))
    setTtsCfgTestResult({ ok: true, msg: `✓ 连接成功（${kb} KB 音频），正在播放试听…` })
    try {
      const audio = new Audio(res.dataUrl)
      testAudioRef.current = audio
      audio.onended = () => {
        if (testAudioRef.current === audio) testAudioRef.current = null
      }
      await audio.play()
    } catch {
      setTtsCfgTestResult({ ok: true, msg: `✓ 接口对接成功（已返回 ${kb} KB 音频）` })
    }
  }

  const handleQuickSwitchCloudProvider = async (providerId: string) => {
    if (!providerId || providerId === cloudTtsConfig.activeProvider) return
    const list = cloudTtsConfig.providers ?? []
    if (!list.length) return
    const res = await saveCloudTtsConfig({
      activeProvider: providerId,
      providers: list.map((p) => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        endpoint: p.endpoint,
        model: p.model,
        voices: p.voices,
      })),
    })
    if (!res.ok) return
    if (res.cloudConfig) setCloudTtsConfig(res.cloudConfig)
    if (res.cloudVoices) {
      setCloudTtsVoices(res.cloudVoices)
      const nextVoices = listReaderVoices(sapiVoices, res.cloudVoices)
      setVoices(nextVoices)
      if (res.cloudConfig?.configured && res.cloudVoices.length > 0) {
        const nextId = res.cloudVoices[0]!.id
        setVoiceId(nextId)
        try {
          localStorage.setItem('pl.novel.ttsVoice', nextId)
        } catch {
          /* ignore */
        }
        if (ttsState === 'playing' || ttsState === 'loading') {
          startTtsFrom(Math.max(0, ttsParaIdx), { voiceId: nextId, keepSource: true })
        }
      }
    }
  }

  const updateActiveTtsDraft = (patch: Partial<CloudTtsProviderView & { newApiKey: string }>) => {
    setTtsCfgDrafts((list) => list.map((p) => (p.id === ttsCfgActiveId ? { ...p, ...patch } : p)))
  }

  const addTtsProviderDraft = (preset: TtsProtocol) => {
    const id = `${preset}-${Date.now().toString(36).slice(-4)}`
    const item: CloudTtsProviderView & { newApiKey: string } =
      preset === 'doubao'
        ? {
            id,
            name: '豆包语音',
            protocol: 'doubao',
            endpoint: 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech',
            hasApiKey: false,
            apiKeyMasked: '',
            model: 'doubao-seed-tts-3.0',
            voices: '',
            newApiKey: '',
          }
        : preset === 'deepseek'
          ? {
              id,
              name: 'DeepSeek',
              protocol: 'deepseek',
              endpoint: 'https://api.deepseek.com/v1/tools/tts',
              hasApiKey: false,
              apiKeyMasked: '',
              model: '',
              voices: '',
              newApiKey: '',
            }
          : {
              id,
              name: 'OpenAI 兼容',
              protocol: 'openai',
              endpoint: 'https://api.openai.com/v1/audio/speech',
              hasApiKey: false,
              apiKeyMasked: '',
              model: 'tts-1',
              voices: '',
              newApiKey: '',
            }
    setTtsCfgDrafts((list) => [...list, item])
    setTtsCfgActiveId(id)
    setTtsCfgError('')
  }

  const removeActiveTtsDraft = () => {
    if (ttsCfgDrafts.length <= 1) return
    const next = ttsCfgDrafts.filter((p) => p.id !== ttsCfgActiveId)
    setTtsCfgDrafts(next)
    setTtsCfgActiveId(next[0]!.id)
    setTtsCfgError('')
  }

  const handleSaveCloudTtsConfig = async () => {
    if (ttsCfgSaving) return
    const valid = ttsCfgDrafts.filter((p) => p.endpoint.trim())
    if (!valid.length) {
      setTtsCfgError('请至少填写一个有效的服务商接口地址')
      return
    }
    const activeId = valid.some((p) => p.id === ttsCfgActiveId) ? ttsCfgActiveId : valid[0]!.id
    setTtsCfgSaving(true)
    setTtsCfgError('')
    const res = await saveCloudTtsConfig({
      activeProvider: activeId,
      providers: valid.map((p) => ({
        id: p.id,
        name: p.name.trim() || p.id,
        protocol: p.protocol,
        endpoint: p.endpoint.trim(),
        ...(p.newApiKey.trim() ? { apiKey: p.newApiKey.trim() } : {}),
        model: p.model.trim(),
        voices: p.voices.trim(),
      })),
    })
    setTtsCfgSaving(false)
    if (!res.ok) {
      setTtsCfgError(res.error || '保存失败')
      return
    }
    if (res.cloudConfig) setCloudTtsConfig(res.cloudConfig)
    if (res.cloudVoices) {
      setCloudTtsVoices(res.cloudVoices)
      const list = listReaderVoices(sapiVoices, res.cloudVoices)
      setVoices(list)
      if (res.cloudConfig?.configured && res.cloudVoices.length > 0) {
        const nextId = res.cloudVoices[0]!.id
        setVoiceId(nextId)
        try {
          localStorage.setItem('pl.novel.ttsVoice', nextId)
        } catch {
          /* ignore */
        }
        if (ttsState === 'playing' || ttsState === 'loading') {
          startTtsFrom(Math.max(0, ttsParaIdx), { voiceId: nextId, keepSource: true })
        }
      }
    }
    setTtsConfigModalOpen(false)
    setTtsNotice('在线语音服务配置已保存')
  }

  const toggleAutoNext = () => {
    setTtsAutoNext((v) => {
      const next = !v
      try {
        localStorage.setItem('pl.novel.ttsAutoNext', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      if (hasWebView()) {
        sendStandalonePlayerCmd(`autonext:${next ? '1' : '0'}`)
      }
      return next
    })
  }

  const cloudVoicesList = useMemo(() => voices.filter((v) => v.group === 'cloud'), [voices])
  const neuralVoices = useMemo(() => voices.filter((v) => v.group === 'neural'), [voices])
  const offlineVoices = useMemo(() => voices.filter((v) => v.group === 'offline'), [voices])
  const otherVoices = useMemo(() => voices.filter((v) => v.group === 'other'), [voices])

  const activeTtsParagraphs = (ttsSource?.paragraphs?.length ? ttsSource.paragraphs : null) ?? parsed?.paragraphs ?? []
  const totalParas = activeTtsParagraphs.length
  const ttsProgressPct =
    totalParas > 0 && ttsParaIdx >= 0 ? Math.min(100, Math.round(((ttsParaIdx + 1) / totalParas) * 100)) : 0

  // 窗口缩放时自动把悬浮控制条夹回可视区域内
  useEffect(() => {
    if (!showMiniPlayer || !miniPos) return
    const clamp = () => {
      const el = miniRef.current
      const w = el?.offsetWidth ?? 260
      const h = el?.offsetHeight ?? 44
      setMiniPos((cur) => {
        if (!cur) return cur
        const nx = Math.max(8, Math.min(window.innerWidth - w - 8, cur.x))
        const ny = Math.max(8, Math.min(window.innerHeight - h - 8, cur.y))
        return nx === cur.x && ny === cur.y ? cur : { x: nx, y: ny }
      })
    }
    clamp()
    window.addEventListener('resize', clamp)
    return () => window.removeEventListener('resize', clamp)
  }, [showMiniPlayer, miniPos])

  const onMiniPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, select')) return
    const el = miniRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    miniDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: rect.left,
      origY: rect.top,
      moved: false,
    }
    const onMove = (ev: PointerEvent) => {
      const d = miniDragRef.current
      if (!d) return
      const dx = ev.clientX - d.startX
      const dy = ev.clientY - d.startY
      if (!d.moved && Math.hypot(dx, dy) < 4) return
      if (!d.moved) {
        d.moved = true
        setMiniDragging(true)
      }
      const w = el.offsetWidth || 260
      const h = el.offsetHeight || 44
      const nx = Math.max(8, Math.min(window.innerWidth - w - 8, d.origX + dx))
      const ny = Math.max(48, Math.min(window.innerHeight - h - 8, d.origY + dy))
      setMiniPos({ x: nx, y: ny })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const d = miniDragRef.current
      miniDragRef.current = null
      setMiniDragging(false)
      if (d?.moved) {
        const r = el.getBoundingClientRect()
        try {
          localStorage.setItem('pl.novel.miniPos', JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }))
        } catch {
          /* ignore */
        }
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // 桌面壳模式下所有离线与在线语音统一由独立进程 PackLeaderPlayer.exe 提供悬浮控制条与系统托盘
  const useNativeMini = hasWebView()
  const miniStatusText = `${
    ttsState === 'loading' ? '缓冲中' : ttsState === 'paused' ? '已暂停' : '播放中'
  }${totalParas > 0 && ttsParaIdx >= 0 ? ` · ${ttsParaIdx + 1}/${totalParas}` : ''}`
  const currentLyricText = (
    (ttsParaIdx >= 0 ? activeTtsParagraphs[ttsParaIdx]?.text : '') || ''
  )
    .replace(/\s+/g, ' ')
    .trim()
  const currentLyricModel = useMemo(() => buildParagraphLyricModel(currentLyricText), [currentLyricText])

  const handleMiniLyricBtn = useCallback(() => {
    if (miniShowLyric && webLyricLocked) {
      setWebLyricLocked(false)
      return
    }
    toggleMiniLyric()
  }, [miniShowLyric, webLyricLocked, toggleMiniLyric])

  // 桌面壳模式下统一由唯一独立进程 PackLeaderPlayer.exe 提供悬浮条与托盘，不再重复显示主程序内置 MiniPlayerForm
  useEffect(() => {
    if (!useNativeMini) return
    syncMiniPlayer({ visible: false })
  }, [useNativeMini])

  useEffect(() => {
    if (!useNativeMini) return
    return () => {
      syncMiniPlayer({ visible: false })
    }
  }, [useNativeMini])

  const handoffToStandaloneTray = useCallback(
    (startInTray: boolean) => {
      const src = ttsSourceRef.current
      if (!src || !src.paragraphs.length) return
      const curIdx = Math.max(0, ttsParaIdx)
      const voice = activeVoice?.id || voiceId || ''
      const engine: 'cloud' | 'sapi' = voice.startsWith('cloud:') ? 'cloud' : 'sapi'
      const rec: LastPlaybackRecord = {
        kind: src.bookId ? 'book' : 'novel',
        ...(src.bookId ? { bookId: src.bookId } : {}),
        ...(src.novelDir ? { novelDir: src.novelDir } : {}),
        bookTitle: src.bookTitle,
        chapterNum: src.chapterNum,
        chapterTitle: src.chapterTitle,
        paraIdx: curIdx,
        totalParas: src.paragraphs.length,
        rate: ttsRate,
        voiceId: voice,
        updatedAt: Date.now(),
      }
      persistLastPlayback(rec)
      if (src.bookId) saveBookProgress(src.bookId, { lastChapter: src.chapterNum, lastPara: curIdx })
      const ok = handoffStandalonePlayer({
        ...rec,
        voiceEngine: engine,
        paragraphs: src.paragraphs.map((p) => (p.kind === 'hr' ? '' : sanitizeTtsText(p.text))),
        autoNext: ttsAutoNext,
        sleepMode: sleepModeRef.current,
        sleepEndAt: sleepEndAtRef.current ?? 0,
        startInTray,
        showLyric: miniShowLyric,
      })
      if (ok) {
        stopTts()
        setMiniPlayerActive(false)
        syncMiniPlayer({ visible: false })
        onClose()
      }
    },
    [ttsParaIdx, activeVoice?.id, voiceId, ttsRate, miniShowLyric, persistLastPlayback, saveBookProgress, stopTts, onClose],
  )

  /** 进入后台播放：桌面壳下播放本身就在唯一独立进程 PackLeaderPlayer.exe 中运行，直接关闭看板即可（零卡顿零重载）；网页端沿用内置迷你条 */
  const enterBackgroundPlay = useCallback(() => {
    if (useNativeMini) {
      onClose()
      return
    }
    onMinimize?.()
  }, [useNativeMini, onClose, onMinimize])

  const miniHandlersRef = useRef({
    toggle: () => {},
    prev: () => {},
    next: () => {},
    rate: (_nextRate: number) => {},
    restore: () => {},
    detachTray: () => {},
    close: () => {},
  })
  miniHandlersRef.current = {
    toggle: togglePlayPause,
    rate: (nextRate: number) => {
      if (Number.isFinite(nextRate) && nextRate >= 0.5 && nextRate <= 3.0) {
        handleRateChange(nextRate)
      }
    },
    prev: () => {
      if (!prevChapter) return
      autoStartNextRef.current = ttsState === 'playing' || ttsState === 'loading'
      selectChapter(prevChapter, true)
    },
    next: () => {
      if (!nextChapter) return
      autoStartNextRef.current = ttsState === 'playing' || ttsState === 'loading'
      selectChapter(nextChapter, true)
    },
    restore: restoreToImmersive,
    detachTray: () => handoffToStandaloneTray(true),
    close: () => {
      stopTts()
      setMiniPlayerActive(false)
      if (minimized) onClose()
    },
  }

  useEffect(() => {
    if (!useNativeMini) return
    return onShellMessage((m) => {
      if (m.t !== 'mini-player-action') return
      const act = String(m.action ?? '')
      if (act === 'toggle') miniHandlersRef.current.toggle()
      else if (act === 'prev') miniHandlersRef.current.prev()
      else if (act === 'next') miniHandlersRef.current.next()
      else if (act === 'rate') {
        const next = Number(m.rate)
        if (Number.isFinite(next) && next >= 0.5 && next <= 3.0) {
          miniHandlersRef.current.rate(next)
        }
      }
      else if (act === 'restore') miniHandlersRef.current.restore()
      else if (act === 'detach-tray') miniHandlersRef.current.detachTray()
      else if (act === 'close') miniHandlersRef.current.close()
    })
  }, [useNativeMini])

  const miniStyle: React.CSSProperties | undefined = miniPos
    ? { left: `${miniPos.x}px`, top: `${miniPos.y}px`, right: 'auto', bottom: 'auto' }
    : undefined

  const webMiniPlayerEl =
    showMiniPlayer && !useNativeMini ? (
      <>
        <div
          ref={miniRef}
          className={`novel-mini-player${miniDragging ? ' dragging' : ''}`}
          style={miniStyle}
          role="region"
          aria-label="后台音频控制条"
          onPointerDown={onMiniPointerDown}
        >
        <div className="novel-mini-top">
          <div
            className="novel-mini-main"
            title="拖动移动位置；双击展开"
            onDoubleClick={restoreToImmersive}
          >
            <span className={`novel-mini-eq${ttsState === 'playing' ? ' playing' : ''}`} aria-hidden>
              <i />
              <i />
              <i />
            </span>
            <div className="novel-mini-info">
              <div className="novel-mini-sub mono">
                {ttsState === 'loading'
                  ? '缓冲中'
                  : ttsState === 'paused'
                    ? '已暂停'
                    : ttsState === 'idle'
                      ? '已停止'
                      : '播放中'}
                {totalParas > 0 && ttsParaIdx >= 0 ? ` · ${ttsParaIdx + 1}/${totalParas}` : ''}
              </div>
            </div>
          </div>

          <div className="novel-mini-controls">
            <button
              type="button"
              className="novel-mini-btn"
              disabled={!prevChapter}
              title="上一节"
              onClick={() => {
                if (!prevChapter) return
                autoStartNextRef.current = ttsState === 'playing' || ttsState === 'loading'
                selectChapter(prevChapter, true)
              }}
            >
              ‹
            </button>
            <button
              type="button"
              className="novel-mini-btn primary"
              title={ttsState === 'playing' ? '暂停' : '继续'}
              onClick={togglePlayPause}
            >
              {ttsState === 'playing' ? '⏸' : '▶'}
            </button>
            <button
              type="button"
              className="novel-mini-btn"
              disabled={!nextChapter}
              title="下一节"
              onClick={() => {
                if (!nextChapter) return
                autoStartNextRef.current = ttsState === 'playing' || ttsState === 'loading'
                selectChapter(nextChapter, true)
              }}
            >
              ›
            </button>
            <select
              className="novel-mini-rate"
              value={ttsRate}
              title="选择朗读速度"
              aria-label="选择朗读速度"
              onChange={(e) => handleRateChange(Number(e.target.value))}
            >
              {TTS_RATES.map((r) => (
                <option key={r} value={r}>
                  {r.toFixed(1)}x
                </option>
              ))}
            </select>
            <button
              type="button"
              className={`novel-mini-btn lyric-btn${miniShowLyric ? ' active' : ''}`}
              title={
                miniShowLyric && webLyricLocked
                  ? '桌面歌词已锁定穿透（点击解锁）'
                  : miniShowLyric
                    ? '隐藏独立歌词'
                    : '显示独立歌词'
              }
              aria-label={miniShowLyric ? '隐藏独立歌词' : '显示独立歌词'}
              aria-pressed={miniShowLyric}
              onClick={handleMiniLyricBtn}
            >
              <svg width="16" height="15" viewBox="0 0 16 15" fill="none" aria-hidden>
                <rect x="1.2" y="1.2" width="13.6" height="9.6" rx="2.4" stroke="currentColor" strokeWidth="1.35" />
                <line x1="4.2" y1="4.7" x2="11.8" y2="4.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                <line x1="4.2" y1="7.7" x2="9.3" y2="7.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                {miniShowLyric && <circle cx="8" cy="13.4" r="1.4" fill={webLyricLocked ? '#FBBF24' : '#60A5FA'} />}
              </svg>
            </button>
            <button
              type="button"
              className="novel-mini-btn"
              title="展开"
              onClick={restoreToImmersive}
            >
              ⤢
            </button>
            <button
              type="button"
              className="novel-mini-btn close"
              title="停止并关闭后台播放器"
              onClick={() => {
                stopTts()
                setMiniPlayerActive(false)
                if (minimized) onClose()
              }}
            >
              ×
            </button>
          </div>
        </div>

        <div className="novel-mini-progress">
          <div className="novel-mini-progress-fill" style={{ width: `${ttsProgressPct}%` }} />
        </div>
      </div>

      {miniShowLyric && (
        <FloatingLyricBar
          lines={currentLyricModel.lines}
          lineIdx={lyricFrame.lineIdx}
          lineProgress={lyricFrame.lineProgress}
          paraProgress={lyricFrame.paraProgress}
          fallbackText={currentLyricText}
          loading={ttsState === 'loading'}
          locked={webLyricLocked}
          onLockedChange={setWebLyricLocked}
          onClose={() => {
            setWebLyricLocked(false)
            toggleMiniLyric()
          }}
        />
      )}
      </>
    ) : null

  if (minimized) {
    return webMiniPlayerEl
  }

  return (
    <>
    <div
      className="settings-mask"
      onClick={() => {
        if ((ttsState !== 'idle' || miniPlayerActive) && onMinimize) onMinimize()
        else onClose()
      }}
    >
      <div className={`settings novel-modal${immersive ? ' immersive' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span className="novel-modal-heading">
            {shelfViewOpen
              ? '创作与阅读中心 · 全部书架'
              : activeBook
                ? `创作与阅读中心 · 《${activeBook.title}》`
                : '创作与阅读中心'}
            {immersive && selectedChapter && (
              <span className="novel-heading-sub">
                · {activeBook ? selectedChapter.title : `第 ${selectedChapter.num} 章 ${selectedChapter.title}`}
              </span>
            )}
          </span>
          <div className="usage-head-actions">
            {!immersive && !shelfViewOpen && !activeBook && report?.exists && (
              <div className="novel-head-group">
                <button
                  type="button"
                  className="novel-head-seg"
                  disabled={actionBusy}
                  onClick={onCheckAll}
                  title="对全书章节运行规则一致性检查"
                >
                  全书检查
                </button>
                <button
                  type="button"
                  className="novel-head-seg"
                  disabled={actionBusy}
                  onClick={() => onExport('md')}
                  title="合并导出全书为 Markdown"
                >
                  导出 MD
                </button>
                <button
                  type="button"
                  className="novel-head-seg"
                  disabled={actionBusy}
                  onClick={() => onExport('txt')}
                  title="合并导出全书为 TXT"
                >
                  导出 TXT
                </button>
              </div>
            )}
            {!immersive && !shelfViewOpen && !activeBook && report?.exists && enabled && (
              <button
                type="button"
                className="novel-primary-btn novel-head-cta"
                onClick={() => {
                  onWriteNext()
                  if (ttsState !== 'idle' && onMinimize) onMinimize()
                  else onClose()
                }}
                title={`在当前对话中按上下文包续写第 ${(meta?.currentChapter ?? 0) + 1} 章（沿用当前对话模型）`}
              >
                ✦ 写第 {(meta?.currentChapter ?? 0) + 1} 章
              </button>
            )}
            {!immersive && (
              <>
                <span className="novel-head-sep" aria-hidden />
                <div className="novel-head-group">
                  <button
                    type="button"
                    className="novel-head-seg"
                    disabled={syncBusyId === 'all'}
                    onClick={syncConfig.configured ? handleSyncAll : () => setSyncModalOpen(true)}
                    title={
                      syncConfig.configured
                        ? `一键同步创作工程、TXT 书籍与阅读进度（${syncConfig.autoSync ? '自动同步已开启' : '手动模式'}）`
                        : '配置 S3 / MinIO 服务器以启用云端上传与跨端同步'
                    }
                  >
                    {syncBusyId === 'all' ? '同步中…' : syncConfig.configured ? '☁️ 同步' : '☁️ 云同步'}
                  </button>
                  {syncConfig.configured && (
                    <button
                      type="button"
                      className="novel-head-seg icon-only"
                      onClick={() => setSyncModalOpen(true)}
                      title="配置 S3 / MinIO 云同步参数"
                    >
                      ⚙️
                    </button>
                  )}
                  <button
                    type="button"
                    className="novel-head-seg"
                    disabled={loading}
                    onClick={() => {
                      onRefresh()
                      if (syncConfig.configured && syncConfig.enabled) refreshCloudCatalog()
                    }}
                  >
                    {loading ? '刷新中…' : '刷新'}
                  </button>
                </div>
              </>
            )}
            {ttsState === 'idle' && lastPlayback && (
              <button
                type="button"
                className="novel-head-pill accent"
                onClick={resumeLastPlayback}
                title={`恢复上次朗读：《${lastPlayback.bookTitle}》第 ${lastPlayback.chapterNum} 章 · 第 ${lastPlayback.paraIdx + 1}/${Math.max(1, lastPlayback.totalParas)} 段`}
              >
                ▶ 续播
              </button>
            )}
            {ttsState !== 'idle' && (
              <>
                <span className="novel-head-sep" aria-hidden />
                <div className="novel-head-group">
                  <button
                    type="button"
                    className="novel-head-seg"
                    onClick={jumpToTtsPosition}
                    title={
                      ttsSource
                        ? `一键跳回正在朗读的位置：《${ttsSource.bookTitle}》第 ${ttsSource.chapterNum} 章`
                        : '一键跳回正在朗读的段落'
                    }
                  >
                    🎯 定位朗读
                  </button>
                  {(onMinimize || useNativeMini) && (
                    <button
                      type="button"
                      className="novel-head-seg playing"
                      onClick={enterBackgroundPlay}
                      title={
                        ttsSource
                          ? `正在朗读《${ttsSource.bookTitle}》· 切换为独立进程后台播放（主程序关闭仍持续播放）`
                          : '切换为独立进程后台播放（主程序关闭仍持续播放）'
                      }
                    >
                      {ttsSource && !isViewingTtsTarget ? '🔊 后台播放' : '▾ 后台播放'}
                    </button>
                  )}
                </div>
              </>
            )}
            {immersive && (
              <button type="button" className="usage-refresh-btn" onClick={() => setImmersive(false)}>
                返回看板
              </button>
            )}
            <button
              type="button"
              className="settings-close"
              onClick={() => {
                if ((ttsState !== 'idle' || miniPlayerActive) && onMinimize) onMinimize()
                else onClose()
              }}
              title={ttsState !== 'idle' || miniPlayerActive ? '收起看板（后台朗读控件继续保留）' : '关闭 (Esc)'}
            >
              ×
            </button>
          </div>
        </div>

        <div className={`settings-scroll usage-body novel-body${immersive ? ' immersive' : ''}`}>
          {!immersive && !shelfViewOpen && !activeBook && !enabled && report?.exists && (
            <div className="novel-banner">
              <span>当前未启用「长篇写作」插件，模型无法调用 novel 工具。</span>
              <button
                type="button"
                className="usage-refresh-btn"
                onClick={() => {
                  if (ttsState !== 'idle' && onMinimize) onMinimize()
                  else onClose()
                  onOpenSkills()
                }}
              >
                去插件设置开启
              </button>
            </div>
          )}

          {!immersive && actionFeedback && (
            <div className={`novel-feedback ${actionFeedback.kind}`}>
              <pre className="novel-feedback-pre">{actionFeedback.text}</pre>
            </div>
          )}

          {!immersive && syncProgress && (
            <div className="cs-sync-bar" role="status" aria-live="polite">
              <div className="cs-sync-bar-head">
                <span className="cs-sync-bar-label">☁️ {syncProgress.label}</span>
                <span className="cs-sync-bar-pct mono">{syncProgress.percent}%</span>
              </div>
              <div className="cs-sync-bar-track">
                <div className="cs-sync-bar-fill" style={{ width: `${Math.max(4, syncProgress.percent)}%` }} />
              </div>
            </div>
          )}

          {!immersive && bookNotice && (
            <div className="novel-banner">
              <span>{bookNotice}</span>
              <button type="button" className="usage-refresh-btn" onClick={() => setBookNotice('')}>
                知道了
              </button>
            </div>
          )}

          {!immersive && (
            <div className="novel-shelf-bar" role="tablist" aria-label="创作与阅读书架">
              <button
                type="button"
                className={`novel-shelf-chip${shelfViewOpen ? ' active' : ''}`}
                onClick={() => setShelfViewOpen((v) => !v)}
                title="查看所有本地与云端工程、TXT 书籍与文章"
              >
                📚 全部书架
                <span className="novel-shelf-meta mono">
                  {books.length + effectiveProjects.length}
                  {cloudBooks.length + cloudNovels.length > 0 ? `+☁️${cloudBooks.length + cloudNovels.length}` : ''}
                </span>
              </button>
              {effectiveProjects.slice(0, 6).map((proj) => {
                const isCurProj =
                  !shelfViewOpen &&
                  !activeBookId &&
                  Boolean(report?.novelDir && proj.novelDir.toLowerCase() === report.novelDir.toLowerCase())
                return (
                  <button
                    key={proj.novelDir}
                    type="button"
                    className={`novel-shelf-chip${isCurProj ? ' active' : ''}`}
                    title={`${proj.title} · ${proj.chapterCount} 章 · ${proj.novelDir}`}
                    onClick={() => openLocalProject(proj.novelDir)}
                  >
                    ✍️ 《{proj.title}》
                    <span className="novel-shelf-meta mono">{proj.chapterCount}章</span>
                  </button>
                )
              })}
              {books.slice(0, 8).map((b) => {
                const on = !shelfViewOpen && activeBookId === b.id
                return (
                  <div key={b.id} className={`novel-shelf-chip${on ? ' active' : ''}`}>
                    <button
                      type="button"
                      className="novel-shelf-chip-main"
                      onClick={() => {
                        setShelfViewOpen(false)
                        if (activeBookId === b.id) return
                        setActiveBookId(b.id)
                        setTab('chapters')
                        setSideMode('toc')
                        setTocFilter('')
                        setSearchHits([])
                        setSelectedChapter(null)
                      }}
                      title={`${b.title} · ${b.chapterCount} 章 · ${fmtWan(b.totalChars)}`}
                    >
                      {b.kind === 'article' ? '📝' : '📖'} 《{b.title}》
                      <span className="novel-shelf-meta mono">{b.chapterCount}章</span>
                    </button>
                    <button
                      type="button"
                      className="novel-shelf-del"
                      title="从书架移除"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleDeleteBook(b.id)
                      }}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
              <button
                type="button"
                className="novel-shelf-chip"
                disabled={importingBook}
                onClick={() => pickTxtBook()}
                title="从本地选择 .txt 电子书或 .md 文章导入（支持多选）"
              >
                {importingBook ? '导入中…' : '＋ 导入 TXT / 文章'}
              </button>
            </div>
          )}

          {shelfViewOpen && !immersive ? (
            <UnifiedShelfView
              localProjects={effectiveProjects}
              activeNovelDir={report?.novelDir}
              localBooks={books}
              cloudBooks={cloudBooks}
              cloudNovels={cloudNovels}
              syncConfig={syncConfig}
              syncBusyId={syncBusyId}
              onOpenProject={openLocalProject}
              onOpenBook={(bookId) => {
                setShelfViewOpen(false)
                setActiveBookId(bookId)
                setTab('chapters')
                setSideMode('toc')
                setSelectedChapter(null)
              }}
              onImportLocal={() => pickTxtBook()}
              onRenameBook={handleRenameBook}
              onDeleteLocalBook={handleDeleteBook}
              onUploadNovel={handleUploadNovel}
              onPullNovel={handlePullNovel}
              onUploadBook={handleUploadBook}
              onDownloadBook={handleDownloadBook}
              onDeleteCloudBook={handleDeleteCloudBook}
              onSyncAll={handleSyncAll}
              onOpenSyncConfig={() => setSyncModalOpen(true)}
            />
          ) : loading && !report && !activeBook ? (
            <div className="usage-empty-state">正在读取创作与阅读中心…</div>
          ) : !activeBook && (!report?.exists || !meta) ? (
            <UnifiedShelfView
              localProjects={effectiveProjects}
              activeNovelDir={report?.novelDir}
              localBooks={books}
              cloudBooks={cloudBooks}
              cloudNovels={cloudNovels}
              syncConfig={syncConfig}
              syncBusyId={syncBusyId}
              onOpenProject={openLocalProject}
              onOpenBook={(bookId) => {
                setShelfViewOpen(false)
                setActiveBookId(bookId)
                setTab('chapters')
                setSideMode('toc')
                setSelectedChapter(null)
              }}
              onImportLocal={() => pickTxtBook()}
              onRenameBook={handleRenameBook}
              onDeleteLocalBook={handleDeleteBook}
              onUploadNovel={handleUploadNovel}
              onPullNovel={handlePullNovel}
              onUploadBook={handleUploadBook}
              onDownloadBook={handleDownloadBook}
              onDeleteCloudBook={handleDeleteCloudBook}
              onSyncAll={handleSyncAll}
              onOpenSyncConfig={() => setSyncModalOpen(true)}
            />
          ) : (
            <>
              {!immersive && !activeBook && report?.exists && meta && (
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
                          {meta.genreStyle && meta.genreStyle !== 'general' && (
                            <span className="novel-tag accent">{GENRE_STYLE_LABEL[meta.genreStyle] ?? meta.genreStyle}</span>
                          )}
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
                      <span className="novel-kpi-chip">章节 <b>{report.chapterCount}</b>（已提交 {report.committedCount}）</span>
                      <span className="novel-kpi-chip">人物 <b>{report.characters.length}</b> 位</span>
                      <span className="novel-kpi-chip">
                        伏笔 未收 <b>{report.openThreads}</b> / {report.threads.length}
                        {report.overdueThreads.length > 0 && (
                          <strong className="novel-overdue-badge"> · {report.overdueThreads.length} 到期</strong>
                        )}
                      </span>
                      {report.quality && (
                        <span className="novel-kpi-chip">
                          审校均分 <b>{report.quality.avg}</b>
                          {report.quality.trend === 'up' ? ' ↑' : report.quality.trend === 'down' ? ' ↓' : ' →'}
                          {report.quality.latest
                            ? `（最新 ${report.quality.latest.chapter} ${report.quality.latest.score}/${report.quality.latest.maxScore}）`
                            : ''}
                        </span>
                      )}
                      {chapters.length > 0 && (
                        <button
                          type="button"
                          className="novel-chart-toggle"
                          onClick={() => setShowChart((v) => !v)}
                        >
                          {showChart ? '收起字数图 ▴' : '展开字数图 ▾'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 紧凑字数分布条形图（限制单柱最大宽度，不再铺成大蓝块） */}
                  {showChart && recentChapters.length > 0 && (
                    <section className="usage-section novel-chart-section">
                      <div className="usage-section-head">
                        <span className="usage-section-title">最近章节字数</span>
                        <span className="usage-section-meta">最近 {recentChapters.length} 章 · 点击柱条直达阅读</span>
                      </div>
                      <div className="novel-bars">
                        {recentChapters.map((c) => {
                          const h = maxChWords > 0 ? Math.max(14, Math.round((c.words / maxChWords) * 100)) : 14
                          const active = selectedChapter?.id === c.id
                          return (
                            <button
                              key={c.id}
                              type="button"
                              className={`novel-bar-item${active ? ' active' : ''}`}
                              title={`${c.id} 《${c.title}》\n${c.words.toLocaleString()} 字 · ${c.status}`}
                              onClick={() => {
                                setTab('chapters')
                                selectChapter(c)
                              }}
                            >
                              <span className="novel-bar-val mono">{fmtShortWords(c.words)}</span>
                              <span className="novel-bar-track">
                                <span
                                  className={`novel-bar-fill${c.status === 'committed' ? '' : ' draft'}`}
                                  style={{ height: `${h}%` }}
                                />
                              </span>
                              <span className="novel-bar-lbl mono">{c.num}</span>
                            </button>
                          )
                        })}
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
                      章节阅读（{chapters.length}）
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
                </>
              )}

              {(tab === 'chapters' || immersive || Boolean(activeBook)) && (
                <div className={`novel-split${immersive ? ' immersive' : ''}`}>
                  {!immersive && (
                    <div className="novel-list-pane">
                      <div className="novel-side-tools">
                        {activeBook && (
                          <div className="novel-side-tabs">
                            <button
                              type="button"
                              className={`novel-side-tab${sideMode === 'toc' ? ' active' : ''}`}
                              onClick={() => setSideMode('toc')}
                            >
                              目录
                            </button>
                            <button
                              type="button"
                              className={`novel-side-tab${sideMode === 'bookmarks' ? ' active' : ''}`}
                              onClick={() => setSideMode('bookmarks')}
                            >
                              书签{(activeBook.bookmarks?.length ?? 0) > 0 ? ` (${activeBook.bookmarks!.length})` : ''}
                            </button>
                            <button
                              type="button"
                              className={`novel-side-tab${sideMode === 'search' ? ' active' : ''}`}
                              onClick={() => setSideMode('search')}
                            >
                              搜索
                            </button>
                          </div>
                        )}
                        {(!activeBook || sideMode === 'toc') && (
                          <input
                            type="text"
                            className="novel-side-input"
                            value={tocFilter}
                            placeholder="筛选章节…"
                            onChange={(e) => setTocFilter(e.target.value)}
                          />
                        )}
                        {activeBook && sideMode === 'search' && (
                          <div style={{ display: 'flex', gap: 4 }}>
                            <input
                              type="text"
                              className="novel-side-input"
                              value={searchQuery}
                              placeholder="全书搜索关键词…"
                              onChange={(e) => setSearchQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') runBookSearch()
                              }}
                            />
                            <button
                              type="button"
                              className="novel-reader-btn"
                              disabled={searchingBook}
                              onClick={runBookSearch}
                            >
                              {searchingBook ? '…' : '搜'}
                            </button>
                          </div>
                        )}
                      </div>

                      {activeBook && sideMode === 'bookmarks' ? (
                        (activeBook.bookmarks?.length ?? 0) === 0 ? (
                          <div className="usage-empty-inline">暂无书签，点击阅读栏「☆ 书签」收藏当前章节</div>
                        ) : (
                          activeBook.bookmarks!.map((bm) => (
                            <div
                              key={bm.id}
                              className="novel-bm-item"
                              onClick={() => {
                                const ch = chapters.find((c) => c.num === bm.chapter)
                                if (ch) selectChapter(ch)
                              }}
                            >
                              <div className="novel-bm-title">
                                <span>{bm.chapterTitle}</span>
                                <button
                                  type="button"
                                  className="novel-shelf-del"
                                  title="删除书签"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    removeBookmark(bm.id)
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                              {bm.excerpt && <div className="novel-bm-excerpt">{bm.excerpt}</div>}
                            </div>
                          ))
                        )
                      ) : activeBook && sideMode === 'search' ? (
                        searchHits.length === 0 ? (
                          <div className="usage-empty-inline">
                            {searchingBook ? '搜索中…' : searchQuery.trim() ? '无匹配结果' : '输入关键词按回车搜索全书'}
                          </div>
                        ) : (
                          searchHits.map((hit, idx) => (
                            <div
                              key={`${hit.chapter}-${idx}`}
                              className="novel-bm-item"
                              onClick={() => {
                                const ch = chapters.find((c) => c.num === hit.chapter)
                                if (ch) selectChapter(ch)
                              }}
                            >
                              <div className="novel-bm-title">
                                <span>{hit.title}</span>
                              </div>
                              <div className="novel-bm-excerpt">{hit.snippet}</div>
                            </div>
                          ))
                        )
                      ) : filteredChapters.length === 0 ? (
                        <div className="usage-empty-inline">暂无匹配章节</div>
                      ) : (
                        filteredChapters.map((c) => {
                          const active = selectedChapter?.id === c.id
                          return (
                            <button
                              key={c.id}
                              type="button"
                              className={`novel-ch-row${active ? ' active' : ''}`}
                              onClick={() => selectChapter(c)}
                            >
                              <span className="mono novel-ch-id">{c.id}</span>
                              <span className="novel-ch-title">{c.title}</span>
                              {!activeBook && (
                                <span className={`novel-ch-status ${c.status}`}>
                                  {c.status === 'committed' ? '已提交' : c.status === 'reviewed' ? '已审' : '草稿'}
                                </span>
                              )}
                              <span className="mono novel-ch-words">{c.words.toLocaleString()}</span>
                            </button>
                          )
                        })
                      )}
                    </div>
                  )}

                  <div className={`novel-reader-pane paper-${readerPaper}`}>
                    {/* 阅读器工具栏 */}
                    <div ref={readerBarRef} className="novel-reader-bar">
                      <div className="novel-reader-nav">
                        <button
                          type="button"
                          className="novel-reader-btn"
                          disabled={!prevChapter}
                          onClick={() => prevChapter && selectChapter(prevChapter)}
                          title={prevChapter ? `上一章：${prevChapter.title}` : '已是第一章'}
                        >
                          ‹ 上一章
                        </button>
                        {selectedChapter && (
                          <span className="novel-reader-pos mono">
                            {selectedIdx + 1} / {chapters.length}
                          </span>
                        )}
                        <button
                          type="button"
                          className="novel-reader-btn"
                          disabled={!nextChapter}
                          onClick={() => nextChapter && selectChapter(nextChapter)}
                          title={nextChapter ? `下一章：${nextChapter.title}` : '已是最新章'}
                        >
                          下一章 ›
                        </button>
                      </div>

                      <div className="novel-reader-controls">
                        <div className="novel-reader-seg" title="阅读字号">
                          <button
                            type="button"
                            className="novel-reader-btn"
                            disabled={readerFont <= READER_FONT_SIZES[0]}
                            onClick={() => changeFont(-1)}
                          >
                            A-
                          </button>
                          <span className="novel-reader-font-val mono">{readerFont}</span>
                          <button
                            type="button"
                            className="novel-reader-btn"
                            disabled={readerFont >= READER_FONT_SIZES[READER_FONT_SIZES.length - 1]}
                            onClick={() => changeFont(1)}
                          >
                            A+
                          </button>
                        </div>

                        <div className="novel-tts-dropdown">
                          <button
                            type="button"
                            className={`novel-reader-btn novel-paper-trigger${ttsMenu === 'paper' ? ' active' : ''}`}
                            onClick={() => setTtsMenu((m) => (m === 'paper' ? null : 'paper'))}
                            title="切换阅读背景纸色"
                          >
                            <span className={`novel-paper-dot ${readerPaper}`} aria-hidden />
                            <span>{PAPER_LABELS[readerPaper]}</span>
                            <span className="novel-tts-caret">▾</span>
                          </button>
                          {ttsMenu === 'paper' && (
                            <div className="novel-tts-popover paper-pop">
                              {(['dark', 'sepia', 'light'] as const).map((p) => {
                                const on = readerPaper === p
                                return (
                                  <button
                                    key={p}
                                    type="button"
                                    className={`novel-tts-opt${on ? ' active' : ''}`}
                                    onClick={() => {
                                      changePaper(p)
                                      setTtsMenu(null)
                                    }}
                                  >
                                    <span className="novel-paper-opt-lbl">
                                      <span className={`novel-paper-dot ${p}`} aria-hidden />
                                      <span>{PAPER_LABELS[p]}</span>
                                    </span>
                                    {on && <span className="novel-tts-check">✓</span>}
                                  </button>
                                )
                              })}
                            </div>
                          )}
                        </div>

                        {activeBook && selectedChapter && (
                          <>
                            <button
                              type="button"
                              className={`novel-reader-btn${currentChapterBookmarked ? ' active' : ''}`}
                              onClick={toggleBookmark}
                              title={currentChapterBookmarked ? '取消本章书签' : '添加本章书签（自动云同步）'}
                            >
                              {currentChapterBookmarked ? '★ 已藏' : '☆ 书签'}
                            </button>
                            <button
                              type="button"
                              className="novel-reader-btn"
                              disabled={syncBusyId === `book-up:${activeBook.id}`}
                              onClick={() => handleUploadBook(activeBook.id)}
                              title="上传本书正文与最新进度到云端"
                            >
                              {syncBusyId === `book-up:${activeBook.id}` ? '同步中…' : '☁️ 上传'}
                            </button>
                          </>
                        )}

                        <button
                          type="button"
                          className={`novel-reader-btn${ttsOpen || ttsState !== 'idle' ? ' active' : ''}`}
                          disabled={!parsed || showRaw}
                          onClick={() => {
                            if (ttsState === 'idle' && !ttsOpen) {
                              setTtsOpen(true)
                              void startReadingWithAutoBridge(0)
                            } else if (ttsState !== 'idle' && !isViewingTtsTarget) {
                              setTtsOpen(true)
                              void startReadingWithAutoBridge(0)
                            } else {
                              setTtsOpen((v) => !v)
                            }
                          }}
                          title={
                            ttsState !== 'idle' && !isViewingTtsTarget
                              ? `当前后台正在播《${ttsSource?.bookTitle}》，点击切换朗读本章`
                              : '语音朗读本章（支持多音色与自动连播）'
                          }
                        >
                          {ttsState !== 'idle' && !isViewingTtsTarget
                            ? '🎧 朗读本章'
                            : ttsState === 'playing'
                              ? '🔊 朗读中'
                              : ttsState === 'paused'
                                ? '⏸ 已暂停'
                                : '🎧 朗读'}
                        </button>

                        <button
                          type="button"
                          className={`novel-reader-btn${showRaw ? ' active' : ''}`}
                          onClick={() => setShowRaw((v) => !v)}
                          title="切换书籍排版 / 原始 Markdown 源码"
                        >
                          {showRaw ? '排版' : '源码'}
                        </button>

                        <button
                          type="button"
                          className={`novel-reader-btn${immersive ? ' active' : ''}`}
                          onClick={() => setImmersive((v) => !v)}
                          title={immersive ? '退出沉浸阅读 (Esc)' : '沉浸全屏阅读（支持 ← / → 翻章）'}
                        >
                          {immersive ? '退出沉浸' : '沉浸'}
                        </button>
                      </div>
                    </div>

                    {/* 语音朗读控制条 */}
                    {ttsOpen && !showRaw && (
                      <div ref={ttsBarRef} className="novel-tts-bar">
                        <div className="novel-tts-row">
                          <div className="novel-tts-actions">
                            <button type="button" className="novel-tts-play" onClick={togglePlayPause}>
                              {ttsState === 'playing'
                                ? '⏸ 暂停'
                                : ttsState === 'paused'
                                  ? '▶ 继续'
                                  : ttsState === 'loading'
                                    ? '⏳ 合成中'
                                    : '▶ 朗读'}
                            </button>
                            {ttsState !== 'idle' && (
                              <button
                                type="button"
                                className="novel-reader-btn novel-tts-stop"
                                title="停止朗读"
                                aria-label="停止朗读"
                                onClick={() => {
                                  stopStandalonePlayer()
                                  stopTts()
                                }}
                              >
                                ■
                              </button>
                            )}
                          </div>

                          {/* 自定义音色选择器 */}
                          <div className="novel-tts-dropdown">
                            <button
                              type="button"
                              className={`novel-tts-trigger voice-trig${ttsMenu === 'voice' ? ' open' : ''}`}
                              onClick={() => setTtsMenu((m) => (m === 'voice' ? null : 'voice'))}
                              title={`切换朗读音色：${activeVoice?.label ?? '系统默认语音'}`}
                            >
                              <span className="novel-tts-trigger-val">{activeVoice?.label ?? '系统默认语音'}</span>
                              <span className="novel-tts-caret">▾</span>
                            </button>
                            {ttsMenu === 'voice' && (
                              <div className="novel-tts-popover voice-pop">
                                {cloudVoicesList.length > 0 && (() => {
                                  const activeProv = cloudTtsConfig.providers?.find(
                                    (p) => p.id === cloudTtsConfig.activeProvider,
                                  )
                                  const provTitle =
                                    activeProv?.name ||
                                    (cloudTtsConfig.protocol === 'doubao'
                                      ? '豆包语音'
                                      : cloudTtsConfig.protocol === 'deepseek'
                                        ? 'DeepSeek'
                                        : '在线语音')
                                  const multiProviders = (cloudTtsConfig.providers ?? []).filter((p) => p.hasApiKey || p.id === cloudTtsConfig.activeProvider)
                                  return (
                                    <div className="novel-tts-group">
                                      <div className="novel-tts-group-head">
                                        <span className="novel-tts-group-title">在线语音 · {provTitle}</span>
                                        <span className={`novel-tts-badge${cloudTtsConfig.configured ? ' ok' : ''}`}>
                                          {cloudTtsConfig.configured ? '已配置' : '需配置'}
                                        </span>
                                      </div>
                                      {multiProviders.length > 1 && (
                                        <div className="novel-tts-prov-switch">
                                          {multiProviders.map((p) => (
                                            <button
                                              key={p.id}
                                              type="button"
                                              className={`novel-tts-prov-chip${p.id === cloudTtsConfig.activeProvider ? ' active' : ''}`}
                                              onClick={() => void handleQuickSwitchCloudProvider(p.id)}
                                              title={`切换在线语音供应商：${p.name}`}
                                            >
                                              {p.name}
                                            </button>
                                          ))}
                                        </div>
                                      )}
                                      {cloudVoicesList.map((v) => {
                                        const on = activeVoice?.id === v.id
                                        return (
                                          <button
                                            key={v.id}
                                            type="button"
                                            className={`novel-tts-opt${on ? ' active' : ''}`}
                                            onClick={() => handleVoiceChange(v.id)}
                                          >
                                            <span className="novel-tts-opt-text">{v.label}</span>
                                            {on && <span className="novel-tts-check">✓</span>}
                                          </button>
                                        )
                                      })}
                                    </div>
                                  )
                                })()}
                                {neuralVoices.length > 0 && (
                                  <div className="novel-tts-group">
                                    <div className="novel-tts-group-head">
                                      <span>本机自然语音（离线）</span>
                                    </div>
                                    {neuralVoices.map((v) => {
                                      const on = activeVoice?.id === v.id
                                      return (
                                        <button
                                          key={v.id}
                                          type="button"
                                          className={`novel-tts-opt${on ? ' active' : ''}`}
                                          onClick={() => handleVoiceChange(v.id)}
                                        >
                                          <span className="novel-tts-opt-text">{v.label}</span>
                                          {on && <span className="novel-tts-check">✓</span>}
                                        </button>
                                      )
                                    })}
                                  </div>
                                )}
                                {offlineVoices.length > 0 && (
                                  <div className="novel-tts-group">
                                    <div className="novel-tts-group-head">
                                      <span>系统离线语音（断网可用）</span>
                                    </div>
                                    {offlineVoices.map((v) => {
                                      const on = activeVoice?.id === v.id
                                      return (
                                        <button
                                          key={v.id}
                                          type="button"
                                          className={`novel-tts-opt${on ? ' active' : ''}`}
                                          onClick={() => handleVoiceChange(v.id)}
                                        >
                                          <span className="novel-tts-opt-text">{v.label}</span>
                                          {on && <span className="novel-tts-check">✓</span>}
                                        </button>
                                      )
                                    })}
                                  </div>
                                )}
                                {otherVoices.length > 0 && (
                                  <div className="novel-tts-group">
                                    <div className="novel-tts-group-head">
                                      <span>其他语音</span>
                                    </div>
                                    {otherVoices.map((v) => {
                                      const on = activeVoice?.id === v.id
                                      return (
                                        <button
                                          key={v.id}
                                          type="button"
                                          className={`novel-tts-opt${on ? ' active' : ''}`}
                                          onClick={() => handleVoiceChange(v.id)}
                                        >
                                          <span className="novel-tts-opt-text">{v.label}</span>
                                          {on && <span className="novel-tts-check">✓</span>}
                                        </button>
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                          {/* 自定义语速选择器 */}
                          <div className="novel-tts-dropdown">
                            <button
                              type="button"
                              className={`novel-tts-trigger compact${ttsMenu === 'rate' ? ' open' : ''}`}
                              onClick={() => setTtsMenu((m) => (m === 'rate' ? null : 'rate'))}
                              title="调节朗读语速"
                            >
                              <span className="novel-tts-trigger-val mono">{ttsRate.toFixed(1)}x</span>
                              <span className="novel-tts-caret">▾</span>
                            </button>
                            {ttsMenu === 'rate' && (
                              <div className="novel-tts-popover rate-pop">
                                {TTS_RATES.map((r) => {
                                  const on = ttsRate === r
                                  return (
                                    <button
                                      key={r}
                                      type="button"
                                      className={`novel-tts-opt${on ? ' active' : ''}`}
                                      onClick={() => handleRateChange(r)}
                                    >
                                      <span className="novel-tts-opt-text mono">{r.toFixed(1)}x</span>
                                      {on && <span className="novel-tts-check">✓</span>}
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>

                          <div className="novel-tts-tail">
                            {ttsState !== 'idle' && (
                              <button
                                type="button"
                                className="novel-reader-btn"
                                onClick={jumpToTtsPosition}
                                title="一键跳回当前正在朗读的段落（支持边听边自由翻阅后快速回位）"
                              >
                                🎯 定位
                              </button>
                            )}

                            {ttsState !== 'idle' && (onMinimize || useNativeMini) && (
                              <button
                                type="button"
                                className="novel-reader-btn"
                                onClick={enterBackgroundPlay}
                                title="切换为独立进程后台播放（主程序关闭仍持续播放，点击控制条 ↓ 可隐藏到托盘）"
                              >
                                ▾ 后台
                              </button>
                            )}

                            {/* 朗读更多设置下拉：自动连播、定时关闭、语音服务配置 */}
                            <div className="novel-tts-dropdown">
                              <button
                                type="button"
                                className={`novel-tts-trigger compact${ttsMenu === 'more' || sleepMode !== 'off' ? ' open' : ''}`}
                                onClick={() => setTtsMenu((m) => (m === 'more' ? null : 'more'))}
                                title="自动连播、定时关闭与在线语音服务设置"
                              >
                                <span className="novel-tts-trigger-val mono">
                                  {sleepEndAt && sleepLeftSec > 0
                                    ? `⏱ ${Math.floor(sleepLeftSec / 60)}:${String(sleepLeftSec % 60).padStart(2, '0')}`
                                    : sleepMode === 'chapter'
                                      ? '⏱ 本章'
                                      : '⚙ 设置'}
                                </span>
                                <span className="novel-tts-caret">▾</span>
                              </button>
                              {ttsMenu === 'more' && (
                                <div className="novel-tts-popover more-pop">
                                  <div className="novel-tts-group">
                                    <button
                                      type="button"
                                      className={`novel-tts-opt${ttsAutoNext ? ' active' : ''}`}
                                      onClick={toggleAutoNext}
                                      title="本章读完后自动翻到下一章继续朗读"
                                    >
                                      <span className="novel-tts-opt-text">自动连播下一章</span>
                                      <span className={`novel-tts-badge${ttsAutoNext ? ' ok' : ''}`}>
                                        {ttsAutoNext ? '已开启' : '已关闭'}
                                      </span>
                                    </button>
                                  </div>

                                  <div className="novel-tts-group">
                                    <div className="novel-tts-group-head">
                                      <span>⏱ 定时关闭</span>
                                    </div>
                                    <div className="novel-tts-sleep-grid">
                                      {(
                                        [
                                          ['off', '关闭'],
                                          ['chapter', '读完本章'],
                                          ['15', '15分'],
                                          ['30', '30分'],
                                          ['60', '60分'],
                                        ] as const
                                      ).map(([val, lbl]) => (
                                        <button
                                          key={val}
                                          type="button"
                                          className={`novel-tts-sleep-chip${sleepMode === val ? ' active' : ''}`}
                                          onClick={() => changeSleepMode(val)}
                                        >
                                          {lbl}
                                        </button>
                                      ))}
                                    </div>
                                  </div>

                                  <div className="novel-tts-group">
                                    {needsSapiBridge && (
                                      <button
                                        type="button"
                                        className="novel-tts-opt"
                                        disabled={installingSapi}
                                        onClick={() => {
                                          setTtsMenu(null)
                                          void handleInstallSapiAdapter()
                                        }}
                                        title={`检测到本机已下载 Win11 自然语音（${win11NaturalVoices.join(' / ')}），点击一键桥接启用`}
                                      >
                                        <span className="novel-tts-opt-text">
                                          {installingSapi ? '启用中…' : `✨ 启用本机自然音色 (${win11NaturalVoices.length})`}
                                        </span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="novel-tts-opt"
                                      onClick={openTtsConfigModal}
                                      title="配置收费在线 TTS 服务商接口地址与 API Key"
                                    >
                                      <span className="novel-tts-opt-text">⚙ 在线语音服务</span>
                                      <span className={`novel-tts-badge${cloudTtsConfig.configured ? ' ok' : ''}`}>
                                        {cloudTtsConfig.configured ? '已配置' : '未配置'}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>

                        {ttsNotice && <div className="novel-tts-notice">{ttsNotice}</div>}
                      </div>
                    )}

                    {/* 阅读正文滚动区 */}
                    <div ref={readerScrollRef} className="novel-reader-scroll">
                      {!selectedChapter ? (
                        <div className="usage-empty-inline">点击左侧章节开始阅读</div>
                      ) : effectivePreview?.loading ? (
                        <div className="usage-empty-inline">正在读取 {selectedChapter.title || selectedChapter.id}…</div>
                      ) : showRaw ? (
                        <pre className="novel-preview-text">{effectivePreview?.content || '（空）'}</pre>
                      ) : parsed ? (
                        <article className="novel-book-page" style={{ fontSize: `${readerFont}px` }}>
                          <header className="novel-book-header">
                            <div className="novel-book-eyebrow mono">
                              {parsed.volume ? `${parsed.volume.toUpperCase()} · ` : ''}第 {selectedChapter.num} 章
                            </div>
                            <h1 className="novel-book-h1">{parsed.title}</h1>
                            <div className="novel-book-meta">
                              <span>{parsed.words.toLocaleString()} 字</span>
                              {parsed.storyTime && <span>· {parsed.storyTime}</span>}
                              <span>
                                · {parsed.status === 'committed' ? '已提交' : parsed.status === 'reviewed' ? '已审校' : '草稿'}
                              </span>
                            </div>
                            <div className="novel-book-divider" />
                          </header>

                          <div className="novel-book-content">
                            {parsed.paragraphs.length === 0 ? (
                              <p className="novel-book-empty">（本章暂无正文）</p>
                            ) : (
                              parsed.paragraphs.map((item, idx) =>
                                item.kind === 'hr' ? (
                                  <div key={idx} className="novel-book-sep" aria-hidden>
                                    · · ·
                                  </div>
                                ) : item.kind === 'h' ? (
                                  <h2
                                    key={idx}
                                    ref={(el) => {
                                      if (el) paraRefs.current.set(idx, el)
                                      else paraRefs.current.delete(idx)
                                    }}
                                    className={`novel-book-h2${isViewingTtsTarget && ttsParaIdx === idx ? ' speaking' : ''}${ttsOpen ? ' clickable' : ''}`}
                                    title={ttsOpen ? '点击从本段开始朗读' : undefined}
                                    onClick={() => {
                                      if (ttsOpen) startTtsFrom(idx)
                                    }}
                                  >
                                    {item.text}
                                  </h2>
                                ) : (
                                  <p
                                    key={idx}
                                    ref={(el) => {
                                      if (el) paraRefs.current.set(idx, el)
                                      else paraRefs.current.delete(idx)
                                    }}
                                    className={`novel-book-p${isViewingTtsTarget && ttsParaIdx === idx ? ' speaking' : ''}${ttsOpen ? ' clickable' : ''}`}
                                    title={ttsOpen ? '点击从本段开始朗读' : undefined}
                                    onClick={() => {
                                      if (ttsOpen) startTtsFrom(idx)
                                    }}
                                  >
                                    {item.text}
                                  </p>
                                ),
                              )
                            )}
                          </div>

                          <footer className="novel-book-footer">
                            <button
                              type="button"
                              className="novel-book-nav-btn"
                              disabled={!prevChapter}
                              onClick={() => prevChapter && selectChapter(prevChapter)}
                            >
                              {prevChapter ? `‹ 上一章：${prevChapter.title}` : '已是第一章'}
                            </button>
                            <button
                              type="button"
                              className="novel-book-nav-btn"
                              disabled={!nextChapter}
                              onClick={() => nextChapter && selectChapter(nextChapter)}
                            >
                              {nextChapter ? `下一章：${nextChapter.title} ›` : '已是最新章'}
                            </button>
                          </footer>
                        </article>
                      ) : (
                        <div className="usage-empty-inline">（空）</div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {!immersive && !activeBook && report && tab === 'threads' && (
                <section className="usage-section">
                  {report.threads.length === 0 ? (
                    <div className="usage-empty-inline">暂无伏笔记录</div>
                  ) : (
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>ID</th>
                            <th>伏笔</th>
                            <th>类型</th>
                            <th>状态</th>
                            <th>埋下</th>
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

              {!immersive && !activeBook && report && tab === 'characters' && (
                <div className="novel-char-grid">
                  {report.characters.length === 0 ? (
                    <div className="usage-empty-inline">暂无人物卡</div>
                  ) : (
                    report.characters.map((c) => {
                      const st = c.state ?? {}
                      const aliases = Array.isArray(c.aliases) ? c.aliases : c.aliases ? [String(c.aliases)] : []
                      const items = Array.isArray(st.items) ? st.items : st.items ? [String(st.items)] : []
                      return (
                      <div key={c.id} className="novel-char-card">
                        <div className="novel-char-head">
                          <span className="novel-char-name">{c.name}</span>
                          <span className="mono usage-dim">{c.id}</span>
                          {c.importance && <span className="novel-tag">{c.importance}</span>}
                        </div>
                        {aliases.length > 0 && <div className="novel-char-line">别名：{aliases.join(' / ')}</div>}
                        {c.faction && <div className="novel-char-line">阵营：{c.faction}</div>}
                        {st.realm && (
                          <div className="novel-char-line">
                            境界：{st.realm}
                            {st.publicRealm ? `（对外：${st.publicRealm}）` : ''}
                          </div>
                        )}
                        {st.status && <div className="novel-char-line">状态：{st.status}</div>}
                        {st.location && <div className="novel-char-line">位置：{st.location}</div>}
                        {items.length > 0 && (
                          <div className="novel-char-line">持有：{items.join('、')}</div>
                        )}
                        {st.lastChapter && (
                          <div className="novel-char-line mono usage-dim">最近出场：{st.lastChapter}</div>
                        )}
                      </div>
                      )
                    })
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {syncModalOpen && (
        <CloudSyncConfigModal
          config={syncConfig}
          testing={syncTesting}
          testResult={syncTestResult}
          saving={syncSaving}
          onSave={handleSaveSyncConfig}
          onTest={handleTestSync}
          onSyncAll={handleSyncAll}
          syncingAll={syncBusyId === 'all'}
          onClose={() => setSyncModalOpen(false)}
        />
      )}

      {ttsConfigModalOpen && (() => {
        const activeDraft = ttsCfgDrafts.find((p) => p.id === ttsCfgActiveId) ?? ttsCfgDrafts[0]
        const endpointPlaceholder =
          activeDraft?.protocol === 'doubao'
            ? 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech'
            : activeDraft?.protocol === 'deepseek'
              ? 'https://api.deepseek.com/v1/tools/tts'
              : 'https://api.openai.com/v1/audio/speech'
        const modelPlaceholder =
          activeDraft?.protocol === 'doubao'
            ? 'doubao-seed-tts-3.0'
            : activeDraft?.protocol === 'deepseek'
              ? 'DeepSeek 留空即可'
              : 'tts-1'
        const voicesPlaceholder =
          activeDraft?.protocol === 'doubao'
            ? '留空默认 multi_female_tuanzi_v3_uranus_bigtts'
            : activeDraft?.protocol === 'deepseek'
              ? '留空默认 stella, tide'
              : '留空默认 nova, alloy, echo, shimmer, onyx'
        return (
          <div className="cs-modal-mask" onClick={() => setTtsConfigModalOpen(false)}>
            <div className="cs-modal" onClick={(e) => e.stopPropagation()}>
              <div className="cs-modal-head">
                <div>
                  <div className="cs-modal-title">🎙️ 在线语音服务配置（TTS）</div>
                  <div className="cs-modal-sub">
                    支持配置多个语音供应商并一键切换：DeepSeek、豆包（火山引擎）、OpenAI 兼容服务商。
                  </div>
                </div>
                <button
                  type="button"
                  className="settings-close"
                  onClick={() => setTtsConfigModalOpen(false)}
                  title="关闭"
                >
                  ×
                </button>
              </div>

              <div className="cs-modal-body">
                <div className="tts-provider-bar">
                  {ttsCfgDrafts.map((p) => {
                    const selected = p.id === activeDraft?.id
                    const ready = Boolean(p.endpoint.trim() && (p.hasApiKey || p.newApiKey.trim()))
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`tts-provider-pill${selected ? ' active' : ''}`}
                        onClick={() => {
                          setTtsCfgActiveId(p.id)
                          setTtsCfgError('')
                          setTtsCfgTestResult(null)
                        }}
                      >
                        <span className={`tts-provider-dot${ready ? ' ok' : ''}`} aria-hidden />
                        <span>{p.name || p.id}</span>
                      </button>
                    )
                  })}
                  <div className="tts-provider-add-group">
                    <button
                      type="button"
                      className="tts-provider-add"
                      onClick={() => addTtsProviderDraft('doubao')}
                      title="新增豆包（火山引擎）语音配置"
                    >
                      + 豆包
                    </button>
                    <button
                      type="button"
                      className="tts-provider-add"
                      onClick={() => addTtsProviderDraft('openai')}
                      title="新增 OpenAI 兼容语音服务"
                    >
                      + OpenAI
                    </button>
                  </div>
                </div>

                {activeDraft && (
                  <div className="cs-grid">
                    <label className="cs-field">
                      <span>供应商名称</span>
                      <input
                        type="text"
                        value={activeDraft.name}
                        placeholder="如 DeepSeek / 豆包语音"
                        onChange={(e) => updateActiveTtsDraft({ name: e.target.value })}
                      />
                    </label>
                    <label className="cs-field">
                      <span>接口协议</span>
                      <select
                        value={activeDraft.protocol}
                        onChange={(e) => {
                          const nextProto = e.target.value as TtsProtocol
                          const patch: Partial<CloudTtsProviderView> = { protocol: nextProto }
                          if (nextProto === 'doubao' && !activeDraft.endpoint.includes('volces.com')) {
                            patch.endpoint = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech'
                            if (!activeDraft.model) patch.model = 'doubao-seed-tts-3.0'
                          } else if (nextProto === 'deepseek' && !activeDraft.endpoint.includes('deepseek')) {
                            patch.endpoint = 'https://api.deepseek.com/v1/tools/tts'
                          } else if (nextProto === 'openai' && (activeDraft.endpoint.includes('deepseek') || activeDraft.endpoint.includes('volces.com'))) {
                            patch.endpoint = 'https://api.openai.com/v1/audio/speech'
                            if (!activeDraft.model) patch.model = 'tts-1'
                          }
                          updateActiveTtsDraft(patch)
                        }}
                      >
                        <option value="deepseek">DeepSeek (/v1/tools/tts)</option>
                        <option value="doubao">豆包语音 (Volcengine Streaming)</option>
                        <option value="openai">OpenAI 兼容 (/v1/audio/speech)</option>
                      </select>
                    </label>
                    <label className="cs-field" style={{ gridColumn: '1 / -1' }}>
                      <span>服务商接口地址（Endpoint）</span>
                      <input
                        type="text"
                        value={activeDraft.endpoint}
                        placeholder={endpointPlaceholder}
                        onChange={(e) => updateActiveTtsDraft({ endpoint: e.target.value })}
                      />
                    </label>
                    <label className="cs-field" style={{ gridColumn: '1 / -1' }}>
                      <span>
                        API Key{activeDraft.hasApiKey ? `（已保存：${activeDraft.apiKeyMasked}）` : ''}
                      </span>
                      <input
                        type="password"
                        value={activeDraft.newApiKey}
                        placeholder={
                          activeDraft.hasApiKey
                            ? '留空保持已保存的 API Key'
                            : activeDraft.protocol === 'doubao'
                              ? '输入火山引擎 X-Api-Key'
                              : '输入服务商 API Key（如 sk-...）'
                        }
                        onChange={(e) => updateActiveTtsDraft({ newApiKey: e.target.value })}
                      />
                    </label>
                    <label className="cs-field">
                      <span>模型名（可选）</span>
                      <input
                        type="text"
                        value={activeDraft.model}
                        placeholder={modelPlaceholder}
                        onChange={(e) => updateActiveTtsDraft({ model: e.target.value })}
                      />
                    </label>
                    <label className="cs-field">
                      <span>自定义音色列表（可选，逗号分隔）</span>
                      <input
                        type="text"
                        value={activeDraft.voices}
                        placeholder={voicesPlaceholder}
                        onChange={(e) => updateActiveTtsDraft({ voices: e.target.value })}
                      />
                    </label>
                  </div>
                )}
                {ttsCfgError && <div className="cs-alert err">{ttsCfgError}</div>}
                {ttsCfgTestResult && (
                  <div className={`cs-alert ${ttsCfgTestResult.ok ? 'ok' : 'err'}`}>
                    {ttsCfgTestResult.msg}
                  </div>
                )}
              </div>

              <div className="cs-modal-foot">
                {ttsCfgDrafts.length > 1 && (
                  <button
                    type="button"
                    className="ghost tts-provider-del"
                    onClick={removeActiveTtsDraft}
                  >
                    删除此供应商
                  </button>
                )}
                <button
                  type="button"
                  className="ghost"
                  disabled={ttsCfgTesting || ttsCfgSaving}
                  onClick={() => void handleTestCloudTts()}
                  title="用当前填写的供应商配置合成一小段测试语音并立即试听"
                >
                  {ttsCfgTesting ? '试听合成中…' : '🔊 测试试听'}
                </button>
                <span className="grow" />
                <button type="button" className="ghost" onClick={() => setTtsConfigModalOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="novel-primary-btn"
                  disabled={ttsCfgSaving}
                  onClick={() => void handleSaveCloudTtsConfig()}
                >
                  {ttsCfgSaving ? '保存中…' : '保存并启用'}
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
    {webMiniPlayerEl}
    </>
  )
}
