import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NovelChapterBrief, NovelStatusReport } from '../types'
import {
  listReaderVoices,
  pickDefaultVoice,
  pickOfflineFallbackVoice,
  requestBackendTts,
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
  const ttsRunIdRef = useRef(0)
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null)
  const autoStartNextRef = useRef(false)
  const paraRefs = useRef<Map<number, HTMLElement>>(new Map())

  const chapters = report?.chapters ?? []

  // 监听 WebView2 异步加载微软神经语音列表
  useEffect(() => {
    const refreshVoices = () => {
      const list = listReaderVoices()
      setVoices(list)
      setVoiceId((cur) => {
        const picked = pickDefaultVoice(list, cur)
        return picked ? picked.id : cur
      })
    }
    refreshVoices()
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (synth) {
      synth.addEventListener?.('voiceschanged', refreshVoices)
      return () => synth.removeEventListener?.('voiceschanged', refreshVoices)
    }
  }, [])

  const stopTts = useCallback(() => {
    ttsRunIdRef.current++
    autoStartNextRef.current = false
    try {
      window.speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    if (ttsAudioRef.current) {
      try {
        ttsAudioRef.current.pause()
        ttsAudioRef.current.src = ''
      } catch {
        /* ignore */
      }
      ttsAudioRef.current = null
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (immersive) setImmersive(false)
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
  }, [immersive, prevChapter, nextChapter, onClose])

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

  const activeVoice = useMemo(() => pickDefaultVoice(voices, voiceId), [voices, voiceId])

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

  /** 用 Audio 元素播放后端返回的 MP3 dataUrl */
  const playDataUrl = useCallback(
    (dataUrl: string, runId: number): Promise<void> =>
      new Promise((resolve, reject) => {
        if (ttsRunIdRef.current !== runId) {
          resolve()
          return
        }
        const audio = new Audio(dataUrl)
        ttsAudioRef.current = audio
        audio.onended = () => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          resolve()
        }
        audio.onerror = () => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          reject(new Error('音频播放失败'))
        }
        void audio.play().catch((e) => {
          if (ttsAudioRef.current === audio) ttsAudioRef.current = null
          reject(e instanceof Error ? e : new Error(String(e)))
        })
      }),
    [],
  )

  /** 从指定段落索引开始朗读当前章 */
  const startTtsFrom = useCallback(
    (startIdx = 0) => {
      if (!parsed || !parsed.paragraphs.length) return
      stopTts()
      const runId = ++ttsRunIdRef.current
      setTtsOpen(true)
      setTtsNotice('')
      setTtsState('playing')

      const run = async () => {
        let curVoice = activeVoice
        let didFallback = false
        for (let i = Math.max(0, startIdx); i < parsed.paragraphs.length; i++) {
          if (ttsRunIdRef.current !== runId) return
          const item = parsed.paragraphs[i]!
          if (item.kind === 'hr' || !item.text.trim()) continue

          setTtsParaIdx(i)
          const el = paraRefs.current.get(i)
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })

          // 后端 edge-tts CLI 模式（按段合成 MP3，失败自动切本地语音）
          if (curVoice?.group === 'edge-cli' && curVoice.edgeShortName) {
            try {
              setTtsState('loading')
              const res = await requestBackendTts(item.text, curVoice.edgeShortName, ttsRate)
              if (ttsRunIdRef.current !== runId) return
              setTtsState('playing')
              await playDataUrl(res.dataUrl, runId)
              continue
            } catch {
              const fb = pickOfflineFallbackVoice(voices)
              if (!didFallback) {
                didFallback = true
                setTtsNotice(fb ? `在线合成不可用，已切换本机离线语音（${fb.label}）` : '在线合成不可用，已切换默认系统语音')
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
              await speakViaNative(chunk, curVoice?.nativeVoice, ttsRate, runId)
            } catch {
              if (ttsRunIdRef.current !== runId) return
              const fb = pickOfflineFallbackVoice(voices)
              if (fb && fb.id !== curVoice?.id) {
                curVoice = fb
                if (!didFallback) {
                  didFallback = true
                  setTtsNotice(`在线神经语音暂不可用，已自动切换离线语音（${fb.label}）`)
                }
                await speakViaNative(chunk, fb.nativeVoice, ttsRate, runId).catch(() => {})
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
    [parsed, stopTts, activeVoice, ttsRate, voices, playDataUrl, speakViaNative, ttsAutoNext, nextChapter, selectChapter],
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
    try {
      localStorage.setItem('pl.novel.ttsVoice', nextId)
    } catch {
      /* ignore */
    }
    if (ttsState === 'playing' || ttsState === 'paused') {
      const idx = Math.max(0, ttsParaIdx)
      setTimeout(() => startTtsFrom(idx), 30)
    }
  }

  const handleRateChange = (nextRate: number) => {
    setTtsRate(nextRate)
    try {
      localStorage.setItem('pl.novel.ttsRate', String(nextRate))
    } catch {
      /* ignore */
    }
    if (ttsState === 'playing' || ttsState === 'paused') {
      const idx = Math.max(0, ttsParaIdx)
      setTimeout(() => startTtsFrom(idx), 30)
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

  return (
    <div className="settings-mask" onClick={onClose}>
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
                      <div className="novel-tts-bar">
                        <div className="novel-tts-actions">
                          <button type="button" className="novel-tts-play" onClick={togglePlayPause}>
                            {ttsState === 'playing' ? '⏸ 暂停' : ttsState === 'paused' ? '▶ 继续' : ttsState === 'loading' ? '⏳ 合成中' : '▶ 开始朗读'}
                          </button>
                          {ttsState !== 'idle' && (
                            <button type="button" className="novel-reader-btn" onClick={stopTts}>
                              ■ 停止
                            </button>
                          )}
                        </div>

                        <label className="novel-tts-field">
                          <span className="novel-tts-label">音色</span>
                          <select
                            className="novel-tts-select"
                            value={activeVoice?.id ?? ''}
                            onChange={(e) => handleVoiceChange(e.target.value)}
                          >
                            {voices.length === 0 && <option value="">系统默认语音</option>}
                            {neuralVoices.length > 0 && (
                              <optgroup label="微软神经语音（在线自然）">
                                {neuralVoices.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.label}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {offlineVoices.length > 0 && (
                              <optgroup label="本机离线语音（断网可用）">
                                {offlineVoices.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.label}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {otherVoices.length > 0 && (
                              <optgroup label="其他语音">
                                {otherVoices.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.label}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                        </label>

                        <label className="novel-tts-field">
                          <span className="novel-tts-label">语速</span>
                          <select
                            className="novel-tts-select compact"
                            value={String(ttsRate)}
                            onChange={(e) => handleRateChange(Number(e.target.value))}
                          >
                            {TTS_RATES.map((r) => (
                              <option key={r} value={String(r)}>
                                {r.toFixed(1)}x
                              </option>
                            ))}
                          </select>
                        </label>

                        <button
                          type="button"
                          className={`novel-reader-btn${ttsAutoNext ? ' active' : ''}`}
                          onClick={toggleAutoNext}
                          title="本章读完后自动翻到下一章继续朗读"
                        >
                          自动连播
                        </button>

                        {ttsNotice && <span className="novel-tts-notice">{ttsNotice}</span>}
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
