/**
 * PackLeader 自动更新核心：
 *  - 读取远程 latest.json 清单（默认 http://47.119.57.113:9000/packleader/latest.json）
 *  - 语义化版本比对（compareVersions）
 *  - 流式下载安装包到 <dataDir>/updates/，实时汇报进度并校验 SHA-256
 *  - 启动安装包执行静默更新（/S /launch）并在装完后自动重启应用
 */

import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

export const DEFAULT_UPDATE_FEED_URL = 'http://47.119.57.113:9000/packleader/latest.json'

export type UpdateMode = 'auto' | 'notify' | 'manual'

export interface UpdateManifest {
  version: string
  /** 构建产物内容指纹（同版本多次发版时用于检测文件改动） */
  buildHash?: string
  /** 对应 Git 短提交号 */
  commit?: string
  publishedAt?: string
  notes?: string
  url: string
  fileName?: string
  size?: number
  sha256?: string
  liteUrl?: string
  liteSha256?: string
  liteSize?: number
  portableUrl?: string
  /** 增量更新清单地址（files-manifest.json），存在时优先按文件哈希增量下载 */
  deltaManifestUrl?: string
}

export interface DeltaFileEntry {
  sha256: string
  size: number
  gz: boolean
  gzSize: number
}

export interface DeltaManifest {
  version: string
  buildHash: string
  blobBaseUrl: string
  files: Record<string, DeltaFileEntry>
}

export interface DeltaPlan {
  version: string
  buildHash: string
  installRoot: string
  stageDir: string
  stageFilesDir: string
  changedFiles: string[]
  removeFiles: string[]
}

export interface DownloadUpdateResult {
  path: string
  size: number
  sha256: string
  kind?: 'installer' | 'delta'
  changedCount?: number
}

export interface LocalBuildMeta {
  buildHash?: string
  commit?: string
  builtAt?: string
  isPackaged: boolean
}

export interface UpdateCheckResult {
  currentVersion: string
  currentBuildHash?: string
  latest: UpdateManifest
  hasUpdate: boolean
  /** 触发更新的原因：version = 版本号升级；content = 同版本文件有改动 */
  updateReason?: 'version' | 'content'
  checkedAt: number
}

/** 读取本机安装目录的 build-meta.json（由 build-dist.ps1 生成并随安装包落盘） */
export function readLocalBuildMeta(installRoot?: string): LocalBuildMeta {
  const root = installRoot
    ? resolve(installRoot)
    : resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const isPackaged = existsSync(join(root, 'PackLeader.exe'))
  const metaPath = join(root, 'build-meta.json')
  if (!existsSync(metaPath)) return { isPackaged }
  try {
    const raw = JSON.parse(readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '')) as {
      buildHash?: string
      commit?: string
      builtAt?: string
    }
    return {
      buildHash: typeof raw.buildHash === 'string' && raw.buildHash.trim() ? raw.buildHash.trim().toLowerCase() : undefined,
      commit: typeof raw.commit === 'string' && raw.commit.trim() ? raw.commit.trim() : undefined,
      builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : undefined,
      isPackaged,
    }
  } catch {
    return { isPackaged }
  }
}

export interface DownloadProgress {
  downloaded: number
  total: number
  percent: number
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const clean = v.trim().replace(/^v/i, '')
    const [core, ...rest] = clean.split('-')
    const nums = (core ?? '').split('.').map((n) => {
      const x = Number.parseInt(n, 10)
      return Number.isFinite(x) ? x : 0
    })
    while (nums.length < 3) nums.push(0)
    return { nums, pre: rest.join('-') }
  }
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] ?? 0
    const db = pb.nums[i] ?? 0
    if (da > db) return 1
    if (da < db) return -1
  }
  // 正式版 > 预发布版（1.0.0 > 1.0.0-beta.1）
  if (!pa.pre && pb.pre) return 1
  if (pa.pre && !pb.pre) return -1
  if (pa.pre && pb.pre) return pa.pre.localeCompare(pb.pre)
  return 0
}

/** 从远程 latest.json 检查更新（同时比较语义化版本号与同版本构建内容指纹 buildHash） */
export async function checkForUpdate(
  feedUrl: string,
  currentVersion: string,
  signal?: AbortSignal,
  opts?: { currentBuildHash?: string; isPackaged?: boolean },
): Promise<UpdateCheckResult> {
  const rawUrl = (feedUrl || DEFAULT_UPDATE_FEED_URL).trim()
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`更新源地址无效：${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`更新源仅支持 http(s) 地址：${rawUrl}`)
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 15_000)
  const onAbort = () => ac.abort()
  signal?.addEventListener('abort', onAbort)
  try {
    const res = await fetch(parsed.toString(), {
      cache: 'no-store',
      signal: ac.signal,
      headers: { accept: 'application/json' },
    })
    if (!res.ok) {
      throw new Error(`拉取更新清单失败（HTTP ${res.status}）`)
    }
    const data = (await res.json()) as Partial<UpdateManifest>
    const version = typeof data.version === 'string' ? data.version.trim() : ''
    const url = typeof data.url === 'string' ? data.url.trim() : ''
    if (!version || !url) {
      throw new Error('更新清单格式无效（缺少 version 或 url 字段）')
    }
    const latest: UpdateManifest = {
      version,
      buildHash: typeof data.buildHash === 'string' && data.buildHash.trim() ? data.buildHash.trim().toLowerCase() : undefined,
      commit: typeof data.commit === 'string' && data.commit.trim() ? data.commit.trim() : undefined,
      url,
      publishedAt: typeof data.publishedAt === 'string' ? data.publishedAt : undefined,
      notes: typeof data.notes === 'string' ? data.notes : undefined,
      fileName: typeof data.fileName === 'string' && data.fileName.trim() ? data.fileName.trim() : basename(new URL(url).pathname) || `PackLeader-Setup-${version}.exe`,
      size: typeof data.size === 'number' && data.size > 0 ? data.size : undefined,
      sha256: typeof data.sha256 === 'string' && data.sha256.trim() ? data.sha256.trim().toLowerCase() : undefined,
      liteUrl: typeof data.liteUrl === 'string' ? data.liteUrl : undefined,
      liteSha256: typeof data.liteSha256 === 'string' ? data.liteSha256 : undefined,
      liteSize: typeof data.liteSize === 'number' ? data.liteSize : undefined,
      portableUrl: typeof data.portableUrl === 'string' ? data.portableUrl : undefined,
      deltaManifestUrl: typeof data.deltaManifestUrl === 'string' && data.deltaManifestUrl.trim() ? data.deltaManifestUrl.trim() : undefined,
    }
    const verCmp = compareVersions(latest.version, currentVersion)
    const curHash = opts?.currentBuildHash?.trim().toLowerCase()
    let hasUpdate = false
    let updateReason: 'version' | 'content' | undefined
    if (verCmp > 0) {
      hasUpdate = true
      updateReason = 'version'
    } else if (verCmp === 0 && latest.buildHash) {
      if (curHash) {
        if (latest.buildHash !== curHash) {
          hasUpdate = true
          updateReason = 'content'
        }
      } else if (opts?.isPackaged) {
        // 旧版已安装客户端尚未带 build-meta.json，但服务端已有新构建指纹 → 允许平滑更新
        hasUpdate = true
        updateReason = 'content'
      }
    }
    return {
      currentVersion,
      ...(curHash ? { currentBuildHash: curHash } : {}),
      latest,
      hasUpdate,
      ...(updateReason ? { updateReason } : {}),
      checkedAt: Date.now(),
    }
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('检查更新超时或已取消')
    }
    throw e
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || rel.includes(':')) return false
  const parts = rel.split('/')
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..' && !p.includes('\\'))
}

async function sha256File(absPath: string): Promise<string | null> {
  try {
    const buf = await readFile(absPath)
    return createHash('sha256').update(buf).digest('hex')
  } catch {
    return null
  }
}

async function walkRelFiles(baseDir: string, rootDir: string): Promise<string[]> {
  if (!existsSync(baseDir)) return []
  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const ent of entries) {
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) await walk(abs)
      else if (ent.isFile()) out.push(relative(rootDir, abs).replace(/\\/g, '/'))
    }
  }
  await walk(baseDir)
  return out
}

/**
 * 按文件 SHA-256 准备增量更新包：
 *  - 仅下载与本机安装目录不同的变动文件，解压校验 SHA-256 后暂存到 <dataDir>/updates/delta-<hash>/；
 *  - 若变动量超过全量包 85% 或服务端未提供有效增量清单，返回 null 由调用方回退全量安装包。
 */
export async function prepareDeltaUpdate(
  manifest: UpdateManifest,
  dataDir: string,
  opts?: {
    installRoot?: string
    onProgress?: (p: DownloadProgress) => void
    signal?: AbortSignal
  },
): Promise<DownloadUpdateResult | null> {
  if (!manifest.deltaManifestUrl) return null
  const installRoot = opts?.installRoot
    ? resolve(opts.installRoot)
    : resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  // 非显式传入 installRoot 时，仅对已打包安装的目录启用增量更新（防止覆盖源码仓库）
  if (!opts?.installRoot && !existsSync(join(installRoot, 'PackLeader.exe'))) {
    return null
  }

  const res = await fetch(manifest.deltaManifestUrl, {
    cache: 'no-store',
    signal: opts?.signal,
    headers: { accept: 'application/json' },
  })
  if (!res.ok) return null
  const delta = (await res.json()) as Partial<DeltaManifest>
  if (!delta?.files || typeof delta.files !== 'object' || !delta.blobBaseUrl) return null

  const entries = Object.entries(delta.files).filter(([rel, info]) => {
    return isSafeRelativePath(rel) && info && typeof info.sha256 === 'string' && info.sha256.length === 64
  })
  if (entries.length === 0) return null

  // 1. 比对本地文件哈希，筛出需要下载的变动文件
  const toDownload: Array<[string, DeltaFileEntry]> = []
  const remoteFileSet = new Set<string>()
  for (const [rel, info] of entries) {
    remoteFileSet.add(rel)
    const localHash = await sha256File(join(installRoot, rel))
    if (localHash !== info.sha256.toLowerCase()) {
      toDownload.push([rel, info])
    }
  }

  // 2. 扫描受管目录（src/ 与 ui-web/dist/）中的过期文件（如旧哈希前端 bundle），更新后一并清理
  const removeFiles: string[] = []
  for (const managed of ['src', 'ui-web/dist']) {
    const existing = await walkRelFiles(join(installRoot, managed), installRoot)
    for (const rel of existing) {
      if (!remoteFileSet.has(rel)) removeFiles.push(rel)
    }
  }

  const totalDownloadBytes = toDownload.reduce((acc, [, info]) => acc + (info.gzSize || info.size || 0), 0)
  // 若增量体积已超过全量安装包的 85%，直接回退全量包（省去大量小文件 HTTP 往返）
  if (manifest.size && manifest.size > 0 && totalDownloadBytes > manifest.size * 0.85) {
    return null
  }

  const buildTag = (delta.buildHash || manifest.buildHash || manifest.version).slice(0, 12).replace(/[^a-zA-Z0-9._-]/g, '_')
  const stageDir = join(dataDir, 'updates', `delta-${buildTag}`)
  const stageFilesDir = join(stageDir, 'files')
  await rm(stageDir, { recursive: true, force: true }).catch(() => {})
  await mkdir(stageFilesDir, { recursive: true })

  let downloaded = 0
  let lastReportAt = 0
  const blobBase = delta.blobBaseUrl.endsWith('/') ? delta.blobBaseUrl : `${delta.blobBaseUrl}/`

  opts?.onProgress?.({ downloaded: 0, total: totalDownloadBytes, percent: totalDownloadBytes === 0 ? 100 : 0 })

  // 并发度 2：小带宽服务器下避免过多连接争抢，同时掩盖小文件 RTT
  let nextIdx = 0
  const concurrency = Math.min(2, Math.max(1, toDownload.length))
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIdx < toDownload.length) {
        const cur = toDownload[nextIdx++]!
        const [rel, info] = cur
        const blobName = info.gz ? `${info.sha256}.gz` : info.sha256
        const url = `${blobBase}${blobName}`
        const r = await fetch(url, { cache: 'no-store', signal: opts?.signal, redirect: 'follow' })
        if (!r.ok) {
          throw new Error(`下载增量文件失败（${rel}, HTTP ${r.status}）`)
        }
        const rawNet = Buffer.from(await r.arrayBuffer())
        downloaded += rawNet.length
        const content = info.gz ? gunzipSync(rawNet) : rawNet
        const actualHash = createHash('sha256').update(content).digest('hex')
        if (actualHash !== info.sha256.toLowerCase()) {
          throw new Error(`增量文件 SHA-256 校验失败（${rel}）`)
        }
        const dst = join(stageFilesDir, rel)
        await mkdir(dirname(dst), { recursive: true })
        await writeFile(dst, content)

        const now = Date.now()
        if (now - lastReportAt >= 100 || downloaded >= totalDownloadBytes) {
          lastReportAt = now
          const pct = totalDownloadBytes > 0 ? Math.min(99, Math.round((downloaded / totalDownloadBytes) * 100)) : 100
          opts?.onProgress?.({ downloaded, total: totalDownloadBytes || downloaded, percent: pct })
        }
      }
    }),
  )

  const plan: DeltaPlan = {
    version: manifest.version,
    buildHash: delta.buildHash || manifest.buildHash || '',
    installRoot,
    stageDir,
    stageFilesDir,
    changedFiles: toDownload.map(([rel]) => rel),
    removeFiles,
  }
  const planPath = join(stageDir, 'delta-plan.json')
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  opts?.onProgress?.({ downloaded, total: downloaded, percent: 100 })
  return {
    path: planPath,
    size: downloaded,
    sha256: plan.buildHash || manifest.sha256 || '',
    kind: 'delta',
    changedCount: toDownload.length,
  }
}

/** 将已下载并校验完毕的增量更新计划应用到目标安装目录（支持短暂文件锁重试） */
export async function applyDeltaPlan(planPath: string): Promise<{ applied: number; removed: number }> {
  const plan = JSON.parse(await readFile(planPath, 'utf8')) as DeltaPlan
  const copyWithRetry = async (src: string, dst: string): Promise<void> => {
    await mkdir(dirname(dst), { recursive: true })
    let lastErr: unknown
    for (let i = 0; i < 15; i++) {
      try {
        await copyFile(src, dst)
        return
      } catch (e) {
        lastErr = e
        await new Promise((r) => setTimeout(r, 200))
      }
    }
    throw lastErr
  }
  for (const rel of plan.changedFiles) {
    if (!isSafeRelativePath(rel)) continue
    await copyWithRetry(join(plan.stageFilesDir, rel), join(plan.installRoot, rel))
  }
  let removed = 0
  for (const rel of plan.removeFiles) {
    if (!isSafeRelativePath(rel)) continue
    try {
      await unlink(join(plan.installRoot, rel))
      removed++
    } catch {
      /* 忽略已不存在的文件 */
    }
  }
  await rm(plan.stageDir, { recursive: true, force: true }).catch(() => {})
  return { applied: plan.changedFiles.length, removed }
}

/** 流式下载安装包到 <dataDir>/updates/<fileName>，并校验 SHA-256（已安装版优先走按文件哈希增量更新） */
export async function downloadUpdate(
  manifest: UpdateManifest,
  dataDir: string,
  onProgress?: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  opts?: { installRoot?: string; preferDelta?: boolean },
): Promise<DownloadUpdateResult> {
  if (opts?.preferDelta !== false && manifest.deltaManifestUrl) {
    try {
      const deltaRes = await prepareDeltaUpdate(manifest, dataDir, {
        installRoot: opts?.installRoot,
        onProgress,
        signal,
      })
      if (deltaRes) return deltaRes
    } catch (e) {
      if (signal?.aborted) throw e
      /* 增量拉取异常时自动回退完整安装包，确保更新不中断 */
    }
  }

  const dir = join(dataDir, 'updates')
  await mkdir(dir, { recursive: true })
  const safeName = basename(manifest.fileName || `PackLeader-Setup-${manifest.version}.exe`).replace(/[<>:"/\\|?*]/g, '_')
  const finalPath = join(dir, safeName)
  const partPath = `${finalPath}.part`

  // 若本地已存在且大小/校验一致，直接复用
  if (manifest.sha256) {
    try {
      const st = await stat(finalPath)
      if (!manifest.size || st.size === manifest.size) {
        const { readFile } = await import('node:fs/promises')
        const existingHash = createHash('sha256').update(await readFile(finalPath)).digest('hex')
        if (existingHash === manifest.sha256) {
          onProgress?.({ downloaded: st.size, total: st.size, percent: 100 })
          return { path: finalPath, size: st.size, sha256: existingHash }
        }
      }
    } catch {
      /* 不存在则重新下载 */
    }
  }

  const res = await fetch(manifest.url, { cache: 'no-store', signal, redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`下载安装包失败（HTTP ${res.status}）`)
  }
  const totalHeader = Number(res.headers.get('content-length') ?? 0)
  const total = totalHeader > 0 ? totalHeader : (manifest.size ?? 0)

  const hash = createHash('sha256')
  const ws = createWriteStream(partPath)
  let downloaded = 0
  let lastReportAt = 0

  try {
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      hash.update(buf)
      ws.write(buf)
      downloaded = buf.length
      onProgress?.({ downloaded, total: total || downloaded, percent: 100 })
    } else {
      const reader = res.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          hash.update(chunk)
          if (!ws.write(chunk)) {
            await new Promise<void>((r) => ws.once('drain', r))
          }
          downloaded += chunk.length
          const now = Date.now()
          if (now - lastReportAt >= 150) {
            lastReportAt = now
            const percent = total > 0 ? Math.min(99, Math.round((downloaded / total) * 100)) : 0
            onProgress?.({ downloaded, total, percent })
          }
        }
      } finally {
        reader.releaseLock()
      }
    }
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject)
      ws.once('finish', () => resolve())
      ws.end()
    })
  } catch (e) {
    ws.destroy()
    await unlink(partPath).catch(() => {})
    throw e
  }

  const actualSha256 = hash.digest('hex')
  if (manifest.sha256 && actualSha256 !== manifest.sha256) {
    await unlink(partPath).catch(() => {})
    throw new Error(`安装包 SHA-256 校验失败（期望 ${manifest.sha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`)
  }

  await rename(partPath, finalPath)
  onProgress?.({ downloaded, total: total || downloaded, percent: 100 })
  return { path: finalPath, size: downloaded, sha256: actualSha256, kind: 'installer' }
}

/** 启动独立脱离进程执行增量文件替换并重启 PackLeader（不依赖 PowerShell） */
export function launchDeltaApply(planPath: string): { pid?: number } {
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const planPath = process.argv[1];
const hostPid = Number(process.argv[2] || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await sleep(450);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const root = path.resolve(plan.installRoot);
  if (process.platform === 'win32') {
    // 精准结束安装目录下的桌面壳与宿主进程，避免占用 exe/dll
    try {
      const rootEsc = root.replace(/'/g, "''");
      const ps = "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('" + rootEsc + "', [StringComparison]::OrdinalIgnoreCase) -and $_.ProcessId -ne " + process.pid + " } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    } catch {}
    if (hostPid > 0 && hostPid !== process.pid) {
      try { process.kill(hostPid); } catch {}
    }
    await sleep(350);
  }
  for (const rel of plan.changedFiles || []) {
    const src = path.join(plan.stageFilesDir, rel);
    const dst = path.join(root, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    for (let i = 0; i < 20; i++) {
      try { fs.copyFileSync(src, dst); break; } catch { await sleep(200); }
    }
  }
  for (const rel of plan.removeFiles || []) {
    try { fs.unlinkSync(path.join(root, rel)); } catch {}
  }
  try { fs.rmSync(plan.stageDir, { recursive: true, force: true }); } catch {}
  const launcher = path.join(root, 'PackLeader.exe');
  if (fs.existsSync(launcher)) {
    const child = spawn(launcher, [], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  }
})().catch(() => {});
`
  const child = spawn(process.execPath, ['-e', script, planPath, String(process.pid)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  return { pid: child.pid }
}

/** 启动已下载的安装包或增量更新计划（Windows 下默认静默升级并在完成后自动重启 PackLeader） */
export function launchInstaller(installerPath: string, opts: { silent?: boolean } = {}): { pid?: number } {
  if (basename(installerPath) === 'delta-plan.json') {
    return launchDeltaApply(installerPath)
  }
  const args = opts.silent === false ? [] : ['/S', '/launch']
  const child = spawn(installerPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: opts.silent !== false,
  })
  child.unref()
  return { pid: child.pid }
}
