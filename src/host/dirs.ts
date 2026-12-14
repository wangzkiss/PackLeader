/**
 * Host 目录列表处理器（list-dirs）：供暗色目录选择器弹框列出盘符、快捷入口与子目录。
 */

import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SendEvent } from './protocol.ts'

export async function handleListDirs(cmd: Record<string, unknown>, rootDir: string, send: SendEvent): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawDir = typeof cmd.dir === 'string' && cmd.dir.trim() ? cmd.dir.trim() : rootDir
  const target = resolve(rawDir)
  const drives: string[] = []
  if (process.platform === 'win32') {
    for (let c = 65; c <= 90; c++) {
      const driveRoot = `${String.fromCharCode(c)}:\\`
      try {
        if (existsSync(driveRoot)) drives.push(driveRoot)
      } catch {
        /* 忽略不可访问盘符 */
      }
    }
  } else {
    drives.push('/')
  }
  const home = homedir()
  const candShortcuts: Array<{ label: string; path: string }> = [
    { label: '用户目录', path: home },
    { label: '桌面', path: join(home, 'Desktop') },
    { label: '文档', path: join(home, 'Documents') },
    { label: '下载', path: join(home, 'Downloads') },
  ]
  const shortcuts = candShortcuts.filter((x) => {
    try {
      return existsSync(x.path)
    } catch {
      return false
    }
  })
  try {
    const st = await stat(target)
    if (!st.isDirectory()) {
      send({ type: 'dirs-listed', requestId: reqId, path: target, parent: dirname(target), drives, shortcuts, dirs: [], error: '该路径不是文件夹' })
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
