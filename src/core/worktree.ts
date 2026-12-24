/**
 * Git Worktree 隔离管理器：
 * 为可写型子代理（如 `coder` 预设）创建独立临时 worktree 与分支，
 * 避免多个子代理或父子代理并发改写同一工作区造成冲突；结束后可导出 diff 摘要并清理。
 */

import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  return stdout
}

export interface IsolatedWorktree {
  repoRoot: string
  path: string
  branch: string
  baseCommit: string
}

/** 在临时目录创建与主仓库共享对象库的独立 Git Worktree；非 Git 仓库返回 null */
export async function createIsolatedWorktree(repoRoot: string, label = 'agent'): Promise<IsolatedWorktree | null> {
  const root = resolve(repoRoot)
  try {
    const inside = (await runGit(root, ['rev-parse', '--is-inside-work-tree'])).trim()
    if (inside !== 'true') return null
    const baseCommit = (await runGit(root, ['rev-parse', 'HEAD'])).trim()
    if (!baseCommit) return null

    const safe = label.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 20) || 'sub'
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const branch = `pl-wt/${safe}-${stamp}`
    const wtRoot = join(tmpdir(), 'packleader-worktrees')
    await mkdir(wtRoot, { recursive: true })
    const wtPath = join(wtRoot, `${safe}-${stamp}`)

    await runGit(root, ['worktree', 'add', '-b', branch, wtPath, baseCommit])
    return { repoRoot: root, path: wtPath, branch, baseCommit }
  } catch {
    return null
  }
}

/** 汇总 worktree 相对基准提交的文件改动统计 */
export async function diffWorktree(wt: IsolatedWorktree): Promise<{ changedFiles: string[]; stat: string }> {
  try {
    const statusOut = (await runGit(wt.path, ['status', '--porcelain'])).trim()
    const changedFiles = statusOut
      ? statusOut
          .split(/\r?\n/)
          .map((l) => l.slice(3).trim())
          .filter(Boolean)
      : []
    const stat = (await runGit(wt.path, ['diff', '--stat', wt.baseCommit])).trim()
    return { changedFiles, stat }
  } catch {
    return { changedFiles: [], stat: '' }
  }
}

/** 清理临时 worktree 目录及分支（若无未合并需要保留） */
export async function removeWorktree(wt: IsolatedWorktree, opts: { deleteBranch?: boolean } = {}): Promise<void> {
  try {
    await runGit(wt.repoRoot, ['worktree', 'remove', '--force', wt.path])
  } catch {
    await rm(wt.path, { recursive: true, force: true }).catch(() => undefined)
    await runGit(wt.repoRoot, ['worktree', 'prune']).catch(() => undefined)
  }
  if (opts.deleteBranch !== false) {
    await runGit(wt.repoRoot, ['branch', '-D', wt.branch]).catch(() => undefined)
  }
}
