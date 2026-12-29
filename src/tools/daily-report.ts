/**
 * 内置「每日工作日报」AI 工具（daily_report）：
 *   - action=collect：采集指定日期（默认今天）的全部历史对话摘要，供模型直接汇总为日报
 *   - action=list：列出已归档的历史日报日期清单
 *   - action=read：读取指定日期已保存的日报内容
 *   - action=save：将整理好的日报正文归档保存到 <dataDir>/daily-reports/YYYY-MM-DD.md
 */

import type { Tool } from '../core/tools.ts'
import type { SkillState } from '../core/skills.ts'
import {
  collectDailySessions,
  formatDigestForPrompt,
  listDailyReports,
  loadDailyReport,
  normalizeReportDate,
  saveDailyReport,
  shortDateLabel,
  type DailyReportConfig,
} from '../core/daily-report.ts'

export function createDailyReportTool(opts: {
  dataDir: string
  getSkillConfig?: () => SkillState | undefined
}): Tool {
  const { dataDir, getSkillConfig } = opts
  return {
    name: 'daily_report',
    description:
      '每日工作日报工具：采集指定日期（默认今天）的所有历史对话记录，或读写/归档每日工作日报。' +
      '当用户要求写今日日报/工作总结时，先调 action=collect 获取当天所有历史对话摘要，再严格按「MM-DD\\n1、【项目名】工作内容；」格式列表输出。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['collect', 'list', 'read', 'save'],
          description: 'collect=采集某天历史对话摘要；list=查看历史日报；read=读取某天已保存日报；save=保存归档日报',
        },
        date: {
          type: 'string',
          description: '日期 YYYY-MM-DD，默认今天',
        },
        content: {
          type: 'string',
          description: 'action=save 时要保存的日报正文',
        },
      },
      required: ['action'],
    },
    permission: 'read',
    async run(_ctx, rawArgs) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
      const action = String(args.action ?? 'collect')
      const date = normalizeReportDate(typeof args.date === 'string' ? args.date : undefined)
      const rawCfg = getSkillConfig?.()?.config ?? {}
      const cfg: DailyReportConfig = {
        defaultTag: rawCfg.defaultTag,
        tagRules: rawCfg.tagRules,
        extraPrompt: rawCfg.extraPrompt,
      }

      if (action === 'collect') {
        const { sessions } = await collectDailySessions(dataDir, date, { config: cfg })
        if (!sessions.length) {
          return { ok: true, content: `${date} 当天暂无历史对话记录。` }
        }
        const mmdd = shortDateLabel(date)
        const digestText = formatDigestForPrompt(date, sessions)
        const hint = [
          `请将以上 ${date} 的对话汇总为如下固定格式的工作日报：`,
          mmdd,
          '1、【项目名】具体完成的工作内容；',
          '2、【项目名】具体完成的工作内容',
          ...(cfg.extraPrompt ? [`用户补充要求：${cfg.extraPrompt}`] : []),
        ].join('\n')
        return { ok: true, content: `${digestText}\n\n---\n${hint}` }
      }

      if (action === 'list') {
        const items = await listDailyReports(dataDir)
        if (!items.length) return { ok: true, content: '暂无已归档的历史日报。' }
        const lines = items.map((it) => `- ${it.date}（${it.lineCount} 条）：${it.preview}`)
        return { ok: true, content: lines.join('\n') }
      }

      if (action === 'read') {
        const r = await loadDailyReport(dataDir, date)
        if (!r.exists) return { ok: true, content: `${date} 尚未保存日报。` }
        return { ok: true, content: r.content }
      }

      if (action === 'save') {
        const content = String(args.content ?? '').trim()
        if (!content) return { ok: false, content: 'content 不能为空' }
        const file = await saveDailyReport(dataDir, date, content)
        return { ok: true, content: `已归档 ${date} 工作日报 → ${file}` }
      }

      return { ok: false, content: `未知 action: ${action}` }
    },
  }
}
