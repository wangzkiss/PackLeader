/**
 * 后端 Edge-TTS 语音合成与本地 MP3 缓存模块：
 *   - 支持通过本机已安装的 `edge-tts` CLI（>=7.3，兼容微软 Sec-MS-GEC v2 协议）合成高品质 MP3 并按段落缓存到 `<dataDir>/tts-cache/`；
 *   - 若未安装 `edge-tts` CLI 或断网，返回明确失败以便前端无缝使用 WebView2 原生 Edge Online Natural 神经语音或本机离线语音兜底。
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export interface TtsVoiceOption {
  id: string
  label: string
  lang: string
  engine: 'edge'
}

export const EDGE_TTS_VOICES: readonly TtsVoiceOption[] = [
  { id: 'zh-CN-YunxiNeural', label: '云希 · 沉稳叙事男声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-YunjianNeural', label: '云健 · 热血武侠男声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然女声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 灵动活泼女声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 播音男声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-YunxiaNeural', label: '云夏 · 少年男声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北方言女声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', label: '晓妮 · 陕西方言女声', lang: 'zh-CN', engine: 'edge' },
  { id: 'zh-TW-HsiaoChenNeural', label: '晓臻 · 台湾温柔女声', lang: 'zh-TW', engine: 'edge' },
  { id: 'zh-HK-HiuMaanNeural', label: '晓曼 · 粤语女声', lang: 'zh-HK', engine: 'edge' },
] as const

const MAX_CACHE_FILES = 400

/** 格式化语速倍率（如 1.0 → "+0%", 1.25 → "+25%", 0.85 → "-15%"） */
export function formatEdgeRate(rate: number): string {
  const clamped = Math.max(0.5, Math.min(2.0, Number.isFinite(rate) ? rate : 1))
  const pct = Math.round((clamped - 1) * 100)
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

async function pruneCache(cacheDir: string): Promise<void> {
  try {
    const names = (await readdir(cacheDir)).filter((n) => n.endsWith('.mp3'))
    if (names.length <= MAX_CACHE_FILES) return
    const stats = await Promise.all(
      names.map(async (n) => {
        const p = join(cacheDir, n)
        const st = await stat(p).catch(() => null)
        return { p, mtime: st?.mtimeMs ?? 0 }
      }),
    )
    stats.sort((a, b) => a.mtime - b.mtime)
    const toRemove = stats.slice(0, stats.length - Math.floor(MAX_CACHE_FILES * 0.75))
    await Promise.all(toRemove.map((x) => unlink(x.p).catch(() => {})))
  } catch {
    /* ignore */
  }
}

export interface SynthesizeOptions {
  text: string
  voice?: string
  rate?: number
  dataDir: string
  timeoutMs?: number
}

/** 通过本机 edge-tts CLI 合成单段 MP3（带磁盘缓存） */
export async function synthesizeEdgeTts(
  opts: SynthesizeOptions,
): Promise<{ audio: Buffer; mime: 'audio/mpeg'; cached: boolean }> {
  const cleanText = opts.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, 1200)
  if (!cleanText) throw new Error('朗读文本为空')

  const voice = (opts.voice || EDGE_TTS_VOICES[0]!.id).trim()
  const rateStr = formatEdgeRate(opts.rate ?? 1)
  const timeoutMs = Math.max(3000, Math.min(30_000, opts.timeoutMs ?? 12_000))

  const cacheDir = join(opts.dataDir, 'tts-cache')
  await mkdir(cacheDir, { recursive: true })
  const key = createHash('sha256').update(`${voice}|${rateStr}|${cleanText}`).digest('hex').slice(0, 24)
  const cachePath = join(cacheDir, `${key}.mp3`)

  try {
    const hit = await readFile(cachePath)
    if (hit.length > 0) return { audio: hit, mime: 'audio/mpeg', cached: true }
  } catch {
    /* 未命中缓存 */
  }

  const tmpPath = join(cacheDir, `tmp-${randomUUID().slice(0, 8)}.mp3`)
  try {
    await runEdgeTtsCli({ text: cleanText, voice, rateStr, outPath: tmpPath, timeoutMs })
    const audio = await readFile(tmpPath)
    if (!audio.length) throw new Error('edge-tts 未产出音频数据')
    await unlink(cachePath).catch(() => {})
    const { rename } = await import('node:fs/promises')
    await rename(tmpPath, cachePath).catch(() => {})
    void pruneCache(cacheDir)
    return { audio, mime: 'audio/mpeg', cached: false }
  } catch (e) {
    await unlink(tmpPath).catch(() => {})
    throw e
  }
}

function runEdgeTtsCli(opts: {
  text: string
  voice: string
  rateStr: string
  outPath: string
  timeoutMs: number
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ['--voice', opts.voice, `--rate=${opts.rateStr}`, '--text', opts.text, '--write-media', opts.outPath]
    const child = spawn('edge-tts', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    let settled = false
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      done(new Error(`edge-tts 合成超时（${opts.timeoutMs}ms）`))
    }, opts.timeoutMs)
    timer.unref?.()

    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8').slice(0, 400)
    })
    child.on('error', (e) => {
      const code = (e as NodeJS.ErrnoException).code
      done(new Error(code === 'ENOENT' ? '未安装 edge-tts CLI' : e.message))
    })
    child.on('close', (code) => {
      if (code === 0) done()
      else done(new Error(stderr.trim() || `edge-tts 退出码 ${code}`))
    })
  })
}
