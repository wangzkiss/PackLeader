/**
 * Host 网文工程看板命令处理器（novel-status / novel-chapter / novel-next / novel-check / novel-export）。
 * 支持同一对话工作目录下多部小说同时编写，以及跨对话自动发现全部本地创作工程。
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import {
  checkAllChapters,
  discoverNovelProjects,
  exportNovel,
  getNovelStatus,
  listChapters,
  readMeta,
  readChapter,
  resolveNovelDir,
  type NovelProjectSummary,
} from '../../core/novel.ts'
import { Session } from '../../core/session.ts'
import type { SkillState } from '../../core/skills.ts'
import type { SendEvent } from '../protocol.ts'

export interface NovelCommandCtx {
  root: string
  dataDir: string
  skillStates: Record<string, SkillState> | undefined
  session: Session
  isSessionRunning: (sid: string) => boolean
  startTurn: (targetSession: Session, text: string, paths: string[]) => void
  getActiveNovelDir?: () => string | null
  setActiveNovelDir?: (dir: string | null) => void
  getDefaultNovelRoot?: () => string
  send: SendEvent
}

interface KnownNovelRecord {
  novelDir: string
  updatedAt: number
}

async function loadKnownNovelDirs(dataDir: string): Promise<KnownNovelRecord[]> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'novel-projects.json'), 'utf8')) as unknown
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (x): x is KnownNovelRecord =>
        Boolean(x) && typeof (x as KnownNovelRecord).novelDir === 'string' && typeof (x as KnownNovelRecord).updatedAt === 'number',
    )
  } catch {
    return []
  }
}

export async function rememberNovelDir(dataDir: string, novelDir: string): Promise<void> {
  try {
    const abs = resolve(novelDir)
    const prev = await loadKnownNovelDirs(dataDir)
    const next: KnownNovelRecord[] = [
      { novelDir: abs, updatedAt: Date.now() },
      ...prev.filter((x) => resolve(x.novelDir).toLowerCase() !== abs.toLowerCase()),
    ].slice(0, 30)
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'novel-projects.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

function hasNovelMeta(dir: string): boolean {
  return Boolean(dir) && existsSync(join(dir, 'novel.json'))
}

/** 汇总当前工作目录 + 默认写作工程目录 + 历史记录 + 历史会话中全部存在的本地小说工程（支持同目录多部并行） */
export async function discoverAllLocalNovelProjects(
  root: string,
  dataDir: string,
  subDir: string,
  activeNovelDir?: string | null,
  defaultNovelRoot?: string,
): Promise<NovelProjectSummary[]> {
  const seen = new Set<string>()
  const out: NovelProjectSummary[] = []
  const absRoot = resolve(root)

  const addSummary = (p: NovelProjectSummary) => {
    const key = resolve(p.novelDir).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(p)
  }

  // 1) 优先扫描当前工作目录下的全部小说工程（含 <root>/novel 与 <root>/novel/<book>/ 多部并行）
  const cwdProjects = await discoverNovelProjects(absRoot, subDir || 'novel')
  for (const p of cwdProjects) addSummary(p)

  // 1.5) 扫描云同步配置的「默认写作工程目录」下的全部小说工程
  if (defaultNovelRoot?.trim()) {
    const defProjects = await discoverNovelProjects(resolve(defaultNovelRoot.trim()), '.')
    for (const p of defProjects) addSummary(p)
  }

  // 2) 收集额外候选目录（当前活跃目录、持久化索引、历史会话 cwd）
  const extraDirs: string[] = []
  const pushExtra = (d?: string | null) => {
    if (!d) return
    const abs = resolve(d)
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    extraDirs.push(abs)
  }
  if (activeNovelDir) pushExtra(activeNovelDir)
  for (const rec of await loadKnownNovelDirs(dataDir)) pushExtra(rec.novelDir)
  try {
    const sessions = await Session.list(dataDir)
    for (const s of sessions) {
      if (!s.cwd) continue
      for (const p of await discoverNovelProjects(s.cwd, subDir || 'novel')) {
        addSummary(p)
      }
    }
  } catch {
    /* ignore */
  }

  for (const dir of extraDirs) {
    const key = dir.toLowerCase()
    if (seen.has(key) || !hasNovelMeta(dir)) continue
    try {
      const meta = await readMeta(dir)
      if (!meta) continue
      const chs = await listChapters(dir)
      const totalWords = chs.reduce((acc, c) => acc + c.words, 0)
      let updatedAt = meta.updatedAt || meta.createdAt || 0
      try {
        const st = await stat(join(dir, 'novel.json'))
        updatedAt = Math.max(updatedAt, Math.round(st.mtimeMs))
      } catch {
        /* ignore */
      }
      const rel = relative(absRoot, dir).replace(/\\/g, '/')
      addSummary({
        novelDir: dir,
        relDir: rel && !rel.startsWith('..') ? rel : dir,
        title: meta.title || '未命名工程',
        chapterCount: chs.length,
        totalWords,
        currentVolume: meta.currentVolume,
        currentChapter: meta.currentChapter,
        updatedAt,
      })
    } catch {
      /* ignore */
    }
  }

  const absRootLower = absRoot.toLowerCase()
  const activeLower = activeNovelDir ? resolve(activeNovelDir).toLowerCase() : ''
  const scoreOf = (p: NovelProjectSummary): number => {
    const dirLower = resolve(p.novelDir).toLowerCase()
    const inCwd = dirLower === absRootLower || dirLower.startsWith(`${absRootLower}\\`) || dirLower.startsWith(`${absRootLower}/`)
    const isActive = Boolean(activeLower && dirLower === activeLower)
    return (inCwd ? 4 : 0) + (isActive ? 2 : 0)
  }

  // 同一部书若在多个历史目录存在旧副本，按「当前工作目录 > 当前活跃 > 章节更多 > 更新时间最新」保留唯一一份，避免重复展示
  out.sort((a, b) => {
    const sDiff = scoreOf(b) - scoreOf(a)
    if (sDiff !== 0) return sDiff
    if (b.chapterCount !== a.chapterCount) return b.chapterCount - a.chapterCount
    return b.updatedAt - a.updatedAt
  })

  const seenTitle = new Set<string>()
  const deduped: NovelProjectSummary[] = []
  for (const p of out) {
    const tKey = p.title.trim().toLowerCase()
    if (tKey && seenTitle.has(tKey)) continue
    if (tKey) seenTitle.add(tKey)
    deduped.push(p)
  }
  deduped.sort((a, b) => b.updatedAt - a.updatedAt)
  return deduped
}

/**
 * 解析当前应展示/操作的创作工程目录：
 *   1. 若显式指定了 preferredDir 且存在 novel.json，直接使用并记住；
 *   2. 否则优先使用当前活跃工程 / 当前工作目录下最近更新的工程 / 历史记录中最近更新的工程。
 */
export async function resolveEffectiveNovelDir(
  root: string,
  dataDir: string,
  subDir: string,
  activeNovelDir?: string | null,
  preferredDir?: string | null,
  defaultNovelRoot?: string,
): Promise<string> {
  if (preferredDir && hasNovelMeta(preferredDir)) {
    const abs = resolve(preferredDir)
    await rememberNovelDir(dataDir, abs)
    return abs
  }
  if (activeNovelDir && hasNovelMeta(activeNovelDir)) {
    return resolve(activeNovelDir)
  }

  const all = await discoverAllLocalNovelProjects(root, dataDir, subDir, activeNovelDir, defaultNovelRoot)
  if (all.length > 0) {
    // 优先选当前工作目录内最近更新的工程
    const absRoot = resolve(root).toLowerCase()
    const inCwd = all.find((p) => resolve(p.novelDir).toLowerCase().startsWith(absRoot))
    const best = inCwd ?? all[0]!
    await rememberNovelDir(dataDir, best.novelDir)
    return best.novelDir
  }
  return resolveNovelDir(root, subDir || 'novel')
}

export async function handleNovelCommand(
  cmd: Record<string, unknown>,
  ctx: NovelCommandCtx,
): Promise<boolean> {
  const { root, dataDir, skillStates, session, isSessionRunning, startTurn, getActiveNovelDir, setActiveNovelDir, getDefaultNovelRoot, send } = ctx
  const reqId = cmd.requestId ?? null
  const subDir = skillStates?.novel?.config?.dir || 'novel'
  const requestedDir = typeof cmd.novelDir === 'string' && cmd.novelDir.trim() ? cmd.novelDir.trim() : null
  const defaultNovelRoot = getDefaultNovelRoot?.() || ''

  const pickNovelDir = async (): Promise<string> => {
    const dir = await resolveEffectiveNovelDir(root, dataDir, subDir, getActiveNovelDir?.(), requestedDir, defaultNovelRoot)
    if (hasNovelMeta(dir)) setActiveNovelDir?.(dir)
    return dir
  }

  switch (cmd.cmd) {
    case 'novel-status': {
      try {
        const dir = await pickNovelDir()
        const [report, projects] = await Promise.all([
          getNovelStatus(dir),
          discoverAllLocalNovelProjects(root, dataDir, subDir, dir, defaultNovelRoot),
        ])
        send({
          type: 'novel-status',
          requestId: reqId,
          enabled: skillStates?.novel?.enabled === true,
          report,
          projects,
        })
      } catch (e) {
        send({
          type: 'novel-status',
          requestId: reqId,
          enabled: skillStates?.novel?.enabled === true,
          error: (e as Error).message,
        })
      }
      return true
    }
    case 'novel-chapter': {
      const ch = Number(cmd.chapter ?? 0)
      try {
        const dir = await pickNovelDir()
        const content = ch > 0 ? await readChapter(dir, ch) : '缺少章节号'
        send({ type: 'novel-chapter', requestId: reqId, chapter: ch, content })
      } catch (e) {
        send({ type: 'novel-chapter', requestId: reqId, chapter: ch, content: '', error: (e as Error).message })
      }
      return true
    }
    case 'novel-next': {
      try {
        if (isSessionRunning(session.id)) {
          send({ type: 'error', message: '当前对话正在运行中，请等本轮结束或先停止后再续写下一章' })
          return true
        }
        const dir = await pickNovelDir()
        const rep = await getNovelStatus(dir)
        if (!rep.exists || !rep.meta) {
          send({ type: 'error', message: '当前工作目录尚未初始化小说工程' })
          return true
        }
        const nextChapter = (rep.meta.currentChapter ?? 0) + 1
        const rel = relative(resolve(root), resolve(dir)).replace(/\\/g, '/')
        const dirArg = rel && !rel.startsWith('..') ? `, dir="${rel}"` : `, book="${rep.meta.title}"`
        const prompt = `请按 novel 工程续写《${rep.meta.title}》第 ${nextChapter} 章：先调 novel(action=status${dirArg}) 与 novel(action=context_pack, chapter=${nextChapter}${dirArg})，确认章纲后写正文并完成检查与提交。`
        startTurn(session, prompt, [])
      } catch (e) {
        send({ type: 'error', message: `启动下一章失败：${(e as Error).message}` })
      }
      return true
    }
    case 'novel-check': {
      try {
        const dir = await pickNovelDir()
        const res = await checkAllChapters(dir)
        send({ type: 'novel-check', requestId: reqId, checked: res.checked, issues: res.issues })
      } catch (e) {
        send({ type: 'novel-check', requestId: reqId, checked: 0, issues: [], error: (e as Error).message })
      }
      return true
    }
    case 'novel-export': {
      const fmt = cmd.format === 'txt' ? 'txt' : 'md'
      try {
        const dir = await pickNovelDir()
        const res = await exportNovel(dir, fmt)
        send({ type: 'novel-export', requestId: reqId, ...res, format: fmt })
      } catch (e) {
        send({ type: 'novel-export', requestId: reqId, error: (e as Error).message })
      }
      return true
    }
    default:
      return false
  }
}
