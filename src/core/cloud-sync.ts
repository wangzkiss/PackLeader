/**
 * PackLeader 零依赖 S3 / MinIO 云端同步引擎：
 *   - 原生 Node.js AWS SigV4 签名，兼容 MinIO、阿里云 OSS、腾讯云 COS、Cloudflare R2
 *   - 支持三大内容跨端同步：
 *       1) 创作小说工程（<prefix>/novels/<slug>/）：基于 manifest.json 的 sha256 按文件增量上传与拉取，冲突自动留本地 .conflict 备份
 *       2) 导入 TXT 书籍与独立本地文章（<prefix>/books/<contentHash>/）：正文 gzip 压缩按内容哈希去重只传一次；progress.json 仅 ~1KB 毫秒级同步阅读进度与书签
 *   - 凭据独立持久化在 <dataDir>/cloud-sync.json，经 registerSecret 脱敏保护，绝不落入对话日志
 */

import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  exportBookBundle,
  listImportedBooks,
  restoreBookFromBundle,
  updateBookMeta,
  type BookBookmark,
  type BookSyncBundle,
  type ImportedBookMeta,
} from './novel-books.ts'
import { listNovelDirsSync, sanitizeBookSubDir } from './novel.ts'
import { registerSecret } from './redact.ts'
import type { Provider } from './settings.ts'

export interface EncryptedProvidersEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  kdf: 'scrypt'
  customPass: boolean
  salt: string
  iv: string
  tag: string
  data: string
  count: number
  updatedAt: number
}

export interface ProvidersBackupMeta {
  exists: boolean
  count: number
  updatedAt: number
  customPass: boolean
}

export function encryptProvidersPayload(
  payload: { providers: Provider[]; activeProvider: string; updatedAt: number },
  secretKey: string,
  bucket: string,
  passphrase?: string,
): EncryptedProvidersEnvelope {
  const pass = (passphrase ?? '').trim()
  if (pass) registerSecret(pass)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const material = pass
    ? `${secretKey}|${bucket}|${pass}`
    : `${secretKey}|${bucket}|packleader-providers-v1`
  const key = scryptSync(material, salt, 32)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: 1,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    customPass: Boolean(pass),
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('base64'),
    count: payload.providers.length,
    updatedAt: payload.updatedAt,
  }
}

export function decryptProvidersEnvelope(
  env: EncryptedProvidersEnvelope,
  secretKey: string,
  bucket: string,
  passphrase?: string,
): { providers: Provider[]; activeProvider: string; updatedAt: number } {
  const pass = (passphrase ?? '').trim()
  if (pass) registerSecret(pass)
  if (env.customPass && !pass) {
    throw new Error('云端备份设置了自定义同步口令，请输入口令后再拉取解密')
  }
  const salt = Buffer.from(env.salt, 'hex')
  const iv = Buffer.from(env.iv, 'hex')
  const tag = Buffer.from(env.tag, 'hex')
  const ciphertext = Buffer.from(env.data, 'base64')
  const material = pass
    ? `${secretKey}|${bucket}|${pass}`
    : `${secretKey}|${bucket}|packleader-providers-v1`
  const key = scryptSync(material, salt, 32)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(plain) as { providers?: Provider[]; activeProvider?: string; updatedAt?: number }
    const providers = Array.isArray(parsed.providers) ? parsed.providers : []
    for (const p of providers) {
      if (p?.apiKey) registerSecret(p.apiKey)
    }
    return {
      providers,
      activeProvider: typeof parsed.activeProvider === 'string' ? parsed.activeProvider : '',
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : env.updatedAt,
    }
  } catch {
    throw new Error('解密失败：请检查同步口令或服务器密钥（PL_RELEASE_SECRET_KEY）是否与上传端一致')
  }
}

export interface CloudSyncConfig {
  enabled: boolean
  endpoint: string
  bucket: string
  prefix: string
  region: string
  accessKey: string
  secretKey: string
  pathStyle: boolean
  autoSync: boolean
  defaultNovelRoot: string
}

export interface CloudSyncEnvValues {
  endpoint?: string
  bucket?: string
  region?: string
  accessKey?: string
  secretKey?: string
}

/** 解析 Windows `reg.exe query` 输出中的 PL_RELEASE_* 键值对 */
export function parseRegQueryReleaseEnv(output: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of output.split(/\r?\n/)) {
    const m = /^\s*(PL_RELEASE_[A-Z0-9_]+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i.exec(rawLine)
    if (!m) continue
    const key = m[1]!.toUpperCase()
    const val = m[2]!.trim()
    if (val) out[key] = val
  }
  return out
}

let winRegCache: { at: number; map: Record<string, string> } | null = null
const WIN_REG_TTL_MS = 15_000

/**
 * Windows 兜底：直接读取 HKLM / HKCU 注册表环境变量（带 15s 缓存）。
 * 解决用户在 PackLeader / Explorer 启动后才新增系统/用户环境变量，导致 process.env 读不到的问题。
 */
function readWindowsRegistryReleaseEnv(): Record<string, string> {
  if (process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT) return {}
  const now = Date.now()
  if (winRegCache && now - winRegCache.at < WIN_REG_TTL_MS) return winRegCache.map
  const merged: Record<string, string> = {}
  const hives = [
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    'HKCU\\Environment',
  ]
  for (const hive of hives) {
    try {
      const stdout = execFileSync('reg.exe', ['query', hive], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      Object.assign(merged, parseRegQueryReleaseEnv(stdout))
    } catch {
      /* 忽略无权限或注册表项不存在 */
    }
  }
  winRegCache = { at: now, map: merged }
  return merged
}

/** 与 scripts/publish-release.ts 软件更新发布共用同一套 PL_RELEASE_* 环境变量（Windows 自动兜底查注册表） */
export function readCloudSyncEnv(env?: NodeJS.ProcessEnv): CloudSyncEnvValues {
  const src = env ?? process.env
  const pick = (k: string): string => (src[k] ?? '').trim()
  let endpoint = pick('PL_RELEASE_ENDPOINT').replace(/\/+$/, '')
  let bucket = pick('PL_RELEASE_BUCKET')
  let region = pick('PL_RELEASE_REGION')
  let accessKey = pick('PL_RELEASE_ACCESS_KEY')
  let secretKey = pick('PL_RELEASE_SECRET_KEY')

  if (env === undefined && (!endpoint || !bucket || !region || !accessKey || !secretKey)) {
    const reg = readWindowsRegistryReleaseEnv()
    if (!endpoint && reg.PL_RELEASE_ENDPOINT) endpoint = reg.PL_RELEASE_ENDPOINT.replace(/\/+$/, '')
    if (!bucket && reg.PL_RELEASE_BUCKET) bucket = reg.PL_RELEASE_BUCKET
    if (!region && reg.PL_RELEASE_REGION) region = reg.PL_RELEASE_REGION
    if (!accessKey && reg.PL_RELEASE_ACCESS_KEY) accessKey = reg.PL_RELEASE_ACCESS_KEY
    if (!secretKey && reg.PL_RELEASE_SECRET_KEY) secretKey = reg.PL_RELEASE_SECRET_KEY
  }

  return {
    ...(endpoint ? { endpoint } : {}),
    ...(bucket ? { bucket } : {}),
    ...(region ? { region } : {}),
    ...(accessKey ? { accessKey } : {}),
    ...(secretKey ? { secretKey } : {}),
  }
}

export interface CloudSyncConfigView {
  enabled: boolean
  configured: boolean
  endpoint: string
  bucket: string
  prefix: string
  region: string
  accessKey: string
  secretKeyMasked: string
  hasSecretKey: boolean
  pathStyle: boolean
  autoSync: boolean
  defaultNovelRoot: string
  lastSyncAt?: number
  fromEnv?: {
    endpoint?: boolean
    bucket?: boolean
    region?: boolean
    accessKey?: boolean
    secretKey?: boolean
  }
}

export interface CloudBookIndexItem {
  contentHash: string
  bookId: string
  title: string
  kind: 'txt' | 'article'
  chapterCount: number
  totalChars: number
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarkCount: number
  updatedAt: number
}

export interface CloudBookProgress {
  title: string
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarks?: BookBookmark[]
  updatedAt: number
}

export interface CloudNovelIndexItem {
  slug: string
  title: string
  chapterCount: number
  totalWords: number
  currentVolume?: string
  currentChapter?: number
  updatedAt: number
}

export interface SyncProgressInfo {
  phase: 'novel' | 'book' | 'catalog'
  current: number
  total: number
  percent: number
  label: string
}

export type SyncProgressCb = (p: SyncProgressInfo) => void

export interface CloudNovelManifest {
  version: 1
  slug: string
  title: string
  chapterCount: number
  totalWords: number
  currentVolume?: string
  currentChapter?: number
  updatedAt: number
  files: Record<string, { sha256: string; size: number; mtimeMs: number }>
}

const DEFAULT_SYNC_CONFIG: CloudSyncConfig = {
  enabled: false,
  endpoint: 'http://47.119.57.113:9000',
  bucket: 'packleader',
  prefix: 'sync/default',
  region: 'us-east-1',
  accessKey: '',
  secretKey: '',
  pathStyle: true,
  autoSync: true,
  defaultNovelRoot: '',
}

const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

function maskSecret(s: string): string {
  const t = s.trim()
  if (!t) return ''
  if (t.length <= 6) return '******'
  return `${t.slice(0, 3)}••••${t.slice(-3)}`
}

function cleanPrefix(p: string): string {
  return p.trim().replace(/^\/+|\/+$/g, '')
}

function encodeS3Path(key: string): string {
  return key
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

export function slugifyNovelTitle(title: string): string {
  const clean = title.trim()
  const base = clean
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
  const suffix = sha256Hex(clean || 'novel').slice(0, 6)
  return base ? `${base}-${suffix}` : `novel-${suffix}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIdx = 0
  let firstErr: unknown = null
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (firstErr === null) {
      const idx = nextIdx++
      if (idx >= items.length) break
      try {
        await worker(items[idx]!, idx)
      } catch (e) {
        if (firstErr === null) firstErr = e
        break
      }
    }
  })
  await Promise.all(workers)
  if (firstErr !== null) throw firstErr
}

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504])

/** 原生零依赖 AWS SigV4 S3/MinIO HTTP 客户端（支持流式下载进度、活跃超时与瞬断重试） */
async function s3Fetch(
  cfg: CloudSyncConfig,
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
  objectKey: string,
  body: Buffer = Buffer.alloc(0),
  contentType?: string,
  timeoutMs = 30_000,
  onDownloadProgress?: (loaded: number, total: number) => void,
): Promise<{ status: number; body: Buffer }> {
  const ep = cfg.endpoint.trim().replace(/\/+$/, '')
  const bucket = cfg.bucket.trim()
  if (!ep || !bucket || !cfg.accessKey.trim() || !cfg.secretKey.trim()) {
    throw new Error('云同步配置不完整（需填写服务器地址、存储桶、AccessKey 与 SecretKey）')
  }

  const encodedKey = encodeS3Path(objectKey)
  const epUrl = new URL(ep)
  let targetUrl: URL
  if (cfg.pathStyle) {
    const basePath = epUrl.pathname.replace(/\/+$/, '')
    targetUrl = new URL(`${basePath}/${encodeURIComponent(bucket)}/${encodedKey}`, `${epUrl.protocol}//${epUrl.host}`)
  } else {
    targetUrl = new URL(`/${encodedKey}`, `${epUrl.protocol}//${bucket}.${epUrl.host}`)
  }

  const payloadHash = sha256Hex(body)
  const region = cfg.region.trim() || 'us-east-1'
  const qs = [...targetUrl.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')

  const maxAttempts = 3
  let lastErr: unknown = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const headers: Record<string, string> = {
      host: targetUrl.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    }
    if (contentType) headers['content-type'] = contentType

    const lowerMap = new Map<string, string>()
    for (const [k, v] of Object.entries(headers)) lowerMap.set(k.toLowerCase(), v.trim())
    const signedKeys = [...lowerMap.keys()].sort()
    const canonicalHeaders = signedKeys.map((k) => `${k}:${lowerMap.get(k)}\n`).join('')
    const signedHeaders = signedKeys.join(';')
    const canonicalReq = [method, targetUrl.pathname, qs, canonicalHeaders, signedHeaders, payloadHash].join('\n')
    const scope = `${dateStamp}/${region}/s3/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
    const kDate = hmac(`AWS4${cfg.secretKey.trim()}`, dateStamp)
    const kRegion = hmac(kDate, region)
    const kService = hmac(kRegion, 's3')
    const kSigning = hmac(kService, 'aws4_request')
    const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey.trim()}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

    const ac = new AbortController()
    const idleTimeoutMs = Math.max(30_000, Math.min(timeoutMs, 60_000))
    let timer: ReturnType<typeof setTimeout> | null = null
    const armTimer = (ms: number) => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => ac.abort(new Error(`请求超时（${Math.round(ms / 1000)}s）`)), ms)
    }
    armTimer(timeoutMs)

    try {
      const resp = await fetch(targetUrl, {
        method,
        headers,
        body: method === 'PUT' ? new Uint8Array(body) : undefined,
        signal: ac.signal,
      })

      let buf: Buffer
      if (method === 'HEAD') {
        buf = Buffer.alloc(0)
      } else if (resp.body) {
        const total = Number(resp.headers.get('content-length') || 0)
        const reader = resp.body.getReader()
        const chunks: Uint8Array[] = []
        let loaded = 0
        let lastEmit = 0
        try {
          while (true) {
            armTimer(idleTimeoutMs)
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              chunks.push(value)
              loaded += value.byteLength
              if (onDownloadProgress) {
                const now = Date.now()
                if (now - lastEmit >= 150 || (total > 0 && loaded >= total)) {
                  lastEmit = now
                  onDownloadProgress(loaded, total)
                }
              }
            }
          }
        } finally {
          reader.releaseLock()
        }
        buf = Buffer.concat(chunks)
      } else {
        buf = Buffer.from(await resp.arrayBuffer())
      }

      if (timer) clearTimeout(timer)
      if (RETRYABLE_HTTP_STATUS.has(resp.status) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt))
        continue
      }
      return { status: resp.status, body: buf }
    } catch (e) {
      if (timer) clearTimeout(timer)
      lastErr = e
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt))
        continue
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'S3 请求失败'))
}

const NOVEL_ROOT_FILES = new Set([
  'novel.json',
  'book.json',
  'rules.md',
  'world.md',
  'outline.md',
  'bible.md',
  'style.md',
])
const NOVEL_SUBDIRS = new Set([
  'chapters',
  'memory',
  'outline',
  'outlines',
  'characters',
  'bible',
  'style',
  'world',
  'settings',
  'notes',
  'drafts',
  'reviews',
])
const NOVEL_TEXT_EXT_RE = /\.(?:md|markdown|json|txt|ya?ml)$/i
const NOVEL_VOLUME_DIR_RE = /^v\d{2,3}$/i

/**
 * 仅收集小说工程规范目录与文本文件（白名单模式）：
 * 即使 novel.json 位于包含数万源码/日志/备份文件的大项目根目录，也不会误扫 web/server/.backup 等无关目录。
 */
async function collectNovelProjectFiles(
  novelDir: string,
): Promise<Record<string, { absPath: string; sha256: string; size: number; mtimeMs: number }>> {
  const out: Record<string, { absPath: string; sha256: string; size: number; mtimeMs: number }> = {}
  const addFile = async (abs: string) => {
    try {
      const st = await stat(abs)
      if (!st.isFile() || st.size > 5 * 1024 * 1024) return
      const buf = await readFile(abs)
      const rel = relative(novelDir, abs).replace(/\\/g, '/')
      out[rel] = {
        absPath: abs,
        sha256: sha256Hex(buf),
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      }
    } catch {
      /* ignore */
    }
  }

  const walkSubdir = async (curDir: string, depth: number) => {
    if (depth > 6) return
    let items
    try {
      items = await readdir(curDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of items) {
      if (ent.name.startsWith('.') || ent.name.includes('.conflict-')) continue
      const abs = join(curDir, ent.name)
      if (ent.isDirectory()) {
        await walkSubdir(abs, depth + 1)
      } else if (ent.isFile() && NOVEL_TEXT_EXT_RE.test(ent.name)) {
        await addFile(abs)
      }
    }
  }

  let topItems
  try {
    topItems = await readdir(novelDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of topItems) {
    const lower = ent.name.toLowerCase()
    if (ent.name.startsWith('.') || ent.name.includes('.conflict-')) continue
    const abs = join(novelDir, ent.name)
    if (ent.isFile()) {
      if (NOVEL_ROOT_FILES.has(lower)) await addFile(abs)
    } else if (ent.isDirectory()) {
      if (NOVEL_SUBDIRS.has(lower) || NOVEL_VOLUME_DIR_RE.test(ent.name)) {
        await walkSubdir(abs, 1)
      }
    }
  }
  return out
}

export class CloudSyncManager {
  readonly dataDir: string
  readonly configFile: string
  private cfg: CloudSyncConfig = {
    enabled: false,
    endpoint: '',
    bucket: '',
    prefix: DEFAULT_SYNC_CONFIG.prefix,
    region: '',
    accessKey: '',
    secretKey: '',
    pathStyle: true,
    autoSync: true,
    defaultNovelRoot: '',
  }
  private lastSyncAt = 0

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir)
    this.configFile = join(this.dataDir, 'cloud-sync.json')
    this.registerSecrets()
  }

  private registerSecrets(): void {
    if (this.cfg.secretKey) registerSecret(this.cfg.secretKey)
    const envSk = readCloudSyncEnv().secretKey
    if (envSk) registerSecret(envSk)
  }

  /** 合并本地持久化配置与 PL_RELEASE_* 环境变量（本地显式值 > 环境变量 > 默认值，且不将环境变量密钥落盘） */
  private effectiveConfig(): { cfg: CloudSyncConfig; fromEnv: NonNullable<CloudSyncConfigView['fromEnv']> } {
    const env = readCloudSyncEnv()
    const epSaved = this.cfg.endpoint.trim().replace(/\/+$/, '')
    const bkSaved = this.cfg.bucket.trim()
    const rgSaved = this.cfg.region.trim()
    const akSaved = this.cfg.accessKey.trim()
    const skSaved = this.cfg.secretKey.trim()

    const useEnvEndpoint = !epSaved && Boolean(env.endpoint)
    const useEnvBucket = !bkSaved && Boolean(env.bucket)
    const useEnvRegion = !rgSaved && Boolean(env.region)
    const useEnvAccessKey = !akSaved && Boolean(env.accessKey)
    const useEnvSecretKey = !skSaved && Boolean(env.secretKey)

    return {
      cfg: {
        ...this.cfg,
        endpoint: epSaved || env.endpoint || DEFAULT_SYNC_CONFIG.endpoint,
        bucket: bkSaved || env.bucket || DEFAULT_SYNC_CONFIG.bucket,
        prefix: cleanPrefix(this.cfg.prefix) || DEFAULT_SYNC_CONFIG.prefix,
        region: rgSaved || env.region || DEFAULT_SYNC_CONFIG.region,
        accessKey: akSaved || env.accessKey || '',
        secretKey: skSaved || env.secretKey || '',
      },
      fromEnv: {
        ...(useEnvEndpoint ? { endpoint: true } : {}),
        ...(useEnvBucket ? { bucket: true } : {}),
        ...(useEnvRegion ? { region: true } : {}),
        ...(useEnvAccessKey ? { accessKey: true } : {}),
        ...(useEnvSecretKey ? { secretKey: true } : {}),
      },
    }
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.configFile, 'utf8')) as Partial<CloudSyncConfig> & { lastSyncAt?: number }
      this.cfg = {
        enabled: raw.enabled === true,
        endpoint: typeof raw.endpoint === 'string' ? raw.endpoint.trim().replace(/\/+$/, '') : '',
        bucket: typeof raw.bucket === 'string' ? raw.bucket.trim() : '',
        prefix: typeof raw.prefix === 'string' ? cleanPrefix(raw.prefix) || DEFAULT_SYNC_CONFIG.prefix : DEFAULT_SYNC_CONFIG.prefix,
        region: typeof raw.region === 'string' ? raw.region.trim() : '',
        accessKey: typeof raw.accessKey === 'string' ? raw.accessKey.trim() : '',
        secretKey: typeof raw.secretKey === 'string' ? raw.secretKey.trim() : '',
        pathStyle: raw.pathStyle !== false,
        autoSync: raw.autoSync !== false,
        defaultNovelRoot: typeof raw.defaultNovelRoot === 'string' ? raw.defaultNovelRoot.trim() : '',
      }
      if (typeof raw.lastSyncAt === 'number' && raw.lastSyncAt > 0) this.lastSyncAt = raw.lastSyncAt
      this.registerSecrets()
    } catch {
      this.cfg = {
        enabled: false,
        endpoint: '',
        bucket: '',
        prefix: DEFAULT_SYNC_CONFIG.prefix,
        region: '',
        accessKey: '',
        secretKey: '',
        pathStyle: true,
        autoSync: true,
        defaultNovelRoot: '',
      }
      this.registerSecrets()
    }
  }

  private async save(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true })
    await writeFile(
      this.configFile,
      `${JSON.stringify({ ...this.cfg, lastSyncAt: this.lastSyncAt || undefined }, null, 2)}\n`,
      'utf8',
    )
    this.registerSecrets()
  }

  isConfigured(): boolean {
    const { cfg } = this.effectiveConfig()
    return Boolean(cfg.endpoint.trim() && cfg.bucket.trim() && cfg.accessKey.trim() && cfg.secretKey.trim())
  }

  isAutoSyncActive(): boolean {
    return this.cfg.enabled && this.cfg.autoSync && this.isConfigured()
  }

  getDefaultNovelRoot(): string {
    return this.cfg.defaultNovelRoot.trim()
  }

  getConfigView(): CloudSyncConfigView {
    const { cfg, fromEnv } = this.effectiveConfig()
    const hasFromEnv = Object.keys(fromEnv).length > 0
    return {
      enabled: cfg.enabled,
      configured: this.isConfigured(),
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      prefix: cfg.prefix,
      region: cfg.region,
      accessKey: cfg.accessKey,
      secretKeyMasked: maskSecret(cfg.secretKey),
      hasSecretKey: Boolean(cfg.secretKey),
      pathStyle: cfg.pathStyle,
      autoSync: cfg.autoSync,
      defaultNovelRoot: cfg.defaultNovelRoot,
      ...(this.lastSyncAt ? { lastSyncAt: this.lastSyncAt } : {}),
      ...(hasFromEnv ? { fromEnv } : {}),
    }
  }

  async updateConfig(patch: Partial<CloudSyncConfig> & { clearSecretKey?: boolean }): Promise<CloudSyncConfigView> {
    const env = readCloudSyncEnv()
    if (typeof patch.enabled === 'boolean') this.cfg.enabled = patch.enabled
    if (typeof patch.endpoint === 'string') {
      const next = patch.endpoint.trim().replace(/\/+$/, '')
      this.cfg.endpoint = !this.cfg.endpoint && env.endpoint && next === env.endpoint ? '' : next
    }
    if (typeof patch.bucket === 'string') {
      const next = patch.bucket.trim()
      this.cfg.bucket = !this.cfg.bucket && env.bucket && next === env.bucket ? '' : next
    }
    if (typeof patch.prefix === 'string') this.cfg.prefix = cleanPrefix(patch.prefix) || 'sync/default'
    if (typeof patch.region === 'string') {
      const next = patch.region.trim()
      this.cfg.region = !this.cfg.region && env.region && next === env.region ? '' : next
    }
    if (typeof patch.accessKey === 'string') {
      const next = patch.accessKey.trim()
      this.cfg.accessKey = !this.cfg.accessKey && env.accessKey && next === env.accessKey ? '' : next
    }
    if (patch.clearSecretKey) {
      this.cfg.secretKey = ''
    } else if (typeof patch.secretKey === 'string' && patch.secretKey.trim()) {
      const next = patch.secretKey.trim()
      if (this.cfg.secretKey || !env.secretKey || next !== env.secretKey) {
        this.cfg.secretKey = next
      }
    }
    if (typeof patch.pathStyle === 'boolean') this.cfg.pathStyle = patch.pathStyle
    if (typeof patch.autoSync === 'boolean') this.cfg.autoSync = patch.autoSync
    if (typeof patch.defaultNovelRoot === 'string') this.cfg.defaultNovelRoot = patch.defaultNovelRoot.trim()
    await this.save()
    return this.getConfigView()
  }

  private key(sub: string): string {
    const p = cleanPrefix(this.cfg.prefix)
    const s = sub.replace(/^\/+/, '')
    return p ? `${p}/${s}` : s
  }

  private async getJson<T>(subKey: string): Promise<T | null> {
    const r = await s3Fetch(this.effectiveConfig().cfg, 'GET', this.key(subKey))
    if (r.status === 404) return null
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`云端读取失败（HTTP ${r.status}）：${r.body.toString('utf8').slice(0, 160)}`)
    }
    return JSON.parse(r.body.toString('utf8')) as T
  }

  private async putJson(subKey: string, data: unknown): Promise<void> {
    const buf = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
    const r = await s3Fetch(this.effectiveConfig().cfg, 'PUT', this.key(subKey), buf, 'application/json; charset=utf-8')
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`云端写入失败（HTTP ${r.status}）：${r.body.toString('utf8').slice(0, 160)}`)
    }
  }

  private async headExists(subKey: string): Promise<boolean> {
    const r = await s3Fetch(this.effectiveConfig().cfg, 'HEAD', this.key(subKey))
    return r.status >= 200 && r.status < 300
  }

  /** 连通性测试：读写一个轻量探测对象 */
  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      const { cfg } = this.effectiveConfig()
      const probeKey = '.packleader-sync-probe.json'
      await this.putJson(probeKey, { ok: true, at: Date.now() })
      const got = await this.getJson<{ ok?: boolean }>(probeKey)
      if (!got?.ok) return { ok: false, message: '写入成功但读取校验失败' }
      return { ok: true, message: `连接成功（${cfg.endpoint}/${cfg.bucket}）` }
    } catch (e) {
      return { ok: false, message: (e as Error).message || '连接失败' }
    }
  }

  /** 拉取云端书架与创作工程目录索引 */
  async listCloudCatalog(): Promise<{
    books: CloudBookIndexItem[]
    novels: CloudNovelIndexItem[]
    config: CloudSyncConfigView
  }> {
    if (!this.isConfigured()) {
      return { books: [], novels: [], config: this.getConfigView() }
    }
    const [booksIdx, novelsIdx] = await Promise.all([
      this.getJson<{ items?: CloudBookIndexItem[] }>('books/index.json').catch(() => null),
      this.getJson<{ items?: CloudNovelIndexItem[] }>('novels/index.json').catch(() => null),
    ])
    const books = Array.isArray(booksIdx?.items) ? booksIdx!.items! : []
    const novels = Array.isArray(novelsIdx?.items) ? novelsIdx!.items! : []
    books.sort((a, b) => Math.max(b.lastReadAt || 0, b.updatedAt || 0) - Math.max(a.lastReadAt || 0, a.updatedAt || 0))
    novels.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return { books, novels, config: this.getConfigView() }
  }

  /** 上传一本本地导入的 TXT 书籍或独立文章到云端（正文按 contentHash 去重只传一次） */
  async uploadBook(
    bookId: string,
    onProgress?: SyncProgressCb,
  ): Promise<{ book: ImportedBookMeta; uploadedBundle: boolean }> {
    onProgress?.({ phase: 'book', current: 0, total: 3, percent: 10, label: '正在打包书籍元信息…' })
    const bundle = await exportBookBundle(this.dataDir, bookId)
    const hash = bundle.contentHash
    const bundleKey = `books/${hash}/bundle.json.gz`
    const progressKey = `books/${hash}/progress.json`

    let uploadedBundle = false
    if (!(await this.headExists(bundleKey))) {
      onProgress?.({ phase: 'book', current: 1, total: 3, percent: 35, label: `正在压缩并上传《${bundle.meta.title}》正文…` })
      const gz = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 6 })
      const putRes = await s3Fetch(this.effectiveConfig().cfg, 'PUT', this.key(bundleKey), gz, 'application/gzip', 120_000)
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(`上传书籍正文失败（HTTP ${putRes.status}）`)
      }
      uploadedBundle = true
    } else {
      onProgress?.({ phase: 'book', current: 1, total: 3, percent: 55, label: `《${bundle.meta.title}》正文已存在云端，跳过重传` })
    }

    onProgress?.({ phase: 'book', current: 2, total: 3, percent: 80, label: `正在同步《${bundle.meta.title}》阅读进度与书签…` })
    const now = Date.now()
    const progress: CloudBookProgress = {
      title: bundle.meta.title,
      lastChapter: bundle.meta.lastChapter,
      lastPara: bundle.meta.lastPara,
      lastReadAt: bundle.meta.lastReadAt,
      bookmarks: bundle.meta.bookmarks ?? [],
      updatedAt: now,
    }
    await this.putJson(progressKey, progress)

    // 更新云端书架总索引
    const existingIdx = (await this.getJson<{ items?: CloudBookIndexItem[] }>('books/index.json').catch(() => null))?.items ?? []
    const item: CloudBookIndexItem = {
      contentHash: hash,
      bookId: bundle.meta.id,
      title: bundle.meta.title,
      kind: bundle.meta.kind === 'article' ? 'article' : 'txt',
      chapterCount: bundle.meta.chapterCount,
      totalChars: bundle.meta.totalChars,
      lastChapter: bundle.meta.lastChapter,
      lastPara: bundle.meta.lastPara,
      lastReadAt: bundle.meta.lastReadAt,
      bookmarkCount: bundle.meta.bookmarks?.length ?? 0,
      updatedAt: now,
    }
    const nextIdx = [item, ...existingIdx.filter((x) => x.contentHash !== hash)]
    await this.putJson('books/index.json', { updatedAt: now, items: nextIdx })

    const updated = await updateBookMeta(this.dataDir, bookId, { contentHash: hash, cloudSyncedAt: now })
    this.lastSyncAt = now
    await this.save()
    return { book: updated, uploadedBundle }
  }

  /** 仅同步一本书的阅读进度与书签（~1KB 轻量请求，支持双向比较时间戳） */
  async syncBookProgress(bookId: string): Promise<{ book: ImportedBookMeta; direction: 'pushed' | 'pulled' | 'noop' }> {
    const books = await listImportedBooks(this.dataDir)
    const local = books.find((b) => b.id === bookId)
    if (!local) throw new Error('未找到本地书籍')

    // 若该书从未上传过正文，自动升级为完整 uploadBook
    if (!local.contentHash) {
      const r = await this.uploadBook(bookId)
      return { book: r.book, direction: 'pushed' }
    }
    const hash = local.contentHash
    const progressKey = `books/${hash}/progress.json`
    const remote = await this.getJson<CloudBookProgress>(progressKey).catch(() => null)
    const localAt = local.lastReadAt || local.importedAt || 0
    const remoteAt = remote?.lastReadAt || remote?.updatedAt || 0

    if (remote && remoteAt > localAt + 1000) {
      // 云端进度更新：拉取覆盖本地进度与书签
      const merged = await updateBookMeta(this.dataDir, bookId, {
        title: remote.title || local.title,
        lastChapter: remote.lastChapter,
        lastPara: remote.lastPara,
        lastReadAt: remote.lastReadAt,
        bookmarks: remote.bookmarks,
        cloudSyncedAt: Date.now(),
      })
      this.lastSyncAt = Date.now()
      await this.save()
      return { book: merged, direction: 'pulled' }
    }

    // 已经完全一致则直接跳过，不再重复写入 S3
    const sameProgress =
      remote &&
      (remote.title || local.title) === local.title &&
      (remote.lastChapter ?? 0) === (local.lastChapter ?? 0) &&
      (remote.lastPara ?? 0) === (local.lastPara ?? 0) &&
      (remote.bookmarks?.length ?? 0) === (local.bookmarks?.length ?? 0) &&
      local.cloudSyncedAt &&
      local.cloudSyncedAt >= localAt
    if (sameProgress) {
      return { book: local, direction: 'noop' }
    }

    // 本地进度更新或首次推送：写回云端 progress.json 与 books/index.json
    const now = Date.now()
    const payload: CloudBookProgress = {
      title: local.title,
      lastChapter: local.lastChapter,
      lastPara: local.lastPara,
      lastReadAt: local.lastReadAt || now,
      bookmarks: local.bookmarks ?? [],
      updatedAt: now,
    }
    await this.putJson(progressKey, payload)
    const existingIdx = (await this.getJson<{ items?: CloudBookIndexItem[] }>('books/index.json').catch(() => null))?.items ?? []
    const idxHit = existingIdx.find((x) => x.contentHash === hash)
    if (idxHit) {
      const nextItem: CloudBookIndexItem = {
        ...idxHit,
        title: local.title,
        lastChapter: payload.lastChapter,
        lastPara: payload.lastPara,
        lastReadAt: payload.lastReadAt,
        bookmarkCount: payload.bookmarks?.length ?? 0,
        updatedAt: now,
      }
      await this.putJson('books/index.json', {
        updatedAt: now,
        items: [nextItem, ...existingIdx.filter((x) => x.contentHash !== hash)],
      })
    }
    const merged = await updateBookMeta(this.dataDir, bookId, { cloudSyncedAt: now })
    this.lastSyncAt = now
    await this.save()
    return { book: merged, direction: 'pushed' }
  }

  /** 从云端下载指定书籍/文章到本地书架（含最新进度与书签，支持流式进度回报） */
  async downloadCloudBook(contentHash: string, onProgress?: SyncProgressCb): Promise<ImportedBookMeta> {
    onProgress?.({ phase: 'book', current: 0, total: 100, percent: 5, label: '正在连接云端下载书籍正文…' })
    const bundleRes = await s3Fetch(
      this.effectiveConfig().cfg,
      'GET',
      this.key(`books/${contentHash}/bundle.json.gz`),
      Buffer.alloc(0),
      undefined,
      60_000,
      (loaded, total) => {
        const ratio = total > 0 ? Math.min(1, loaded / total) : 0
        const percent = total > 0 ? Math.min(78, 10 + Math.round(ratio * 68)) : Math.min(75, 15 + Math.round(loaded / (512 * 1024)))
        const sizeText = total > 0 ? `${formatBytes(loaded)} / ${formatBytes(total)}` : formatBytes(loaded)
        onProgress?.({
          phase: 'book',
          current: loaded,
          total: total || loaded,
          percent,
          label: `正在下载云端书籍正文… (${sizeText})`,
        })
      },
    )
    if (bundleRes.status < 200 || bundleRes.status >= 300) {
      throw new Error(`下载云端书籍失败（HTTP ${bundleRes.status}）`)
    }
    onProgress?.({ phase: 'book', current: 82, total: 100, percent: 82, label: '正在解压并解析书籍章节…' })
    const jsonText = gunzipSync(bundleRes.body).toString('utf8')
    const bundle = JSON.parse(jsonText) as BookSyncBundle
    onProgress?.({ phase: 'book', current: 90, total: 100, percent: 90, label: `正在同步《${bundle.meta.title}》阅读进度…` })
    const progress = await this.getJson<CloudBookProgress>(`books/${contentHash}/progress.json`).catch(() => null)
    onProgress?.({ phase: 'book', current: 95, total: 100, percent: 95, label: `正在写入本地书架…` })
    const meta = await restoreBookFromBundle(this.dataDir, bundle, progress ?? undefined)
    this.lastSyncAt = Date.now()
    await this.save()
    onProgress?.({ phase: 'book', current: 100, total: 100, percent: 100, label: `已下载《${meta.title}》` })
    return meta
  }

  /** 删除云端书架中的指定书籍/文章 */
  async deleteCloudBook(contentHash: string): Promise<void> {
    const existingIdx = (await this.getJson<{ items?: CloudBookIndexItem[] }>('books/index.json').catch(() => null))?.items ?? []
    const nextIdx = existingIdx.filter((x) => x.contentHash !== contentHash)
    await this.putJson('books/index.json', { updatedAt: Date.now(), items: nextIdx })
    const eff = this.effectiveConfig().cfg
    await s3Fetch(eff, 'DELETE', this.key(`books/${contentHash}/bundle.json.gz`)).catch(() => {})
    await s3Fetch(eff, 'DELETE', this.key(`books/${contentHash}/progress.json`)).catch(() => {})
  }

  /** 增量上传本地创作小说工程（<rootDir>/<subDir>/）到云端 */
  async uploadNovelProject(
    rootDir: string,
    subDir = 'novel',
    onProgress?: SyncProgressCb,
  ): Promise<{ slug: string; title: string; uploaded: number; skipped: number; totalFiles: number }> {
    const novelDir = resolve(rootDir, subDir || 'novel')
    const metaPath = join(novelDir, 'novel.json')
    if (!existsSync(metaPath)) {
      throw new Error(`当前目录未找到创作工程（${metaPath}）`)
    }
    const novelMeta = JSON.parse(await readFile(metaPath, 'utf8')) as {
      title?: string
      currentVolume?: string
      currentChapter?: number
    }
    const title = (novelMeta.title || '未命名工程').trim()
    const slug = slugifyNovelTitle(title)
    onProgress?.({ phase: 'novel', current: 0, total: 1, percent: 5, label: `正在扫描《${title}》本地小说文件…` })
    const localFiles = await collectNovelProjectFiles(novelDir)
    const fileCount = Object.keys(localFiles).length
    onProgress?.({ phase: 'novel', current: 0, total: Math.max(1, fileCount), percent: 15, label: `正在比对《${title}》云端清单（${fileCount} 个文件）…` })
    const remoteManifest = await this.getJson<CloudNovelManifest>(`novels/${slug}/manifest.json`).catch(() => null)

    let uploaded = 0
    let skipped = 0
    let chapterCount = 0
    let totalWords = 0
    const nextFiles: CloudNovelManifest['files'] = {}
    const entries = Object.entries(localFiles)
    const totalCount = Math.max(1, entries.length)
    const toUpload: Array<[string, { absPath: string; sha256: string; size: number; mtimeMs: number }]> = []

    for (const [rel, info] of entries) {
      nextFiles[rel] = { sha256: info.sha256, size: info.size, mtimeMs: info.mtimeMs }
      if (/^chapters\/.+\.md$/i.test(rel)) {
        chapterCount++
        try {
          const txt = await readFile(info.absPath, 'utf8')
          totalWords += txt.replace(/^---[\s\S]*?---\s*/, '').replace(/\s+/g, '').length
        } catch {
          /* ignore */
        }
      }
      if (remoteManifest?.files?.[rel]?.sha256 === info.sha256) {
        skipped++
      } else {
        toUpload.push([rel, info])
      }
    }

    let doneCount = skipped
    await runWithConcurrency(toUpload, 4, async ([rel, info]) => {
      const buf = await readFile(info.absPath)
      const ct = rel.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8'
      const putRes = await s3Fetch(this.effectiveConfig().cfg, 'PUT', this.key(`novels/${slug}/files/${rel}`), buf, ct)
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new Error(`上传 ${rel} 失败（HTTP ${putRes.status}）`)
      }
      uploaded++
      doneCount++
      onProgress?.({
        phase: 'novel',
        current: doneCount,
        total: totalCount,
        percent: Math.min(95, Math.round((doneCount / totalCount) * 90) + 5),
        label: `上传《${title}》 (${doneCount}/${totalCount}): ${rel}`,
      })
    })

    // 全部文件 sha256 一致且文件数未变，直接跳过重写云端清单
    const remoteFileCount = remoteManifest ? Object.keys(remoteManifest.files ?? {}).length : -1
    if (uploaded === 0 && remoteManifest && remoteFileCount === entries.length && remoteManifest.title === title) {
      onProgress?.({ phase: 'novel', current: totalCount, total: totalCount, percent: 100, label: `《${title}》无改动，已跳过` })
      return { slug, title, uploaded: 0, skipped, totalFiles: entries.length }
    }

    const now = Date.now()
    const manifest: CloudNovelManifest = {
      version: 1,
      slug,
      title,
      chapterCount,
      totalWords,
      currentVolume: novelMeta.currentVolume,
      currentChapter: novelMeta.currentChapter,
      updatedAt: now,
      files: nextFiles,
    }
    await this.putJson(`novels/${slug}/manifest.json`, manifest)

    const existingIdx = (await this.getJson<{ items?: CloudNovelIndexItem[] }>('novels/index.json').catch(() => null))?.items ?? []
    const item: CloudNovelIndexItem = {
      slug,
      title,
      chapterCount,
      totalWords,
      currentVolume: novelMeta.currentVolume,
      currentChapter: novelMeta.currentChapter,
      updatedAt: now,
    }
    await this.putJson('novels/index.json', {
      updatedAt: now,
      items: [item, ...existingIdx.filter((x) => x.slug !== slug)],
    })

    this.lastSyncAt = now
    await this.save()
    return { slug, title, uploaded, skipped, totalFiles: Object.keys(localFiles).length }
  }

  /**
   * 从云端拉取创作小说工程到本地：
   *   1. 若本地（当前工作目录 / 默认写作工程目录 / 已知历史工程目录）已有同名工程，直接增量更新到原目录；
   *   2. 否则若配置了「默认写作工程目录 (defaultNovelRoot)」，拉取到 `<defaultNovelRoot>/<书名>/`，避免污染代码工程目录；
   *   3. 否则退回到 `<rootDir>/<subDir>`（已被其他书占用则放 `<rootDir>/<subDir>/<书名>/`）。
   */
  async pullNovelProject(
    slug: string,
    rootDir: string,
    subDir = 'novel',
    onProgress?: SyncProgressCb,
    knownLocalDirs?: string[],
  ): Promise<{ slug: string; title: string; novelDir: string; downloaded: number; skipped: number; conflicts: string[] }> {
    onProgress?.({ phase: 'novel', current: 0, total: 1, percent: 5, label: '正在获取云端工程清单…' })
    const manifest = await this.getJson<CloudNovelManifest>(`novels/${slug}/manifest.json`)
    if (!manifest || !manifest.files) {
      throw new Error(`云端未找到创作工程清单：${slug}`)
    }
    const title = (manifest.title || slug).trim()
    const titleLower = title.toLowerCase()
    const defaultRoot = this.cfg.defaultNovelRoot.trim()
    const baseDir = resolve(rootDir, subDir || 'novel')

    // 1) 在当前工作目录、默认写作工程目录、已知本地工程目录中查找同名工程，找到则原地增量更新
    const candidates: Array<{ novelDir: string; title: string }> = [
      ...listNovelDirsSync(rootDir, subDir || 'novel'),
      ...(defaultRoot ? listNovelDirsSync(defaultRoot, '.') : []),
    ]
    for (const d of knownLocalDirs ?? []) {
      const abs = resolve(d)
      if (!existsSync(join(abs, 'novel.json'))) continue
      try {
        const raw = JSON.parse(await readFile(join(abs, 'novel.json'), 'utf8')) as { title?: string }
        if (raw.title) candidates.push({ novelDir: abs, title: raw.title })
      } catch {
        /* ignore */
      }
    }
    const sameTitleHit = candidates.find((p) => p.title.trim().toLowerCase() === titleLower)

    let novelDir: string
    if (sameTitleHit) {
      novelDir = sameTitleHit.novelDir
    } else if (defaultRoot) {
      // 2) 配置了默认写作工程目录：统一放入 <defaultNovelRoot>/<书名>/，绝不污染代码工程目录
      novelDir = join(resolve(defaultRoot), sanitizeBookSubDir(title))
    } else if (existsSync(join(baseDir, 'novel.json'))) {
      // 3) 未配置默认目录且当前 novel/ 已被另一部书占用：放入独立子目录 novel/<书名>/
      novelDir = join(baseDir, sanitizeBookSubDir(title))
    } else {
      novelDir = baseDir
    }
    await mkdir(novelDir, { recursive: true })
    const validEntries: Array<[string, { sha256: string; size: number; mtimeMs: number }, string]> = []
    for (const [rel, remoteInfo] of Object.entries(manifest.files)) {
      if (rel.includes('..') || rel.startsWith('/')) continue
      const target = resolve(novelDir, rel)
      if (!target.startsWith(novelDir)) continue
      validEntries.push([rel, remoteInfo, target])
    }

    const totalCount = Math.max(1, validEntries.length)
    let downloaded = 0
    let skipped = 0
    const conflicts: string[] = []
    const toDownload: Array<[string, string]> = []

    onProgress?.({ phase: 'novel', current: 0, total: totalCount, percent: 10, label: `正在比对《${title}》本地文件 (${validEntries.length} 个)…` })

    for (const [rel, remoteInfo, target] of validEntries) {
      if (existsSync(target)) {
        const localBuf = await readFile(target)
        const localHash = sha256Hex(localBuf)
        if (localHash === remoteInfo.sha256) {
          skipped++
          continue
        }
        // 本地文件与云端不同：若为章节或设定 Markdown，保留冲突备份防止丢稿
        if (rel.endsWith('.md')) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
          const backupPath = target.replace(/\.md$/i, `.conflict-${stamp}.md`)
          await writeFile(backupPath, localBuf)
          conflicts.push(rel)
        }
      }
      toDownload.push([rel, target])
    }

    let doneCount = skipped
    if (toDownload.length > 0) {
      onProgress?.({
        phase: 'novel',
        current: doneCount,
        total: totalCount,
        percent: Math.min(95, Math.round((doneCount / totalCount) * 85) + 10),
        label: `正在下载《${title}》 (${toDownload.length} 个文件)…`,
      })
    }

    await runWithConcurrency(toDownload, 4, async ([rel, target]) => {
      const res = await s3Fetch(this.effectiveConfig().cfg, 'GET', this.key(`novels/${slug}/files/${rel}`))
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`拉取 ${rel} 失败（HTTP ${res.status}）`)
      }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, res.body)
      downloaded++
      doneCount++
      onProgress?.({
        phase: 'novel',
        current: doneCount,
        total: totalCount,
        percent: Math.min(96, Math.round((doneCount / totalCount) * 85) + 10),
        label: `下载《${title}》 (${doneCount}/${totalCount}): ${rel}`,
      })
    })

    this.lastSyncAt = Date.now()
    await this.save()
    onProgress?.({ phase: 'novel', current: totalCount, total: totalCount, percent: 100, label: `《${title}》拉取完成` })
    return { slug, title: manifest.title, novelDir, downloaded, skipped, conflicts }
  }

  /** 一键全量同步：增量同步全部本地创作工程 + 本地书籍（已同步且无改动直接跳过）+ 刷新云端目录 */
  async syncAll(
    rootDir: string,
    subDir = 'novel',
    onProgress?: SyncProgressCb,
    extraNovelDirs?: string[],
  ): Promise<{
    novel?: { title: string; uploaded: number; skipped: number }
    novelsSynced: number
    booksUploaded: number
    progressSynced: number
    booksSkipped: number
    cloudBooks: CloudBookIndexItem[]
    cloudNovels: CloudNovelIndexItem[]
    localBooks: ImportedBookMeta[]
  }> {
    const localBooks = await listImportedBooks(this.dataDir)
    const seenDirs = new Set<string>()
    const novelDirs: string[] = []
    const pushNovelDir = (d: string) => {
      const abs = resolve(d)
      const k = abs.toLowerCase()
      if (seenDirs.has(k) || !existsSync(join(abs, 'novel.json'))) return
      seenDirs.add(k)
      novelDirs.push(abs)
    }
    for (const p of listNovelDirsSync(rootDir, subDir || 'novel')) pushNovelDir(p.novelDir)
    const defaultRoot = this.cfg.defaultNovelRoot.trim()
    if (defaultRoot) {
      for (const p of listNovelDirsSync(defaultRoot, '.')) pushNovelDir(p.novelDir)
    }
    pushNovelDir(resolve(rootDir, subDir || 'novel'))
    for (const d of extraNovelDirs ?? []) pushNovelDir(d)

    const totalSteps = novelDirs.length + localBooks.length + 1
    let step = 0

    let novelRes: { title: string; uploaded: number; skipped: number } | undefined
    let totalNovelUploaded = 0
    let totalNovelSkipped = 0
    for (const nDir of novelDirs) {
      onProgress?.({
        phase: 'novel',
        current: step,
        total: totalSteps,
        percent: Math.round((step / totalSteps) * 100),
        label: '正在检查本地创作工程差异…',
      })
      const r = await this.uploadNovelProject(nDir, '.', (p) => {
        const subPct = Math.round(((step + p.percent / 100) / totalSteps) * 100)
        onProgress?.({ phase: 'novel', current: step, total: totalSteps, percent: Math.min(98, subPct), label: p.label })
      })
      totalNovelUploaded += r.uploaded
      totalNovelSkipped += r.skipped
      novelRes = { title: r.title, uploaded: totalNovelUploaded, skipped: totalNovelSkipped }
      step++
    }

    let booksUploaded = 0
    let progressSynced = 0
    let booksSkipped = 0
    for (const b of localBooks) {
      const basePct = Math.round((step / totalSteps) * 100)
      if (!b.cloudSyncedAt) {
        onProgress?.({
          phase: 'book',
          current: step,
          total: totalSteps,
          percent: basePct,
          label: `正在上传《${b.title}》…`,
        })
        await this.uploadBook(b.id)
        booksUploaded++
      } else {
        onProgress?.({
          phase: 'book',
          current: step,
          total: totalSteps,
          percent: basePct,
          label: `检查《${b.title}》同步状态…`,
        })
        const pr = await this.syncBookProgress(b.id)
        if (pr.direction === 'noop') booksSkipped++
        else progressSynced++
      }
      step++
    }

    onProgress?.({
      phase: 'catalog',
      current: step,
      total: totalSteps,
      percent: 95,
      label: '正在刷新云端书架目录…',
    })
    const catalog = await this.listCloudCatalog()
    const refreshedLocal = await listImportedBooks(this.dataDir)
    onProgress?.({
      phase: 'catalog',
      current: totalSteps,
      total: totalSteps,
      percent: 100,
      label: '同步完成',
    })
    return {
      novel: novelRes,
      novelsSynced: novelDirs.length,
      booksUploaded,
      progressSynced,
      booksSkipped,
      cloudBooks: catalog.books,
      cloudNovels: catalog.novels,
      localBooks: refreshedLocal,
    }
  }

  /** 查询云端加密模型供应商备份元数据（不解密） */
  async getProvidersBackupMeta(): Promise<ProvidersBackupMeta> {
    const env = await this.getJson<EncryptedProvidersEnvelope>('config/providers.enc.json')
    if (!env || env.v !== 1 || !env.data) {
      return { exists: false, count: 0, updatedAt: 0, customPass: false }
    }
    return {
      exists: true,
      count: Number(env.count) || 0,
      updatedAt: Number(env.updatedAt) || 0,
      customPass: Boolean(env.customPass),
    }
  }

  /** 将模型供应商列表（含 API Key）经 AES-256-GCM 加密后上传到服务器（复用软件更新 PL_RELEASE_*） */
  async uploadProviders(
    providers: Provider[],
    activeProvider: string,
    passphrase?: string,
  ): Promise<{ count: number; updatedAt: number; customPass: boolean }> {
    const { cfg } = this.effectiveConfig()
    const updatedAt = Date.now()
    const envelope = encryptProvidersPayload(
      { providers, activeProvider, updatedAt },
      cfg.secretKey,
      cfg.bucket,
      passphrase,
    )
    await this.putJson('config/providers.enc.json', envelope)
    return { count: providers.length, updatedAt, customPass: envelope.customPass }
  }

  /** 从服务器下载并解密模型供应商列表 */
  async pullProviders(
    passphrase?: string,
  ): Promise<{ providers: Provider[]; activeProvider: string; updatedAt: number; count: number; customPass: boolean }> {
    const { cfg } = this.effectiveConfig()
    const envelope = await this.getJson<EncryptedProvidersEnvelope>('config/providers.enc.json')
    if (!envelope || envelope.v !== 1 || !envelope.data) {
      throw new Error('云端尚无加密的模型供应商备份，请先在已配置的电脑上点击「上传到云端」')
    }
    const decoded = decryptProvidersEnvelope(envelope, cfg.secretKey, cfg.bucket, passphrase)
    return {
      ...decoded,
      count: decoded.providers.length,
      customPass: Boolean(envelope.customPass),
    }
  }
}
