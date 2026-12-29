/**
 * Host 每日工作日报命令处理器（daily-report-list / daily-report-collect / daily-report-generate / daily-report-save）。
 */

import type { OpenAiClient } from '../../llm/openai.ts'
import type { SkillState } from '../../core/skills.ts'
import {
  collectDailySessions,
  fallbackBuildDailyReport,
  generateDailyReportWithLlm,
  listDailyReports,
  loadDailyReport,
  normalizeReportDate,
  saveDailyReport,
  type DailyReportConfig,
} from '../../core/daily-report.ts'
import type { SendEvent } from '../protocol.ts'

export interface DailyReportCommandCtx {
  dataDir: string
  getSkillState: () => SkillState | undefined
  createLlm: () => OpenAiClient
  getModelName: () => string
  send: SendEvent
}

function readConfig(st?: SkillState): DailyReportConfig {
  const c = st?.config ?? {}
  return {
    defaultTag: c.defaultTag,
    tagRules: c.tagRules,
    extraPrompt: c.extraPrompt,
  }
}

export async function handleDailyReportCommand(
  cmd: Record<string, unknown>,
  ctx: DailyReportCommandCtx,
): Promise<boolean> {
  const { dataDir, getSkillState, createLlm, getModelName, send } = ctx
  const reqId = cmd.requestId ?? null

  switch (cmd.cmd) {
    case 'daily-report-list': {
      try {
        const items = await listDailyReports(dataDir)
        send({ type: 'daily-report-list', requestId: reqId, ok: true, items })
      } catch (e) {
        send({ type: 'daily-report-list', requestId: reqId, ok: false, items: [], error: (e as Error).message })
      }
      return true
    }

    case 'daily-report-collect': {
      const date = normalizeReportDate(typeof cmd.date === 'string' ? cmd.date : undefined)
      try {
        const cfg = readConfig(getSkillState())
        const [{ sessions }, archived, archiveList] = await Promise.all([
          collectDailySessions(dataDir, date, { config: cfg }),
          loadDailyReport(dataDir, date),
          listDailyReports(dataDir),
        ])
        send({
          type: 'daily-report-collect',
          requestId: reqId,
          ok: true,
          date,
          sessions: sessions.map((s) => ({
            sessionId: s.sessionId,
            title: s.title,
            cwd: s.cwd,
            projectTag: s.projectTag,
            turnCount: s.turnCount,
            lastAt: s.lastAt,
            preview: s.excerpts[0]?.userText ?? '',
          })),
          savedReport: archived.exists ? archived.content : '',
          savedAt: archived.updatedAt ?? null,
          archives: archiveList,
          model: getModelName(),
        })
      } catch (e) {
        send({
          type: 'daily-report-collect',
          requestId: reqId,
          ok: false,
          date,
          sessions: [],
          error: (e as Error).message,
        })
      }
      return true
    }

    case 'daily-report-generate': {
      const date = normalizeReportDate(typeof cmd.date === 'string' ? cmd.date : undefined)
      const excludeSessionIds = Array.isArray(cmd.excludeSessionIds)
        ? cmd.excludeSessionIds.map((x) => String(x ?? '').trim()).filter(Boolean)
        : []
      const extraPrompt = typeof cmd.extraPrompt === 'string' ? cmd.extraPrompt.trim() : ''
      try {
        const baseCfg = readConfig(getSkillState())
        const cfg: DailyReportConfig = {
          ...baseCfg,
          ...(extraPrompt ? { extraPrompt: baseCfg.extraPrompt ? `${baseCfg.extraPrompt}\n${extraPrompt}` : extraPrompt } : {}),
        }
        const { sessions } = await collectDailySessions(dataDir, date, { config: cfg, excludeSessionIds })
        if (!sessions.length) {
          send({
            type: 'daily-report-generate',
            requestId: reqId,
            ok: false,
            date,
            error: `${date} 当天没有选中的历史对话记录`,
          })
          return true
        }
        let content = ''
        let fallbackUsed = false
        try {
          const llm = createLlm()
          content = await generateDailyReportWithLlm(llm, date, sessions, cfg)
        } catch (llmErr) {
          fallbackUsed = true
          content = fallbackBuildDailyReport(date, sessions)
          send({
            type: 'daily-report-generate',
            requestId: reqId,
            ok: true,
            date,
            content,
            sessionCount: sessions.length,
            fallbackUsed,
            warning: `模型调用失败（${(llmErr as Error).message}），已使用本地规则生成初稿`,
            model: getModelName(),
            archives: await listDailyReports(dataDir),
          })
          return true
        }
        await saveDailyReport(dataDir, date, content)
        const archives = await listDailyReports(dataDir)
        send({
          type: 'daily-report-generate',
          requestId: reqId,
          ok: true,
          date,
          content,
          sessionCount: sessions.length,
          fallbackUsed,
          model: getModelName(),
          archives,
        })
      } catch (e) {
        send({
          type: 'daily-report-generate',
          requestId: reqId,
          ok: false,
          date,
          error: (e as Error).message,
        })
      }
      return true
    }

    case 'daily-report-save': {
      const date = normalizeReportDate(typeof cmd.date === 'string' ? cmd.date : undefined)
      const content = String(cmd.content ?? '').trim()
      if (!content) {
        send({ type: 'daily-report-save', requestId: reqId, ok: false, date, error: '日报内容不能为空' })
        return true
      }
      try {
        await saveDailyReport(dataDir, date, content)
        const archives = await listDailyReports(dataDir)
        send({ type: 'daily-report-save', requestId: reqId, ok: true, date, content, archives })
      } catch (e) {
        send({ type: 'daily-report-save', requestId: reqId, ok: false, date, error: (e as Error).message })
      }
      return true
    }

    default:
      return false
  }
}
