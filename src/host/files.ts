/**
 * Host 工作区文件浏览与只读查看处理器（fs-tree / fs-read）：
 * 供前端右侧代码与 Markdown 查看面板浏览目录树、读取文件内容。
 */

import { execFile } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { CheckpointEntry, Manifest } from '../core/checkpoint.ts'
import { unifiedDiff } from '../core/diff.ts'
import { getDrivesAndShortcuts } from './dirs.ts'
import type { SendEvent } from './protocol.ts'

const execFileAsync = promisify(execFile)

export interface FileDiffInfo {
  label: string
  text: string
  added: number
  removed: number
  truncated?: boolean
  note?: string
}

export interface FsModifiedFile {
  path: string
  kind: 'M' | 'A'
  turn?: number
  note?: string
}

export interface FsReadOptions {
  /** 本会话曾访问/修改过的其他目录真实文件路径（按从新到旧排序） */
  knownPaths?: string[]
  /** 本会话涉及过的其他工作目录（作为跨目录后缀搜索兜底） */
  extraDirs?: string[]
  /** 本会话写前快照列表（用于计算“本轮改动 / 会话改动”） */
  checkpoints?: Manifest[]
  /** 当前会话最新轮次号 */
  latestTurn?: number
  /** 本会话修改/新建过的文件列表（用于目录树修改标识） */
  modifiedFiles?: FsModifiedFile[]
}

export interface FsTreeEntryPayload {
  name: string
  path: string
  isDir: boolean
  ext: string
  changeSource?: 'task' | 'git'
  changeKind?: 'M' | 'A'
  changedCount?: number
  changeTurn?: number
  changeNote?: string
}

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

function normCmpPath(p: string): string {
  const s = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** 获取目标目录（含子目录）下的 Git 未提交改动文件，非 git 目录或超时时静默返回空表 */
async function collectGitModifiedInDir(targetDir: string): Promise<Map<string, { kind: 'M' | 'A'; path: string }>> {
  const out = new Map<string, { kind: 'M' | 'A'; path: string }>()
  try {
    const { stdout: topRaw } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: targetDir,
      timeout: 800,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    })
    const top = topRaw.trim()
    if (!top) return out
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], {
      cwd: targetDir,
      timeout: 1000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })
    if (!stdout) return out
    const parts = stdout.split('\0')
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i]
      if (!rec || rec.length < 4) continue
      const xy = rec.slice(0, 2)
      let rel = rec.slice(3)
      // 重命名/复制格式在 -z 下紧跟原路径，跳过下一条
      if (xy.includes('R') || xy.includes('C')) i++
      if (!rel || xy === '!!') continue
      if (xy.includes('D') && !xy.includes('A') && !xy.includes('M')) continue
      const abs = resolve(top, rel)
      const kind: 'M' | 'A' = xy === '??' || xy.includes('A') ? 'A' : 'M'
      out.set(normCmpPath(abs), { kind, path: abs })
    }
  } catch {
    /* 非 git 目录或超时，静默忽略 */
  }
  return out
}

export async function handleFsTree(
  cmd: Record<string, unknown>,
  rootDir: string,
  send: SendEvent,
  opts?: FsReadOptions,
): Promise<void> {
  const reqId = cmd.requestId ?? null
  const rawDir = typeof cmd.dir === 'string' && cmd.dir.trim() ? cmd.dir.trim() : rootDir
  const { drives, shortcuts } = await getDrivesAndShortcuts()

  if (rawDir === '__DRIVES__') {
    const entries: FsTreeEntryPayload[] = drives.map((d) => ({
      name: d,
      path: d,
      isDir: true,
      ext: '',
    }))
    send({
      type: 'fs-tree',
      requestId: reqId,
      dir: '__DRIVES__',
      root: rootDir,
      drives,
      shortcuts,
      entries,
    })
    return
  }

  const target = normalizeInputPath(rawDir, rootDir)

  try {
    const st = await stat(target)
    if (!st.isDirectory()) {
      send({
        type: 'fs-tree',
        requestId: reqId,
        dir: target,
        root: rootDir,
        drives,
        shortcuts,
        entries: [],
        error: '该路径不是文件夹',
      })
      return
    }
    const [items, gitModMap] = await Promise.all([
      readdir(target, { withFileTypes: true }),
      collectGitModifiedInDir(target),
    ])

    // 合并本会话任务修改与 Git 工作区修改（本会话任务修改优先）
    const taskModMap = new Map<string, FsModifiedFile>()
    for (const m of opts?.modifiedFiles ?? []) {
      if (!m.path) continue
      taskModMap.set(normCmpPath(m.path), m)
    }
    const taskKeys = [...taskModMap.keys()]
    const gitOnlyKeys = [...gitModMap.keys()].filter((k) => !taskModMap.has(k))

    const entries: FsTreeEntryPayload[] = []
    for (const e of items) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue
      const isDir = e.isDirectory()
      const fullPath = join(target, e.name)
      const cmpKey = normCmpPath(fullPath)
      const entry: FsTreeEntryPayload = {
        name: e.name,
        path: fullPath,
        isDir,
        ext: isDir ? '' : extname(e.name).toLowerCase(),
      }
      if (!isDir) {
        const tm = taskModMap.get(cmpKey)
        if (tm) {
          entry.changeSource = 'task'
          entry.changeKind = tm.kind
          if (tm.turn) entry.changeTurn = tm.turn
          if (tm.note) entry.changeNote = tm.note
        } else {
          const gm = gitModMap.get(cmpKey)
          if (gm) {
            entry.changeSource = 'git'
            entry.changeKind = gm.kind
            entry.changeNote = gm.kind === 'A' ? 'Git 新增文件（未提交）' : 'Git 未提交改动'
          }
        }
      } else {
        const prefix = `${cmpKey}/`
        let taskCount = 0
        for (const k of taskKeys) {
          if (k.startsWith(prefix)) taskCount++
        }
        if (taskCount > 0) {
          entry.changeSource = 'task'
          entry.changedCount = taskCount
          entry.changeNote = `含 ${taskCount} 个本任务修改的文件`
        } else {
          let gitCount = 0
          for (const k of gitOnlyKeys) {
            if (k.startsWith(prefix)) gitCount++
          }
          if (gitCount > 0) {
            entry.changeSource = 'git'
            entry.changedCount = gitCount
            entry.changeNote = `含 ${gitCount} 个 Git 未提交改动的文件`
          }
        }
      }
      entries.push(entry)
    }
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      const aDot = a.name.startsWith('.') ? 1 : 0
      const bDot = b.name.startsWith('.') ? 1 : 0
      if (aDot !== bDot) return aDot - bDot
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    send({ type: 'fs-tree', requestId: reqId, dir: target, root: rootDir, drives, shortcuts, entries })
  } catch (e) {
    send({
      type: 'fs-tree',
      requestId: reqId,
      dir: target,
      root: rootDir,
      drives,
      shortcuts,
      entries: [],
      error: (e as Error).message || '无法读取目录',
    })
  }
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/**
 * 在本会话访问/修改过的已知路径列表中按后缀或文件名查找真实文件，
 * 优先精确后缀匹配，其次纯文件名匹配（按列表顺序从新到旧）。
 */
export async function findFileInKnownPaths(rawPath: string, knownPaths?: string[]): Promise<string | null> {
  if (!knownPaths?.length) return null
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!norm) return null
  const ci = process.platform === 'win32'
  const want = ci ? norm.toLowerCase() : norm
  const wantSuffix = `/${want}`
  const wantBase = want.includes('/') ? want.slice(want.lastIndexOf('/') + 1) : want

  const baseMatches: string[] = []
  for (const p of knownPaths) {
    if (!p) continue
    const full = resolve(p)
    const pNorm = full.replace(/\\/g, '/')
    const pCmp = ci ? pNorm.toLowerCase() : pNorm
    if (pCmp === want || pCmp.endsWith(wantSuffix)) {
      try {
        const st = await stat(full)
        if (st.isFile()) return full
      } catch {
        /* 继续找下一个 */
      }
      continue
    }
    if (!want.includes('/')) {
      const b = basename(full)
      if ((ci ? b.toLowerCase() : b) === wantBase) baseMatches.push(full)
    }
  }
  for (const full of baseMatches) {
    try {
      const st = await stat(full)
      if (st.isFile()) return full
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 计算文件改动 diff：优先基于本会话写前快照（精确覆盖跨目录与非 git 文件），其次回退 git diff HEAD */
export async function computeFileDiff(
  targetPath: string,
  relPath: string,
  currentContent: string,
  opts?: FsReadOptions,
): Promise<FileDiffInfo | undefined> {
  // 1) 从本会话 checkpoints 计算「本轮改动 / 会话改动」
  const ckpts = opts?.checkpoints
  if (ckpts?.length) {
    const matched: Array<{ turn: number; entry: CheckpointEntry }> = []
    for (const m of ckpts) {
      for (const f of m.files) {
        if (!f.skipped && samePath(f.path, targetPath)) {
          matched.push({ turn: m.turn, entry: f })
        }
      }
    }
    if (matched.length > 0) {
      const targetTurn = Math.max(...matched.map((x) => x.turn))
      // 取该轮最早那份快照作为改前基准（与 undo 同口径）
      const firstInTurn = matched.find((x) => x.turn === targetTurn)?.entry
      if (firstInTurn) {
        let before = ''
        let okBefore = true
        if (firstInTurn.existed) {
          if (!firstInTurn.snapshot) {
            okBefore = false
          } else {
            try {
              before = (await readFile(firstInTurn.snapshot, 'utf8')).replace(/^\uFEFF/, '')
            } catch {
              okBefore = false
            }
          }
        }
        if (okBefore) {
          const r = unifiedDiff(before, currentContent, { path: relPath, context: 3, maxLines: 1200 })
          if (r.added > 0 || r.removed > 0) {
            const isLatestTurn = typeof opts?.latestTurn === 'number' && opts.latestTurn > 0 && targetTurn === opts.latestTurn
            return {
              label: isLatestTurn ? '本轮改动' : '会话改动',
              text: r.text,
              added: r.added,
              removed: r.removed,
              truncated: r.truncated,
              note: r.note,
            }
          }
        }
      }
    }
  }

  // 2) 回退：git diff HEAD（覆盖 shell 命令修改、历史快照已清理或 git 仓库内的未提交改动）
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--no-color', '-U3', 'HEAD', '--', targetPath], {
      cwd: dirname(targetPath),
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })
    const text = stdout.trimEnd()
    if (text) {
      let added = 0
      let removed = 0
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++
        else if (line.startsWith('-') && !line.startsWith('---')) removed++
      }
      if (added > 0 || removed > 0) {
        return { label: 'Git 改动', text, added, removed }
      }
    }
  } catch {
    /* 非 git 仓库或 git 不可用时静默跳过 */
  }
  return undefined
}

export async function handleFsRead(
  cmd: Record<string, unknown>,
  rootDir: string,
  send: SendEvent,
  opts?: FsReadOptions,
): Promise<void> {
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
      // 优先查本会话访问/修改过的其他目录文件，再查当前工作目录，最后查本会话涉及过的其他目录
      let found = await findFileInKnownPaths(rawPath, opts?.knownPaths)
      if (!found) found = await findFileBySuffix(rawPath, rootDir)
      if (!found && opts?.extraDirs?.length) {
        for (const extraDir of opts.extraDirs.slice(0, 6)) {
          if (samePath(extraDir, rootDir)) continue
          found = await findFileBySuffix(rawPath, extraDir)
          if (found) break
        }
      }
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
        error:
          code === 'ENOENT'
            ? `未在当前工作目录及本会话相关目录中找到文件：${rawPath}`
            : (e as Error).message || '读取文件失败',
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
    const diff = await computeFileDiff(target, relPath, content, opts)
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
      ...(diff ? { diff } : {}),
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
