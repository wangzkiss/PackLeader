/**
 * LSP 语义代码导航工具（lsp_diagnostics / lsp_definition / lsp_references / lsp_hover）：
 * 默认归入 tier='deferred' 且仅在本机探测到可用 Language Server 时启用，零开销优雅降级。
 */

import { isAbsolute, relative, resolve } from 'node:path'
import { LspManager, type LspServerSpec } from '../core/lsp.ts'
import { needString, optNumber, type Tool } from '../core/tools.ts'

export function createLspTools(root: string, opts?: { customSpecs?: LspServerSpec[]; manager?: LspManager }): Tool[] {
  const manager = opts?.manager ?? new LspManager(root, opts?.customSpecs)
  const abs = (p: string) => (isAbsolute(p) ? resolve(p) : resolve(root, p))
  const rel = (p: string) => relative(root, p).replace(/\\/g, '/') || p
  const enabled = () => manager.hasAnyServer()

  const diagnostics: Tool = {
    name: 'lsp_diagnostics',
    description: '通过本机 Language Server 获取指定源码文件的编译/类型诊断错误与警告（毫秒级反馈）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '源码文件路径' },
      },
      required: ['path'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'lsp',
    keywords: ['lsp', 'diagnostics', 'typecheck', 'error', 'lint'],
    isEnabled: enabled,
    async run(_ctx, args) {
      const file = abs(needString(args, 'path'))
      const client = manager.clientForFile(file)
      if (!client) return { content: `未找到适配 ${rel(file)} 的本机 Language Server`, exitCode: 1 }
      const list = await client.getDiagnostics(file)
      if (!list.length) return { content: `${rel(file)}：0 条诊断问题（类型检查通过）` }
      const lines = list.map((d) => `[${d.severity.toUpperCase()}] ${rel(d.file)}:${d.line}:${d.col} ${d.message}`)
      return { content: lines.join('\n') }
    },
  }

  const definition: Tool = {
    name: 'lsp_definition',
    description: '跳转到指定文件某行某列符号的定义位置（基于本机 Language Server）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '源码文件路径' },
        line: { type: 'integer', description: '行号（1 起）' },
        col: { type: 'integer', description: '列号（1 起）' },
      },
      required: ['path', 'line', 'col'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'lsp',
    keywords: ['lsp', 'definition', 'goto', 'symbol'],
    isEnabled: enabled,
    async run(_ctx, args) {
      const file = abs(needString(args, 'path'))
      const line = optNumber(args, 'line') ?? 1
      const col = optNumber(args, 'col') ?? 1
      const client = manager.clientForFile(file)
      if (!client) return { content: `未找到适配 ${rel(file)} 的本机 Language Server`, exitCode: 1 }
      const locs = await client.definition(file, line, col)
      if (!locs.length) return { content: '未找到符号定义' }
      return { content: locs.map((l) => `${rel(l.file)}:${l.line}:${l.col}`).join('\n') }
    },
  }

  const references: Tool = {
    name: 'lsp_references',
    description: '查找指定文件某行某列符号在全仓的所有引用位置（基于本机 Language Server）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '源码文件路径' },
        line: { type: 'integer', description: '行号（1 起）' },
        col: { type: 'integer', description: '列号（1 起）' },
      },
      required: ['path', 'line', 'col'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'lsp',
    keywords: ['lsp', 'references', 'usages', 'symbol'],
    isEnabled: enabled,
    async run(_ctx, args) {
      const file = abs(needString(args, 'path'))
      const line = optNumber(args, 'line') ?? 1
      const col = optNumber(args, 'col') ?? 1
      const client = manager.clientForFile(file)
      if (!client) return { content: `未找到适配 ${rel(file)} 的本机 Language Server`, exitCode: 1 }
      const locs = await client.references(file, line, col)
      if (!locs.length) return { content: '未找到符号引用' }
      return { content: locs.map((l) => `${rel(l.file)}:${l.line}:${l.col}`).join('\n') }
    },
  }

  const hover: Tool = {
    name: 'lsp_hover',
    description: '获取指定文件某行某列符号的类型签名与文档说明（基于本机 Language Server）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '源码文件路径' },
        line: { type: 'integer', description: '行号（1 起）' },
        col: { type: 'integer', description: '列号（1 起）' },
      },
      required: ['path', 'line', 'col'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'lsp',
    keywords: ['lsp', 'hover', 'type', 'signature'],
    isEnabled: enabled,
    async run(_ctx, args) {
      const file = abs(needString(args, 'path'))
      const line = optNumber(args, 'line') ?? 1
      const col = optNumber(args, 'col') ?? 1
      const client = manager.clientForFile(file)
      if (!client) return { content: `未找到适配 ${rel(file)} 的本机 Language Server`, exitCode: 1 }
      const text = await client.hover(file, line, col)
      return { content: text || '（无类型悬停信息）' }
    },
  }

  return [diagnostics, definition, references, hover]
}
