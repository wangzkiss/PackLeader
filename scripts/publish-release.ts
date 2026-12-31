#!/usr/bin/env node
/**
 * PackLeader 发版上传脚本（零依赖，原生 Node.js AWS SigV4 上传到 MinIO / S3）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/publish-release.ts [选项]
 *
 * 选项：
 *   --dist <dir>        产物目录，默认 dist
 *   --endpoint <url>    MinIO S3 API 地址（默认读取 PL_RELEASE_ENDPOINT / .publish.local.json / http://47.119.57.113:9000）
 *   --bucket <name>     存储桶名（默认 packleader）
 *   --notes <text>      更新说明（也可通过 PL_RELEASE_NOTES 传入）
 *   --dry-run           仅计算清单与校验和，不实际上传
 *
 * 凭据读取优先级：环境变量 (PL_RELEASE_ACCESS_KEY / PL_RELEASE_SECRET_KEY) > .publish.local.json（已加入 .gitignore）。
 */

import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

interface PublishConfig {
  endpoint: string
  bucket: string
  accessKey: string
  secretKey: string
  region: string
  publicBaseUrl?: string
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1)
    } else if (a === '--dry-run') {
      out['dry-run'] = true
    } else {
      out[a.slice(2)] = argv[++i] ?? ''
    }
  }
  return out
}

function loadConfig(flags: Record<string, string | boolean>): PublishConfig {
  let fileCfg: Partial<PublishConfig> = {}
  const localPath = join(ROOT, '.publish.local.json')
  if (existsSync(localPath)) {
    try {
      fileCfg = JSON.parse(readFileSync(localPath, 'utf8')) as Partial<PublishConfig>
    } catch (e) {
      throw new Error(`解析 .publish.local.json 失败：${(e as Error).message}`)
    }
  }
  const endpoint = String(
    flags.endpoint || process.env.PL_RELEASE_ENDPOINT || fileCfg.endpoint || 'http://47.119.57.113:9000',
  ).replace(/\/+$/, '')
  const bucket = String(flags.bucket || process.env.PL_RELEASE_BUCKET || fileCfg.bucket || 'packleader').trim()
  const accessKey = String(process.env.PL_RELEASE_ACCESS_KEY || fileCfg.accessKey || '').trim()
  const secretKey = String(process.env.PL_RELEASE_SECRET_KEY || fileCfg.secretKey || '').trim()
  const region = String(process.env.PL_RELEASE_REGION || fileCfg.region || 'us-east-1').trim()
  const publicBaseUrl = String(process.env.PL_RELEASE_PUBLIC_URL || fileCfg.publicBaseUrl || endpoint).replace(/\/+$/, '')
  return { endpoint, bucket, accessKey, secretKey, region, publicBaseUrl }
}

const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504])

function sendRawHttp(
  url: URL,
  method: 'GET' | 'HEAD' | 'PUT',
  headers: Record<string, string>,
  body: Buffer,
  onProgress?: (sent: number, total: number) => void,
): Promise<{ status: number; text: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const isHttps = url.protocol === 'https:'
    const reqFn = isHttps ? httpsRequest : httpRequest
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const finalHeaders: Record<string, string> = {
      ...headers,
      connection: 'close',
      ...(hasBody ? { 'content-length': String(body.length) } : {}),
    }

    const req = reqFn(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: finalHeaders,
        timeout: 120_000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', rejectReq)
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error(`连接或传输超时（${url.host}${url.pathname}）`))
    })
    req.on('error', rejectReq)

    if (!hasBody || body.length === 0) {
      req.end()
      return
    }

    // 64KB 分块写入，避免单次大 Buffer 阻塞写缓冲导致公网连接被对端重置，并实时回报进度
    const CHUNK_SIZE = 64 * 1024
    let offset = 0
    const pump = () => {
      while (offset < body.length) {
        const end = Math.min(body.length, offset + CHUNK_SIZE)
        const slice = body.subarray(offset, end)
        offset = end
        const ok = req.write(slice)
        onProgress?.(offset, body.length)
        if (!ok) {
          req.once('drain', pump)
          return
        }
      }
      req.end()
    }
    pump()
  })
}

async function s3Request(
  cfg: PublishConfig,
  method: 'GET' | 'HEAD' | 'PUT',
  objectPath: string,
  body: Buffer = Buffer.alloc(0),
  extraHeaders: Record<string, string> = {},
  onProgress?: (sent: number, total: number) => void,
): Promise<{ status: number; text: string }> {
  const url = new URL(objectPath.startsWith('/') ? objectPath : `/${objectPath}`, cfg.endpoint)
  const payloadHash = sha256Hex(body)
  const qs = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')

  const maxAttempts = 6
  let lastErr: unknown = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders,
    }
    const lowerMap = new Map<string, string>()
    for (const [k, v] of Object.entries(headers)) lowerMap.set(k.toLowerCase(), v.trim())
    const signedKeys = [...lowerMap.keys()].sort()
    const canonicalHeaders = signedKeys.map((k) => `${k}:${lowerMap.get(k)}\n`).join('')
    const signedHeaders = signedKeys.join(';')
    const canonicalReq = [method, url.pathname, qs, canonicalHeaders, signedHeaders, payloadHash].join('\n')
    const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
    const kDate = hmac(`AWS4${cfg.secretKey}`, dateStamp)
    const kRegion = hmac(kDate, cfg.region)
    const kService = hmac(kRegion, 's3')
    const kSigning = hmac(kService, 'aws4_request')
    const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
    const auth = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

    try {
      const res = await sendRawHttp(url, method, { ...headers, Authorization: auth }, body, onProgress)
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < maxAttempts) {
        console.warn(`  [重试 ${attempt}/${maxAttempts - 1}] ${method} ${url.pathname} 返回 HTTP ${res.status}，稍后重试...`)
        await new Promise((r) => setTimeout(r, 1000 * attempt))
        continue
      }
      return res
    } catch (e) {
      lastErr = e
      const errObj = e as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }
      const detail = errObj?.code || errObj?.cause?.code || errObj?.cause?.message || errObj?.message || String(e)
      if (attempt < maxAttempts) {
        console.warn(`  [重试 ${attempt}/${maxAttempts - 1}] ${method} ${url.pathname} 传输异常（${detail}），${attempt}s 后重试...`)
        await new Promise((r) => setTimeout(r, 1000 * attempt))
        continue
      }
      throw new Error(`${method} ${url.href} 失败（${detail}）`)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'S3 请求失败'))
}

async function ensurePublicBucket(cfg: PublishConfig): Promise<void> {
  const head = await s3Request(cfg, 'HEAD', `/${cfg.bucket}`)
  if (head.status === 404) {
    const mk = await s3Request(cfg, 'PUT', `/${cfg.bucket}`)
    if (mk.status >= 300) throw new Error(`创建存储桶 ${cfg.bucket} 失败（HTTP ${mk.status}）：${mk.text}`)
  } else if (head.status >= 300) {
    throw new Error(`检查存储桶 ${cfg.bucket} 失败（HTTP ${head.status}）：${head.text}`)
  }
  // 设置匿名只读下载策略（客户端检查/下载更新无需携带 MinIO 管理员凭据）
  const policy = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: ['*'] },
        Action: ['s3:GetObject'],
        Resource: [`arn:aws:s3:::${cfg.bucket}/*`],
      },
    ],
  })
  const polRes = await s3Request(cfg, 'PUT', `/${cfg.bucket}?policy`, Buffer.from(policy, 'utf8'), {
    'content-type': 'application/json',
  })
  if (polRes.status >= 300) {
    throw new Error(`设置存储桶公开只读策略失败（HTTP ${polRes.status}）：${polRes.text}`)
  }
}

async function uploadFile(cfg: PublishConfig, key: string, filePath: string, contentType: string): Promise<{ size: number; sha256: string; url: string }> {
  const buf = readFileSync(filePath)
  const sha256 = sha256Hex(buf)
  let lastBucket = -1
  const res = await s3Request(
    cfg,
    'PUT',
    `/${cfg.bucket}/${key}`,
    buf,
    { 'content-type': contentType },
    buf.length >= 1024 * 1024
      ? (sent, total) => {
          const pct = Math.floor((sent / total) * 100)
          const bucket = Math.floor(pct / 25)
          if (bucket > lastBucket && bucket > 0) {
            lastBucket = bucket
            console.log(`    已发送 ${pct}% (${(sent / 1024 / 1024).toFixed(2)} / ${(total / 1024 / 1024).toFixed(2)} MB)`)
          }
        }
      : undefined,
  )
  if (res.status >= 300) {
    throw new Error(`上传 ${key} 失败（HTTP ${res.status}）：${res.text}`)
  }
  return {
    size: buf.length,
    sha256,
    url: `${cfg.publicBaseUrl}/${cfg.bucket}/${key}`,
  }
}

const ALREADY_COMPRESSED_RE = /\.(gz|zip|7z|png|jpg|jpeg|webp|ico|woff2|mp3|ogg|flac)$/i

interface DeltaFileEntry {
  sha256: string
  size: number
  gz: boolean
  gzSize: number
}

function walkStageFiles(stageDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) walk(abs)
      else if (ent.isFile()) out.push(abs)
    }
  }
  walk(stageDir)
  out.sort()
  return out
}

/** 扫描 dist/stage/ 生成按内容哈希去重的增量清单并上传新增 blob */
async function publishDeltaArtifacts(
  cfg: PublishConfig,
  stageDir: string,
  version: string,
  buildHash: string,
  dryRun: boolean,
): Promise<{ deltaManifestUrl: string; totalFiles: number; uploadedBlobs: number; reusedBlobs: number; uploadedBytes: number }> {
  const absFiles = walkStageFiles(stageDir)
  const files: Record<string, DeltaFileEntry> = {}
  const uniqueBlobs = new Map<string, { buf: Buffer; gz: boolean }>()

  for (const abs of absFiles) {
    const rel = relative(stageDir, abs).replace(/\\/g, '/')
    const raw = readFileSync(abs)
    const hash = sha256Hex(raw)
    let gz = false
    let payload: Buffer = raw
    if (!ALREADY_COMPRESSED_RE.test(rel) && raw.length >= 256) {
      const compressed = gzipSync(raw, { level: 9 })
      if (compressed.length < raw.length * 0.95) {
        gz = true
        payload = compressed
      }
    }
    files[rel] = { sha256: hash, size: raw.length, gz, gzSize: payload.length }
    const blobKey = gz ? `${hash}.gz` : hash
    if (!uniqueBlobs.has(blobKey)) {
      uniqueBlobs.set(blobKey, { buf: payload, gz })
    }
  }

  let uploadedBlobs = 0
  let reusedBlobs = 0
  let uploadedBytes = 0

  if (!dryRun) {
    // 优先用 1 次 GET 拉取远端已有 files-manifest.json，已记录的 blob 直接视为存在，省去上百次 HEAD 避免公网连接限流 ECONNRESET
    const knownRemoteBlobs = new Set<string>()
    try {
      const prevDelta = await s3Request(cfg, 'GET', `/${cfg.bucket}/releases/${version}/files-manifest.json`)
      if (prevDelta.status >= 200 && prevDelta.status < 300) {
        const parsed = JSON.parse(prevDelta.text) as { files?: Record<string, { sha256?: string; gz?: boolean }> }
        for (const f of Object.values(parsed.files ?? {})) {
          if (f?.sha256) knownRemoteBlobs.add(f.gz ? `${f.sha256}.gz` : f.sha256)
        }
      }
    } catch {
      /* ignore */
    }

    // 刚传完安装包后稍作缓冲，再单并发串行上传新增增量对象，避免公网明文 HTTP 并发短连接触发对端/NAT 重置（ECONNRESET）
    await new Promise((r) => setTimeout(r, 300))
    const entries = [...uniqueBlobs.entries()]
    for (const [blobName, info] of entries) {
      if (knownRemoteBlobs.has(blobName)) {
        reusedBlobs++
        continue
      }
      const key = `blobs/${blobName}`
      const head = await s3Request(cfg, 'HEAD', `/${cfg.bucket}/${key}`)
      if (head.status >= 200 && head.status < 300) {
        reusedBlobs++
        continue
      }
      const put = await s3Request(cfg, 'PUT', `/${cfg.bucket}/${key}`, info.buf, {
        'content-type': info.gz ? 'application/gzip' : 'application/octet-stream',
        'cache-control': 'public, max-age=31536000, immutable',
      })
      if (put.status >= 300) {
        throw new Error(`上传增量对象 ${key} 失败（HTTP ${put.status}）：${put.text}`)
      }
      uploadedBlobs++
      uploadedBytes += info.buf.length
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  const deltaManifest = {
    version,
    buildHash,
    blobBaseUrl: `${cfg.publicBaseUrl}/${cfg.bucket}/blobs/`,
    files,
  }
  const deltaKey = `releases/${version}/files-manifest.json`
  const deltaBuf = Buffer.from(JSON.stringify(deltaManifest, null, 2) + '\n', 'utf8')
  if (!dryRun) {
    const putDelta = await s3Request(cfg, 'PUT', `/${cfg.bucket}/${deltaKey}`, deltaBuf, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache, max-age=0',
    })
    if (putDelta.status >= 300) {
      throw new Error(`上传增量清单 ${deltaKey} 失败（HTTP ${putDelta.status}）：${putDelta.text}`)
    }
  }
  return {
    deltaManifestUrl: `${cfg.publicBaseUrl}/${cfg.bucket}/${deltaKey}`,
    totalFiles: absFiles.length,
    uploadedBlobs,
    reusedBlobs,
    uploadedBytes,
  }
}

/** 读取远端已有 latest.json 的 commit，便于自动生成「自上次发版以来的改动清单」 */
async function fetchPreviousCommit(feedUrl: string): Promise<string> {
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 5000)
    try {
      const res = await fetch(feedUrl, { cache: 'no-store', signal: ac.signal })
      if (!res.ok) return ''
      const data = (await res.json()) as { commit?: string }
      return typeof data.commit === 'string' ? data.commit.trim() : ''
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return ''
  }
}

function autoReleaseNotes(prevCommit: string, fallbackNotes: string): string {
  const git = (args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  }
  let log = ''
  if (prevCommit && /^[0-9a-f]{6,40}$/i.test(prevCommit)) {
    const head = git(['rev-parse', '--short', 'HEAD'])
    if (head && !head.startsWith(prevCommit) && !prevCommit.startsWith(head)) {
      log = git(['log', '--no-merges', '-n', '15', '--pretty=format:- %s (%h)', `${prevCommit}..HEAD`])
    }
  }
  if (!log) {
    log = git(['log', '--no-merges', '-n', '6', '--pretty=format:- %s (%h)'])
  }
  const parts: string[] = []
  if (fallbackNotes) parts.push(fallbackNotes)
  if (log) parts.push(log)
  return parts.join('\n')
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2))
  const dryRun = flags['dry-run'] === true
  const distDir = resolve(ROOT, String(flags.dist || 'dist'))
  const verFile = join(ROOT, 'version.json')
  const verCfg = existsSync(verFile)
    ? (JSON.parse(readFileSync(verFile, 'utf8').replace(/^\uFEFF/, '')) as { version?: string; notes?: string })
    : null
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }
  const version = (verCfg?.version || pkg.version).trim()
  const cfg = loadConfig(flags)

  // 读取打包时写入的构建内容指纹与 commit
  const metaPaths = [join(distDir, 'build-meta.json'), join(distDir, 'stage', 'build-meta.json')]
  let buildHash = ''
  let commit = ''
  for (const mp of metaPaths) {
    if (!existsSync(mp)) continue
    try {
      const m = JSON.parse(readFileSync(mp, 'utf8').replace(/^\uFEFF/, '')) as { buildHash?: string; commit?: string }
      if (m.buildHash) buildHash = m.buildHash.trim().toLowerCase()
      if (m.commit) commit = m.commit.trim()
      break
    } catch {
      /* ignore */
    }
  }
  if (!commit) {
    try {
      commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      commit = ''
    }
  }

  const explicitNotes = String(flags.notes || process.env.PL_RELEASE_NOTES || '').trim()
  const prevCommit = explicitNotes ? '' : await fetchPreviousCommit(`${cfg.publicBaseUrl}/${cfg.bucket}/latest.json`)
  const notes = explicitNotes || autoReleaseNotes(prevCommit, String(verCfg?.notes || '').trim())

  // 每次发布只上传精简安装包（PackLeader-Setup-<ver>.exe）与 latest.json，不上传便携 zip 或全量包
  const slimSetup = join(distDir, `PackLeader-Setup-${version}.exe`)
  const legacyLite = join(distDir, `PackLeader-Setup-${version}-lite.exe`)
  const primarySetup = existsSync(slimSetup) ? slimSetup : existsSync(legacyLite) ? legacyLite : ''
  if (!primarySetup) {
    throw new Error(`在 ${distDir} 中找不到精简安装包（PackLeader-Setup-${version}.exe），请先运行 npm run dist`)
  }

  if (!dryRun && (!cfg.accessKey || !cfg.secretKey)) {
    throw new Error('缺少发布凭据：请设置环境变量 PL_RELEASE_ACCESS_KEY / PL_RELEASE_SECRET_KEY 或配置 .publish.local.json')
  }

  console.log(`准备发布 PackLeader v${version} 精简安装包 -> ${cfg.endpoint}/${cfg.bucket}${dryRun ? ' (dry-run)' : ''}`)

  const primaryName = basename(primarySetup)
  const primaryKey = `releases/${version}/${primaryName}`

  if (!dryRun) {
    await ensurePublicBucket(cfg)
  }

  const statPrimary = statSync(primarySetup)
  let primaryInfo: { size: number; sha256: string; url: string }
  if (dryRun) {
    primaryInfo = {
      size: statPrimary.size,
      sha256: sha256Hex(readFileSync(primarySetup)),
      url: `${cfg.publicBaseUrl}/${cfg.bucket}/${primaryKey}`,
    }
  } else {
    console.log(`  上传 ${primaryName} (${(statPrimary.size / 1024 / 1024).toFixed(2)} MB)...`)
    primaryInfo = await uploadFile(cfg, primaryKey, primarySetup, 'application/vnd.microsoft.portable-executable')
  }

  const effectiveBuildHash = buildHash || primaryInfo.sha256
  const stageDir = join(distDir, 'stage')
  let deltaManifestUrl = ''
  if (existsSync(stageDir)) {
    const deltaRes = await publishDeltaArtifacts(cfg, stageDir, version, effectiveBuildHash, dryRun)
    deltaManifestUrl = deltaRes.deltaManifestUrl
    console.log(
      `  增量清单：共 ${deltaRes.totalFiles} 文件（新上传 ${deltaRes.uploadedBlobs} 个对象 / ${(deltaRes.uploadedBytes / 1024).toFixed(1)} KB，复用 ${deltaRes.reusedBlobs} 个对象）`,
    )
  }

  const manifest: Record<string, unknown> = {
    version,
    buildHash: effectiveBuildHash,
    ...(commit ? { commit } : {}),
    publishedAt: new Date().toISOString(),
    notes,
    url: primaryInfo.url,
    fileName: primaryName,
    size: primaryInfo.size,
    sha256: primaryInfo.sha256,
    ...(deltaManifestUrl ? { deltaManifestUrl } : {}),
  }

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  if (!dryRun) {
    const putManifest = await s3Request(cfg, 'PUT', `/${cfg.bucket}/latest.json`, manifestBuf, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache, max-age=0',
    })
    if (putManifest.status >= 300) {
      throw new Error(`上传 latest.json 失败（HTTP ${putManifest.status}）：${putManifest.text}`)
    }
  }

  console.log(`发布完成：${cfg.publicBaseUrl}/${cfg.bucket}/latest.json`)
  console.log(JSON.stringify(manifest, null, 2))
}

main().catch((e) => {
  console.error(`[publish-release] ${(e as Error).message}`)
  process.exit(1)
})
