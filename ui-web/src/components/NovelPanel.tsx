import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NovelChapterBrief, NovelStatusReport } from '../types'
import {
  listReaderVoices,
  pickDefaultVoice,
  pickOfflineFallbackVoice,
  queryEdgeTtsStatus,
  requestBackendTts,
  requestInstallEdgeTts,
  splitParagraphForTts,
  type ReaderVoice,
} from '../tts'

interface Props {
  enabled: boolean
  report: NovelStatusReport | null
  loading: boolean
  chapterPreview: { chapter: number; content: string; loading: boolean } | null
  actionFeedback?: { kind: 'ok' | 'warn' | 'err'; text: string } | null
  actionBusy?: boolean
  minimized?: boolean
  onMinimize?: () => void
  onRestore?: () => void
  onRefresh: () => void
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
  loading,
  chapterPreview,
  actionFeedback,
  actionBusy,
  minimized = false,
  onMinimize,
  onRestore,
  onRefresh,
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
  const [ttsNotice, setTtsNotice] = useState('')
  const [voices, setVoices] = useState<ReaderVoice[]>(() => listReaderVoices())
  const [voiceId, setVoiceId] = useState<string>(loadTtsVoiceId)
  const [ttsRate, setTtsRate] = useState<number>(loadTtsRate)
  const [ttsAutoNext, setTtsAutoNext] = useState<boolean>(loadTtsAutoNext)
  const [edgeCliReady, setEdgeCliReady] = useState<boolean>(false)
  const [sapiVoices, setSapiVoices] = useState<Array<{ id: string; label: string; lang: string }>>([])
  const [installingTts, setInstallingTts] = useState<boolean>(false)
  const [ttsMenu, setTtsMenu] = useState<'voice' | 'rate' | null>(null)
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
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null)
  const autoStartNextRef = useRef(false)
  const paraRefs = useRef<Map<number, HTMLElement>>(new Map())
  const ttsBarRef = useRef<HTMLDivElement>(null)
  const prevMinimizedRef = useRef(minimized)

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

  const chapters = report?.chapters ?? []

  // 检测后端 edge-tts 与 Windows SAPI5 离线自然语音状态
  useEffect(() => {
    let alive = true
    void queryEdgeTtsStatus().then((st) => {
      if (!alive) return
      setEdgeCliReady(st.installed)
      setSapiVoices(st.sapiVoices)
      const list = listReaderVoices(st.sapiVoices)
      setVoices(list)
      setVoiceId((cur) => {
        if (cur && (!cur.startsWith('edge:') || st.installed) && !cur.startsWith('kokoro:')) {
          return cur
        }
        const picked = pickDefaultVoice(list, undefined, { edgeCliReady: st.installed })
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
      if (ttsBarRef.current && !ttsBarRef.current.contains(e.target as Node)) {
        setTtsMenu(null)
      }
    }
    window.addEventListener('mousedown', onDocDown)
    return () => window.removeEventListener('mousedown', onDocDown)
  }, [ttsMenu])

  // 监听 WebView2 异步加载微软神经语音列表
  useEffect(() => {
    const refreshVoices = () => {
      const list = listReaderVoices(sapiVoices)
      setVoices(list)
      setVoiceId((cur) => {
        const picked = pickDefaultVoice(list, cur, { edgeCliReady })
        return picked ? picked.id : cur
      })
    }
    refreshVoices()
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (synth) {
      synth.addEventListener?.('voiceschanged', refreshVoices)
      return () => synth.removeEventListener?.('voiceschanged', refreshVoices)
    }
  }, [edgeCliReady, sapiVoices])

  const stopTts = useCallback(() => {
    ttsRunIdRef.current++
    autoStartNextRef.current = false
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
  }, [])

  // 卸载/关窗时务必停止朗读
  useEffect(() => stopTts, [stopTts])

  // 打开看板且有章节时默认自动加载最新一章，避免右侧阅读区一片空白
  useEffect(() => {
    if (!selectedChapter && chapters.length > 0) {
      const latest = chapters[chapters.length - 1]!
      setSelectedChapter(latest)
      onReadChapter(latest.num)
    }
  }, [chapters, selectedChapter, onReadChapter])

  // 切换章节时阅读区滚回顶部
  useEffect(() => {
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
  }, [selectedChapter?.id, chapterPreview?.chapter])

  const selectChapter = useCallback(
    (c: NovelChapterBrief, keepAutoPlay = false) => {
      if (!keepAutoPlay) stopTts()
      setSelectedChapter(c)
      onReadChapter(c.num)
    },
    [onReadChapter, stopTts],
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
        else if (ttsState !== 'idle' && onMinimize) onMinimize()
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
  const pct = meta && meta.targetWords > 0 ? Math.min(100, (report!.totalWords / meta.targetWords) * 100) : 0
  const recentChapters = useMemo(() => chapters.slice(-24), [chapters])
  const maxChWords = useMemo(
    () => recentChapters.reduce((m, c) => (c.words > m ? c.words : m), 0),
    [recentChapters],
  )
  const overdueSet = useMemo(() => new Set((report?.overdueThreads ?? []).map((t) => t.id)), [report?.overdueThreads])

  const parsed = useMemo(() => {
    if (!chapterPreview?.content) return null
    return parseReadableChapter(chapterPreview.content, selectedChapter)
  }, [chapterPreview?.content, selectedChapter])

  const activeVoice = useMemo(
    () => pickDefaultVoice(voices, voiceId, { edgeCliReady }),
    [voices, voiceId, edgeCliReady],
  )

  /** 用本机 speechSynthesis 朗读一段子句 */
  const speakViaNative = useCallback(
    (text: string, voice: SpeechSynthesisVoice | undefined, rate: number, runId: number): Promise<void> =>
      new Promise((resolve, reject) => {
        const synth = window.speechSynthesis
        if (!synth) {
          reject(new Error('当前环境不支持语音合成'))
          return
        }
        const u = new SpeechSynthesisUtterance(text)
        if (voice) {
          u.voice = voice
          u.lang = voice.lang
        } else {
          u.lang = 'zh-CN'
        }
        u.rate = rate
        u.onend = () => resolve()
        u.onerror = (ev) => {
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
    (audio: HTMLAudioElement, runId: number): Promise<void> =>
      new Promise((resolve, reject) => {
        if (ttsRunIdRef.current !== runId) {
          resolve()
          return
        }
        ttsAudioRef.current = audio
        audio.onended = () => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          resolve()
        }
        audio.onerror = () => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          if (ttsRunIdRef.current !== runId) {
            resolve()
            return
          }
          const code = audio.error?.code
          reject(new Error(code ? `音频播放失败（code=${code}）` : '音频播放失败'))
        }
        void audio.play().catch((e) => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          if (ttsRunIdRef.current !== runId) {
            resolve()
            return
          }
          reject(e instanceof Error ? e : new Error(String(e)))
        })
      }),
    [],
  )

  /** 从指定段落索引开始朗读当前章（支持直接传入覆盖的音色/语速，避免切换时读到旧闭包状态） */
  const startTtsFrom = useCallback(
    (startIdx = 0, override?: { voiceId?: string; rate?: number }) => {
      if (!parsed || !parsed.paragraphs.length) return
      stopTts()
      const runId = ++ttsRunIdRef.current
      const chosenVoice = override?.voiceId
        ? pickDefaultVoice(voices, override.voiceId, { edgeCliReady })
        : activeVoice
      const chosenRate = override?.rate ?? ttsRate
      setTtsOpen(true)
      setTtsNotice('')
      setTtsState('playing')

      const run = async () => {
        let curVoice = chosenVoice
        let didFallback = false
        // 方案 1 + 2：滑动预取窗口 + 预解码 HTMLAudioElement，彻底消除换行停顿（含连续短对话）
        const isSpeakable = (s: string) => /[\p{L}\p{N}]/u.test(s)
        const prefetchMap = new Map<number, Promise<HTMLAudioElement>>()
        const schedulePrefetch = (fromIdx: number, voiceName: string) => {
          const limit = voiceName.startsWith('sapi:') ? 2 : 3
          let queued = 0
          for (let j = fromIdx; j < parsed.paragraphs.length && queued < limit; j++) {
            const cand = parsed.paragraphs[j]!
            if (cand.kind === 'hr' || !isSpeakable(cand.text)) continue
            queued++
            if (prefetchMap.has(j)) continue
            const p = requestBackendTts(cand.text, voiceName, chosenRate).then(({ dataUrl }) => {
              const audio = new Audio(dataUrl)
              audio.preload = 'auto'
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

        for (let i = Math.max(0, startIdx); i < parsed.paragraphs.length; i++) {
          if (ttsRunIdRef.current !== runId) return
          const item = parsed.paragraphs[i]!
          if (item.kind === 'hr' || !isSpeakable(item.text)) continue

          setTtsParaIdx(i)
          const el = paraRefs.current.get(i)
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })

          // 后端常驻 Worker 模式（支持 Windows 离线 SAPI5 自然语音 + Edge-TTS，提前预取并预解码 Audio）
          const backendVoice =
            curVoice?.backendVoiceId || (curVoice?.group === 'edge-cli' ? curVoice.edgeShortName : undefined)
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
              await playAudioEl(audio, runId)
              continue
            } catch (err) {
              if (ttsRunIdRef.current !== runId) return
              prefetchMap.clear()
              const reason = err instanceof Error && err.message ? `：${err.message}` : ''
              const fb = pickOfflineFallbackVoice(voices)
              if (!didFallback) {
                didFallback = true
                if (curVoice?.group === 'edge-cli' && !edgeCliReady) {
                  setTtsNotice(`尚未安装 edge-tts，已用系统语音（${fb?.label ?? '默认'}）播放`)
                } else {
                  setTtsNotice(`当前神经语音暂不可用（${reason.replace(/^：/, '') || '合成异常'}），已切换系统语音（${fb?.label ?? '默认'}）`)
                }
              }
              curVoice = fb
              setTtsState('playing')
            }
          }

          // WebView2 原生 Edge Online Natural 神经语音 / 本机离线语音（按短句分段防长句截断）
          const chunks = splitParagraphForTts(item.text)
          for (const chunk of chunks) {
            if (ttsRunIdRef.current !== runId) return
            try {
              await speakViaNative(chunk, curVoice?.nativeVoice, chosenRate, runId)
            } catch {
              if (ttsRunIdRef.current !== runId) return
              const fb = pickOfflineFallbackVoice(voices)
              if (fb && fb.id !== curVoice?.id) {
                curVoice = fb
                if (!didFallback) {
                  didFallback = true
                  setTtsNotice(`在线神经语音暂不可用，已自动切换离线语音（${fb.label}）`)
                }
                await speakViaNative(chunk, fb.nativeVoice, chosenRate, runId).catch(() => {})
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
        if (ttsAutoNext && nextChapter) {
          autoStartNextRef.current = true
          selectChapter(nextChapter, true)
        }
      }

      void run()
    },
    [parsed, stopTts, activeVoice, edgeCliReady, ttsRate, voices, playAudioEl, speakViaNative, ttsAutoNext, nextChapter, selectChapter],
  )

  // 自动连播：切到下一章且正文加载完毕后自动从第 0 段续读
  useEffect(() => {
    if (!autoStartNextRef.current) return
    if (chapterPreview?.loading || !parsed || !selectedChapter) return
    if (chapterPreview?.chapter !== selectedChapter.num) return
    autoStartNextRef.current = false
    startTtsFrom(0)
  }, [chapterPreview?.loading, chapterPreview?.chapter, parsed, selectedChapter, startTtsFrom])

  const togglePlayPause = () => {
    if (ttsState === 'idle') {
      startTtsFrom(ttsParaIdx >= 0 ? ttsParaIdx : 0)
      return
    }
    if (ttsState === 'playing') {
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause()
      } else {
        window.speechSynthesis?.pause()
      }
      setTtsState('paused')
      return
    }
    if (ttsState === 'paused') {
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
      const idx = Math.max(0, ttsParaIdx)
      startTtsFrom(idx, { voiceId: nextId })
    }
  }

  const handleRateChange = (nextRate: number) => {
    setTtsRate(nextRate)
    setTtsMenu(null)
    try {
      localStorage.setItem('pl.novel.ttsRate', String(nextRate))
    } catch {
      /* ignore */
    }
    if (ttsState === 'playing' || ttsState === 'paused' || ttsState === 'loading') {
      const idx = Math.max(0, ttsParaIdx)
      startTtsFrom(idx, { rate: nextRate })
    }
  }

  const handleInstallTts = async () => {
    if (installingTts) return
    setInstallingTts(true)
    setTtsMenu(null)
    setTtsNotice('正在通过 pip 安装微软在线神经语音（edge-tts），请稍候…')
    const res = await requestInstallEdgeTts((msg) => setTtsNotice(msg))
    setInstallingTts(false)
    if (res.ok) {
      setEdgeCliReady(true)
      setTtsNotice(`在线神经语音已就绪（${res.message}），可直接切换云希/晓晓等音色`)
    } else {
      setTtsNotice(`安装失败：${res.message}`)
    }
  }

  const toggleAutoNext = () => {
    setTtsAutoNext((v) => {
      const next = !v
      try {
        localStorage.setItem('pl.novel.ttsAutoNext', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const neuralVoices = useMemo(() => voices.filter((v) => v.group === 'neural' || v.group === 'edge-cli'), [voices])
  const offlineVoices = useMemo(() => voices.filter((v) => v.group === 'offline'), [voices])
  const otherVoices = useMemo(() => voices.filter((v) => v.group === 'other'), [voices])

  const totalParas = parsed?.paragraphs.length ?? 0
  const ttsProgressPct =
    totalParas > 0 && ttsParaIdx >= 0 ? Math.min(100, Math.round(((ttsParaIdx + 1) / totalParas) * 100)) : 0

  // 窗口缩放时自动把悬浮控制条夹回可视区域内
  useEffect(() => {
    if (!minimized || !miniPos) return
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
  }, [minimized, miniPos])

  const onMiniPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return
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
      const ny = Math.max(8, Math.min(window.innerHeight - h - 8, d.origY + dy))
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

  if (minimized) {
    const miniStyle: React.CSSProperties | undefined = miniPos
      ? { left: `${miniPos.x}px`, top: `${miniPos.y}px`, right: 'auto', bottom: 'auto' }
      : undefined
    return (
      <div
        ref={miniRef}
        className={`novel-mini-player${miniDragging ? ' dragging' : ''}`}
        style={miniStyle}
        role="region"
        aria-label="后台音频控制条"
        onPointerDown={onMiniPointerDown}
      >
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
            title="停止并关闭"
            onClick={() => {
              stopTts()
              onClose()
            }}
          >
            ×
          </button>
        </div>

        <div className="novel-mini-progress">
          <div className="novel-mini-progress-fill" style={{ width: `${ttsProgressPct}%` }} />
        </div>
      </div>
    )
  }

  return (
    <div
      className="settings-mask"
      onClick={() => {
        if (ttsState !== 'idle' && onMinimize) onMinimize()
        else onClose()
      }}
    >
      <div className={`settings novel-modal${immersive ? ' immersive' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span className="novel-modal-heading">
            长篇网文工程看板
            {immersive && selectedChapter && (
              <span className="novel-heading-sub">
                · 第 {selectedChapter.num} 章 {selectedChapter.title}
              </span>
            )}
          </span>
          <div className="usage-head-actions">
            {!immersive && report?.exists && (
              <>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={onCheckAll}
                  title="对全书章节运行规则一致性检查"
                >
                  全书检查
                </button>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={() => onExport('md')}
                  title="合并导出全书为 Markdown"
                >
                  导出 MD
                </button>
                <button
                  type="button"
                  className="usage-refresh-btn"
                  disabled={actionBusy}
                  onClick={() => onExport('txt')}
                  title="合并导出全书为 TXT"
                >
                  导出 TXT
                </button>
              </>
            )}
            {!immersive && report?.exists && enabled && (
              <button
                type="button"
                className="novel-primary-btn"
                onClick={() => {
                  onWriteNext()
                  onClose()
                }}
                title="新建独立会话并按上下文包续写下一章"
              >
                写下一章（第 {(meta?.currentChapter ?? 0) + 1} 章）
              </button>
            )}
            {!immersive && (
              <button type="button" className="usage-refresh-btn" disabled={loading} onClick={onRefresh}>
                {loading ? '刷新中…' : '刷新'}
              </button>
            )}
            {ttsState !== 'idle' && onMinimize && (
              <button
                type="button"
                className="usage-refresh-btn"
                onClick={onMinimize}
                title="最小化为迷你播放器，在后台继续朗读"
              >
                ▾ 后台播放
              </button>
            )}
            {immersive && (
              <button type="button" className="usage-refresh-btn" onClick={() => setImmersive(false)}>
                返回看板
              </button>
            )}
            <button type="button" className="settings-close" onClick={onClose} title="关闭 (Esc)">
              ×
            </button>
          </div>
        </div>

        <div className={`settings-scroll usage-body novel-body${immersive ? ' immersive' : ''}`}>
          {!immersive && !enabled && (
            <div className="novel-banner">
              <span>当前未启用「长篇网文写作」插件，模型无法调用 novel 工具。</span>
              <button
                type="button"
                className="usage-refresh-btn"
                onClick={() => {
                  onClose()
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

          {loading && !report ? (
            <div className="usage-empty-state">正在读取小说工程…</div>
          ) : !report?.exists || !meta ? (
            <div className="novel-empty-card">
              <div className="novel-empty-title">当前工作目录尚未初始化小说工程</div>
              <div className="novel-empty-desc">
                启用「长篇网文写作」插件后，直接在对话里告诉模型“帮我立项一部玄幻小说《xxx》”，模型会调用{' '}
                <code>novel_write(action=init)</code> 创建设定、人物、大纲、章节与伏笔骨架。
              </div>
              {report?.novelDir && <div className="novel-empty-path mono">目标目录：{report.novelDir}</div>}
            </div>
          ) : (
            <>
              {!immersive && (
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

              {(tab === 'chapters' || immersive) && (
                <div className={`novel-split${immersive ? ' immersive' : ''}`}>
                  {!immersive && (
                    <div className="novel-list-pane">
                      {chapters.length === 0 ? (
                        <div className="usage-empty-inline">暂无章节</div>
                      ) : (
                        chapters.map((c) => {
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
                              <span className={`novel-ch-status ${c.status}`}>
                                {c.status === 'committed' ? '已提交' : c.status === 'reviewed' ? '已审' : '草稿'}
                              </span>
                              <span className="mono novel-ch-words">{c.words.toLocaleString()}</span>
                            </button>
                          )
                        })
                      )}
                    </div>
                  )}

                  <div className={`novel-reader-pane paper-${readerPaper}`}>
                    {/* 阅读器工具栏 */}
                    <div className="novel-reader-bar">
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

                        <div className="novel-reader-seg" title="阅读纸色">
                          {(['dark', 'sepia', 'light'] as const).map((p) => (
                            <button
                              key={p}
                              type="button"
                              className={`novel-reader-btn${readerPaper === p ? ' active' : ''}`}
                              onClick={() => changePaper(p)}
                            >
                              {PAPER_LABELS[p]}
                            </button>
                          ))}
                        </div>

                        <button
                          type="button"
                          className={`novel-reader-btn${ttsOpen || ttsState !== 'idle' ? ' active' : ''}`}
                          disabled={!parsed || showRaw}
                          onClick={() => {
                            if (ttsState === 'idle' && !ttsOpen) {
                              setTtsOpen(true)
                              startTtsFrom(0)
                            } else {
                              setTtsOpen((v) => !v)
                            }
                          }}
                          title="语音朗读本章（支持多音色与自动连播）"
                        >
                          {ttsState === 'playing' ? '🔊 朗读中' : ttsState === 'paused' ? '⏸ 已暂停' : '🎧 朗读'}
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
                          {immersive ? '退出沉浸' : '沉浸阅读'}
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
                                    : '▶ 开始朗读'}
                            </button>
                            {ttsState !== 'idle' && (
                              <button type="button" className="novel-reader-btn" onClick={stopTts}>
                                ■ 停止
                              </button>
                            )}
                          </div>

                          {/* 自定义音色选择器 */}
                          <div className="novel-tts-dropdown">
                            <button
                              type="button"
                              className={`novel-tts-trigger${ttsMenu === 'voice' ? ' open' : ''}`}
                              onClick={() => setTtsMenu((m) => (m === 'voice' ? null : 'voice'))}
                              title="切换朗读音色"
                            >
                              <span className="novel-tts-trigger-lbl">音色</span>
                              <span className="novel-tts-trigger-val">{activeVoice?.label ?? '系统默认语音'}</span>
                              <span className="novel-tts-caret">▾</span>
                            </button>
                            {ttsMenu === 'voice' && (
                              <div className="novel-tts-popover voice-pop">
                                {neuralVoices.length > 0 && (
                                  <div className="novel-tts-group">
                                    <div className="novel-tts-group-head">
                                      <span>微软自然 / 神经语音（推荐）</span>
                                      {neuralVoices[0]?.group === 'edge-cli' && (
                                        <span className={`novel-tts-badge${edgeCliReady ? ' ok' : ''}`}>
                                          {edgeCliReady ? '已就绪' : '需安装'}
                                        </span>
                                      )}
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
                              <span className="novel-tts-trigger-lbl">语速</span>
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

                          <button
                            type="button"
                            className={`novel-reader-btn${ttsAutoNext ? ' active' : ''}`}
                            onClick={toggleAutoNext}
                            title="本章读完后自动翻到下一章继续朗读"
                          >
                            自动连播
                          </button>

                          {ttsState !== 'idle' && onMinimize && (
                            <button
                              type="button"
                              className="novel-reader-btn"
                              onClick={onMinimize}
                              title="收缩为后台迷你播放器，可一边对话/工作一边听书"
                            >
                              ▾ 后台播放
                            </button>
                          )}

                          {neuralVoices[0]?.group === 'edge-cli' && !edgeCliReady && (
                            <button
                              type="button"
                              className="novel-tts-install-btn"
                              disabled={installingTts}
                              onClick={() => void handleInstallTts()}
                              title="自动安装 edge-tts 以解锁微软云希/晓晓等在线自然神经语音"
                            >
                              {installingTts ? '安装中…' : '✨ 安装在线音色'}
                            </button>
                          )}
                        </div>

                        {ttsNotice && <div className="novel-tts-notice">{ttsNotice}</div>}
                      </div>
                    )}

                    {/* 阅读正文滚动区 */}
                    <div ref={readerScrollRef} className="novel-reader-scroll">
                      {!selectedChapter ? (
                        <div className="usage-empty-inline">点击左侧章节开始阅读</div>
                      ) : chapterPreview?.loading ? (
                        <div className="usage-empty-inline">正在读取 {selectedChapter.id}…</div>
                      ) : showRaw ? (
                        <pre className="novel-preview-text">{chapterPreview?.content || '（空）'}</pre>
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
                                  <h2 key={idx} className="novel-book-h2">
                                    {item.text}
                                  </h2>
                                ) : (
                                  <p
                                    key={idx}
                                    ref={(el) => {
                                      if (el) paraRefs.current.set(idx, el)
                                      else paraRefs.current.delete(idx)
                                    }}
                                    className={`novel-book-p${ttsParaIdx === idx ? ' speaking' : ''}${ttsOpen ? ' clickable' : ''}`}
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

              {!immersive && tab === 'threads' && (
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

              {!immersive && tab === 'characters' && (
                <div className="novel-char-grid">
                  {report.characters.length === 0 ? (
                    <div className="usage-empty-inline">暂无人物卡</div>
                  ) : (
                    report.characters.map((c) => (
                      <div key={c.id} className="novel-char-card">
                        <div className="novel-char-head">
                          <span className="novel-char-name">{c.name}</span>
                          <span className="mono usage-dim">{c.id}</span>
                          {c.importance && <span className="novel-tag">{c.importance}</span>}
                        </div>
                        {c.aliases.length > 0 && <div className="novel-char-line">别名：{c.aliases.join(' / ')}</div>}
                        {c.faction && <div className="novel-char-line">阵营：{c.faction}</div>}
                        {c.state.realm && (
                          <div className="novel-char-line">
                            境界：{c.state.realm}
                            {c.state.publicRealm ? `（对外：${c.state.publicRealm}）` : ''}
                          </div>
                        )}
                        {c.state.status && <div className="novel-char-line">状态：{c.state.status}</div>}
                        {c.state.location && <div className="novel-char-line">位置：{c.state.location}</div>}
                        {c.state.items && c.state.items.length > 0 && (
                          <div className="novel-char-line">持有：{c.state.items.join('、')}</div>
                        )}
                        {c.state.lastChapter && (
                          <div className="novel-char-line mono usage-dim">最近出场：{c.state.lastChapter}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
