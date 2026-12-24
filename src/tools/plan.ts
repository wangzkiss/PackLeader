/**
 * plan_write：在 Plan Mode（或复杂任务规划阶段）输出并落盘结构化执行计划，
 * 不修改用户代码仓库，供用户审阅确认后再切换执行。
 */

import { savePlan } from '../core/plan.ts'
import { needString, optString, type Tool } from '../core/tools.ts'

export function createPlanTools(dataDir?: string): Tool[] {
  if (!dataDir) return []
  const planWrite: Tool = {
    name: 'plan_write',
    description:
      '在计划模式（plan）或大型重构前，将结构化实施方案落盘（不改用户仓库代码），供用户审阅与一键批准执行。' +
      '包含标题、目标、涉及文件、有序执行步骤、风险与验证方案。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '计划标题（简明概括任务）' },
        goal: { type: 'string', description: '核心目标与预期结果' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '预计新增或修改的文件路径列表',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: '3~10 条有序执行步骤（每条一句话，可直接转为 Todo）',
        },
        risks: {
          type: 'array',
          items: { type: 'string' },
          description: '潜在风险、边界条件与回滚策略（可选）',
        },
        verification: { type: 'string', description: '改完后的验证命令或检查标准（可选）' },
      },
      required: ['title', 'goal', 'steps'],
    },
    permission: 'read',
    tier: 'core',
    async run(ctx, args) {
      const title = needString(args, 'title').trim()
      const goal = needString(args, 'goal').trim()
      const steps = Array.isArray(args.steps)
        ? (args.steps as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      if (!steps.length) return { content: 'steps 不能为空，请至少列出 1 条具体执行步骤', exitCode: 2 }
      const files = Array.isArray(args.files)
        ? (args.files as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      const risks = Array.isArray(args.risks)
        ? (args.risks as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
        : undefined
      const verification = optString(args, 'verification')
      const sessionId = ctx.sessionId || 'default'
      const saved = await savePlan(dataDir, {
        sessionId,
        title,
        goal,
        files,
        steps,
        ...(risks?.length ? { risks } : {}),
        ...(verification ? { verification } : {}),
      })
      return {
        content:
          `已生成执行计划《${title}》（共 ${steps.length} 步，涉及 ${files.length} 个文件），落盘至 ${saved.mdPath}。\n` +
          '请等待用户审阅确认；用户批准后将自动切换至执行模式。',
        data: { kind: 'plan', plan: saved.plan, mdPath: saved.mdPath },
        meta: { mdPath: saved.mdPath, steps: steps.length },
      }
    },
  }
  return [planWrite]
}
