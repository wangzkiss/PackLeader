/**
 * 小说阅读器语音朗读双引擎工具：
 *   1. 优先使用 WebView2 内置微软 Edge Online (Natural) 神经语音（免费、免装、无 403、10+ 中文自然音色）；
 *   2. 同步支持后端 `tts-speak`（本机已装 edge-tts CLI 时合成并缓存 MP3）；
 *   3. 断网或在线语音异常时，自动无缝降级到本机 Windows 离线系统语音（speechSynthesis localService）。
 */

import { hasBridge, onHostLine, sendCmd } from './bridge'

export type VoiceGroup = 'neural' | 'offline' | 'edge-cli' | 'other'

export interface ReaderVoice {
  /** 唯一标识：native:<voiceURI> 或 edge:<shortName> */
  id: string
  label: string
  group: VoiceGroup
  lang: string
  isLocal: boolean
  nativeVoice?: SpeechSynthesisVoice
  edgeShortName?: string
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

const BACKEND_EDGE_VOICES: Array<{ shortName: string; label: string; lang: string }> = [
  { shortName: 'zh-CN-YunxiNeural', label: '云希 · 沉稳叙事男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-YunjianNeural', label: '云健 · 热血武侠男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然女声', lang: 'zh-CN' },
  { shortName: 'zh-CN-XiaoyiNeural', label: '晓伊 · 灵动活泼女声', lang: 'zh-CN' },
  { shortName: 'zh-CN-YunyangNeural', label: '云扬 · 播音男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北方言女声', lang: 'zh-CN' },
]

function friendlyLabel(v: SpeechSynthesisVoice): { label: string; priority: number } {
  for (const item of FRIENDLY_VOICE_MAP) {
    if (item.match.test(v.name)) {
      const suffix = v.localService ? '（离线）' : ''
      return { label: `${item.label}${suffix}`, priority: item.priority }
    }
  }
  const short = v.name
    .replace(/^Microsoft\s+/i, '')
    .replace(/\s*Online\s*\(Natural\)\s*/i, ' ')
    .replace(/\s*-\s*Chinese.*$/i, '')
    .trim()
  return { label: `${short || v.name}${v.localService ? '（离线）' : ''}`, priority: 50 }
}

/** 获取整理分组后的可用音色列表（微软在线神经语音优先，其次本机离线中文语音） */
export function listReaderVoices(): ReaderVoice[] {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  const raw = synth ? synth.getVoices() : []
  const neural: Array<ReaderVoice & { _p: number }> = []
  const offline: Array<ReaderVoice & { _p: number }> = []
  const other: Array<ReaderVoice & { _p: number }> = []

  for (const v of raw) {
    const isZh = /^zh\b/i.test(v.lang)
    const isNeural = /Online.*Natural|Natural.*Online|Neural/i.test(v.name)
    const { label, priority } = friendlyLabel(v)
    const item: ReaderVoice & { _p: number } = {
      id: `native:${v.voiceURI}`,
      label: isNeural ? `✨ ${label}` : label,
      group: isZh && isNeural ? 'neural' : isZh && v.localService ? 'offline' : 'other',
      lang: v.lang,
      isLocal: v.localService,
      nativeVoice: v,
      _p: priority,
    }
    if (item.group === 'neural') neural.push(item)
    else if (item.group === 'offline') offline.push(item)
    else if (isZh) other.push(item)
  }

  neural.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  offline.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  other.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))

  const out: ReaderVoice[] = [...neural, ...offline, ...other]

  // 非 Edge WebView2 浏览器（拿不到原生 Edge 神经语音）时，补充后端 edge-tts CLI 音色选项
  if (neural.length === 0 && hasBridge()) {
    for (const ev of BACKEND_EDGE_VOICES) {
      out.unshift({
        id: `edge:${ev.shortName}`,
        label: `✨ ${ev.label}（Edge-TTS）`,
        group: 'edge-cli',
        lang: ev.lang,
        isLocal: false,
        edgeShortName: ev.shortName,
      })
    }
  }
  return out
}

/** 挑选最合适的默认音色（优先云希/晓晓神经音色，其次本机中文离线语音） */
export function pickDefaultVoice(voices: ReaderVoice[], savedId?: string): ReaderVoice | null {
  if (!voices.length) return null
  if (savedId) {
    const hit = voices.find((v) => v.id === savedId)
    if (hit) return hit
  }
  return (
    voices.find((v) => v.group === 'neural') ??
    voices.find((v) => v.group === 'offline') ??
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
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  if (clean.length <= maxLen) return [clean]
  const sentences = clean.split(/(?<=[。！？!?；;…])/).map((s) => s.trim()).filter(Boolean)
  const out: string[] = []
  let cur = ''
  for (const s of sentences) {
    if (cur.length + s.length <= maxLen) {
      cur += s
    } else {
      if (cur) out.push(cur)
      if (s.length <= maxLen) {
        cur = s
      } else {
        for (let i = 0; i < s.length; i += maxLen) out.push(s.slice(i, i + maxLen))
        cur = ''
      }
    }
  }
  if (cur) out.push(cur)
  return out
}

let ttsReqSeq = 1

/** 向 host 请求 edge-tts CLI 合成音频 */
export function requestBackendTts(
  text: string,
  voice: string,
  rate: number,
  timeoutMs = 15_000,
): Promise<{ dataUrl: string }> {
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
    void sendCmd({ cmd: 'tts-speak', requestId: reqId, text, voice, rate })
  })
}
