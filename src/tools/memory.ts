/**
 * 记忆工具：让模型把值得长期记住的事写下来。
 *
 * 写的是 <数据目录>/memory/ 下的文件（不进用户仓库），所以权限按只读算——
 * 它不改用户的代码，只往 agent 自己的笔记本里添一行。
 * 支持两档作用域：
 *   - project（默认）：当前工作目录专属记忆（项目约定、构建命令、踩过的坑）
 *   - global：跨所有目录的个人偏好记忆（回答风格、代码习惯、个人禁忌）
 */

import type { MemoryStore } from '../core/memory.ts'
import { needString, optString, type Tool } from '../core/tools.ts'

export function createMemoryTools(store: MemoryStore, globalStore?: MemoryStore): Tool[] {
  const remember: Tool = {
    name: 'remember',
    description:
      '把一条值得长期记住的事实写进记忆（自动去重，不重复刷屏）。' +
      '默认 scope="project" 存入当前工作目录（项目约定/构建命令/踩过的坑/决策）；' +
      '若用户表达了跨项目的个人通用偏好/回答风格/长期禁忌，传 scope="global" 存入全局个人偏好（所有目录生效）。' +
      '一条只写一件事，写成一句陈述句，不要问用户要不要记。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记住的一句话，写成陈述句' },
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description: '记忆作用域：project（当前项目目录，默认）或 global（跨目录个人偏好）',
        },
      },
      required: ['text'],
    },
    permission: 'read',
    async run(_ctx, args) {
      const text = needString(args, 'text').trim()
      if (!text) return { content: '记忆内容为空，没有写入', exitCode: 1 }
      const rawScope = optString(args, 'scope')
      const target = rawScope === 'global' && globalStore ? globalStore : store
      const scopeLabel = target.scope === 'global' ? '全局偏好' : '项目记忆'
      const item = await target.add(text)
      return { content: `记住了[${scopeLabel}] ${item.id}：${item.text}`, meta: { memoryId: item.id, scope: target.scope } }
    },
  }
  return [remember]
}
