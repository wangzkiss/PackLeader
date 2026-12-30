/**
 * 后端 Edge-TTS 语音合成与本地 MP3 缓存模块：
 *   - 方案 3（常驻异步 Python Worker）：懒启动单个常驻 Python 进程，通过 stdin/stdout NDJSON 并发执行
 *     `edge_tts.Communicate(...).save(...)`，省去每次 ~350ms 的 Windows 进程冷启动开销，并支持前端多段并发预取；
 *   - 5 分钟空闲自动休眠，host 退出时调用 `closeTtsWorker()` 立即清理，绝不留孤儿进程；
 *   - 段落级 MP3 本地缓存（<dataDir>/tts-cache/），重复听秒开；
 *   - 若未安装 `edge-tts` 或断网，返回明确失败以便前端自动降级到本机离线语音。
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, readdirSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerSecret } from './redact.ts'
import type { TtsProtocol, TtsProviderConfig, TtsSettings } from './settings.ts'
import { DEFAULT_UPDATE_FEED_URL } from './updater.ts'

export const DEFAULT_CLOUD_TTS_ENDPOINT = 'https://api.deepseek.com/v1/tools/tts'
export const DEFAULT_DOUBAO_TTS_ENDPOINT = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech'
export const DEFAULT_DOUBAO_TTS_MODEL = 'doubao-seed-tts-3.0'

export interface CloudTtsVoiceOption {
  id: string
  voiceId: string
  label: string
  lang: string
}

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

export const DEEPSEEK_TTS_VOICES: readonly CloudTtsVoiceOption[] = [
  { id: 'cloud:stella', voiceId: 'stella', label: '☁️ Stella · 自然女声', lang: 'zh-CN' },
  { id: 'cloud:tide', voiceId: 'tide', label: '☁️ Tide · 沉稳男声', lang: 'zh-CN' },
] as const

export const DOUBAO_TTS_VOICES: readonly CloudTtsVoiceOption[] = [
  {
    id: 'cloud:multi_female_tuanzi_v3_uranus_bigtts',
    voiceId: 'multi_female_tuanzi_v3_uranus_bigtts',
    label: '☁️ 团子 · 豆包自然女声',
    lang: 'zh-CN',
  },
] as const

export const OPENAI_TTS_VOICES: readonly CloudTtsVoiceOption[] = [
  { id: 'cloud:nova', voiceId: 'nova', label: '☁️ Nova · 自然女声', lang: 'zh-CN' },
  { id: 'cloud:alloy', voiceId: 'alloy', label: '☁️ Alloy · 平衡中性', lang: 'zh-CN' },
  { id: 'cloud:echo', voiceId: 'echo', label: '☁️ Echo · 沉稳男声', lang: 'zh-CN' },
  { id: 'cloud:shimmer', voiceId: 'shimmer', label: '☁️ Shimmer · 清亮女声', lang: 'zh-CN' },
  { id: 'cloud:onyx', voiceId: 'onyx', label: '☁️ Onyx · 低沉男声', lang: 'zh-CN' },
] as const

function maskApiKey(k: string): string {
  const s = k.trim()
  if (!s) return ''
  if (s.length <= 8) return '••••••'
  return `${s.slice(0, 4)}••••${s.slice(-4)}`
}

export function isDeepSeekTtsEndpoint(endpoint: string): boolean {
  return /\/tools\/tts\b/i.test(endpoint) || /api\.deepseek\.com/i.test(endpoint)
}

export function isDoubaoTtsEndpoint(endpoint: string): boolean {
  return /volces\.com/i.test(endpoint) || /\/text-to-speech\b/i.test(endpoint)
}

export function detectTtsProtocol(endpoint: string, explicit?: TtsProtocol): TtsProtocol {
  if (explicit === 'deepseek' || explicit === 'doubao' || explicit === 'openai') return explicit
  if (isDoubaoTtsEndpoint(endpoint)) return 'doubao'
  if (isDeepSeekTtsEndpoint(endpoint)) return 'deepseek'
  return 'openai'
}

/** 构造豆包（火山引擎）流式 TTS 接口 URL，兼容用户粘贴基址或完整含音色 URL */
export function resolveDoubaoTtsUrl(endpoint: string, voiceId: string): string {
  const ep = endpoint.trim()
  const encVoice = encodeURIComponent(voiceId)
  if (ep.includes('{voice}')) return ep.replace(/\{voice\}/g, encVoice)
  if (/\/text-to-speech\/[^/]+\/streaming\/?$/i.test(ep)) {
    return ep.replace(/(\/text-to-speech\/)[^/]+(\/streaming\/?)$/i, `$1${encVoice}$2`)
  }
  if (/\/streaming\/?$/i.test(ep)) return ep
  return `${ep.replace(/\/+$/, '')}/${encVoice}/streaming`
}

function buildEffectiveTtsProviders(tts?: TtsSettings): { list: TtsProviderConfig[]; active: TtsProviderConfig } {
  if (tts?.providers && tts.providers.length > 0) {
    const active = tts.providers.find((p) => p.id === tts.activeProvider) ?? tts.providers[0]!
    return { list: tts.providers, active }
  }
  const legacyEndpoint = (tts?.endpoint || process.env.PL_TTS_ENDPOINT || DEFAULT_CLOUD_TTS_ENDPOINT).trim()
  const legacyApiKey = (tts?.apiKey || process.env.PL_TTS_API_KEY || '').trim()
  const legacyModel = (tts?.model || '').trim()
  const legacyVoices = (tts?.voices || '').trim()
  const legacyProto = detectTtsProtocol(legacyEndpoint, tts?.protocol)

  const list: TtsProviderConfig[] = []
  if (legacyProto === 'deepseek') {
    list.push({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'deepseek',
      endpoint: legacyEndpoint,
      ...(legacyApiKey ? { apiKey: legacyApiKey } : {}),
      ...(legacyModel ? { model: legacyModel } : {}),
      ...(legacyVoices ? { voices: legacyVoices } : {}),
    })
    list.push({
      id: 'doubao',
      name: '豆包语音',
      protocol: 'doubao',
      endpoint: DEFAULT_DOUBAO_TTS_ENDPOINT,
      model: DEFAULT_DOUBAO_TTS_MODEL,
    })
  } else if (legacyProto === 'doubao') {
    list.push({
      id: 'doubao',
      name: '豆包语音',
      protocol: 'doubao',
      endpoint: legacyEndpoint,
      ...(legacyApiKey ? { apiKey: legacyApiKey } : {}),
      model: legacyModel || DEFAULT_DOUBAO_TTS_MODEL,
      ...(legacyVoices ? { voices: legacyVoices } : {}),
    })
    list.push({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'deepseek',
      endpoint: DEFAULT_CLOUD_TTS_ENDPOINT,
    })
  } else {
    list.push({
      id: 'custom',
      name: '自定义服务',
      protocol: legacyProto,
      endpoint: legacyEndpoint,
      ...(legacyApiKey ? { apiKey: legacyApiKey } : {}),
      ...(legacyModel ? { model: legacyModel } : {}),
      ...(legacyVoices ? { voices: legacyVoices } : {}),
    })
    list.push({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'deepseek',
      endpoint: DEFAULT_CLOUD_TTS_ENDPOINT,
    })
    list.push({
      id: 'doubao',
      name: '豆包语音',
      protocol: 'doubao',
      endpoint: DEFAULT_DOUBAO_TTS_ENDPOINT,
      model: DEFAULT_DOUBAO_TTS_MODEL,
    })
  }
  return { list, active: list[0]! }
}

export function resolveCloudTtsConfig(tts?: TtsSettings): {
  endpoint: string
  apiKey: string
  model: string
  voices: string
  protocol: TtsProtocol
  activeProvider: string
  view: CloudTtsConfigView
} {
  const { list, active } = buildEffectiveTtsProviders(tts)
  for (const p of list) {
    if (p.apiKey) registerSecret(p.apiKey)
  }
  const endpoint = (active.endpoint || DEFAULT_CLOUD_TTS_ENDPOINT).trim()
  const apiKey = (active.apiKey || (!tts?.providers?.length ? process.env.PL_TTS_API_KEY || '' : '')).trim()
  const model = (active.model || '').trim()
  const voices = (active.voices || '').trim()
  if (apiKey) registerSecret(apiKey)
  const protocol = detectTtsProtocol(endpoint, active.protocol)

  const providersView: CloudTtsProviderView[] = list.map((p) => {
    const ep = p.endpoint.trim()
    const key = (p.apiKey || '').trim()
    return {
      id: p.id,
      name: p.name,
      protocol: detectTtsProtocol(ep, p.protocol),
      endpoint: ep,
      hasApiKey: Boolean(key),
      apiKeyMasked: maskApiKey(key),
      model: (p.model || '').trim(),
      voices: (p.voices || '').trim(),
    }
  })

  return {
    endpoint,
    apiKey,
    model,
    voices,
    protocol,
    activeProvider: active.id,
    view: {
      configured: Boolean(endpoint && apiKey),
      endpoint,
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: maskApiKey(apiKey),
      model,
      voices,
      protocol,
      activeProvider: active.id,
      providers: providersView,
    },
  }
}

export function listCloudTtsVoices(tts?: TtsSettings): CloudTtsVoiceOption[] {
  const cfg = resolveCloudTtsConfig(tts)
  if (cfg.voices) {
    const custom = cfg.voices
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (custom.length) {
      return custom.map((v) => ({
        id: `cloud:${v}`,
        voiceId: v,
        label: `☁️ ${v}`,
        lang: 'zh-CN',
      }))
    }
  }
  if (cfg.protocol === 'deepseek') return [...DEEPSEEK_TTS_VOICES]
  if (cfg.protocol === 'doubao') return [...DOUBAO_TTS_VOICES]
  return [...OPENAI_TTS_VOICES]
}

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
const WORKER_IDLE_MS = 5 * 60 * 1000

/** 常驻异步 Python Worker 脚本：并发处理多条预取合成请求，零冷启动 */
const PYTHON_WORKER_CODE = `
import asyncio, json, sys, threading
import edge_tts

async def handle(req, write_lock):
    rid = req.get("id", "")
    try:
        comm = edge_tts.Communicate(req["text"], req["voice"], rate=req.get("rate", "+0%"))
        await comm.save(req["out"])
        resp = {"id": rid, "ok": True}
    except Exception as e:
        resp = {"id": rid, "ok": False, "error": str(e)}
    async with write_lock:
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\\n")
        sys.stdout.flush()

async def main():
    loop = asyncio.get_running_loop()
    write_lock = asyncio.Lock()
    q = asyncio.Queue()

    def reader():
        for line in sys.stdin:
            s = line.strip()
            if s:
                loop.call_soon_threadsafe(q.put_nowait, s)
        loop.call_soon_threadsafe(q.put_nowait, None)

    threading.Thread(target=reader, daemon=True).start()
    tasks = set()
    while True:
        item = await q.get()
        if item is None:
            break
        try:
            req = json.loads(item)
        except Exception:
            continue
        t = asyncio.create_task(handle(req, write_lock))
        tasks.add(t)
        t.add_done_callback(tasks.discard)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)

asyncio.run(main())
`.trim()

interface PendingReq {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class EdgeTtsWorker {
  private proc: ChildProcess | null = null
  private pending = new Map<string, PendingReq>()
  private buf = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disabled = false

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.close()
    }, WORKER_IDLE_MS)
    this.idleTimer.unref?.()
  }

  private ensure(): ChildProcess | null {
    if (this.disabled) return null
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      this.resetIdle()
      return this.proc
    }
    const py = process.platform === 'win32' ? 'python' : 'python3'
    try {
      const child = spawn(py, ['-u', '-c', PYTHON_WORKER_CODE], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      this.proc = child
      this.buf = ''
      let stderrTail = ''
      child.stdout?.on('data', (d: Buffer) => {
        this.buf += d.toString('utf8')
        let nl = this.buf.indexOf('\n')
        while (nl >= 0) {
          const line = this.buf.slice(0, nl).trim()
          this.buf = this.buf.slice(nl + 1)
          if (line) {
            try {
              const msg = JSON.parse(line) as { id?: string; ok?: boolean; error?: string }
              const p = msg.id ? this.pending.get(msg.id) : undefined
              if (p && msg.id) {
                this.pending.delete(msg.id)
                clearTimeout(p.timer)
                if (msg.ok) p.resolve()
                else p.reject(new Error(msg.error || 'edge-tts 合成失败'))
              }
            } catch {
              /* 忽略非 JSON 输出 */
            }
          }
          nl = this.buf.indexOf('\n')
        }
        this.resetIdle()
      })
      child.stderr?.on('data', (d: Buffer) => {
        stderrTail = (stderrTail + d.toString('utf8')).slice(-400)
      })
      const failAll = (reason: string) => {
        if (this.proc === child) this.proc = null
        for (const [id, p] of this.pending) {
          this.pending.delete(id)
          clearTimeout(p.timer)
          p.reject(new Error(reason))
        }
      }
      child.on('error', (e) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.disabled = true
        failAll(e.message)
      })
      child.on('close', (code) => {
        if (/ModuleNotFoundError|No module named/i.test(stderrTail)) {
          this.disabled = true
        }
        failAll(stderrTail.trim() || `edge-tts worker 已退出（code=${code}）`)
      })
      this.resetIdle()
      return child
    } catch {
      this.disabled = true
      return null
    }
  }

  /** 安装完 edge-tts 后重新激活 worker */
  reset(): void {
    this.disabled = false
    this.close()
  }

  synthesize(opts: { text: string; voice: string; rateStr: string; outPath: string; timeoutMs: number }): Promise<void> {
    const child = this.ensure()
    if (!child || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error('WORKER_UNAVAILABLE'))
    }
    return new Promise((resolve, reject) => {
      const id = randomUUID().slice(0, 12)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`edge-tts 合成超时（${opts.timeoutMs}ms）`))
      }, opts.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      const payload = JSON.stringify({ id, text: opts.text, voice: opts.voice, rate: opts.rateStr, out: opts.outPath })
      child.stdin!.write(`${payload}\n`, 'utf8', (err) => {
        if (err) {
          const p = this.pending.get(id)
          if (p) {
            this.pending.delete(id)
            clearTimeout(p.timer)
            p.reject(err)
          }
        }
      })
      this.resetIdle()
    })
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const child = this.proc
    this.proc = null
    if (child) {
      try {
        child.stdin?.end()
      } catch {
        /* ignore */
      }
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
    for (const [id, p] of this.pending) {
      this.pending.delete(id)
      clearTimeout(p.timer)
      p.reject(new Error('TTS worker 已关闭'))
    }
  }
}

const worker = new EdgeTtsWorker()

/** Windows 11 本机离线自然语音（SAPI5 / NaturalVoiceSAPIAdapter）：零网络、~200ms/段 */
export interface SapiVoiceInfo {
  id: string
  voiceName: string
  label: string
  lang: string
}

const SAPI_FRIENDLY_MAP: Array<{ match: RegExp; label: string }> = [
  { match: /\bXiaoxiaoHD\b/i, label: '晓晓 HD · 高清自然女声' },
  { match: /\bXiaoxiao\b/i, label: '晓晓 · 温暖自然女声' },
  { match: /\bYunxi\b/i, label: '云希 · 沉稳叙事男声' },
  { match: /\bYunjian\b/i, label: '云健 · 热血武侠男声' },
  { match: /\bXiaoyi\b/i, label: '晓伊 · 灵动活泼女声' },
  { match: /\bYunyang\b/i, label: '云扬 · 播音男声' },
  { match: /\bYunxia\b/i, label: '云夏 · 少年男声' },
  { match: /\bXiaobei\b/i, label: '晓北 · 东北方言女声' },
  { match: /\bXiaoni\b/i, label: '晓妮 · 陕西方言女声' },
  { match: /\bHsiaoChen\b/i, label: '晓臻 · 台湾温柔女声' },
  { match: /\bHiuMaan\b/i, label: '晓曼 · 粤语女声' },
]

/**
 * 毫秒级检测本机 Windows 11 是否已通过系统设置下载「讲述人自然语音包」（MicrosoftWindows.Voice.*）。
 * 直接扫描 %LOCALAPPDATA%\Packages 目录，不拉起 PowerShell，耗时 < 5ms。
 */
export function detectWin11NaturalVoicePackages(): string[] {
  if (process.platform !== 'win32') return []
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const pkgDir = join(localAppData, 'Packages')
  if (!existsSync(pkgDir)) return []
  try {
    const entries = readdirSync(pkgDir)
    const seen = new Set<string>()
    const out: string[] = []
    for (const name of entries) {
      const m = /^MicrosoftWindows\.Voice\.zh-[^.]+\.([A-Za-z0-9]+)\./i.exec(name)
      if (!m) continue
      const raw = m[1]!
      const hit = SAPI_FRIENDLY_MAP.find((x) => x.match.test(raw))
      const shortLabel = hit ? hit.label.split('·')[0]!.trim() : raw
      if (seen.has(shortLabel)) continue
      seen.add(shortLabel)
      out.push(shortLabel)
    }
    return out
  } catch {
    return []
  }
}

export const SAPI_ADAPTER_FILENAME = 'NaturalVoiceSAPIAdapter_v0.2.11_x64.zip'

/** 根据更新服务器地址推导 NaturalVoiceSAPIAdapter 下载地址（支持 PL_SAPI_ADAPTER_URL 环境变量覆盖） */
export function resolveSapiAdapterUrl(feedUrl?: string): string {
  const envUrl = process.env.PL_SAPI_ADAPTER_URL?.trim()
  if (envUrl) return envUrl
  const base = (feedUrl || DEFAULT_UPDATE_FEED_URL).trim()
  try {
    const u = new URL(base)
    const dir = u.pathname.replace(/\/[^/]*$/, '')
    return `${u.origin}${dir}/addons/${SAPI_ADAPTER_FILENAME}`
  } catch {
    return `http://47.119.57.113:9000/packleader/addons/${SAPI_ADAPTER_FILENAME}`
  }
}

/**
 * 按需从更新服务器下载并自动注册 NaturalVoiceSAPIAdapter (x64)：
 * - 本地已注册且可用时直接跳过，不重复下载或弹 UAC；
 * - 未下载时从更新服务器流式下载到 %LOCALAPPDATA%\PackLeader\NaturalVoiceSAPIAdapter\x64 并解压；
 * - 通过 UAC 提权执行 regsvr32 /s 完成 64 位 COM 注册，并立即刷新 SAPI5 离线自然音色列表。
 */
export async function installSapiAdapter(opts?: {
  feedUrl?: string
  onProgress?: (msg: string) => void
}): Promise<{ ok: boolean; message: string; voices: SapiVoiceInfo[]; skipped?: boolean }> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅 Windows 11 支持本机自然语音桥接', voices: [] }
  }

  // 1) 本地已注册且已能识别到自然音色 → 直接跳过，不再下载或注册
  const existing = await detectSapiNaturalVoicesAsync(true)
  if (existing.length > 0) {
    const names = existing.map((v) => v.label.replace(/^✨\s*/, '').replace(/（离线）$/, '')).join(' / ')
    return { ok: true, message: `本机已启用离线自然音色：${names}`, voices: existing, skipped: true }
  }

  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const targetDir = join(localAppData, 'PackLeader', 'NaturalVoiceSAPIAdapter', 'x64')
  const targetDll = join(targetDir, 'NaturalVoiceSAPIAdapter.dll')

  // 2) 若本地尚未下载解压，则从更新服务器按需拉取
  if (!existsSync(targetDll)) {
    const url = resolveSapiAdapterUrl(opts?.feedUrl)
    const tmpZip = join(localAppData, 'PackLeader', `nvsapi-${randomUUID().slice(0, 8)}.zip`)
    opts?.onProgress?.('正在从更新服务器下载 Win11 语音桥接组件 (v0.2.11)…')
    try {
      await mkdir(targetDir, { recursive: true })
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
      if (!res.ok || !res.body) {
        return {
          ok: false,
          message: `下载语音桥接组件失败（HTTP ${res.status}），请确认更新服务器已上传 ${SAPI_ADAPTER_FILENAME}`,
          voices: [],
        }
      }
      const total = Number(res.headers.get('content-length') || 0)
      let downloaded = 0
      let lastReportAt = 0
      const ws = createWriteStream(tmpZip)
      const reader = res.body.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (value && value.length > 0) {
            downloaded += value.length
            if (!ws.write(Buffer.from(value))) {
              await new Promise<void>((r) => ws.once('drain', r))
            }
            const now = Date.now()
            if (now - lastReportAt >= 250) {
              lastReportAt = now
              const mb = (downloaded / 1048576).toFixed(1)
              const pct = total > 0 ? Math.min(99, Math.round((downloaded * 100) / total)) : 0
              opts?.onProgress?.(
                total > 0
                  ? `正在下载语音桥接组件 ${pct}%（${mb} / ${(total / 1048576).toFixed(1)} MB）…`
                  : `正在下载语音桥接组件（已下载 ${mb} MB）…`,
              )
            }
          }
        }
      } finally {
        await new Promise<void>((r) => ws.end(r))
      }

      opts?.onProgress?.('下载完成，正在解压语音桥接组件…')
      const extractPs = `
$ErrorActionPreference = 'Stop'
Expand-Archive -Path '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force
$nested = Join-Path '${targetDir.replace(/'/g, "''")}' 'x64\\NaturalVoiceSAPIAdapter.dll'
if ((Test-Path $nested) -and -not (Test-Path '${targetDll.replace(/'/g, "''")}')) {
  Get-ChildItem -File (Join-Path '${targetDir.replace(/'/g, "''")}' 'x64') | Move-Item -Destination '${targetDir.replace(/'/g, "''")}' -Force
}
`.trim()
      try {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(extractPs)],
          { windowsHide: true, timeout: 60_000, encoding: 'utf8' },
        )
      } catch (ex) {
        await unlink(tmpZip).catch(() => {})
        const err = ex as { stderr?: string; stdout?: string; message?: string }
        return {
          ok: false,
          message: `解压语音桥接组件失败：${(err.stderr || err.stdout || err.message || '解压失败').trim().slice(-200)}`,
          voices: [],
        }
      }
      await unlink(tmpZip).catch(() => {})
      if (!existsSync(targetDll)) {
        return {
          ok: false,
          message: '解压语音桥接组件失败：未找到 NaturalVoiceSAPIAdapter.dll',
          voices: [],
        }
      }
    } catch (e) {
      await unlink(tmpZip).catch(() => {})
      return { ok: false, message: `下载语音桥接组件失败：${(e as Error).message}`, voices: [] }
    }
  }

  // 3) 提权静默注册 64 位 COM DLL
  opts?.onProgress?.('正在注册 Win11 本机自然语音桥接，请在弹出的管理员授权框中点击「是」…')
  const psScript = `
$ErrorActionPreference = 'Stop'
$dll = '${targetDll.replace(/'/g, "''")}'
$regsvr = Join-Path $env:WINDIR 'System32\\regsvr32.exe'
try {
  $p = Start-Process -FilePath $regsvr -ArgumentList @('/s', $dll) -Verb RunAs -Wait -PassThru
  exit $p.ExitCode
} catch {
  if ($_.Exception.Message -match 'canceled|取消|1223') { exit 1223 }
  Write-Error $_.Exception.Message
  exit 1
}
`.trim()

  const regResult = await new Promise<{ code: number; err: string }>((done) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(psScript)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let err = ''
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8')
    })
    child.on('error', (e) => done({ code: 1, err: e.message }))
    child.on('close', (code) => done({ code: code ?? 1, err: err.trim() }))
  })

  if (regResult.code === 1223) {
    return { ok: false, message: '已取消管理员授权，未能注册本机自然语音桥接', voices: [] }
  }
  if (regResult.code !== 0) {
    return {
      ok: false,
      message: `注册 NaturalVoiceSAPIAdapter 失败（退出码 ${regResult.code}）${regResult.err ? '：' + regResult.err.slice(-200) : ''}`,
      voices: [],
    }
  }

  sapiWorker.close()
  const voices = await detectSapiNaturalVoicesAsync(true)
  if (!voices.length) {
    return {
      ok: true,
      message: '已注册本机语音桥接组件，但暂未识别到中文自然语音（请确认已在 Win11「设置 → 辅助功能 → 讲述人」添加中文自然语音）',
      voices: [],
    }
  }
  const names = voices.map((v) => v.label.replace(/^✨\s*/, '').replace(/（离线）$/, '')).join(' / ')
  return {
    ok: true,
    message: `已启用 ${voices.length} 个 Win11 离线自然音色：${names}`,
    voices,
  }
}

function encodePsCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

const SAPI_DETECT_PS = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$list = @()
foreach ($iv in $s.GetInstalledVoices()) {
  $v = $iv.VoiceInfo
  if ($v.Culture.Name -notlike 'zh*') { continue }
  if ($v.Name -match '\\b(Online|Desktop|Huihui|Kangkang|Yaoyao)\\b') { continue }
  if ($v.Id -like 'MicrosoftWindows.Voice.*' -or $v.Name -match '\\b(Xiaoxiao|Yunxi|Yunjian|Xiaoyi|Yunyang|Yunxia|Xiaobei|Xiaoni|HsiaoChen|HiuMaan)\\b') {
    $list += [PSCustomObject]@{ name = $v.Name; lang = $v.Culture.Name; id = $v.Id }
  }
}
$s.Dispose()
if ($list.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $list -Compress }
`.trim()

const SAPI_WORKER_PS = `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$curVoice = ""
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $line = $line.Trim()
  if (-not $line) { continue }
  $rid = ""
  try {
    $req = $line | ConvertFrom-Json
    $rid = [string]$req.id
    $v = [string]$req.voice
    if ($v -and $v -ne $curVoice) {
      $s.SelectVoice($v)
      $curVoice = $v
    }
    $s.Rate = [int]$req.rate
    $s.SetOutputToWaveFile([string]$req.out)
    $s.Speak([string]$req.text)
    $s.SetOutputToNull()
    $resp = @{ id = $rid; ok = $true } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  } catch {
    try { $s.SetOutputToNull() } catch {}
    $resp = @{ id = $rid; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  }
}
$s.Dispose()
`.trim()

let cachedSapiVoices: SapiVoiceInfo[] | null = null

const execFileAsync = promisify(execFile)

/** 解析 SAPI5 探测脚本的 JSON 输出为统一音色列表 */
function parseSapiVoicesOutput(stdout: string): SapiVoiceInfo[] {
  if (!stdout.trim()) return []
  const parsed = JSON.parse(stdout.trim()) as Array<{ name?: string; lang?: string; id?: string }> | { name?: string; lang?: string; id?: string }
  const arr = Array.isArray(parsed) ? parsed : [parsed]
  const seen = new Set<string>()
  const out: SapiVoiceInfo[] = []
  for (const item of arr) {
    const voiceName = String(item.name || '').trim()
    if (!voiceName || seen.has(voiceName)) continue
    seen.add(voiceName)
    const hit = SAPI_FRIENDLY_MAP.find((m) => m.match.test(voiceName))
    const short = voiceName.replace(/^Microsoft\s+/i, '').trim()
    out.push({
      id: `sapi:${voiceName}`,
      voiceName,
      label: `✨ ${hit ? hit.label : short}（离线）`,
      lang: String(item.lang || 'zh-CN'),
    })
  }
  return out
}

/** 异步检测本机 Windows 11 离线自然语音（不阻塞 Host 事件循环） */
export async function detectSapiNaturalVoicesAsync(forceRefresh = false): Promise<SapiVoiceInfo[]> {
  if (process.platform !== 'win32') return []
  if (cachedSapiVoices && !forceRefresh) return cachedSapiVoices
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(SAPI_DETECT_PS)],
      { windowsHide: true, timeout: 6000, encoding: 'utf8' },
    )
    cachedSapiVoices = parseSapiVoicesOutput(stdout || '')
    return cachedSapiVoices
  } catch {
    cachedSapiVoices = []
    return cachedSapiVoices
  }
}

/** 检测本机 Windows 11 离线自然语音（经由 NaturalVoiceSAPIAdapter 暴露到 64 位 SAPI5） */
export function detectSapiNaturalVoices(forceRefresh = false): SapiVoiceInfo[] {
  if (process.platform !== 'win32') return []
  if (cachedSapiVoices && !forceRefresh) return cachedSapiVoices
  try {
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(SAPI_DETECT_PS)],
      { windowsHide: true, timeout: 6000, encoding: 'utf8' },
    )
    if (r.status !== 0 || !r.stdout?.trim()) {
      cachedSapiVoices = []
      return cachedSapiVoices
    }
    cachedSapiVoices = parseSapiVoicesOutput(r.stdout)
    return cachedSapiVoices
  } catch {
    cachedSapiVoices = []
    return cachedSapiVoices
  }
}

class SapiTtsWorker {
  private proc: ChildProcess | null = null
  private pending = new Map<string, PendingReq>()
  private queue: Array<{
    text: string
    voice: string
    sapiRate: number
    outPath: string
    timeoutMs: number
    resolve: () => void
    reject: (err: Error) => void
  }> = []
  private busy = false
  private buf = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (!this.busy && this.queue.length === 0) this.close()
    }, WORKER_IDLE_MS)
    this.idleTimer.unref?.()
  }

  private ensureProc(): ChildProcess {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePsCommand(SAPI_WORKER_PS)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.proc = child
    this.buf = ''

    child.stdout?.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8')
      let nl: number
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (!line) continue
        try {
          const resp = JSON.parse(line) as { id?: string; ok?: boolean; error?: string }
          const p = resp.id ? this.pending.get(resp.id) : undefined
          if (!p) continue
          this.pending.delete(resp.id!)
          clearTimeout(p.timer)
          if (resp.ok) p.resolve()
          else p.reject(new Error(resp.error || 'SAPI5 语音合成失败'))
        } catch {
          /* ignore */
        }
      }
    })

    const failAll = (reason: string) => {
      if (this.proc === child) this.proc = null
      for (const [id, p] of this.pending) {
        this.pending.delete(id)
        clearTimeout(p.timer)
        p.reject(new Error(reason))
      }
    }
    child.on('error', (e) => failAll(e.message))
    child.on('close', (code) => failAll(`SAPI5 worker 退出（${code ?? 'killed'}）`))
    return child
  }

  private pump(): void {
    if (this.busy) return
    const next = this.queue.shift()
    if (!next) {
      this.resetIdle()
      return
    }
    this.busy = true
    const done = (err?: Error) => {
      this.busy = false
      if (err) next.reject(err)
      else next.resolve()
      this.pump()
    }
    try {
      const child = this.ensureProc()
      const id = randomUUID().slice(0, 10)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        done(new Error(`SAPI5 合成超时（${next.timeoutMs}ms）`))
      }, next.timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: () => done(),
        reject: (err) => done(err),
        timer,
      })
      const payload =
        JSON.stringify({ id, text: next.text, voice: next.voice, rate: next.sapiRate, out: next.outPath }) + '\n'
      child.stdin?.write(payload, 'utf8', (err) => {
        if (err) {
          const p = this.pending.get(id)
          if (p) {
            this.pending.delete(id)
            clearTimeout(p.timer)
            done(err)
          }
        }
      })
      this.resetIdle()
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)))
    }
  }

  synthesize(opts: { text: string; voice: string; sapiRate: number; outPath: string; timeoutMs: number }): Promise<void> {
    if (process.platform !== 'win32') return Promise.reject(new Error('仅 Windows 支持 SAPI5 自然语音'))
    return new Promise((resolve, reject) => {
      this.queue.push({ ...opts, resolve, reject })
      this.pump()
    })
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const child = this.proc
    this.proc = null
    this.busy = false
    if (child) {
      try {
        child.stdin?.end()
      } catch {
        /* ignore */
      }
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
    for (const [id, p] of this.pending) {
      this.pending.delete(id)
      clearTimeout(p.timer)
      p.reject(new Error('SAPI5 worker 已关闭'))
    }
    while (this.queue.length > 0) {
      const q = this.queue.shift()!
      q.reject(new Error('SAPI5 worker 已关闭'))
    }
  }
}

const sapiWorker = new SapiTtsWorker()

/** 通过本机 Windows SAPI5 离线自然语音（如 Microsoft Xiaoxiao）合成 WAV，带磁盘缓存 */
export async function synthesizeSapiTts(
  opts: SynthesizeOptions,
): Promise<{ audio: Buffer; mime: 'audio/wav'; cached: boolean }> {
  const cleanText = opts.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, 1200)
  if (!cleanText) throw new Error('朗读文本为空')
  const voice = (opts.voice || '').replace(/^sapi:/, '').trim()
  if (!voice) throw new Error('缺少 SAPI5 音色名')

  const rateNum = Number.isFinite(opts.rate) ? (opts.rate as number) : 1
  const sapiRate = Math.max(-10, Math.min(10, Math.round((rateNum - 1) * 6)))
  const timeoutMs = Math.max(5000, Math.min(30_000, opts.timeoutMs ?? 15_000))

  const cacheDir = join(opts.dataDir, 'tts-cache')
  await mkdir(cacheDir, { recursive: true })
  const key = createHash('sha256').update(`sapi|${voice}|${sapiRate}|${cleanText}`).digest('hex').slice(0, 24)
  const cachePath = join(cacheDir, `${key}.wav`)

  try {
    const hit = await readFile(cachePath)
    if (hit.length > 44) return { audio: hit, mime: 'audio/wav', cached: true }
  } catch {
    /* 未命中缓存 */
  }

  const tmpPath = join(cacheDir, `tmp-${randomUUID().slice(0, 8)}.wav`)
  try {
    await sapiWorker.synthesize({ text: cleanText, voice, sapiRate, outPath: tmpPath, timeoutMs })
    const audio = await readFile(tmpPath)
    if (audio.length <= 44) throw new Error('SAPI5 未产出音频数据')
    await unlink(cachePath).catch(() => {})
    await rename(tmpPath, cachePath).catch(() => {})
    void pruneCache(cacheDir)
    return { audio, mime: 'audio/wav', cached: false }
  } catch (e) {
    await unlink(tmpPath).catch(() => {})
    throw e
  }
}

/** host 退出时调用，立即清理所有常驻 TTS worker */
export function closeTtsWorker(): void {
  worker.close()
  sapiWorker.close()
}

/** 异步检测本机是否可用 edge-tts（不阻塞 Host 事件循环） */
export async function detectEdgeTtsAsync(): Promise<{ installed: boolean; mode: 'cli' | 'python' | ''; detail?: string }> {
  try {
    const r = await execFileAsync('edge-tts', ['--version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' })
    return { installed: true, mode: 'cli', detail: (r.stdout || r.stderr || '').trim() }
  } catch {
    /* ignore */
  }
  for (const py of ['python', 'python3']) {
    try {
      const r = await execFileAsync(py, ['-m', 'edge_tts', '--version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' })
      return { installed: true, mode: 'python', detail: (r.stdout || r.stderr || '').trim() }
    } catch {
      /* ignore */
    }
  }
  return { installed: false, mode: '' }
}

/** 检测本机是否可用 edge-tts（优先 PATH 里的 edge-tts，其次 python -m edge_tts） */
export function detectEdgeTts(): { installed: boolean; mode: 'cli' | 'python' | ''; detail?: string } {
  try {
    const r = spawnSync('edge-tts', ['--version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' })
    if (r.status === 0) return { installed: true, mode: 'cli', detail: (r.stdout || r.stderr || '').trim() }
  } catch {
    /* ignore */
  }
  for (const py of ['python', 'python3']) {
    try {
      const r = spawnSync(py, ['-m', 'edge_tts', '--version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' })
      if (r.status === 0) return { installed: true, mode: 'python', detail: (r.stdout || r.stderr || '').trim() }
    } catch {
      /* ignore */
    }
  }
  return { installed: false, mode: '' }
}

/** 通过 python -m pip 一键安装/升级 edge-tts */
export function installEdgeTts(timeoutMs = 120_000): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    const py = process.platform === 'win32' ? 'python' : 'python3'
    const child = spawn(py, ['-m', 'pip', 'install', '--upgrade', 'edge-tts'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let out = ''
    let err = ''
    let settled = false
    const finish = (ok: boolean, message: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (ok) worker.reset()
      resolve({ ok, message })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish(false, '安装 edge-tts 超时，请检查网络或手动执行 pip install -U edge-tts')
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8').slice(-600)
    })
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8').slice(-600)
    })
    child.on('error', (e) => {
      const code = (e as NodeJS.ErrnoException).code
      finish(false, code === 'ENOENT' ? '未找到 Python，请先安装 Python 后执行 pip install -U edge-tts' : e.message)
    })
    child.on('close', (code) => {
      if (code === 0) {
        void detectEdgeTtsAsync().then(
          (check) => finish(true, check.detail ? `已安装 ${check.detail}` : 'edge-tts 安装完成'),
          () => finish(true, 'edge-tts 安装完成'),
        )
      } else {
        finish(false, (err || out).trim().slice(-240) || `pip 退出码 ${code}`)
      }
    })
  })
}

/** 格式化语速倍率（如 1.0 → "+0%", 1.25 → "+25%", 0.85 → "-15%"） */
export function formatEdgeRate(rate: number): string {
  const clamped = Math.max(0.5, Math.min(2.0, Number.isFinite(rate) ? rate : 1))
  const pct = Math.round((clamped - 1) * 100)
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

async function pruneCache(cacheDir: string): Promise<void> {
  try {
    const names = (await readdir(cacheDir)).filter((n) => n.endsWith('.mp3') || n.endsWith('.wav'))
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

/** 合成单段 MP3：优先磁盘缓存 → 常驻异步 Python Worker → CLI 兜底 */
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
    try {
      await worker.synthesize({ text: cleanText, voice, rateStr, outPath: tmpPath, timeoutMs })
    } catch (workerErr) {
      if ((workerErr as Error).message !== 'WORKER_UNAVAILABLE') {
        // 如果 worker 刚启动因找不到模块失败，再试一次独立 edge-tts CLI
        await runEdgeTtsCli({ text: cleanText, voice, rateStr, outPath: tmpPath, timeoutMs })
      } else {
        await runEdgeTtsCli({ text: cleanText, voice, rateStr, outPath: tmpPath, timeoutMs })
      }
    }
    const audio = await readFile(tmpPath)
    if (!audio.length) throw new Error('edge-tts 未产出音频数据')
    await unlink(cachePath).catch(() => {})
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

export interface CloudSynthesizeOptions {
  text: string
  voice?: string
  rate?: number
  dataDir: string
  tts?: TtsSettings
  timeoutMs?: number
}

/**
 * 调用收费在线 TTS 服务商合成音频（支持 DeepSeek `/v1/tools/tts` 与标准 OpenAI `/v1/audio/speech`）：
 *   - 相同文本 + 音色 + 端点命中本地磁盘缓存（<dataDir>/tts-cache/），重复听秒开不二次计费；
 *   - DeepSeek 协议发送 `{ text, voice_id, format: 'wav', filter_markdown: true }`；
 *   - OpenAI 兼容协议发送 `{ model, input, voice, speed, response_format: 'mp3' }`。
 */
export async function synthesizeCloudTts(
  opts: CloudSynthesizeOptions,
): Promise<{ audio: Buffer; mime: string; cached: boolean }> {
  const cleanText = opts.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, 2000)
  if (!cleanText) throw new Error('朗读文本为空')

  const cfg = resolveCloudTtsConfig(opts.tts)
  if (!cfg.endpoint) {
    throw new Error('未配置在线语音服务商地址，请先在「⚙ 语音服务」中填写')
  }
  if (!cfg.apiKey) {
    throw new Error('未配置在线语音 API Key，请先在「⚙ 语音服务」中填写')
  }

  const rawVoice = (opts.voice || '').trim().replace(/^cloud:/i, '')
  const fallbackVoice =
    cfg.protocol === 'deepseek'
      ? 'stella'
      : cfg.protocol === 'doubao'
        ? 'multi_female_tuanzi_v3_uranus_bigtts'
        : 'nova'
  const voiceId = rawVoice || fallbackVoice
  const clampedRate = Math.max(0.5, Math.min(2.0, Number.isFinite(opts.rate) ? Number(opts.rate) : 1))
  const timeoutMs = Math.max(5_000, Math.min(45_000, opts.timeoutMs ?? 25_000))

  const ext = cfg.protocol === 'deepseek' ? 'wav' : 'mp3'
  const defaultMime = cfg.protocol === 'deepseek' ? 'audio/wav' : 'audio/mpeg'
  const rateCacheKey = cfg.protocol === 'openai' ? clampedRate.toFixed(2) : '1'
  const cacheDir = join(opts.dataDir, 'tts-cache')
  await mkdir(cacheDir, { recursive: true })
  const key = createHash('sha256')
    .update(`cloud|${cfg.protocol}|${cfg.endpoint}|${cfg.model}|${voiceId}|${rateCacheKey}|${cleanText}`)
    .digest('hex')
    .slice(0, 24)
  const cachePath = join(cacheDir, `cloud-${key}.${ext}`)

  try {
    const hit = await readFile(cachePath)
    if (hit.length > 0) return { audio: hit, mime: defaultMime, cached: true }
  } catch {
    /* 未命中缓存 */
  }

  const reqUrl = cfg.protocol === 'doubao' ? resolveDoubaoTtsUrl(cfg.endpoint, voiceId) : cfg.endpoint
  const headers: Record<string, string> =
    cfg.protocol === 'doubao'
      ? {
          'x-api-key': cfg.apiKey,
          'content-type': 'application/json',
        }
      : {
          authorization: `Bearer ${cfg.apiKey}`,
          'content-type': 'application/json',
        }
  const body =
    cfg.protocol === 'deepseek'
      ? {
          text: cleanText,
          voice_id: voiceId,
          format: 'wav',
          filter_markdown: true,
        }
      : cfg.protocol === 'doubao'
        ? {
            text: cleanText,
            model_id: cfg.model || DEFAULT_DOUBAO_TTS_MODEL,
            enable_subtitle: false,
          }
        : {
            model: cfg.model || 'tts-1',
            input: cleanText,
            voice: voiceId,
            speed: clampedRate,
            response_format: 'mp3',
          }

  const resp = await fetch(reqUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    const brief = errText.replace(/\s+/g, ' ').trim().slice(0, 160)
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`在线语音鉴权失败（HTTP ${resp.status}），请检查 API Key${brief ? `：${brief}` : ''}`)
    }
    if (resp.status === 402) {
      throw new Error(`在线语音账户余额不足（HTTP 402）${brief ? `：${brief}` : ''}`)
    }
    throw new Error(`在线语音合成失败（HTTP ${resp.status}）${brief ? `：${brief}` : ''}`)
  }

  const respCt = (resp.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase()
  let audio: Buffer
  let mime = respCt.startsWith('audio/') ? respCt : defaultMime

  if (cfg.protocol === 'doubao' && !respCt.startsWith('audio/')) {
    const rawStream = await resp.text()
    const chunks: Buffer[] = []
    let streamErr = ''
    for (const line of rawStream.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      const jsonStr = s.startsWith('data:') ? s.slice(5).trim() : s
      if (!jsonStr || jsonStr === '[DONE]') continue
      try {
        const obj = JSON.parse(jsonStr) as { event?: string; audio?: string; message?: string; error?: string }
        if (obj.event === 'audio' && typeof obj.audio === 'string' && obj.audio.length > 0) {
          chunks.push(Buffer.from(obj.audio, 'base64'))
        } else if (obj.event === 'error' || obj.error) {
          streamErr = obj.message || obj.error || '豆包语音合成失败'
        }
      } catch {
        /* 忽略非 JSON 行 */
      }
    }
    if (!chunks.length) {
      throw new Error(streamErr || '豆包语音服务未返回音频流')
    }
    audio = Buffer.concat(chunks)
    mime = 'audio/mpeg'
  } else {
    audio = Buffer.from(await resp.arrayBuffer())
  }
  if (!audio.length) throw new Error('在线语音服务未返回音频数据')

  const tmpPath = join(cacheDir, `tmp-cloud-${randomUUID().slice(0, 8)}.${ext}`)
  try {
    await writeFile(tmpPath, audio)
    await unlink(cachePath).catch(() => {})
    await rename(tmpPath, cachePath).catch(() => {})
    void pruneCache(cacheDir)
  } catch {
    await unlink(tmpPath).catch(() => {})
  }

  return { audio, mime, cached: false }
}
