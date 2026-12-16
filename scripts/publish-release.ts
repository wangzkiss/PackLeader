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

import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

async function s3Request(
  cfg: PublishConfig,
  method: 'GET' | 'HEAD' | 'PUT',
  objectPath: string,
  body: Buffer = Buffer.alloc(0),
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const url = new URL(objectPath.startsWith('/') ? objectPath : `/${objectPath}`, cfg.endpoint)
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(body)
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
  // 规范化查询参数（按键排序）
  const qs = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const canonicalReq = [method, url.pathname, qs, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
  const kDate = hmac(`AWS4${cfg.secretKey}`, dateStamp)
  const kRegion = hmac(kDate, cfg.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  const auth = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const res = await fetch(url, {
    method,
    headers: { ...headers, Authorization: auth },
    body: method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(body),
  })
  return { status: res.status, text: await res.text() }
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
  const res = await s3Request(cfg, 'PUT', `/${cfg.bucket}/${key}`, buf, {
    'content-type': contentType,
  })
  if (res.status >= 300) {
    throw new Error(`上传 ${key} 失败（HTTP ${res.status}）：${res.text}`)
  }
  return {
    size: buf.length,
    sha256,
    url: `${cfg.publicBaseUrl}/${cfg.bucket}/${key}`,
  }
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
  const notes = String(flags.notes || process.env.PL_RELEASE_NOTES || verCfg?.notes || '').trim()
  const cfg = loadConfig(flags)

  const fullSetup = join(distDir, `PackLeader-Setup-${version}.exe`)
  const liteSetup = join(distDir, `PackLeader-Setup-${version}-lite.exe`)
  const fullZip = join(distDir, `PackLeader-${version}-portable.zip`)
  const liteZip = join(distDir, `PackLeader-${version}-portable-lite.zip`)

  const primarySetup = existsSync(fullSetup) ? fullSetup : existsSync(liteSetup) ? liteSetup : ''
  if (!primarySetup) {
    throw new Error(`在 ${distDir} 中找不到安装包（PackLeader-Setup-${version}.exe 或 -lite.exe），请先运行 npm run dist`)
  }

  if (!dryRun && (!cfg.accessKey || !cfg.secretKey)) {
    throw new Error('缺少发布凭据：请设置环境变量 PL_RELEASE_ACCESS_KEY / PL_RELEASE_SECRET_KEY 或配置 .publish.local.json')
  }

  console.log(`准备发布 PackLeader v${version} -> ${cfg.endpoint}/${cfg.bucket}${dryRun ? ' (dry-run)' : ''}`)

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

  const manifest: Record<string, unknown> = {
    version,
    publishedAt: new Date().toISOString(),
    notes,
    url: primaryInfo.url,
    fileName: primaryName,
    size: primaryInfo.size,
    sha256: primaryInfo.sha256,
  }

  // 若同时构建了 lite 安装包或便携 zip，一并上传记录进 manifest
  if (primarySetup === fullSetup && existsSync(liteSetup)) {
    const k = `releases/${version}/${basename(liteSetup)}`
    const info = dryRun
      ? { size: statSync(liteSetup).size, sha256: sha256Hex(readFileSync(liteSetup)), url: `${cfg.publicBaseUrl}/${cfg.bucket}/${k}` }
      : await uploadFile(cfg, k, liteSetup, 'application/vnd.microsoft.portable-executable')
    manifest.liteUrl = info.url
    manifest.liteSha256 = info.sha256
    manifest.liteSize = info.size
  }

  const zipPath = existsSync(fullZip) ? fullZip : existsSync(liteZip) ? liteZip : ''
  if (zipPath) {
    const k = `releases/${version}/${basename(zipPath)}`
    const info = dryRun
      ? { size: statSync(zipPath).size, sha256: sha256Hex(readFileSync(zipPath)), url: `${cfg.publicBaseUrl}/${cfg.bucket}/${k}` }
      : await uploadFile(cfg, k, zipPath, 'application/zip')
    manifest.portableUrl = info.url
    manifest.portableSha256 = info.sha256
    manifest.portableSize = info.size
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
