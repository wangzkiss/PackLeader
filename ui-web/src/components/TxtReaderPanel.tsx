import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasBridge, hasWebView, onHostLine, onShellMessage, pickTxtBook, sendCmd, syncMiniPlayer } from '../bridge'
import {
  buildParagraphLyricModel,
  getChunkWeightSpan,
  listReaderVoices,
  pickDefaultVoice,
  queryEdgeTtsStatus,
  requestBackendTts,
  requestInstallSapiAdapter,
  resolveLyricProgressAtWeight,
  sanitizeTtsText,
  splitParagraphForTtsWithOffsets,
  trackAudioElementProgress,
  trackUtteranceProgress,
  type ReaderVoice,
  type SapiNaturalVoice,
} from '../tts'
import { FloatingLyricBar } from './FloatingLyricBar'

export interface BookBookmark {
  id: string
  chapter: number
  chapterTitle: string
  paraIdx?: number
  excerpt: string
  createdAt: number
}

export interface TxtBookMeta {
  id: string
  title: string
  sourcePath: string
  encoding: string
  importedAt: number
  totalChars: number
  chapterCount: number
  chapters: Array<{ num: number; id: string; title: string; chars: number }>
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarks?: BookBookmark[]
}

interface BookSearchHit {
  chapter: number
  title: string
  snippet: string
}

type ReaderTheme = 'dark' | 'sepia' | 'light'
type SleepMode = 'off' | 'chapter' | '15' | '30' | '60'

const TTS_RATES = [0.8, 1.0, 1.2, 1.4, 1.6, 1.8] as const

const loadNum = (key: string, def: number, min: number, max: number): number => {
  try {
    const n = Number(localStorage.getItem(key))
    if (Number.isFinite(n) && n >= min && n <= max) return n
  } catch {
    /* ignore */
  }
  return def
}

const loadTheme = (): ReaderTheme => {
  try {
    const v = localStorage.getItem('pl.txtreader.theme')
    if (v === 'dark' || v === 'sepia' || v === 'light') return v
  } catch {
    /* ignore */
  }
  return 'dark'
}

const loadStr = (key: string, def = ''): string => {
  try {
    return localStorage.getItem(key) || def
  } catch {
    return def
  }
}

const fmtChars = (n: number): string => {
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万字`
  return `${n.toLocaleString()} 字`
}

const fmtAgo = (ts?: number): string => {
  if (!ts) return '未读'
  const m = Math.round((Date.now() - ts) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

const parseParagraphs = (raw: string): string[] => {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    // 去掉我们分章时加在首行的 `# 标题` 标记，保留纯标题文本
    out.push(t.replace(/^#+\s*/, ''))
  }
  return out
}

interface Props {
  open: boolean
  onOpen: () => void
  onClose: () => void
}

export function TxtReaderPanel({ open, onOpen, onClose }: Props) {
  const [books, setBooks] = useState<TxtBookMeta[]>([])
  const [loadingBooks, setLoadingBooks] = useState(false)
  const [importing, setImporting] = useState(false)
  const [shelfNotice, setShelfNotice] = useState('')
  const [shelfQuery, setShelfQuery] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  // 阅读器状态
  const [activeBookId, setActiveBookId] = useState<string | null>(null)
  const [chapterNum, setChapterNum] = useState<number>(1)
  const [chapterText, setChapterText] = useState<string>('')
  const [chapterLoading, setChapterLoading] = useState(false)
  const [fontSize, setFontSize] = useState<number>(() => loadNum('pl.txtreader.fontSize', 17, 13, 28))
  const [theme, setTheme] = useState<ReaderTheme>(loadTheme)
  const [fullscreen, setFullscreen] = useState(false)
  const [sideOpen, setSideOpen] = useState(true)
  const [sideTab, setSideTab] = useState<'toc' | 'bookmarks' | 'search'>('toc')
  const [tocFilter, setTocFilter] = useState('')

  // 书内搜索
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<BookSearchHit[]>([])
  const [searching, setSearching] = useState(false)

  // TTS 朗读状态
  const [ttsOpen, setTtsOpen] = useState(false)
  const [ttsState, setTtsState] = useState<'idle' | 'playing' | 'paused' | 'loading'>('idle')
  const [ttsParaIdx, setTtsParaIdx] = useState<number>(-1)
  const [ttsNotice, setTtsNotice] = useState('')
  const [voices, setVoices] = useState<ReaderVoice[]>([])
  const [sapiVoices, setSapiVoices] = useState<SapiNaturalVoice[]>([])
  // 默认音色不用在线语音（豆包等 cloud:）：在线语音只有用户手动切换才生效
  const [voiceId, setVoiceId] = useState<string>(() => {
    const id = loadStr('pl.novel.ttsVoice')
    return id.startsWith('cloud:') ? '' : id
  })
  const [ttsRate, setTtsRate] = useState<number>(() => loadNum('pl.novel.ttsRate', 1.2, 0.8, 1.8))
  const [autoNext, setAutoNext] = useState<boolean>(() => loadStr('pl.novel.ttsAutoNext', '1') !== '0')
  const [sleepMode, setSleepMode] = useState<SleepMode>('off')
  const [sleepEndAt, setSleepEndAt] = useState<number>(0)
  const [sleepRemainSec, setSleepRemainSec] = useState<number>(0)
  const [minimized, setMinimized] = useState(false)

  const bodyRef = useRef<HTMLDivElement>(null)
  const reqSeqRef = useRef(1)
  const ttsRunIdRef = useRef(0)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const autoStartTtsRef = useRef<number | null>(null)
  const sapiCheckDoneRef = useRef(false)
  const sapiInstallingRef = useRef(false)
  const pendingProgressTimerRef = useRef<number | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const ttsRateRef = useRef(ttsRate)
  ttsRateRef.current = ttsRate

  const activeBook = useMemo(() => books.find((b) => b.id === activeBookId) ?? null, [books, activeBookId])
  const paragraphs = useMemo(() => parseParagraphs(chapterText), [chapterText])
  const currentChapterMeta = useMemo(
    () => activeBook?.chapters.find((c) => c.num === chapterNum) ?? null,
    [activeBook, chapterNum],
  )

  const reqId = (prefix: string) => `${prefix}-${Date.now()}-${reqSeqRef.current++}`

  // 拉书架列表
  const loadBooks = useCallback(() => {
    setLoadingBooks(true)
    void sendCmd({ cmd: 'book-list', requestId: reqId('tr-list') })
  }, [])

  // 打开某本书的某一章
  const loadChapter = useCallback((bookId: string, num: number, autoPlayPara?: number | null) => {
    setActiveBookId(bookId)
    setChapterNum(num)
    setChapterLoading(true)
    if (typeof autoPlayPara === 'number') {
      autoStartTtsRef.current = autoPlayPara
    }
    void sendCmd({ cmd: 'book-chapter', bookId, chapter: num, requestId: reqId('tr-ch') })
    // 异步保存阅读进度
    void sendCmd({
      cmd: 'book-progress',
      bookId,
      lastChapter: num,
      lastReadAt: Date.now(),
      requestId: reqId('tr-prog'),
    })
    setBooks((prev) =>
      prev.map((b) => (b.id === bookId ? { ...b, lastChapter: num, lastReadAt: Date.now() } : b)),
    )
  }, [])

  // 定时持久化朗读段落位置（防抖）
  const saveParaProgress = useCallback((bookId: string, num: number, paraIdx: number) => {
    if (pendingProgressTimerRef.current) window.clearTimeout(pendingProgressTimerRef.current)
    pendingProgressTimerRef.current = window.setTimeout(() => {
      void sendCmd({
        cmd: 'book-progress',
        bookId,
        lastChapter: num,
        lastPara: paraIdx,
        lastReadAt: Date.now(),
        requestId: reqId('tr-para'),
      })
      setBooks((prev) =>
        prev.map((b) => (b.id === bookId ? { ...b, lastChapter: num, lastPara: paraIdx, lastReadAt: Date.now() } : b)),
      )
    }, 1500)
  }, [])

  // 监听后端 book-* 事件
  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'book-list') {
        setLoadingBooks(false)
        if (Array.isArray(ev.books)) setBooks(ev.books as TxtBookMeta[])
        return
      }
      if (ev.type === 'book-import') {
        setImporting(false)
        if (Array.isArray(ev.books)) setBooks(ev.books as TxtBookMeta[])
        if (ev.ok === true) {
          const imported = Array.isArray(ev.imported) ? (ev.imported as TxtBookMeta[]) : ev.book ? [ev.book as TxtBookMeta] : []
          const warn = typeof ev.warning === 'string' ? `（${ev.warning}）` : ''
          setShelfNotice(
            imported.length > 1
              ? `已成功导入 ${imported.length} 份 TXT 文档${warn}`
              : imported[0]
                ? `已导入《${imported[0].title}》（${imported[0].chapterCount} 章）${warn}`
                : '导入完成',
          )
        } else {
          setShelfNotice(`导入失败：${String(ev.error ?? '未知错误')}`)
        }
        return
      }
      if (ev.type === 'book-rename') {
        if (Array.isArray(ev.books)) setBooks(ev.books as TxtBookMeta[])
        setRenamingId(null)
        return
      }
      if (ev.type === 'book-delete') {
        if (Array.isArray(ev.books)) setBooks(ev.books as TxtBookMeta[])
        if (ev.ok === true && ev.bookId === activeBookId) {
          setActiveBookId(null)
          setChapterText('')
        }
        return
      }
      if (ev.type === 'book-chapter') {
        const bid = String(ev.bookId ?? '')
        const ch = Number(ev.chapter ?? 0)
        if (bid === activeBookId || !activeBookId) {
          setChapterLoading(false)
          if (typeof ev.error === 'string' && ev.error) {
            setChapterText(`读取章节失败：${ev.error}`)
          } else {
            setChapterText(typeof ev.content === 'string' ? ev.content : '')
            if (bodyRef.current) bodyRef.current.scrollTop = 0
          }
          if (ch > 0) setChapterNum(ch)
        }
        return
      }
      if (ev.type === 'book-search') {
        setSearching(false)
        if (Array.isArray(ev.hits)) setSearchHits(ev.hits as BookSearchHit[])
        return
      }
      if (ev.type === 'book-progress' && ev.ok === true && ev.book) {
        const updated = ev.book as TxtBookMeta
        setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)))
      }
    })
    return off
  }, [activeBookId])

  // 监听桌面壳 txt-picked（支持多选导入）
  useEffect(() => {
    const off = onShellMessage((m) => {
      if (m.t !== 'txt-picked') return
      if (!openRef.current) return
      const paths = Array.isArray(m.paths)
        ? (m.paths as unknown[]).map((p) => String(p ?? '').trim()).filter(Boolean)
        : typeof m.path === 'string' && m.path.trim()
          ? [m.path.trim()]
          : []
      if (!paths.length) return
      setImporting(true)
      setShelfNotice(`正在导入 ${paths.length} 个 TXT 文件并智能分章…`)
      void sendCmd({ cmd: 'book-import', paths, requestId: reqId('tr-imp') })
    })
    return off
  }, [])

  // 打开面板时刷新书架
  useEffect(() => {
    if (open) {
      setMinimized(false)
      loadBooks()
    }
  }, [open, loadBooks])

  // 刷新可用语音列表
  const refreshVoices = useCallback((nextSapi?: SapiNaturalVoice[]) => {
    const list = listReaderVoices(nextSapi ?? sapiVoices)
    setVoices(list)
    setVoiceId((cur) => {
      if (cur && list.some((v) => v.id === cur)) return cur
      return pickDefaultVoice(list)?.id ?? ''
    })
  }, [sapiVoices])

  useEffect(() => {
    refreshVoices()
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (!synth) return
    const onChanged = () => refreshVoices()
    synth.addEventListener?.('voiceschanged', onChanged)
    return () => synth.removeEventListener?.('voiceschanged', onChanged)
  }, [refreshVoices])

  // 停止 TTS
  const lyricTrackerOffRef = useRef<(() => void) | null>(null)
  const [lyricFrame, setLyricFrame] = useState<{ lineIdx: number; lineProgress: number; paraProgress: number }>({
    lineIdx: 0,
    lineProgress: 0,
    paraProgress: 0,
  })
  const [webLyricLocked, setWebLyricLocked] = useState(false)

  const stopTts = useCallback((resetPara = true) => {
    ttsRunIdRef.current++
    if (lyricTrackerOffRef.current) {
      lyricTrackerOffRef.current()
      lyricTrackerOffRef.current = null
    }
    try {
      window.speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    if (audioRef.current) {
      try {
        audioRef.current.pause()
        audioRef.current.src = ''
      } catch {
        /* ignore */
      }
      audioRef.current = null
    }
    setTtsState('idle')
    if (resetPara) {
      setTtsParaIdx(-1)
      setLyricFrame({ lineIdx: 0, lineProgress: 0, paraProgress: 0 })
    }
  }, [])

  // 卸载时清理
  useEffect(() => () => stopTts(false), [stopTts])

  // 朗读单段（支持后端 SAPI/Edge 语音与 Web Speech API）
  const speakParagraph = useCallback(
    async (idx: number, runId: number, overrideVoice?: ReaderVoice): Promise<boolean> => {
      const text = paragraphs[idx]
      if (!text) return false
      const voice = overrideVoice ?? voices.find((v) => v.id === voiceId) ?? pickDefaultVoice(voices)
      if (!voice) {
        setTtsNotice('未检测到可用语音音色')
        return false
      }

      const paraModel = buildParagraphLyricModel(text)
      const chunks = splitParagraphForTtsWithOffsets(text)
      setLyricFrame({ lineIdx: 0, lineProgress: 0, paraProgress: 0 })

      const updateChunkRatio = (startWeight: number, spanWeight: number, ratio: number) => {
        if (ttsRunIdRef.current !== runId) return
        const targetW = startWeight + ratio * spanWeight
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

      if (voice.backendVoiceId) {
        const backendId = voice.backendVoiceId
        for (const chunkObj of chunks) {
          if (ttsRunIdRef.current !== runId) return false
          const speakText = sanitizeTtsText(chunkObj.text)
          if (!speakText) continue
          const { startWeight, spanWeight } = getChunkWeightSpan(paraModel, chunkObj.startChar, chunkObj.endChar)
          updateChunkRatio(startWeight, spanWeight, 0)
          try {
            const { dataUrl } = await requestBackendTts(speakText, backendId, ttsRateRef.current)
            if (ttsRunIdRef.current !== runId) return false
            await new Promise<void>((resolve, reject) => {
              const audio = new Audio(dataUrl)
              if (backendId.startsWith('cloud:')) {
                audio.playbackRate = ttsRateRef.current
              }
              audioRef.current = audio
              setTtsState('playing')
              if (lyricTrackerOffRef.current) lyricTrackerOffRef.current()
              const offTrack = trackAudioElementProgress(audio, (r) => updateChunkRatio(startWeight, spanWeight, r))
              lyricTrackerOffRef.current = offTrack
              const finish = (err?: Error) => {
                offTrack()
                if (lyricTrackerOffRef.current === offTrack) lyricTrackerOffRef.current = null
                audioRef.current = null
                if (err) reject(err)
                else resolve()
              }
              audio.onended = () => finish()
              audio.onerror = () => finish(new Error('音频播放失败'))
              audio.play().catch((err) => finish(err instanceof Error ? err : new Error(String(err))))
            })
          } catch (e) {
            if (ttsRunIdRef.current !== runId) return false
            setTtsNotice(`朗读失败：${(e as Error).message}`)
            return false
          }
        }
        return ttsRunIdRef.current === runId
      }

      // 浏览器 Web Speech API
      const synth = window.speechSynthesis
      if (!synth) {
        setTtsNotice('当前环境不支持语音朗读')
        return false
      }
      setTtsState('playing')
      for (const chunkObj of chunks) {
        if (ttsRunIdRef.current !== runId) return false
        const speakText = sanitizeTtsText(chunkObj.text)
        if (!speakText) continue
        const { startWeight, spanWeight } = getChunkWeightSpan(paraModel, chunkObj.startChar, chunkObj.endChar)
        updateChunkRatio(startWeight, spanWeight, 0)
        await new Promise<void>((resolve, reject) => {
          const u = new SpeechSynthesisUtterance(speakText)
          if (voice.nativeVoice) u.voice = voice.nativeVoice
          u.lang = voice.lang || 'zh-CN'
          u.rate = ttsRateRef.current
          if (lyricTrackerOffRef.current) lyricTrackerOffRef.current()
          const offTrack = trackUtteranceProgress(u, speakText, ttsRateRef.current, (r) =>
            updateChunkRatio(startWeight, spanWeight, r),
          )
          lyricTrackerOffRef.current = offTrack
          const finish = (err?: Error) => {
            offTrack()
            if (lyricTrackerOffRef.current === offTrack) lyricTrackerOffRef.current = null
            if (err) reject(err)
            else {
              updateChunkRatio(startWeight, spanWeight, 1)
              resolve()
            }
          }
          u.onend = () => finish()
          u.onerror = (ev) => finish(new Error(ev.error || '朗读异常'))
          synth.cancel()
          synth.speak(u)
        }).catch(() => {
          /* ignore */
        })
      }
      return ttsRunIdRef.current === runId
    },
    [paragraphs, voices, voiceId, ttsRate],
  )

  // 从指定段落开始连续朗读
  const startTtsFrom = useCallback(
    async (startIdx: number, opts?: { voiceOverride?: ReaderVoice }) => {
      if (!paragraphs.length || !activeBook) return
      setTtsOpen(true)
      setTtsNotice('')

      let pickedVoice = opts?.voiceOverride
      // 首次触发朗读时检测 Win11 本机自然语音包与 SAPI 桥接状态
      if (!sapiCheckDoneRef.current && !sapiInstallingRef.current && hasBridge()) {
        sapiCheckDoneRef.current = true
        setTtsState('loading')
        setTtsNotice('正在检测本机 Win11 离线自然语音…')
        const st = await queryEdgeTtsStatus()
        if (st.sapiVoices.length > 0) {
          setSapiVoices(st.sapiVoices)
          const merged = listReaderVoices(st.sapiVoices)
          setVoices(merged)
          if (!voiceId || !merged.some((v) => v.id === voiceId)) {
            // 默认音色优先级：本机自然语音 → 系统离线语音 → 在线语音（不能用 merged[0]，listReaderVoices 把在线语音排在前面）
            const picked = pickDefaultVoice(merged)
            if (picked) {
              setVoiceId(picked.id)
              pickedVoice = picked
            }
          }
          setTtsNotice('')
        } else if (st.needsSapiBridge) {
          sapiInstallingRef.current = true
          setTtsNotice('检测到 Win11 自然语音包，正在按需下载并注册离线语音桥接…')
          const ins = await requestInstallSapiAdapter((msg) => setTtsNotice(msg))
          sapiInstallingRef.current = false
          if (ins.ok && ins.sapiVoices.length > 0) {
            setSapiVoices(ins.sapiVoices)
            const merged = listReaderVoices(ins.sapiVoices)
            setVoices(merged)
            const picked = pickDefaultVoice(merged)
            if (picked) {
              setVoiceId(picked.id)
              pickedVoice = picked
            }
            setTtsNotice('已启用 Win11 离线自然语音')
          } else {
            setTtsNotice(ins.message || '离线自然语音桥接未启用，已回退默认音色')
          }
        } else {
          setTtsNotice('')
        }
      }

      stopTts(false)
      setTtsState('loading')
      const runId = ttsRunIdRef.current
      const clampedStart = Math.max(0, Math.min(paragraphs.length - 1, startIdx))

      for (let i = clampedStart; i < paragraphs.length; i++) {
        if (ttsRunIdRef.current !== runId) return
        setTtsParaIdx(i)
        saveParaProgress(activeBook.id, chapterNum, i)
        const ok = await speakParagraph(i, runId, pickedVoice)
        if (!ok || ttsRunIdRef.current !== runId) return
      }

      // 本章读完
      if (ttsRunIdRef.current !== runId) return
      if (sleepMode === 'chapter') {
        setSleepMode('off')
        stopTts(false)
        setTtsNotice('本章已读完，定时停止生效')
        return
      }
      if (autoNext && chapterNum < activeBook.chapterCount) {
        loadChapter(activeBook.id, chapterNum + 1, 0)
      } else {
        stopTts(false)
      }
    },
    [paragraphs, activeBook, voiceId, stopTts, saveParaProgress, chapterNum, speakParagraph, sleepMode, autoNext, loadChapter],
  )

  // 切章后若带有自动起读标记，立刻起读
  useEffect(() => {
    if (chapterLoading || !paragraphs.length) return
    if (autoStartTtsRef.current !== null) {
      const target = autoStartTtsRef.current
      autoStartTtsRef.current = null
      void startTtsFrom(target)
    }
  }, [chapterLoading, paragraphs, startTtsFrom])

  // 当前朗读段落智能跟随：仅在超出可视区舒适带时平滑滚动，避免逐段切行时整页抖动
  useEffect(() => {
    if (ttsParaIdx < 0 || !bodyRef.current) return
    const container = bodyRef.current
    const el = container.querySelector(`[data-para="${ttsParaIdx}"]`) as HTMLElement | null
    if (!el) return
    const cRect = container.getBoundingClientRect()
    const eRect = el.getBoundingClientRect()
    const relTop = eRect.top - cRect.top
    const relBottom = eRect.bottom - cRect.top
    if (relTop < cRect.height * 0.14 || relBottom > cRect.height * 0.78) {
      const targetTop = container.scrollTop + relTop - cRect.height * 0.28
      container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
    }
  }, [ttsParaIdx])

  // 暂停 / 继续
  const togglePlayPause = useCallback(() => {
    if (ttsState === 'playing') {
      if (audioRef.current) {
        audioRef.current.pause()
        setTtsState('paused')
      } else {
        window.speechSynthesis?.pause()
        setTtsState('paused')
      }
      return
    }
    if (ttsState === 'paused') {
      if (audioRef.current) {
        void audioRef.current.play()
        setTtsState('playing')
      } else {
        window.speechSynthesis?.resume()
        setTtsState('playing')
      }
      return
    }
    void startTtsFrom(ttsParaIdx >= 0 ? ttsParaIdx : activeBook?.lastPara ?? 0)
  }, [ttsState, startTtsFrom, ttsParaIdx, activeBook])

  // 睡眠定时倒计时
  const applySleepMode = (next: SleepMode) => {
    setSleepMode(next)
    if (next === '15' || next === '30' || next === '60') {
      const mins = Number(next)
      setSleepEndAt(Date.now() + mins * 60_000)
      setSleepRemainSec(mins * 60)
    } else {
      setSleepEndAt(0)
      setSleepRemainSec(0)
    }
  }

  useEffect(() => {
    if (!sleepEndAt || ttsState === 'idle') return
    const timer = window.setInterval(() => {
      const rem = Math.max(0, Math.round((sleepEndAt - Date.now()) / 1000))
      setSleepRemainSec(rem)
      if (rem <= 0) {
        setSleepMode('off')
        setSleepEndAt(0)
        stopTts(false)
        setTtsNotice('睡眠定时已到，已停止朗读')
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [sleepEndAt, ttsState, stopTts])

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

  const handleMiniLyricBtn = useCallback(() => {
    if (miniShowLyric && webLyricLocked) {
      setWebLyricLocked(false)
      return
    }
    toggleMiniLyric()
  }, [miniShowLyric, webLyricLocked, toggleMiniLyric])

  // 桌面原生悬浮迷你播放器同步（仅在桌面 WebView2 壳中启用原生双窗，纯浏览器模式使用网页端回退）
  const showMini = minimized && Boolean(activeBook) && (ttsState !== 'idle' || ttsOpen)
  const useNativeMini = hasWebView()
  const currentLyricText = ((ttsParaIdx >= 0 ? paragraphs[ttsParaIdx] : '') || '').replace(/\s+/g, ' ').trim()
  const currentLyricModel = useMemo(() => buildParagraphLyricModel(currentLyricText), [currentLyricText])

  useEffect(() => {
    if (!useNativeMini) return
    if (!showMini) {
      syncMiniPlayer({ visible: false })
      return
    }
    const statusText =
      ttsState === 'loading'
        ? '合成中…'
        : ttsState === 'paused'
          ? `已暂停 · ${Math.max(1, ttsParaIdx + 1)}/${paragraphs.length}`
          : `播放中 · ${Math.max(1, ttsParaIdx + 1)}/${paragraphs.length}`
    syncMiniPlayer({
      visible: true,
      status: statusText,
      lyric: currentLyricText,
      lyricLines: currentLyricModel.lines,
      lyricLineIdx: lyricFrame.lineIdx,
      lyricLineProgress: lyricFrame.lineProgress,
      lyricParaProgress: lyricFrame.paraProgress,
      playing: ttsState === 'playing',
      loading: ttsState === 'loading',
      canPrev: ttsParaIdx > 0,
      canNext: ttsParaIdx < paragraphs.length - 1,
      progress: paragraphs.length > 0 ? Math.round(((Math.max(0, ttsParaIdx) + 1) / paragraphs.length) * 100) : 0,
      rate: ttsRate,
    })
  }, [
    useNativeMini,
    showMini,
    ttsState,
    ttsParaIdx,
    paragraphs.length,
    currentLyricText,
    currentLyricModel.lines,
    lyricFrame.lineIdx,
    lyricFrame.lineProgress,
    lyricFrame.paraProgress,
    ttsRate,
  ])

  const applyTtsRate = useCallback((next: number) => {
    if (!Number.isFinite(next) || next < 0.5 || next > 3.0) return
    ttsRateRef.current = next
    setTtsRate(next)
    localStorage.setItem('pl.novel.ttsRate', String(next))
    if ((ttsState === 'playing' || ttsState === 'loading') && ttsParaIdx >= 0) {
      void startTtsFrom(ttsParaIdx)
    }
  }, [ttsState, ttsParaIdx, startTtsFrom])

  // 响应桌面悬浮迷你播放器按钮
  useEffect(() => {
    if (!useNativeMini) return
    const off = onShellMessage((m) => {
      if (m.t !== 'mini-player-action' || !showMini) return
      const act = String(m.action ?? '')
      if (act === 'toggle') togglePlayPause()
      else if (act === 'prev' && ttsParaIdx > 0) void startTtsFrom(ttsParaIdx - 1)
      else if (act === 'next' && ttsParaIdx < paragraphs.length - 1) void startTtsFrom(ttsParaIdx + 1)
      else if (act === 'rate') {
        const next = Number(m.rate)
        if (Number.isFinite(next) && next >= 0.5 && next <= 3.0) {
          applyTtsRate(next)
        }
      }
      else if (act === 'restore' || act === 'expand') {
        setMinimized(false)
        onOpen()
      } else if (act === 'close') {
        stopTts(true)
        setTtsOpen(false)
        setMinimized(false)
      }
    })
    return off
  }, [useNativeMini, showMini, togglePlayPause, ttsParaIdx, paragraphs.length, startTtsFrom, applyTtsRate, onOpen, stopTts])

  // 书签操作
  const bookmarks = activeBook?.bookmarks ?? []
  const currentHasBookmark = bookmarks.some((bm) => bm.chapter === chapterNum)

  const toggleBookmark = () => {
    if (!activeBook) return
    let next: BookBookmark[]
    if (currentHasBookmark) {
      next = bookmarks.filter((bm) => bm.chapter !== chapterNum)
    } else {
      const pIdx = ttsParaIdx >= 0 ? ttsParaIdx : 0
      const excerpt = (paragraphs[pIdx] ?? paragraphs[0] ?? '').slice(0, 60)
      next = [
        {
          id: `bm-${Date.now().toString(36)}`,
          chapter: chapterNum,
          chapterTitle: currentChapterMeta?.title || `第 ${chapterNum} 章`,
          paraIdx: pIdx,
          excerpt,
          createdAt: Date.now(),
        },
        ...bookmarks,
      ]
    }
    setBooks((prev) => prev.map((b) => (b.id === activeBook.id ? { ...b, bookmarks: next } : b)))
    void sendCmd({ cmd: 'book-progress', bookId: activeBook.id, bookmarks: next, requestId: reqId('tr-bm') })
  }

  const removeBookmark = (id: string) => {
    if (!activeBook) return
    const next = bookmarks.filter((bm) => bm.id !== id)
    setBooks((prev) => prev.map((b) => (b.id === activeBook.id ? { ...b, bookmarks: next } : b)))
    void sendCmd({ cmd: 'book-progress', bookId: activeBook.id, bookmarks: next, requestId: reqId('tr-bm') })
  }

  // 书内搜索
  const runBookSearch = () => {
    if (!activeBook || !searchQuery.trim()) return
    setSearching(true)
    void sendCmd({ cmd: 'book-search', bookId: activeBook.id, query: searchQuery.trim(), requestId: reqId('tr-srch') })
  }

  // 键盘快捷键
  useEffect(() => {
    if (!open || minimized || !activeBook) return
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key === 'ArrowLeft' && chapterNum > 1) {
        e.preventDefault()
        stopTts(true)
        loadChapter(activeBook.id, chapterNum - 1)
      } else if (e.key === 'ArrowRight' && chapterNum < activeBook.chapterCount) {
        e.preventDefault()
        stopTts(true)
        loadChapter(activeBook.id, chapterNum + 1)
      } else if (e.key === ' ') {
        e.preventDefault()
        togglePlayPause()
      } else if (e.key === 'Escape' && fullscreen) {
        e.preventDefault()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, minimized, activeBook, chapterNum, stopTts, loadChapter, togglePlayPause, fullscreen])

  // 过滤书架与目录
  const filteredBooks = useMemo(() => {
    const q = shelfQuery.trim().toLowerCase()
    if (!q) return books
    return books.filter((b) => b.title.toLowerCase().includes(q))
  }, [books, shelfQuery])

  const filteredChapters = useMemo(() => {
    if (!activeBook) return []
    const q = tocFilter.trim().toLowerCase()
    if (!q) return activeBook.chapters
    return activeBook.chapters.filter((c) => c.title.toLowerCase().includes(q) || String(c.num).includes(q))
  }, [activeBook, tocFilter])

  // 仅浏览器无壳时的迷你播放器与独立悬浮歌词兜底
  if (!open || minimized) {
    if (showMini && !useNativeMini) {
      return (
        <>
          <div className="tr-mini-fallback">
            <div className="tr-mini-top">
              <span className="tr-mini-title">
                {ttsState === 'paused' ? '已暂停' : '播放中'} · {Math.max(1, ttsParaIdx + 1)}/{paragraphs.length}
              </span>
              <button type="button" onClick={togglePlayPause}>{ttsState === 'playing' ? '⏸' : '▶'}</button>
              <select
                className="tr-mini-rate-select"
                value={ttsRate}
                title="选择朗读速度"
                aria-label="选择朗读速度"
                onChange={(e) => applyTtsRate(Number(e.target.value))}
              >
                {TTS_RATES.map((r) => (
                  <option key={r} value={r}>
                    {r.toFixed(1)}x
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={`tr-mini-lyric-btn${miniShowLyric ? ' active' : ''}`}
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
              <button type="button" onClick={() => { setMinimized(false); onOpen() }} title="展开阅读器">⤢</button>
              <button type="button" onClick={() => { stopTts(true); setTtsOpen(false); setMinimized(false) }} title="停止并关闭">×</button>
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
      )
    }
    return null
  }

  return (
    <div
      className={`settings-mask tr-mask${fullscreen ? ' fullscreen' : ''}`}
      onClick={() => {
        if (!fullscreen) onClose()
      }}
    >
      <div
        className={`settings tr-modal theme-${theme}${fullscreen ? ' fullscreen' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        {!activeBook ? (
          /* ================= 书架视图 ================= */
          <div className="tr-shelf">
            <div className="tr-head">
              <div className="tr-head-left">
                <span className="tr-brand-ico" aria-hidden>📚</span>
                <span className="tr-title">TXT 阅读器</span>
                <span className="tr-count">{books.length} 份</span>
              </div>
              <div className="tr-head-right">
                <input
                  type="text"
                  className="tr-search-input"
                  value={shelfQuery}
                  placeholder="搜索文档…"
                  onChange={(e) => setShelfQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="tr-primary-btn"
                  disabled={importing}
                  onClick={() => pickTxtBook()}
                >
                  {importing ? '导入中…' : '＋ 导入 TXT'}
                </button>
                <button type="button" className="settings-close" title="关闭（Esc）" onClick={onClose}>
                  ×
                </button>
              </div>
            </div>

            {shelfNotice && (
              <div className="tr-notice-bar">
                <span>{shelfNotice}</span>
                <button type="button" className="tr-link-btn" onClick={() => setShelfNotice('')}>知道了</button>
              </div>
            )}

            <div className="tr-shelf-body">
              {loadingBooks && books.length === 0 ? (
                <div className="tr-empty">正在加载书架…</div>
              ) : filteredBooks.length === 0 ? (
                <div className="tr-empty">
                  <div className="tr-empty-ico">📖</div>
                  <div className="tr-empty-title">{books.length === 0 ? '还没有导入文档' : '没有匹配的文档'}</div>
                  <div className="tr-empty-sub">
                    支持一次多选导入本地 .txt 文档，自动识别 UTF-8 / GBK / UTF-16 编码并智能分章，支持 Win11 离线自然语音后台朗读。
                  </div>
                  {books.length === 0 && (
                    <button type="button" className="tr-primary-btn" onClick={() => pickTxtBook()}>
                      ＋ 导入 TXT 文档
                    </button>
                  )}
                </div>
              ) : (
                <div className="tr-book-grid">
                  {filteredBooks.map((b) => {
                    const lastCh = b.lastChapter ?? 1
                    const pct = b.chapterCount > 0 ? Math.min(100, Math.round((lastCh / b.chapterCount) * 100)) : 0
                    const isRenaming = renamingId === b.id
                    return (
                      <div key={b.id} className="tr-book-card">
                        <div className="tr-book-top">
                          {isRenaming ? (
                            <input
                              className="tr-rename-input"
                              value={renameDraft}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && renameDraft.trim()) {
                                  void sendCmd({ cmd: 'book-rename', bookId: b.id, title: renameDraft.trim(), requestId: reqId('tr-ren') })
                                } else if (e.key === 'Escape') {
                                  setRenamingId(null)
                                }
                              }}
                              onBlur={() => {
                                if (renameDraft.trim() && renameDraft.trim() !== b.title) {
                                  void sendCmd({ cmd: 'book-rename', bookId: b.id, title: renameDraft.trim(), requestId: reqId('tr-ren') })
                                } else {
                                  setRenamingId(null)
                                }
                              }}
                            />
                          ) : (
                            <div
                              className="tr-book-title"
                              title={b.title}
                              onClick={() => loadChapter(b.id, lastCh)}
                            >
                              {b.title}
                            </div>
                          )}
                          <div className="tr-book-meta">
                            <span>{fmtChars(b.totalChars)}</span>
                            <span>·</span>
                            <span>{b.chapterCount} 章</span>
                            <span>·</span>
                            <span>{fmtAgo(b.lastReadAt)}</span>
                          </div>
                        </div>

                        <div className="tr-book-prog">
                          <div className="tr-prog-track">
                            <div className="tr-prog-fill" style={{ width: `${pct}%` }} />
                          </div>
                          <span className="tr-prog-text">
                            第 {lastCh}/{b.chapterCount} 章 · {pct}%
                          </span>
                        </div>

                        <div className="tr-book-acts">
                          <button
                            type="button"
                            className="tr-card-btn primary"
                            onClick={() => loadChapter(b.id, lastCh)}
                          >
                            {b.lastReadAt ? '继续阅读' : '开始阅读'}
                          </button>
                          <button
                            type="button"
                            className="tr-card-btn"
                            title="打开并从上次位置开始朗读"
                            onClick={() => loadChapter(b.id, lastCh, b.lastPara ?? 0)}
                          >
                            🎧 朗读
                          </button>
                          <button
                            type="button"
                            className="tr-card-btn ghost"
                            title="重命名"
                            onClick={() => {
                              setRenamingId(b.id)
                              setRenameDraft(b.title)
                            }}
                          >
                            改名
                          </button>
                          <button
                            type="button"
                            className="tr-card-btn danger"
                            title="从书架移除"
                            onClick={() => {
                              if (!window.confirm(`确认从书架移除《${b.title}》？不会删除原始 TXT 文件。`)) return
                              void sendCmd({ cmd: 'book-delete', bookId: b.id, requestId: reqId('tr-del') })
                            }}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* ================= 阅读视图 ================= */
          <div className="tr-reader">
            <div className="tr-reader-head">
              <div className="tr-reader-left">
                <button
                  type="button"
                  className="tr-btn"
                  title="返回书架"
                  onClick={() => {
                    stopTts(true)
                    setTtsOpen(false)
                    setActiveBookId(null)
                    loadBooks()
                  }}
                >
                  ← 书架
                </button>
                <select
                  className="tr-book-select"
                  value={activeBook.id}
                  title="快速切换书籍"
                  onChange={(e) => {
                    const nextId = e.target.value
                    const target = books.find((b) => b.id === nextId)
                    if (!target) return
                    stopTts(true)
                    loadChapter(target.id, target.lastChapter ?? 1)
                  }}
                >
                  {books.map((b) => (
                    <option key={b.id} value={b.id}>
                      《{b.title}》
                    </option>
                  ))}
                </select>
                <div className="tr-nav-group">
                  <button
                    type="button"
                    className="tr-btn"
                    disabled={chapterNum <= 1}
                    onClick={() => {
                      stopTts(true)
                      loadChapter(activeBook.id, chapterNum - 1)
                    }}
                  >
                    ‹ 上一章
                  </button>
                  <span className="tr-ch-pos">
                    {chapterNum} / {activeBook.chapterCount}
                  </span>
                  <button
                    type="button"
                    className="tr-btn"
                    disabled={chapterNum >= activeBook.chapterCount}
                    onClick={() => {
                      stopTts(true)
                      loadChapter(activeBook.id, chapterNum + 1)
                    }}
                  >
                    下一章 ›
                  </button>
                </div>
              </div>

              <div className="tr-reader-right">
                <div className="tr-seg">
                  <button
                    type="button"
                    disabled={fontSize <= 13}
                    onClick={() => {
                      const n = Math.max(13, fontSize - 1)
                      setFontSize(n)
                      localStorage.setItem('pl.txtreader.fontSize', String(n))
                    }}
                  >
                    A-
                  </button>
                  <span className="tr-seg-val">{fontSize}</span>
                  <button
                    type="button"
                    disabled={fontSize >= 28}
                    onClick={() => {
                      const n = Math.min(28, fontSize + 1)
                      setFontSize(n)
                      localStorage.setItem('pl.txtreader.fontSize', String(n))
                    }}
                  >
                    A+
                  </button>
                </div>

                <div className="tr-seg">
                  {(['dark', 'sepia', 'light'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      className={theme === t ? 'active' : ''}
                      onClick={() => {
                        setTheme(t)
                        localStorage.setItem('pl.txtreader.theme', t)
                      }}
                    >
                      {t === 'dark' ? '深曜' : t === 'sepia' ? '暖纸' : '柔白'}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className={`tr-btn tr-tts-toggle-btn${ttsOpen || ttsState !== 'idle' ? ' active' : ''}`}
                  onClick={() => {
                    if (ttsState !== 'idle') {
                      setTtsOpen((v) => !v)
                    } else if (ttsOpen) {
                      setTtsOpen(false)
                    } else {
                      setTtsOpen(true)
                      void startTtsFrom(activeBook.lastChapter === chapterNum ? (activeBook.lastPara ?? 0) : 0)
                    }
                  }}
                >
                  {ttsState === 'playing' || ttsState === 'loading' ? '🔊 朗读中' : '🎧 朗读'}
                </button>

                <button
                  type="button"
                  className={`tr-btn${currentHasBookmark ? ' active' : ''}`}
                  title={currentHasBookmark ? '移除本章书签' : '添加书签'}
                  onClick={toggleBookmark}
                >
                  {currentHasBookmark ? '★ 已收藏' : '☆ 书签'}
                </button>

                <button
                  type="button"
                  className={`tr-btn${sideOpen ? ' active' : ''}`}
                  onClick={() => setSideOpen((v) => !v)}
                >
                  目录
                </button>

                <button
                  type="button"
                  className={`tr-btn${fullscreen ? ' active' : ''}`}
                  onClick={() => setFullscreen((v) => !v)}
                >
                  {fullscreen ? '退出全屏' : '沉浸全屏'}
                </button>

                <button type="button" className="settings-close" title="关闭" onClick={onClose}>
                  ×
                </button>
              </div>
            </div>

            {(ttsOpen || ttsState !== 'idle') && (
              <div className="tr-tts-bar">
                <button
                  type="button"
                  className="tr-primary-btn small tr-play-btn"
                  onClick={togglePlayPause}
                >
                  {ttsState === 'playing' ? '⏸ 暂停' : ttsState === 'loading' ? '⏳ 准备' : '▶ 播放'}
                </button>
                <button type="button" className="tr-btn" disabled={ttsState === 'idle'} onClick={() => stopTts(true)}>
                  ■ 停止
                </button>
                <button
                  type="button"
                  className="tr-btn"
                  disabled={ttsParaIdx <= 0}
                  title="上一段"
                  onClick={() => void startTtsFrom(Math.max(0, ttsParaIdx - 1))}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="tr-btn"
                  disabled={ttsParaIdx < 0 || ttsParaIdx >= paragraphs.length - 1}
                  title="下一段"
                  onClick={() => void startTtsFrom(Math.min(paragraphs.length - 1, ttsParaIdx + 1))}
                >
                  ›
                </button>

                <select
                  className="tr-tts-select"
                  value={voiceId}
                  onChange={(e) => {
                    const nextId = e.target.value
                    setVoiceId(nextId)
                    localStorage.setItem('pl.novel.ttsVoice', nextId)
                    if (ttsState === 'playing') {
                      const v = voices.find((x) => x.id === nextId)
                      void startTtsFrom(Math.max(0, ttsParaIdx), { voiceOverride: v })
                    }
                  }}
                >
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>

                <select
                  className="tr-tts-select compact"
                  value={ttsRate}
                  onChange={(e) => applyTtsRate(Number(e.target.value))}
                >
                  {TTS_RATES.map((r) => (
                    <option key={r} value={r}>
                      {r.toFixed(1)}x
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  className={`tr-btn${autoNext ? ' active' : ''}`}
                  onClick={() => {
                    const next = !autoNext
                    setAutoNext(next)
                    localStorage.setItem('pl.novel.ttsAutoNext', next ? '1' : '0')
                  }}
                >
                  自动连播
                </button>

                <select
                  className="tr-tts-select compact"
                  value={sleepMode}
                  title="睡眠定时停止"
                  onChange={(e) => applySleepMode(e.target.value as SleepMode)}
                >
                  <option value="off">定时：关</option>
                  <option value="chapter">播完本章</option>
                  <option value="15">15 分钟</option>
                  <option value="30">30 分钟</option>
                  <option value="60">60 分钟</option>
                </select>
                {sleepRemainSec > 0 && (
                  <span className="tr-sleep-badge">
                    {Math.floor(sleepRemainSec / 60)}:{String(sleepRemainSec % 60).padStart(2, '0')}
                  </span>
                )}

                <button
                  type="button"
                  className="tr-btn"
                  title="收起到桌面悬浮迷你播放器，边干活边听书"
                  onClick={() => {
                    setMinimized(true)
                    onClose()
                  }}
                >
                  ▾ 后台播放
                </button>
              </div>
            )}

            {ttsNotice && <div className="tr-tts-notice">{ttsNotice}</div>}

            <div className="tr-reader-main">
              {sideOpen && (
                <aside className="tr-side">
                  <div className="tr-side-tabs">
                    <button type="button" className={sideTab === 'toc' ? 'active' : ''} onClick={() => setSideTab('toc')}>
                      目录 ({activeBook.chapterCount})
                    </button>
                    <button type="button" className={sideTab === 'bookmarks' ? 'active' : ''} onClick={() => setSideTab('bookmarks')}>
                      书签 ({bookmarks.length})
                    </button>
                    <button type="button" className={sideTab === 'search' ? 'active' : ''} onClick={() => setSideTab('search')}>
                      搜索
                    </button>
                  </div>

                  {sideTab === 'toc' && (
                    <>
                      <div className="tr-side-search">
                        <input
                          type="text"
                          value={tocFilter}
                          placeholder="筛选章节…"
                          onChange={(e) => setTocFilter(e.target.value)}
                        />
                      </div>
                      <div className="tr-side-list">
                        {filteredChapters.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={`tr-toc-item${c.num === chapterNum ? ' active' : ''}`}
                            title={c.title}
                            onClick={() => {
                              stopTts(true)
                              loadChapter(activeBook.id, c.num)
                            }}
                          >
                            <span className="tr-toc-num">{c.num}</span>
                            <span className="tr-toc-name">{c.title}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {sideTab === 'bookmarks' && (
                    <div className="tr-side-list">
                      {bookmarks.length === 0 ? (
                        <div className="tr-side-empty">暂无书签，点击顶部「☆ 书签」收藏当前章节</div>
                      ) : (
                        bookmarks.map((bm) => (
                          <div key={bm.id} className="tr-bm-item">
                            <button
                              type="button"
                              className="tr-bm-main"
                              onClick={() => {
                                stopTts(true)
                                loadChapter(activeBook.id, bm.chapter)
                              }}
                            >
                              <div className="tr-bm-title">{bm.chapterTitle}</div>
                              {bm.excerpt && <div className="tr-bm-excerpt">{bm.excerpt}</div>}
                            </button>
                            <button
                              type="button"
                              className="tr-bm-del"
                              title="删除书签"
                              onClick={() => removeBookmark(bm.id)}
                            >
                              ×
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {sideTab === 'search' && (
                    <>
                      <div className="tr-side-search row">
                        <input
                          type="text"
                          value={searchQuery}
                          placeholder="输入全书搜索关键词…"
                          onChange={(e) => setSearchQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') runBookSearch()
                          }}
                        />
                        <button type="button" className="tr-btn" disabled={searching || !searchQuery.trim()} onClick={runBookSearch}>
                          {searching ? '…' : '搜'}
                        </button>
                      </div>
                      <div className="tr-side-list">
                        {searchHits.length === 0 ? (
                          <div className="tr-side-empty">{searching ? '正在搜索整本书…' : '输入关键词按回车搜索'}</div>
                        ) : (
                          searchHits.map((h, i) => (
                            <button
                              key={`${h.chapter}-${i}`}
                              type="button"
                              className="tr-search-hit"
                              onClick={() => {
                                stopTts(true)
                                loadChapter(activeBook.id, h.chapter)
                              }}
                            >
                              <div className="tr-hit-title">
                                第 {h.chapter} 章 · {h.title}
                              </div>
                              <div className="tr-hit-snippet">{h.snippet}</div>
                            </button>
                          ))
                        )}
                      </div>
                    </>
                  )}
                </aside>
              )}

              <div className="tr-body" ref={bodyRef} style={{ fontSize }}>
                {chapterLoading ? (
                  <div className="tr-empty">正在加载章节…</div>
                ) : (
                  <article className="tr-article">
                    {paragraphs.map((p, idx) => (
                      <p
                        key={idx}
                        data-para={idx}
                        className={`tr-para${idx === 0 ? ' tr-para-heading' : ''}${idx === ttsParaIdx ? ' speaking' : ''}`}
                        title="双击从本段开始朗读"
                        onDoubleClick={() => void startTtsFrom(idx)}
                        onClick={() => {
                          if (ttsOpen && ttsState !== 'idle') void startTtsFrom(idx)
                        }}
                      >
                        {p}
                      </p>
                    ))}
                    <div className="tr-footer-nav">
                      <button
                        type="button"
                        className="tr-btn"
                        disabled={chapterNum <= 1}
                        onClick={() => {
                          stopTts(true)
                          loadChapter(activeBook.id, chapterNum - 1)
                        }}
                      >
                        ‹ 上一章
                      </button>
                      <span className="tr-footer-pos">
                        第 {chapterNum} / {activeBook.chapterCount} 章
                      </span>
                      <button
                        type="button"
                        className="tr-btn"
                        disabled={chapterNum >= activeBook.chapterCount}
                        onClick={() => {
                          stopTts(true)
                          loadChapter(activeBook.id, chapterNum + 1)
                        }}
                      >
                        下一章 ›
                      </button>
                    </div>
                  </article>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
