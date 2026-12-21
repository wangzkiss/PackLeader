/**
 * PackLeader 自动更新核心：
 *  - 读取远程 latest.json 清单（默认 http://47.119.57.113:9000/packleader/latest.json）
 *  - 语义化版本比对（compareVersions）
 *  - 流式下载安装包到 <dataDir>/updates/，实时汇报进度并校验 SHA-256
 *  - 启动安装包执行静默更新（/S /launch）并在装完后自动重启应用
 */

import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** 流式下载安装包到 <dataDir>/updates/<fileName>，并校验 SHA-256 */
export async function downloadUpdate(
  manifest: UpdateManifest,
  dataDir: string,
  onProgress?: (p: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<{ path: string; size: number; sha256: string }> {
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
  return { path: finalPath, size: downloaded, sha256: actualSha256 }
}

/** 启动已下载的安装包（Windows 下默认静默升级并在完成后自动重启 PackLeader） */
export function launchInstaller(installerPath: string, opts: { silent?: boolean } = {}): { pid?: number } {
  const args = opts.silent === false ? [] : ['/S', '/launch']
  const child = spawn(installerPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: opts.silent !== false,
  })
  child.unref()
  return { pid: child.pid }
}
