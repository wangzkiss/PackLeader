/**
 * 原生只读 Git 工具集（git_status / git_diff / git_log / git_blame）：
 * 直接通过 execFile('git', ...) 执行，免审批（permission: 'read'），
 * 彻底绕开 Windows PowerShell 引号转义、编码和 stderr 假失败问题。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { needString, optNumber, optString, type Tool } from '../core/tools.ts'

const execFileAsync = promisify(execFile)

async function runGitCmd(cwd: string, args: string[], signal?: AbortSignal): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      signal,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    })
    const out = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim()
    return { ok: true, out: out || '（无输出）' }
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string }
    const msg = (err.stderr || err.stdout || err.message || 'git 执行失败').trim()
    return { ok: false, out: msg }
  }
}

export function createGitTools(root: string): Tool[] {
  const gitStatus: Tool = {
    name: 'git_status',
    description: '查看当前 Git 仓库的分支与工作区/暂存区变更状态（只读，免审批，绕开 shell 引号坑）。',
    parameters: {
      type: 'object',
      properties: {
        short: { type: 'boolean', description: '是否输出精简格式（-sb），默认 true' },
      },
    },
    permission: 'read',
    tier: 'core',
    category: 'git',
    async run(ctx, args) {
      const short = args.short !== false
      const r = await runGitCmd(root, short ? ['status', '-sb'] : ['status'], ctx.signal)
      return { content: r.out, exitCode: r.ok ? 0 : 1 }
    },
  }

  const gitDiff: Tool = {
    name: 'git_diff',
    description: '查看工作区或暂存区的 Git 改动 diff（只读，可限定路径、--staged 或 --stat）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '仅查看指定文件或目录的 diff（可选）' },
        staged: { type: 'boolean', description: 'true 查看暂存区（--cached），默认 false 看工作区' },
        stat: { type: 'boolean', description: '仅看增删行数统计（--stat），默认 false' },
        ref: { type: 'string', description: '对比指定 commit/分支（如 HEAD~1 或 main...HEAD，可选）' },
      },
    },
    permission: 'read',
    tier: 'core',
    category: 'git',
    async run(ctx, args) {
      const gitArgs = ['diff']
      if (args.staged === true) gitArgs.push('--cached')
      if (args.stat === true) gitArgs.push('--stat')
      const ref = optString(args, 'ref')
      if (ref) gitArgs.push(ref)
      const p = optString(args, 'path')
      if (p) gitArgs.push('--', p)
      const r = await runGitCmd(root, gitArgs, ctx.signal)
      return { content: r.out, exitCode: r.ok ? 0 : 1 }
    },
  }

  const gitLog: Tool = {
    name: 'git_log',
    description: '查看最近的 Git 提交历史（只读，可指定条数、文件路径或作者过滤）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '返回最近几条提交，默认 15（上限 100）' },
        path: { type: 'string', description: '仅看涉及该文件/目录的提交（可选）' },
        author: { type: 'string', description: '按作者过滤（可选）' },
        stat: { type: 'boolean', description: '是否附带文件改动统计，默认 false' },
      },
    },
    permission: 'read',
    tier: 'core',
    category: 'git',
    async run(ctx, args) {
      const limit = Math.max(1, Math.min(100, optNumber(args, 'limit') ?? 15))
      const gitArgs = ['log', `-n`, String(limit), args.stat === true ? '--stat' : '--oneline', '--decorate']
      const author = optString(args, 'author')
      if (author) gitArgs.push(`--author=${author}`)
      const p = optString(args, 'path')
      if (p) gitArgs.push('--', p)
      const r = await runGitCmd(root, gitArgs, ctx.signal)
      return { content: r.out, exitCode: r.ok ? 0 : 1 }
    },
  }

  const gitBlame: Tool = {
    name: 'git_blame',
    description: '查看指定文件某段行号的 Git 逐行作者与提交归属（只读）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（必填）' },
        start_line: { type: 'integer', description: '起始行号（1 起，可选）' },
        end_line: { type: 'integer', description: '结束行号（可选）' },
      },
      required: ['path'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'git',
    keywords: ['git', 'blame', 'author', 'history'],
    async run(ctx, args) {
      const p = needString(args, 'path')
      const start = optNumber(args, 'start_line')
      const end = optNumber(args, 'end_line')
      const gitArgs = ['blame', '--date=short']
      if (start && start > 0) {
        gitArgs.push('-L', `${start},${end && end >= start ? end : start + 40}`)
      }
      gitArgs.push('--', p)
      const r = await runGitCmd(root, gitArgs, ctx.signal)
      return { content: r.out, exitCode: r.ok ? 0 : 1 }
    },
  }

  return [gitStatus, gitDiff, gitLog, gitBlame]
}
