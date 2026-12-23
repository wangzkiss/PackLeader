/**
 * Host 工作区文件浏览与只读查看处理器（fs-tree / fs-read）：
 * 供前端右侧代码与 Markdown 查看面板浏览目录树、读取文件内容。
 */

import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SendEvent } from './protocol.ts'

const MAX_VIEW_BYTES = 2 * 1024 * 1024 // 2 MB 上限，避免大文件卡死前端渲染
const EDITABLE_EXTS = new Set(['.txt', '.md'])
const SKIP_DIRS = new Set(['.git'])
const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  'bin',
  'obj',
  '.idea',
  '.vscode',
  '.gradle',
  '__pycache__',
  '.venv',
  'venv',
])
const MAX_SEARCH_DIRS = 2500

/**
 * 当模型在对话中只写了文件名或省略了前缀目录（如 `ScheduledReportPdfRenderer.java`、`components/App.tsx`）时，
 * 在当前工作目录内按 BFS 后缀匹配查找真实路径，避免直接报 ENOENT。
 */
export async function findFileBySuffix(rawPath: string, rootDir: string): Promise<string | null> {
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!norm) return null
  const ci = process.platform === 'win32'
  const want = ci ? norm.toLowerCase() : norm
  const wantSuffix = `/${want}`
  const wantBase = want.includes('/') ? want.slice(want.lastIndexOf('/') + 1) : want

  const queue: string[] = [resolve(rootDir)]
  let visited = 0
  while (queue.length > 0 && visited < MAX_SEARCH_DIRS) {
    const dir = queue.shift()!
    visited++
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of items) {
      if (e.isDirectory()) {
        if (!SEARCH_SKIP_DIRS.has(e.name)) {
          queue.push(join(dir, e.name))
        }
        continue
      }
      if (!e.isFile()) continue
      const nameCmp = ci ? e.name.toLowerCase() : e.name
      if (nameCmp !== wantBase) continue
      const full = join(dir, e.name)
      if (!want.includes('/')) return full
      const relNorm = relative(rootDir, full).replace(/\\/g, '/')
      const relCmp = ci ? relNorm.toLowerCase() : relNorm
      if (relCmp === want || relCmp.endsWith(wantSuffix)) return full
    }
  }
  return null
}

function normalizeInputPath(raw: string, rootDir: string): string {
  const s = raw.trim()
  if (!s) return resolve(rootDir)
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s)
    } catch {
      // 回退：去掉 file:/// 前缀
      return resolve(decodeURIComponent(s.replace(/^file:\/\/\/?/i, '')))
    }
  }
  return isAbsolute(s) ? resolve(s) : resolve(rootDir, s)
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export async function handleFsTree(cmd: Record<string, unknown>, rootDir: string, send: SendEvent): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawDir = typeof cmd.dir === 'string' && cmd.dir.trim() ? cmd.dir.trim() : rootDir
  const target = normalizeInputPath(rawDir, rootDir)

  try {
    const st = await stat(target)
    if (!st.isDirectory()) {
      send({ type: 'fs-tree', requestId: reqId, dir: target, root: rootDir, entries: [], error: '该路径不是文件夹' })
      return
    }
    const items = await readdir(target, { withFileTypes: true })
    const entries: Array<{ name: string; path: string; isDir: boolean; ext: string }> = []
    for (const e of items) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue
      const isDir = e.isDirectory()
      entries.push({
        name: e.name,
        path: join(target, e.name),
        isDir,
        ext: isDir ? '' : extname(e.name).toLowerCase(),
      })
    }
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      const aDot = a.name.startsWith('.') ? 1 : 0
      const bDot = b.name.startsWith('.') ? 1 : 0
      if (aDot !== bDot) return aDot - bDot
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    send({ type: 'fs-tree', requestId: reqId, dir: target, root: rootDir, entries })
  } catch (e) {
    send({
      type: 'fs-tree',
      requestId: reqId,
      dir: target,
      root: rootDir,
      entries: [],
      error: (e as Error).message || '无法读取目录',
    })
  }
}

export async function handleFsRead(cmd: Record<string, unknown>, rootDir: string, send: SendEvent): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawPath = typeof cmd.path === 'string' ? cmd.path.trim() : ''
  if (!rawPath) {
    send({ type: 'fs-read', requestId: reqId, path: '', error: '未指定文件路径' })
    return
  }

  let target = normalizeInputPath(rawPath, rootDir)
  let st
  try {
    st = await stat(target)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' && !isAbsolute(rawPath) && !/^file:\/\//i.test(rawPath)) {
      const found = await findFileBySuffix(rawPath, rootDir)
      if (found) {
        target = found
        try {
          st = await stat(target)
        } catch {
          st = null
        }
      }
    }
    if (!st) {
      const rel0 = relative(rootDir, target)
      const inside0 = rel0 && !rel0.startsWith('..') && !isAbsolute(rel0)
      const relPath0 = inside0 ? rel0.replace(/\\/g, '/') : target.replace(/\\/g, '/')
      send({
        type: 'fs-read',
        requestId: reqId,
        path: target,
        relPath: relPath0,
        name: basename(target),
        error: code === 'ENOENT' ? `未在当前工作目录中找到文件：${rawPath}` : (e as Error).message || '读取文件失败',
      })
      return
    }
  }

  const rel = relative(rootDir, target)
  const insideRoot = rel && !rel.startsWith('..') && !isAbsolute(rel)
  const relPath = insideRoot ? rel.replace(/\\/g, '/') : target.replace(/\\/g, '/')

  try {
    if (!st.isFile()) {
      send({ type: 'fs-read', requestId: reqId, path: target, relPath, name: basename(target), error: '目标不是普通文件' })
      return
    }
    if (st.size > MAX_VIEW_BYTES) {
      send({
        type: 'fs-read',
        requestId: reqId,
        path: target,
        relPath,
        name: basename(target),
        ext: extname(target).toLowerCase(),
        size: st.size,
        mtimeMs: st.mtimeMs,
        error: `文件过大（${(st.size / 1024 / 1024).toFixed(2)} MB），暂不支持在侧栏直接预览（上限 2 MB）`,
      })
      return
    }
    const buf = await readFile(target)
    if (looksBinary(buf)) {
      send({
        type: 'fs-read',
        requestId: reqId,
        path: target,
        relPath,
        name: basename(target),
        ext: extname(target).toLowerCase(),
        size: st.size,
        mtimeMs: st.mtimeMs,
        binary: true,
        content: '',
      })
      return
    }
    const content = buf.toString('utf8').replace(/^\uFEFF/, '')
    send({
      type: 'fs-read',
      requestId: reqId,
      path: target,
      relPath,
      name: basename(target),
      ext: extname(target).toLowerCase(),
      size: st.size,
      mtimeMs: st.mtimeMs,
      binary: false,
      content,
    })
  } catch (e) {
    send({
      type: 'fs-read',
      requestId: reqId,
      path: target,
      relPath,
      name: basename(target),
      error: (e as Error).message || '读取文件失败',
    })
  }
}

export async function handleFsWrite(cmd: Record<string, unknown>, rootDir: string, send: SendEvent): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawPath = typeof cmd.path === 'string' ? cmd.path.trim() : ''
  if (!rawPath) {
    send({ type: 'fs-write', requestId: reqId, path: '', ok: false, error: '未指定文件路径' })
    return
  }
  const target = normalizeInputPath(rawPath, rootDir)
  const ext = extname(target).toLowerCase()
  if (!EDITABLE_EXTS.has(ext)) {
    send({
      type: 'fs-write',
      requestId: reqId,
      path: target,
      ok: false,
      error: `仅支持手动编辑 .txt 和 .md 文件（当前为 ${ext || '无扩展名'}）`,
    })
    return
  }
  if (typeof cmd.content !== 'string') {
    send({ type: 'fs-write', requestId: reqId, path: target, ok: false, error: '文件内容无效' })
    return
  }
  const buf = Buffer.from(cmd.content, 'utf8')
  if (buf.length > MAX_VIEW_BYTES) {
    send({
      type: 'fs-write',
      requestId: reqId,
      path: target,
      ok: false,
      error: `文件内容超过 2 MB 上限，暂不支持保存`,
    })
    return
  }
  try {
    await writeFile(target, buf)
    const st = await stat(target)
    send({
      type: 'fs-write',
      requestId: reqId,
      path: target,
      ok: true,
      content: cmd.content,
      size: st.size,
      mtimeMs: st.mtimeMs,
    })
  } catch (e) {
    send({
      type: 'fs-write',
      requestId: reqId,
      path: target,
      ok: false,
      error: (e as Error).message || '保存文件失败',
    })
  }
}
