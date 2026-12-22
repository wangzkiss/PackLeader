/**
 * 小说阅读器语音朗读双引擎工具：
 *   1. 优先使用 WebView2 内置微软 Edge Online (Natural) 神经语音（免费、免装、无 403、10+ 中文自然音色）；
 *   2. 同步支持后端 `tts-speak`（本机已装 edge-tts CLI 时合成并缓存 MP3）；
 *   3. 断网或在线语音异常时，自动无缝降级到本机 Windows 离线系统语音（speechSynthesis localService）。
 */

import { hasBridge, onHostLine, sendCmd } from './bridge'

export type VoiceGroup = 'neural' | 'offline' | 'edge-cli' | 'other'

export interface ReaderVoice {
  /** 唯一标识：sapi:<voiceName> / native:<voiceURI> / edge:<shortName> */
  id: string
  label: string
  group: VoiceGroup
  lang: string
  isLocal: boolean
  nativeVoice?: SpeechSynthesisVoice
  edgeShortName?: string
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

const BACKEND_EDGE_VOICES: Array<{ shortName: string; label: string; lang: string }> = [
  { shortName: 'zh-CN-YunxiNeural', label: '云希 · 沉稳叙事男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-YunjianNeural', label: '云健 · 热血武侠男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然女声', lang: 'zh-CN' },
  { shortName: 'zh-CN-XiaoyiNeural', label: '晓伊 · 灵动活泼女声', lang: 'zh-CN' },
  { shortName: 'zh-CN-YunyangNeural', label: '云扬 · 播音男声', lang: 'zh-CN' },
  { shortName: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北方言女声', lang: 'zh-CN' },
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

/** 获取整理分组后的可用音色列表（Windows 本机离线自然语音最优先，其次 SAPI/Edge 神经语音，再次旧版离线语音） */
export function listReaderVoices(sapiVoices: SapiNaturalVoice[] = []): ReaderVoice[] {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  const raw = synth ? synth.getVoices() : []
  const neural: Array<ReaderVoice & { _p: number }> = []
  const offline: Array<ReaderVoice & { _p: number }> = []
  const other: Array<ReaderVoice & { _p: number }> = []

  // 最优先：后端从 64 位 SAPI5 发现的 Windows 11 本机离线自然语音（如 晓晓 · 温暖自然女声（离线））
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

  for (const v of raw) {
    const isZh = /^zh\b/i.test(v.lang)
    const isLegacyDesktop = /\bDesktop\b/i.test(v.name)
    const isNatural =
      !isLegacyDesktop &&
      (/Natural|Neural|\bHD\b/i.test(v.name) || /Natural|Neural|HD/i.test(v.voiceURI) || NATURAL_NAME_RE.test(v.name))
    const { label, priority, isOnline } = friendlyLabel(v)
    const isOfflineNatural = isNatural && !isOnline
    const item: ReaderVoice & { _p: number } = {
      id: `native:${v.voiceURI}`,
      label: isNatural ? `✨ ${label}` : label,
      group: isZh && isNatural ? 'neural' : isZh && v.localService ? 'offline' : 'other',
      lang: v.lang,
      isLocal: !isOnline,
      nativeVoice: v,
      // 离线自然语音（如 Microsoft Xiaoxiao）排最前，其次在线自然语音（Microsoft Yunxi Online 等）
      _p: isOfflineNatural ? priority - 100 : priority,
    }
    if (item.group === 'neural') neural.push(item)
    else if (item.group === 'offline') offline.push(item)
    else if (isZh) other.push(item)
  }

  neural.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  offline.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))
  other.sort((a, b) => a._p - b._p || a.label.localeCompare(b.label))

  const out: ReaderVoice[] = [...neural, ...offline, ...other]

  const edgeCliItems: ReaderVoice[] = []
  if (hasBridge()) {
    for (const ev of BACKEND_EDGE_VOICES) {
      edgeCliItems.push({
        id: `edge:${ev.shortName}`,
        label: `✨ ${ev.label}（在线）`,
        group: 'edge-cli',
        lang: ev.lang,
        isLocal: false,
        edgeShortName: ev.shortName,
        backendVoiceId: ev.shortName,
      })
    }
  }
  return [...out, ...edgeCliItems]
}

/** 挑选最合适的默认音色：优先本机离线自然语音 / 在线神经音色，否则系统离线中文语音 */
export function pickDefaultVoice(
  voices: ReaderVoice[],
  savedId?: string,
  opts: { edgeCliReady?: boolean } = {},
): ReaderVoice | null {
  if (!voices.length) return null
  if (savedId) {
    const hit = voices.find((v) => v.id === savedId)
    if (hit) return hit
  }
  return (
    // 1. 最优先：Windows 本机离线自然语音（晓晓/云希 Natural，零延迟、零网络）
    voices.find((v) => v.group === 'neural' && v.isLocal) ??
    voices.find((v) => v.group === 'neural') ??
    (opts.edgeCliReady ? voices.find((v) => v.group === 'edge-cli') : undefined) ??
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

/** 向 host 查询本机 Edge-TTS 与 Windows SAPI5 离线自然语音就绪状态 */
export function queryEdgeTtsStatus(
  timeoutMs = 6000,
): Promise<{
  installed: boolean
  detail: string
  sapiVoices: SapiNaturalVoice[]
  win11NaturalVoices: string[]
  needsSapiBridge: boolean
}> {
  if (!hasBridge()) {
    return Promise.resolve({ installed: false, detail: '', sapiVoices: [], win11NaturalVoices: [], needsSapiBridge: false })
  }
  return new Promise((resolve) => {
    const reqId = `tts-st-${Date.now()}-${ttsReqSeq++}`
    const timer = window.setTimeout(() => {
      off()
      resolve({ installed: false, detail: '', sapiVoices: [], win11NaturalVoices: [], needsSapiBridge: false })
    }, timeoutMs)
    const off = onHostLine((line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string
          requestId?: string
          installed?: boolean
          detail?: string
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
