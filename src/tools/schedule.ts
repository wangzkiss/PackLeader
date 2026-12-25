/**
 * 定时任务调度工具（schedule_list / schedule_add / schedule_remove）：
 * 管理持久化的 5 字段 Cron 定时巡检任务（<dataDir>/schedules.json）。
 */

import type { TaskScheduler } from '../core/scheduler.ts'
import { needString, optString, type Tool } from '../core/tools.ts'

export function createScheduleTools(scheduler: TaskScheduler): Tool[] {
  const list: Tool = {
    name: 'schedule_list',
    description: '列出当前已配置的 Cron 定时任务（包含 ID、名称、Cron 表达式、工作目录、启用状态与上次触发时间）。',
    parameters: { type: 'object', properties: {} },
    permission: 'read',
    tier: 'deferred',
    category: 'schedule',
    keywords: ['schedule', 'cron', 'timer', '定时', '巡检'],
    async run() {
      const items = scheduler.list()
      if (!items.length) return { content: '当前没有配置任何定时任务。' }
      const lines = items.map((t) => {
        const last = t.lastRunAt ? new Date(t.lastRunAt).toLocaleString('zh-CN', { hour12: false }) : '尚未触发'
        return `- [${t.id}] ${t.name} | cron="${t.cron}" | mode=${t.mode ?? 'read-only'} | ${t.enabled ? '启用' : '停用'} | cwd=${t.cwd} | 上次=${last}\n  提示词：${t.prompt.slice(0, 120)}`
      })
      return { content: `定时任务清单（共 ${items.length} 条）：\n${lines.join('\n')}` }
    },
  }

  const add: Tool = {
    name: 'schedule_add',
    description: '新增一条标准 5 字段 Cron 定时任务（分 时 日 月 周），到期时由常驻宿主自动创建巡检任务。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '任务名称（如“每日日志巡检”）' },
        cron: { type: 'string', description: '标准 5 字段 Cron 表达式，如 "0 9 * * 1-5" 或 "*/30 * * * *"' },
        prompt: { type: 'string', description: '定时触发时要执行的完整指令' },
        cwd: { type: 'string', description: '可选：执行工作目录，默认当前工作区' },
        mode: {
          type: 'string',
          enum: ['read-only', 'full', 'guarded'],
          description: '可选：执行权限档，默认 read-only（安全巡检不会卡审批）；信任的自动修复任务可设 full',
        },
      },
      required: ['name', 'cron', 'prompt'],
    },
    permission: 'write',
    tier: 'deferred',
    category: 'schedule',
    keywords: ['schedule', 'cron', 'add', '定时'],
    async run(ctx, args) {
      const name = needString(args, 'name')
      const cron = needString(args, 'cron')
      const prompt = needString(args, 'prompt')
      const cwd = optString(args, 'cwd') || ctx.root
      const rawMode = optString(args, 'mode')
      const mode = rawMode === 'full' || rawMode === 'guarded' || rawMode === 'read-only' ? rawMode : 'read-only'
      const created = await scheduler.add({ name, cron, prompt, cwd, mode })
      return {
        content: `已创建定时任务 [${created.id}] ${created.name}（cron="${created.cron}"，mode=${created.mode}，cwd=${created.cwd}）`,
      }
    },
  }

  const remove: Tool = {
    name: 'schedule_remove',
    description: '按 ID 删除一条已配置的 Cron 定时任务。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '定时任务 ID（如 sch-…）' },
      },
      required: ['id'],
    },
    permission: 'write',
    tier: 'deferred',
    category: 'schedule',
    keywords: ['schedule', 'cron', 'remove', 'delete', '定时'],
    async run(_ctx, args) {
      const id = needString(args, 'id')
      const ok = await scheduler.remove(id)
      return { content: ok ? `已删除定时任务 ${id}` : `未找到定时任务 ${id}`, exitCode: ok ? 0 : 1 }
    },
  }

  return [list, add, remove]
}
