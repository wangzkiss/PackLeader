/**
 * 记忆工具：
 *   - remember：把值得长期记住的事实写入项目记忆或全局偏好（支持分类、标签、关联路径与可选过期天数）
 *   - memory_search：混合检索（关键词 + 中文 bi-gram + 路径前缀 + 分类）全量项目记忆与全局偏好
 */

import {
  MEMORY_CATEGORIES,
  searchMemories,
  type MemoryCategory,
  type MemoryStore,
} from '../core/memory.ts'
import { needString, optNumber, optString, type Tool } from '../core/tools.ts'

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
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: '记忆分类：preference / architecture / gotcha / workflow / fact（可选）',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '检索标签（可选，如 ["build", "windows"]）',
        },
        related_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '关联的文件或目录前缀（可选，如 ["src/core/", "ui-web/"]）',
        },
        expires_days: {
          type: 'number',
          description: '可选过期天数（临时约束如发版冻结时使用；不填表示长期有效）',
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
      const rawCat = optString(args, 'category') as MemoryCategory | undefined
      const tags = Array.isArray(args.tags) ? (args.tags as unknown[]).map(String).filter(Boolean) : undefined
      const relatedPaths = Array.isArray(args.related_paths)
        ? (args.related_paths as unknown[]).map(String).filter(Boolean)
        : undefined
      const expDays = optNumber(args, 'expires_days')
      const expiresAt = expDays && expDays > 0 ? Date.now() + expDays * 86_400_000 : undefined
      const item = await target.add(text, {
        category: rawCat,
        tags,
        relatedPaths,
        expiresAt,
      })
      return {
        content: `记住了[${scopeLabel}${item.category ? `/${item.category}` : ''}] ${item.id}：${item.text}`,
        meta: { memoryId: item.id, scope: target.scope, category: item.category },
      }
    },
  }

  const memorySearch: Tool = {
    name: 'memory_search',
    description:
      '按关键词、文件路径或分类检索长期记忆（同时搜索当前项目记忆与全局个人偏好，支持中文模糊匹配并自动过滤已过期条目）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（可留空并配合 path/category 过滤）' },
        path: { type: 'string', description: '当前正在处理的文件或目录路径，用于命中关联记忆加权（可选）' },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: '按分类过滤（可选）',
        },
        limit: { type: 'integer', description: '最多返回几条，默认 10' },
      },
    },
    permission: 'read',
    async run(_ctx, args) {
      const query = String(args.query ?? '').trim()
      const pathHint = optString(args, 'path')
      const category = optString(args, 'category') as MemoryCategory | undefined
      const limit = Math.max(1, Math.min(30, optNumber(args, 'limit') ?? 10))
      const [proj, glob] = await Promise.all([store.all(), globalStore ? globalStore.all() : Promise.resolve([])])
      const hits = await searchMemories([...proj, ...glob], query, { path: pathHint, category, limit })
      if (!hits.length) {
        return { content: '未检索到匹配的历史记忆。' }
      }
      const lines = hits.map((h) => {
        const tag = h.item.scope === 'global' ? '全局' : '项目'
        const cat = h.item.category ? `/${h.item.category}` : ''
        return `- [${tag}${cat}] ${h.item.text}`
      })
      return { content: `命中 ${hits.length} 条历史记忆：\n${lines.join('\n')}` }
    },
  }

  return [remember, memorySearch]
}
