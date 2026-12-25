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

/** 将 worktree 中尚未提交的改动自动提交到临时分支，防止移除目录后改动丢失 */
export async function commitWorktreeChanges(
  wt: IsolatedWorktree,
  message = 'chore(subagent): isolated worktree changes',
): Promise<{ committed: boolean; commitHash?: string }> {
  try {
    const statusOut = (await runGit(wt.path, ['status', '--porcelain'])).trim()
    if (!statusOut) return { committed: false }
    await runGit(wt.path, ['add', '-A'])
    await runGit(wt.path, [
      '-c',
      'user.name=PackLeader',
      '-c',
      'user.email=packleader@local',
      'commit',
      '--no-gpg-sign',
      '-m',
      message,
    ])
    const commitHash = (await runGit(wt.path, ['rev-parse', 'HEAD'])).trim() || undefined
    return { committed: true, commitHash }
  } catch {
    return { committed: false }
  }
}

/** 汇总 worktree 相对基准提交的文件改动统计（同时涵盖未提交改动与已提交记录） */
export async function diffWorktree(
  wt: IsolatedWorktree,
): Promise<{ changedFiles: string[]; stat: string; hasCommits: boolean }> {
  try {
    const statusOut = (await runGit(wt.path, ['status', '--porcelain'])).trim()
    const uncommitted = statusOut
      ? statusOut
          .split(/\r?\n/)
          .map((l) => l.slice(3).trim())
          .filter(Boolean)
      : []
    const committedOut = (await runGit(wt.path, ['diff', '--name-only', `${wt.baseCommit}..HEAD`]).catch(() => '')).trim()
    const committed = committedOut
      ? committedOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : []
    const changedFiles = [...new Set([...committed, ...uncommitted])]
    const countRaw = (await runGit(wt.path, ['rev-list', '--count', `${wt.baseCommit}..HEAD`]).catch(() => '0')).trim()
    const hasCommits = (Number.parseInt(countRaw, 10) || 0) > 0
    const stat = (await runGit(wt.path, ['diff', '--stat', wt.baseCommit]).catch(() => '')).trim()
    return { changedFiles, stat, hasCommits }
  } catch {
    return { changedFiles: [], stat: '', hasCommits: false }
  }
}

/** 收尾临时 worktree：自动提交未提交改动到临时分支，有实质改动则保留分支并移除目录，无改动则连分支一并清理 */
export async function finalizeWorktree(
  wt: IsolatedWorktree,
  label?: string,
): Promise<{ changedFiles: string[]; stat: string; branchKept: boolean; commitHash?: string }> {
  const safeMsg = `chore(subagent): ${(label || 'isolated changes').replace(/[\r\n]+/g, ' ').slice(0, 80)}`
  const { commitHash } = await commitWorktreeChanges(wt, safeMsg)
  const diff = await diffWorktree(wt)
  const branchKept = diff.hasCommits || diff.changedFiles.length > 0
  await removeWorktree(wt, { deleteBranch: !branchKept })
  return {
    changedFiles: diff.changedFiles,
    stat: diff.stat,
    branchKept,
    commitHash,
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
