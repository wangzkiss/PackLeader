/**
 * Host 网文工程看板命令处理器（novel-status / novel-chapter / novel-next / novel-check / novel-export）。
 */

import { checkAllChapters, exportNovel, getNovelStatus, readChapter, resolveNovelDir } from '../../core/novel.ts'
import type { Session } from '../../core/session.ts'
import type { SkillState } from '../../core/skills.ts'
import type { SendEvent } from '../protocol.ts'

export interface NovelCommandCtx {
  root: string
  skillStates: Record<string, SkillState> | undefined
  session: Session
  isSessionRunning: (sid: string) => boolean
  startTurn: (targetSession: Session, text: string, paths: string[]) => void
  send: SendEvent
}

export async function handleNovelCommand(
  cmd: Record<string, unknown>,
  ctx: NovelCommandCtx,
): Promise<boolean> {
  const { root, skillStates, session, isSessionRunning, startTurn, send } = ctx
  const reqId = cmd.requestId ?? null
  const novelDir = () => resolveNovelDir(root, skillStates?.novel?.config?.dir || 'novel')

  switch (cmd.cmd) {
    case 'novel-status': {
      try {
        const report = await getNovelStatus(novelDir())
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
        const content = ch > 0 ? await readChapter(novelDir(), ch) : '缺少章节号'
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
        const rep = await getNovelStatus(novelDir())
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
        const res = await checkAllChapters(novelDir())
        send({ type: 'novel-check', requestId: reqId, checked: res.checked, issues: res.issues })
      } catch (e) {
        send({ type: 'novel-check', requestId: reqId, checked: 0, issues: [], error: (e as Error).message })
      }
      return true
    }
    case 'novel-export': {
      const fmt = cmd.format === 'txt' ? 'txt' : 'md'
      try {
        const res = await exportNovel(novelDir(), fmt)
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
