/**
 * tool_search：两级工具发现元工具。
 * 当注册表中存在延迟加载（tier='deferred'）的大型 MCP 或低频工具时自动暴露，
 * 模型按关键词检索后将命中工具单调追加进当前会话的可见工具集，显著降低每步 Schema Token 消耗。
 */

import type { Tool, ToolRegistry } from '../core/tools.ts'

export function createToolSearchTool(registry: ToolRegistry): Tool {
  return {
    name: 'tool_search',
    description:
      '从按需工具池（如大型外部 MCP 服务或低频专用工具）中按关键词搜索并激活所需工具。' +
      '激活后下一步即可直接调用这些工具。传 query="all" 可列出全部可用按需工具。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '工具名、服务名或功能关键词（如 "github issue" / "mcp:kite" / "all"）' },
        limit: { type: 'integer', description: '最多激活几个匹配工具，默认 8（上限 20）' },
      },
      required: ['query'],
    },
    permission: 'read',
    tier: 'core',
    isEnabled: () => registry.hasDeferred(),
    async run(ctx, args) {
      const query = String(args.query ?? '').trim()
      if (!query) return { content: '请提供搜索关键词 query', exitCode: 2 }
      const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
      const hits = registry.searchDeferred(query, limit)
      if (!hits.length) {
        return { content: `未在按需工具池中找到与 "${query}" 匹配的工具。可传 query="all" 查看完整清单。` }
      }
      ctx.activateTools?.(hits.map((t) => t.name))
      const lines = hits.map((t) => `- ${t.name}${t.category ? ` [${t.category}]` : ''}：${t.description.split('\n')[0]}`)
      return {
        content: `已激活 ${hits.length} 个按需工具（下一步可直接调用）：\n${lines.join('\n')}`,
        meta: { activated: hits.map((t) => t.name) },
      }
    },
  }
}
