/**
 * 小说阅读器语音朗读双引擎工具：
 *   1. 收费在线语音服务（默认 DeepSeek `/v1/tools/tts`，兼容 OpenAI `/v1/audio/speech` 等自定义服务商）；
 *   2. 本机 Windows 离线自然语音（SAPI5）与系统离线语音（speechSynthesis localService）断网兜底。
 */

import { hasBridge, onHostLine, sendCmd } from './bridge'

export type VoiceGroup = 'cloud' | 'neural' | 'offline' | 'other'

export interface CloudTtsVoice {
  id: string
  voiceId: string
  label: string
  lang: string
}

export type TtsProtocol = 'deepseek' | 'doubao' | 'openai'

export interface CloudTtsProviderView {
  id: string
  name: string
  protocol: TtsProtocol
  endpoint: string
  hasApiKey: boolean
  apiKeyMasked: string
  model: string
  voices: string
}

export interface CloudTtsConfigView {
  configured: boolean
  endpoint: string
  hasApiKey: boolean
  apiKeyMasked: string
  model: string
  voices: string
  protocol: TtsProtocol
  activeProvider: string
  providers: CloudTtsProviderView[]
}

export interface ReaderVoice {
  /** 唯一标识：cloud:<voiceId> / sapi:<voiceName> / native:<voiceURI> */
  id: string
  label: string
  group: VoiceGroup
  lang: string
  isLocal: boolean
  nativeVoice?: SpeechSynthesisVoice
  backendVoiceId?: string
}

const FRIENDLY_VOICE_MAP: Array<{ match: RegExp; label: string; priority: number }> = [
  { match: /\bYunxi\b/i, label: '云希 · 沉稳叙事男声', priority: 1 },
  { match: /\bYunjian\b/i, label: '云健 · 热血武侠男声', priority: 2 },
  { match: /\bXiaoxiao\b/i, label: '晓晓 · 温暖自然女声', priority: 3 },
  { match: /\bXiaoyi\b/i, label: '晓伊 · 灵动活泼女声', priority: 4 },
  { match: /\bYunyang\b/i, label: '云扬 · 播音男声', priority: 5 },
  { match: /\bYunxia\b/i, label: '云夏 · 少年男声', priority: 6 },
  { match: /\bXiaobei\b/i, label: '晓北 · 东北方言女声', priority: 7 },
  { match: /\bXiaoni\b/i, label: '晓妮 · 陕西方言女声', priority: 8 },
  { match: /\bHsiaoChen\b/i, label: '晓臻 · 台湾温柔女声', priority: 9 },
  { match: /\bHiuMaan\b/i, label: '晓曼 · 粤语女声', priority: 10 },
  { match: /\bHuihui\b/i, label: '慧慧 · 中文女声', priority: 20 },
  { match: /\bKangkang\b/i, label: '康康 · 中文男声', priority: 21 },
  { match: /\bYaoyao\b/i, label: '瑶瑶 · 中文女声', priority: 22 },
]

export const DEFAULT_CLOUD_TTS_VOICES: CloudTtsVoice[] = [
  { id: 'cloud:stella', voiceId: 'stella', label: '☁️ Stella · 自然女声', lang: 'zh-CN' },
  { id: 'cloud:tide', voiceId: 'tide', label: '☁️ Tide · 沉稳男声', lang: 'zh-CN' },
]

const NATURAL_NAME_RE = /\b(Yunxi|Yunjian|Xiaoxiao|Xiaoyi|Yunyang|Yunxia|Xiaobei|Xiaoni|HsiaoChen|HiuMaan)\b/i

function friendlyLabel(v: SpeechSynthesisVoice): { label: string; priority: number; isOnline: boolean } {
  const isOnline = /\bOnline\b/i.test(v.name) || /\bEdge-/i.test(v.voiceURI)
  const isLegacyDesktop = /\bDesktop\b/i.test(v.name)
  const suffix = isOnline ? '（在线）' : '（离线）'
  for (const item of FRIENDLY_VOICE_MAP) {
    if (item.match.test(v.name)) {
      return { label: `${item.label}${suffix}`, priority: item.priority, isOnline }
    }
  }
  const short = v.name
    .replace(/^Microsoft\s+/i, '')
    .replace(/\s*Online\s*(\(Natural\))?\s*/i, ' ')
    .replace(/\s*Desktop\s*/i, ' ')
    .replace(/\s*-\s*Chinese.*$/i, '')
    .trim()
  return { label: `${short || v.name}${isLegacyDesktop || !isOnline ? '（离线）' : '（在线）'}`, priority: 50, isOnline }
}

export interface SapiNaturalVoice {
  id: string
  label: string
  lang: string
}

/** 获取整理分组后的可用音色列表（收费在线语音 + 本机离线自然语音 + 系统离线语音；不含免费在线 Edge 语音） */
export function listReaderVoices(
  sapiVoices: SapiNaturalVoice[] = [],
  cloudVoices: CloudTtsVoice[] = DEFAULT_CLOUD_TTS_VOICES,
): ReaderVoice[] {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  const raw = synth ? synth.getVoices() : []
  const cloud: ReaderVoice[] = []
  const neural: Array<ReaderVoice & { _p: number }> = []
  const offline: Array<ReaderVoice & { _p: number }> = []
  const other: Array<ReaderVoice & { _p: number }> = []

  // 1. 收费在线语音服务（DeepSeek / 自定义兼容服务商）
  if (hasBridge()) {
    const srcCloud = cloudVoices.length ? cloudVoices : DEFAULT_CLOUD_TTS_VOICES
    for (const cv of srcCloud) {
      cloud.push({
        id: cv.id,
        label: `${cv.label}（在线）`,
        group: 'cloud',
        lang: cv.lang || 'zh-CN',
        isLocal: false,
        backendVoiceId: cv.id,
      })
    }
  }

  // 2. 后端从 64 位 SAPI5 发现的 Windows 11 本机离线自然语音
  for (let idx = 0; idx < sapiVoices.length; idx++) {
    const sv = sapiVoices[idx]!
    neural.push({
      id: sv.id,
      label: sv.label,
      group: 'neural',
      lang: sv.lang,
      isLocal: true,
      backendVoiceId: sv.id,
      _p: -200 + idx,
    })
  }

  // 3. 系统离线语音（过滤掉 WebView2 内置免费微软在线语音）
  for (const v of raw) {
    const { label, priority, isOnline } = friendlyLabel(v)
    if (isOnline) continue
    const isZh = /^zh\b/i.test(v.lang)
    const isLegacyDesktop = /\bDesktop\b/i.test(v.name)
    const isNatural =
      !isLegacyDesktop &&
      (/Natural|Neural|\bHD\b/i.test(v.name) || /Natural|Neural|HD/i.test(v.voiceURI) || NATURAL_NAME_RE.test(v.name))
    const item: ReaderVoice & { _p: number } = {
      id: `native:${v.voiceURI}`,
      label: isNatural ? `✨ ${label}` : label,
      group: isZh && isNatural ? 'neural' : isZh && v.localService ? 'offline' : 'other',
      lang: v.lang,
      isLocal: true,
      nativeVoice: v,
      _p: isNatural ? priority - 100 : priority,
    }
    if (item.group === 'neural') neural.push(item)
    else if (item.group === 'offline') offline.push(item)
    else if (isZh) other.push(item)
  }

  neural.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  offline.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  other.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))

  return [...cloud, ...neural, ...offline, ...other]
}

/** 挑选最合适的默认音色：优先本机离线自然语音，其次系统离线语音，在线语音（收费）优先级最后 */
export function pickDefaultVoice(
  voices: ReaderVoice[],
  savedId?: string,
  opts: { cloudConfigured?: boolean; edgeCliReady?: boolean } = {},
): ReaderVoice | null {
  if (!voices.length) return null
  if (savedId) {
    const hit = voices.find((v) => v.id === savedId)
    if (hit) return hit
  }
  const cloudReady = opts.cloudConfigured ?? opts.edgeCliReady ?? false
  return (
    voices.find((v) => v.group === 'neural' && v.isLocal) ??
    voices.find((v) => v.group === 'offline') ??
    (cloudReady ? voices.find((v) => v.group === 'cloud') : undefined) ??
    voices.find((v) => v.group === 'neural') ??
    voices.find((v) => v.group === 'cloud') ??
    voices[0] ??
    null
  )
}

/** 查找本机离线中文兜底音色 */
export function pickOfflineFallbackVoice(voices: ReaderVoice[]): ReaderVoice | null {
  return voices.find((v) => v.group === 'offline') ?? voices.find((v) => v.isLocal && v.nativeVoice) ?? null
}

/** 把较长段落按句号/问号/叹号切分为 ≤150 字的子句，防止 Chromium speechSynthesis 长句截断 */
export function splitParagraphForTts(text: string, maxLen = 150): string[] {
  return splitParagraphForTtsWithOffsets(text, maxLen).map((c) => c.text)
}

export interface TtsTextChunk {
  text: string
  /** 在归一化（空白折叠为单空格并 trim）段落中的起始字符偏移 */
  startChar: number
  /** 在归一化段落中的结束字符偏移 */
  endChar: number
}

/** 带原文字符偏移的 TTS 分块，便于与桌面歌词短句做精确进度对齐 */
export function splitParagraphForTtsWithOffsets(text: string, maxLen = 150): TtsTextChunk[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  if (clean.length <= maxLen) return [{ text: clean, startChar: 0, endChar: clean.length }]

  const rawParts = clean.split(/(?<=[。！？!?；;…])/)
  const out: TtsTextChunk[] = []
  let curText = ''
  let curStart = 0
  let cursor = 0

  const flushCur = () => {
    const trimmed = curText.trim()
    if (trimmed) {
      const lead = curText.indexOf(trimmed)
      const s = curStart + (lead >= 0 ? lead : 0)
      out.push({ text: trimmed, startChar: s, endChar: s + trimmed.length })
    }
    curText = ''
  }

  for (const part of rawParts) {
    if (!part) continue
    const partStart = cursor
    cursor += part.length
    if (!part.trim()) {
      if (curText) curText += part
      continue
    }
    if (!curText) {
      curStart = partStart
    }
    if (curText.length + part.length <= maxLen) {
      curText += part
    } else {
      flushCur()
      if (part.length <= maxLen) {
        curStart = partStart
        curText = part
      } else {
        for (let i = 0; i < part.length; i += maxLen) {
          const sub = part.slice(i, i + maxLen)
          const trimmed = sub.trim()
          if (trimmed) {
            const lead = sub.indexOf(trimmed)
            const s = partStart + i + (lead >= 0 ? lead : 0)
            out.push({ text: trimmed, startChar: s, endChar: s + trimmed.length })
          }
        }
      }
    }
  }
  flushCur()
  return out
}

export interface LyricSegment {
  text: string
  startChar: number
  endChar: number
  weight: number
  startWeight: number
  charWeights: number[]
}

export interface ParagraphLyricModel {
  cleanText: string
  lines: string[]
  segments: LyricSegment[]
  totalWeight: number
}

const MAJOR_PAUSE_RE = /[。！？!?；;…]/
const MINOR_PAUSE_RE = /[，,、：:—]/
const SILENT_MARK_RE = /[\s*＊“”‘’"'（）()《》【】[\]<>「」『』]/
const CLOSING_PUNCT_RE = /^[”’"'）)》】\]>」』。！？!?；;，,、：:—…]+$/

const EN_POS_ZH_MAP: Record<string, string> = {
  'n.': '名词',
  'v.': '动词',
  'vt.': '及物动词',
  'vi.': '不及物动词',
  'adj.': '形容词',
  'adv.': '副词',
  'prep.': '介词',
  'conj.': '连词',
  'pron.': '代词',
  'int.': '感叹词',
  'num.': '数词',
  'art.': '冠词',
  'aux.': '助动词',
}

/** 清洗送往 TTS 引擎朗读的文本：把英文词性缩写（*n.* / *adj.* 等）转为中文词性，并剔除半角/全角星号（* / ＊）避免读出“星号” */
export function sanitizeTtsText(text: string): string {
  const withZhPos = text.replace(
    /(?:^|[\s）)])\*?(n\.|vt\.|vi\.|v\.|adj\.|adv\.|prep\.|conj\.|pron\.|int\.|num\.|art\.|aux\.)\*?(?=\s|[\u4e00-\u9fff]|$)/gi,
    (full, pos: string) => {
      const zh = EN_POS_ZH_MAP[pos.toLowerCase()]
      if (!zh) return full
      const prefix = full[0] && /[\s）)]/.test(full[0]) ? full[0] : ''
      return `${prefix} ${zh} `
    },
  )
  return withZhPos.replace(/[*＊]+/g, '').replace(/\s+/g, ' ').trim()
}

/** 估算单个字符在 TTS 朗读中的相对时长权重（标点包含自然停顿呼吸时长） */
export function charSpeakWeight(ch: string): number {
  if (!ch) return 0
  if (MAJOR_PAUSE_RE.test(ch)) return 2.8
  if (MINOR_PAUSE_RE.test(ch)) return 1.65
  if (SILENT_MARK_RE.test(ch)) return 0.12
  if (/[A-Za-z0-9]/.test(ch)) return 0.45
  return 1.0
}

/**
 * 将段落智能切分为适合音乐桌面歌词展示的短句（每行约 12~24 字），
 * 同时建立每个字符的发音与停顿权重表，供卡拉 OK 逐字平滑染色映射。
 */
export function buildParagraphLyricModel(rawText: string, maxLineLen = 24): ParagraphLyricModel {
  const cleanText = rawText.replace(/\s+/g, ' ').trim()
  if (!cleanText) {
    return { cleanText: '', lines: [], segments: [], totalWeight: 0 }
  }

  // 1. 先按标点切出基础短句，并把紧跟在标点后的右引号/右括号合并回前一句
  const tokens = cleanText.split(/(?<=[。！？!?；;：:，,、…—])/)
  const rawClauses: Array<{ text: string; start: number; end: number }> = []
  let pos = 0
  for (const tk of tokens) {
    if (!tk) continue
    const start = pos
    pos += tk.length
    if (rawClauses.length > 0 && CLOSING_PUNCT_RE.test(tk.trim())) {
      const prev = rawClauses[rawClauses.length - 1]!
      prev.text += tk
      prev.end = pos
    } else {
      rawClauses.push({ text: tk, start, end: pos })
    }
  }

  // 2. 过长无标点子句按词边界或固定字数温和折行；过短碎片（≤5 字且非句末终止）与相邻句合并
  const splitClauses: Array<{ text: string; start: number; end: number }> = []
  for (const c of rawClauses) {
    if (c.text.length <= maxLineLen) {
      splitClauses.push(c)
      continue
    }
    let idx = 0
    while (idx < c.text.length) {
      let take = Math.min(maxLineLen, c.text.length - idx)
      if (idx + take < c.text.length) {
        // 尽量不在英文单词中间断开，或优先在空格处断开
        const slice = c.text.slice(idx, idx + take + 1)
        const sp = slice.lastIndexOf(' ')
        if (sp >= Math.floor(maxLineLen * 0.55)) {
          take = sp + 1
        } else if (/[A-Za-z0-9]/.test(c.text[idx + take - 1]!) && /[A-Za-z0-9]/.test(c.text[idx + take]!)) {
          let back = take - 1
          while (back > Math.floor(maxLineLen * 0.5) && /[A-Za-z0-9]/.test(c.text[idx + back]!)) back--
          if (back > Math.floor(maxLineLen * 0.5)) take = back + 1
        }
      }
      splitClauses.push({
        text: c.text.slice(idx, idx + take),
        start: c.start + idx,
        end: c.start + idx + take,
      })
      idx += take
    }
  }

  const merged: Array<{ text: string; start: number; end: number }> = []
  for (const c of splitClauses) {
    const trimmed = c.text.trim()
    if (!trimmed) continue
    const prev = merged[merged.length - 1]
    if (
      prev &&
      (prev.text.length <= 5 || trimmed.length <= 4) &&
      prev.text.length + c.text.length <= maxLineLen &&
      !MAJOR_PAUSE_RE.test(prev.text[prev.text.length - 1] ?? '')
    ) {
      prev.text += c.text
      prev.end = c.end
    } else {
      merged.push({ ...c })
    }
  }

  // 3. 计算每句的字符权重与累计起点
  const segments: LyricSegment[] = []
  let accWeight = 0
  for (const m of merged) {
    const trimmed = m.text.trim()
    if (!trimmed) continue
    const leadOffset = m.text.indexOf(trimmed)
    const startChar = m.start + (leadOffset >= 0 ? leadOffset : 0)
    const endChar = startChar + trimmed.length
    const chars = Array.from(trimmed)
    const charWeights = chars.map((ch) => charSpeakWeight(ch))
    const weight = charWeights.reduce((a, b) => a + b, 0) || 1
    segments.push({
      text: trimmed,
      startChar,
      endChar,
      weight,
      startWeight: accWeight,
      charWeights,
    })
    accWeight += weight
  }

  return {
    cleanText,
    lines: segments.map((s) => s.text),
    segments,
    totalWeight: accWeight || 1,
  }
}

/** 计算归一化文本区间 [startChar, endChar) 对应的权重起止范围 */
export function getChunkWeightSpan(
  model: ParagraphLyricModel,
  startChar: number,
  endChar: number,
): { startWeight: number; spanWeight: number } {
  if (!model.segments.length) return { startWeight: 0, spanWeight: 1 }
  let startW: number | null = null
  let endW = 0
  for (const seg of model.segments) {
    if (seg.endChar <= startChar) continue
    if (seg.startChar >= endChar) break
    let wCursor = seg.startWeight
    const chars = Array.from(seg.text)
    let uOffset = seg.startChar
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!
      const cw = seg.charWeights[i] ?? 1
      if (uOffset >= startChar && startW === null) startW = wCursor
      wCursor += cw
      uOffset += ch.length
      if (uOffset <= endChar) endW = wCursor
    }
  }
  const s = startW ?? 0
  const span = Math.max(0.1, endW > s ? endW - s : model.totalWeight - s)
  return { startWeight: s, spanWeight: span }
}

/** 根据段落内的当前累计发音权重，定位当前正在朗读的短句索引与句内视觉扫色进度 (0..1) */
export function resolveLyricProgressAtWeight(
  model: ParagraphLyricModel,
  targetWeight: number,
): { lineIdx: number; lineProgress: number } {
  const segs = model.segments
  if (!segs.length) return { lineIdx: 0, lineProgress: 0 }
  const clamped = Math.max(0, Math.min(model.totalWeight, targetWeight))
  let pickedIdx = segs.length - 1
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    if (clamped <= s.startWeight + s.weight || i === segs.length - 1) {
      pickedIdx = i
      break
    }
  }
  const seg = segs[pickedIdx]!
  const localW = Math.max(0, Math.min(seg.weight, clamped - seg.startWeight))
  const n = seg.charWeights.length
  if (n === 0) return { lineIdx: pickedIdx, lineProgress: 1 }

  let acc = 0
  for (let i = 0; i < n; i++) {
    const cw = seg.charWeights[i] ?? 1
    if (localW <= acc + cw || i === n - 1) {
      const frac = cw > 0 ? Math.min(1, Math.max(0, (localW - acc) / cw)) : 1
      return { lineIdx: pickedIdx, lineProgress: Math.min(1, Math.max(0, (i + frac) / n)) }
    }
    acc += cw
  }
  return { lineIdx: pickedIdx, lineProgress: 1 }
}

/** 追踪 HTMLAudioElement 播放进度（约 25fps 节流采样，暂停/结束时零空转） */
export function trackAudioElementProgress(
  audio: HTMLAudioElement,
  onRatio: (ratio: number) => void,
): () => void {
  let raf = 0
  let lastEmit = 0
  let lastVal = -1
  let disposed = false

  const emitNow = () => {
    if (disposed) return
    const dur = audio.duration
    if (Number.isFinite(dur) && dur > 0.05) {
      const r = Math.min(1, Math.max(0, audio.currentTime / dur))
      if (Math.abs(r - lastVal) >= 0.004) {
        lastVal = r
        onRatio(r)
      }
    }
  }

  const loop = (now: number) => {
    if (disposed) return
    if (!audio.paused && !audio.ended) {
      if (now - lastEmit >= 38) {
        lastEmit = now
        emitNow()
      }
      raf = requestAnimationFrame(loop)
    } else {
      raf = 0
    }
  }

  const startLoop = () => {
    if (!disposed && !raf) {
      raf = requestAnimationFrame(loop)
    }
  }
  const onEnded = () => {
    if (!disposed) onRatio(1)
  }

  audio.addEventListener('play', startLoop)
  audio.addEventListener('playing', startLoop)
  audio.addEventListener('timeupdate', emitNow)
  audio.addEventListener('ended', onEnded)
  if (!audio.paused) startLoop()

  return () => {
    disposed = true
    if (raf) cancelAnimationFrame(raf)
    audio.removeEventListener('play', startLoop)
    audio.removeEventListener('playing', startLoop)
    audio.removeEventListener('timeupdate', emitNow)
    audio.removeEventListener('ended', onEnded)
  }
}

/**
 * 追踪 Web Speech API SpeechSynthesisUtterance 实时朗读进度：
 * 结合原生 `boundary` 事件精确校准 + 帧间按语速平滑插值，兼顾在线与离线语音。
 */
export function trackUtteranceProgress(
  utterance: SpeechSynthesisUtterance,
  chunkText: string,
  rate: number,
  onRatio: (ratio: number) => void,
): () => void {
  const chars = Array.from(chunkText)
  const weights = chars.map((c) => charSpeakWeight(c))
  const totalW = weights.reduce((a, b) => a + b, 0) || 1
  // UTF-16 code unit 索引 → 累计权重
  const utf16ToWeight: number[] = []
  let accW = 0
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    for (let k = 0; k < ch.length; k++) utf16ToWeight.push(accW)
    accW += weights[i]!
  }
  utf16ToWeight.push(totalW)

  // 中文平均语速约 4.6 权重单位/秒（随 rate 缩放）
  const speedPerMs = (4.6 * Math.max(0.5, rate)) / 1000
  let curW = 0
  let lastTick = performance.now()
  let lastVal = -1
  let boundarySeen = false

  const emit = (r: number) => {
    const clamped = Math.min(1, Math.max(0, r))
    if (Math.abs(clamped - lastVal) >= 0.005) {
      lastVal = clamped
      onRatio(clamped)
    }
  }

  const onBoundary = (ev: SpeechSynthesisEvent) => {
    if (typeof ev.charIndex === 'number' && ev.charIndex >= 0) {
      boundarySeen = true
      const idx = Math.min(utf16ToWeight.length - 1, ev.charIndex)
      const exactW = utf16ToWeight[idx] ?? curW
      // 若插值跑快了则温和回靠，跑慢了则跟上真实边界
      curW = exactW >= curW ? exactW : curW * 0.35 + exactW * 0.65
      lastTick = performance.now()
      emit(curW / totalW)
    }
  }

  utterance.addEventListener('boundary', onBoundary)

  const timer = window.setInterval(() => {
    const now = performance.now()
    const dt = Math.min(120, Math.max(0, now - lastTick))
    lastTick = now
    if (typeof window !== 'undefined' && window.speechSynthesis?.paused) return
    const cap = boundarySeen ? totalW * 0.995 : totalW * 0.96
    curW = Math.min(cap, curW + dt * speedPerMs)
    emit(curW / totalW)
  }, 42)

  return () => {
    window.clearInterval(timer)
    utterance.removeEventListener('boundary', onBoundary)
  }
}

let ttsReqSeq = 1

const DEFAULT_CLOUD_CONFIG: CloudTtsConfigView = {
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
}

/** 向 host 查询收费在线 TTS 服务配置与 Windows SAPI5 离线自然语音就绪状态 */
export function queryEdgeTtsStatus(
  timeoutMs = 6000,
): Promise<{
  installed: boolean
  detail: string
  cloudConfig: CloudTtsConfigView
  cloudVoices: CloudTtsVoice[]
  sapiVoices: SapiNaturalVoice[]
  win11NaturalVoices: string[]
  needsSapiBridge: boolean
}> {
  const empty = {
    installed: false,
    detail: '',
    cloudConfig: DEFAULT_CLOUD_CONFIG,
    cloudVoices: DEFAULT_CLOUD_TTS_VOICES,
    sapiVoices: [],
    win11NaturalVoices: [],
    needsSapiBridge: false,
  }
  if (!hasBridge()) {
    return Promise.resolve(empty)
  }
  return new Promise((resolve) => {
    const reqId = `tts-st-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve(empty)
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          installed?: boolean
          detail?: string
          cloudConfig?: CloudTtsConfigView
          cloudVoices?: CloudTtsVoice[]
          sapiVoices?: SapiNaturalVoice[]
          win11NaturalVoices?: string[]
          needsSapiBridge?: boolean
        }
        if (ev.type !== 'tts-status' || ev.requestId !== reqId) return
        window.clearTimeout(timer)
        off()
        resolve({
          installed: Boolean(ev.installed),
          detail: ev.detail ?? '',
          cloudConfig: ev.cloudConfig ?? DEFAULT_CLOUD_CONFIG,
          cloudVoices: Array.isArray(ev.cloudVoices) && ev.cloudVoices.length ? ev.cloudVoices : DEFAULT_CLOUD_TTS_VOICES,
          sapiVoices: Array.isArray(ev.sapiVoices) ? ev.sapiVoices : [],
          win11NaturalVoices: Array.isArray(ev.win11NaturalVoices) ? ev.win11NaturalVoices : [],
          needsSapiBridge: Boolean(ev.needsSapiBridge),
        })
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ cmd: 'tts-status', requestId: reqId })
  })
}

/** 保存收费在线 TTS 服务商配置（支持多供应商列表或单供应商增量更新） */
export function saveCloudTtsConfig(
  patch: {
    endpoint?: string
    apiKey?: string
    clearApiKey?: boolean
    model?: string
    voices?: string
    protocol?: TtsProtocol
    activeProvider?: string
    providers?: Array<{
      id: string
      name: string
      protocol?: TtsProtocol
      endpoint: string
      apiKey?: string
      clearApiKey?: boolean
      model?: string
      voices?: string
    }>
  },
  timeoutMs = 8000,
): Promise<{ ok: boolean; error?: string; cloudConfig?: CloudTtsConfigView; cloudVoices?: CloudTtsVoice[] }> {
  if (!hasBridge()) return Promise.resolve({ ok: false, error: '当前环境无后端连接' })
  return new Promise((resolve) => {
    const reqId = `tts-cfg-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve({ ok: false, error: '保存超时' })
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          ok?: boolean
          error?: string
          cloudConfig?: CloudTtsConfigView
          cloudVoices?: CloudTtsVoice[]
        }
        if (ev.type !== 'tts-config' || ev.requestId !== reqId) return
        window.clearTimeout(timer)
        off()
        resolve({
          ok: Boolean(ev.ok),
          error: ev.error,
          cloudConfig: ev.cloudConfig,
          cloudVoices: ev.cloudVoices,
        })
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ cmd: 'tts-config', requestId: reqId, ...patch })
  })
}

/** 测试在线 TTS 供应商连通性并返回试听音频（不落盘修改配置） */
export function testCloudTtsConfig(
  params: {
    providerId?: string
    endpoint: string
    apiKey?: string
    protocol?: TtsProtocol
    model?: string
    voices?: string
    text?: string
  },
  timeoutMs = 30_000,
): Promise<{ ok: boolean; error?: string; dataUrl?: string; bytes?: number; voice?: string }> {
  if (!hasBridge()) return Promise.resolve({ ok: false, error: '当前环境无后端连接' })
  return new Promise((resolve) => {
    const reqId = `tts-test-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve({ ok: false, error: '试听请求超时（30s）' })
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          ok?: boolean
          error?: string
          mime?: string
          audioBase64?: string
          bytes?: number
          voice?: string
        }
        if (ev.type !== 'tts-test' || ev.requestId !== reqId) return
        window.clearTimeout(timer)
        off()
        if (!ev.ok || !ev.audioBase64) {
          resolve({ ok: false, error: ev.error || '未返回音频数据' })
        } else {
          resolve({
            ok: true,
            dataUrl: `data:${ev.mime || 'audio/mpeg'};base64,${ev.audioBase64}`,
            bytes: ev.bytes ?? 0,
            voice: ev.voice ?? '',
          })
        }
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ cmd: 'tts-test', requestId: reqId, ...params })
  })
}

/** 触发后端从更新服务器按需下载并注册 NaturalVoiceSAPIAdapter (x64)，解锁本机已下载的 Win11 离线自然语音 */
export function requestInstallSapiAdapter(
  onProgress?: (msg: string) => void,
  timeoutMs = 180_000,
): Promise<{ ok: boolean; message: string; sapiVoices: SapiNaturalVoice[] }> {
  if (!hasBridge()) return Promise.resolve({ ok: false, message: '当前环境无后端连接', sapiVoices: [] })
  return new Promise((resolve) => {
    const reqId = `tts-sapi-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve({ ok: false, message: '启用超时', sapiVoices: [] })
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          ok?: boolean
          message?: string
          sapiVoices?: SapiNaturalVoice[]
        }
        if (ev.requestId !== reqId) return
        if (ev.type === 'tts-install-progress' && ev.message) {
          onProgress?.(ev.message)
          return
        }
        if (ev.type !== 'tts-install') return
        window.clearTimeout(timer)
        off()
        resolve({
          ok: Boolean(ev.ok),
          message: ev.message ?? '',
          sapiVoices: Array.isArray(ev.sapiVoices) ? ev.sapiVoices : [],
        })
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ cmd: 'tts-install', requestId: reqId, engine: 'sapi-adapter' })
  })
}

/** 触发后端一键安装 edge-tts */
export function requestInstallEdgeTts(
  onProgress?: (msg: string) => void,
  timeoutMs = 180_000,
): Promise<{ ok: boolean; message: string }> {
  if (!hasBridge()) return Promise.resolve({ ok: false, message: '当前环境无后端连接' })
  return new Promise((resolve) => {
    const reqId = `tts-ins-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve({ ok: false, message: '安装超时' })
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          ok?: boolean
          message?: string
        }
        if (ev.requestId !== reqId) return
        if (ev.type === 'tts-install-progress' && ev.message) {
          onProgress?.(ev.message)
          return
        }
        if (ev.type !== 'tts-install') return
        window.clearTimeout(timer)
        off()
        resolve({ ok: Boolean(ev.ok), message: ev.message ?? '' })
      } catch {
        /* ignore */
      }
    })
    void sendCmd({ cmd: 'tts-install', requestId: reqId, engine: 'edge' })
  })
}

/** 向 host 请求后端合成音频（支持 Windows SAPI5 自然语音与 edge-tts） */
export function requestBackendTts(
  text: string,
  voice: string,
  rate: number,
  timeoutMs = 45_000,
): Promise<{ dataUrl: string }> {
  const cleanText = sanitizeTtsText(text)
  if (!cleanText) return Promise.reject(new Error('朗读文本为空'))
  return new Promise((resolve, reject) => {
    const reqId = `tts-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      reject(new Error('语音合成超时'))
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as { type?: string; requestId?: string; mime?: string; audioBase64?: string; error?: string }
        if (ev.type !== 'tts-audio' || ev.requestId !== reqId) return
        window.clearTimeout(timer)
        off()
        if (ev.error || !ev.audioBase64) {
          reject(new Error(ev.error || '未返回音频数据'))
        } else {
          resolve({ dataUrl: `data:${ev.mime || 'audio/mpeg'};base64,${ev.audioBase64}` })
        }
      } catch {
        /* ignore non-JSON */
      }
    })
    void sendCmd({ cmd: 'tts-speak', requestId: reqId, text: cleanText, voice, rate })
  })
}
