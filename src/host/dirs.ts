/**
 * Host 目录列表处理器（list-dirs）：供暗色目录选择器弹框列出盘符、快捷入口与子目录。
 * 盘符与快捷入口采用异步探测 + 短时缓存，避免同步 existsSync 阻塞事件循环。
 */

import { access, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SendEvent } from './protocol.ts'

const ROOTS_CACHE_TTL_MS = 30_000
let cachedRoots: {
  at: number
  drives: string[]
  shortcuts: Array<{ label: string; path: string }>
} | null = null

async function existsAsync(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

export async function getDrivesAndShortcuts(): Promise<{
  drives: string[]
  shortcuts: Array<{ label: string; path: string }>
}> {
  const now = Date.now()
  if (cachedRoots && now - cachedRoots.at < ROOTS_CACHE_TTL_MS) {
    return { drives: cachedRoots.drives, shortcuts: cachedRoots.shortcuts }
  }

  const driveCandidates: string[] = []
  if (process.platform === 'win32') {
    for (let c = 65; c <= 90; c++) {
      driveCandidates.push(`${String.fromCharCode(c)}:\\`)
    }
  } else {
    driveCandidates.push('/')
  }

  const home = homedir()
  const candShortcuts: Array<{ label: string; path: string }> = [
    { label: '用户目录', path: home },
    { label: '桌面', path: join(home, 'Desktop') },
    { label: '文档', path: join(home, 'Documents') },
    { label: '下载', path: join(home, 'Downloads') },
  ]

  const [driveChecks, shortcutChecks] = await Promise.all([
    Promise.all(driveCandidates.map((d) => existsAsync(d))),
    Promise.all(candShortcuts.map((s) => existsAsync(s.path))),
  ])

  const drives = driveCandidates.filter((_, i) => driveChecks[i])
  const shortcuts = candShortcuts.filter((_, i) => shortcutChecks[i])
  cachedRoots = { at: now, drives, shortcuts }
  return { drives, shortcuts }
}

export async function handleListDirs(cmd: Record<string, unknown>, rootDir: string, send: SendEvent): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawDir = typeof cmd.dir === 'string' && cmd.dir.trim() ? cmd.dir.trim() : rootDir
  const target = resolve(rawDir)
  const { drives, shortcuts } = await getDrivesAndShortcuts()

  try {
    const st = await stat(target)
    if (!st.isDirectory()) {
      send({
        type: 'dirs-listed',
        requestId: reqId,
        path: target,
        parent: dirname(target),
        drives,
        shortcuts,
        dirs: [],
        error: '该路径不是文件夹',
      })
      return
    }
    const entries = await readdir(target, { withFileTypes: true })
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, path: join(target, e.name) }))
      .sort((a, b) => {
        const aDot = a.name.startsWith('.') ? 1 : 0
        const bDot = b.name.startsWith('.') ? 1 : 0
        if (aDot !== bDot) return aDot - bDot
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      })
    const p = dirname(target)
    send({
      type: 'dirs-listed',
      requestId: reqId,
      path: target,
      parent: p === target ? null : p,
      drives,
      shortcuts,
      dirs,
    })
  } catch (e) {
    const p = dirname(target)
    send({
      type: 'dirs-listed',
      requestId: reqId,
      path: target,
      parent: p === target ? null : p,
      drives,
      shortcuts,
      dirs: [],
      error: `无法读取目录：${(e as Error).message}`,
    })
  }
}
