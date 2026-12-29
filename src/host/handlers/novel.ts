/**
 * Host 网文工程看板命令处理器（novel-status / novel-chapter / novel-next / novel-check / novel-export）。
 * 支持跨对话自动发现本地已有创作工程（优先当前工作目录，其次持久化索引与历史会话目录）。
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkAllChapters, exportNovel, getNovelStatus, readChapter, resolveNovelDir } from '../../core/novel.ts'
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

async function rememberNovelDir(dataDir: string, novelDir: string): Promise<void> {
  try {
    const abs = resolve(novelDir)
    const prev = await loadKnownNovelDirs(dataDir)
    const next: KnownNovelRecord[] = [
      { novelDir: abs, updatedAt: Date.now() },
      ...prev.filter((x) => resolve(x.novelDir).toLowerCase() !== abs.toLowerCase()),
    ].slice(0, 20)
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'novel-projects.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

function hasNovelMeta(dir: string): boolean {
  return Boolean(dir) && existsSync(join(dir, 'novel.json'))
}

/**
 * 解析当前应展示/操作的创作工程目录：
 *   1. 当前会话工作目录 `<root>/<subDir>` 下若存在 `novel.json`，优先使用并记住；
 *   2. 否则从本次运行已打开目录、持久化索引 `<dataDir>/novel-projects.json`、历史会话的 `cwd` 中自动发现最近更新的本地工程。
 */
export async function resolveEffectiveNovelDir(
  root: string,
  dataDir: string,
  subDir: string,
  activeNovelDir?: string | null,
): Promise<string> {
  const localDir = resolveNovelDir(root, subDir || 'novel')
  if (hasNovelMeta(localDir)) {
    await rememberNovelDir(dataDir, localDir)
    return localDir
  }

  const seen = new Set<string>()
  const candidates: string[] = []
  const pushCand = (d: string | null | undefined) => {
    if (!d) return
    const abs = resolve(d)
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(abs)
  }

  if (activeNovelDir) pushCand(activeNovelDir)
  const known = await loadKnownNovelDirs(dataDir)
  for (const rec of known) pushCand(rec.novelDir)

  try {
    const sessions = await Session.list(dataDir)
    for (const s of sessions) {
      if (!s.cwd) continue
      pushCand(resolveNovelDir(s.cwd, subDir || 'novel'))
      if (subDir && subDir !== 'novel') pushCand(resolveNovelDir(s.cwd, 'novel'))
    }
  } catch {
    /* ignore */
  }

  let bestDir: string | null = null
  let bestMtime = -1
  for (const cand of candidates) {
    if (!hasNovelMeta(cand)) continue
    try {
      const st = await stat(join(cand, 'novel.json'))
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs
        bestDir = cand
      }
    } catch {
      if (!bestDir) bestDir = cand
    }
  }

  if (bestDir) {
    await rememberNovelDir(dataDir, bestDir)
    return bestDir
  }
  return localDir
}

export async function handleNovelCommand(
  cmd: Record<string, unknown>,
  ctx: NovelCommandCtx,
): Promise<boolean> {
  const { root, dataDir, skillStates, session, isSessionRunning, startTurn, getActiveNovelDir, setActiveNovelDir, send } = ctx
  const reqId = cmd.requestId ?? null
  const subDir = skillStates?.novel?.config?.dir || 'novel'
  const pickNovelDir = async (): Promise<string> => {
    const dir = await resolveEffectiveNovelDir(root, dataDir, subDir, getActiveNovelDir?.())
    if (hasNovelMeta(dir)) setActiveNovelDir?.(dir)
    return dir
  }

  switch (cmd.cmd) {
    case 'novel-status': {
      try {
        const dir = await pickNovelDir()
        const report = await getNovelStatus(dir)
        send({
          type: 'novel-status',
          requestId: reqId,
          enabled: skillStates?.novel?.enabled === true,
          report,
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
        const prompt = `请按 novel 工程续写《${rep.meta.title}》第 ${nextChapter} 章：先调 novel(action=status) 与 novel(action=context_pack, chapter=${nextChapter})，确认章纲后写正文并完成检查与提交。`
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
