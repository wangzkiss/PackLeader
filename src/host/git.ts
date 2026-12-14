/**
 * Host Git 分支处理器：支持查询分支、同步刷新（fetch --prune）、本地/远程分支切换与拉取（pull）。
 * 全部以非阻塞异步方式执行，避免网络操作卡住主 stdin 事件循环。
 */

import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Mode } from '../core/types.ts'
import type { SendEvent } from './protocol.ts'

const execFileAsync = promisify(execFile)

export interface GitHandlerDeps {
  root: string
  mode: Mode
  hasActiveRuns: boolean
  send: SendEvent
}

export function formatGitErr(e: unknown): string {
  const err = e as Error & { stderr?: string; killed?: boolean; code?: string | number }
  const raw = (err?.stderr || err?.message || String(e)).trim()
  if (err?.killed || /timed out|ETIMEDOUT/i.test(raw)) {
    return 'Git 操作超时，请检查网络连接或远程仓库状态'
  }
  if (/Your local changes to the following files would be overwritten/i.test(raw)) {
    const files = raw
      .split(/\r?\n/)
      .filter((l) => /^\t/.test(l))
      .map((l) => l.trim())
    const shown = files.slice(0, 6).join('、')
    const more = files.length > 6 ? ` 等 ${files.length} 个文件` : ''
    return `工作区有未提交的本地改动，切换/拉取会覆盖${shown ? `：${shown}${more}` : '部分文件'}。请先提交或暂存（git stash）后再试。`
  }
  if (/untracked working tree files would be overwritten/i.test(raw)) {
    return '工作区存在未跟踪文件，切换/拉取会被覆盖。请先清理、移动或暂存后再试。'
  }
  if (/no tracking information|no upstream branch/i.test(raw)) {
    return '当前分支未关联远程上游分支，请先绑定上游或指定远程分支拉取。'
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection refused/i.test(raw)) {
    return '无法连接远程仓库，请检查网络、代理或仓库鉴权配置。'
  }
  if (/Permission denied \(publickey\)|Authentication failed/i.test(raw)) {
    return '远程仓库鉴权失败，请检查 SSH 密钥或 Git 凭据配置。'
  }
  if (/CONFLICT|Merge conflict|Automatic merge failed/i.test(raw)) {
    return '拉取时发生合并冲突，请先在工作区解决冲突后再继续。'
  }
  if (/not a git repository/i.test(raw)) {
    return '当前目录不是 Git 仓库'
  }
  const cleaned = raw
    .replace(/^Command failed:\s*git[^\r\n]*\r?\n?/i, '')
    .replace(/^(?:error|fatal):\s*/gim, '')
    .trim()
  return cleaned.slice(0, 320) || 'Git 命令执行失败'
}

export function handleGitCommand(cmd: Record<string, unknown>, deps: GitHandlerDeps): void {
  const action = String(cmd.cmd)
  const targetRoot = deps.root
  const replyBase = { type: 'git-branches', action, cwd: targetRoot, requestId: cmd.requestId ?? null }
  const sameCwd = (a: string, b: string): boolean => {
    if (!a) return true
    const ra = resolve(a)
    const rb = resolve(b)
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
  }
  if (typeof cmd.cwd === 'string' && cmd.cwd.trim() && !sameCwd(cmd.cwd, targetRoot)) {
    deps.send({ ...replyBase, error: '工作目录已改变，请重新打开分支列表' })
    return
  }

  const runGit = async (args: string[], timeout = 6_000): Promise<{ stdout: string; stderr: string }> => {
    const r = await execFileAsync('git', args, {
      cwd: targetRoot,
      timeout,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    return { stdout: String(r.stdout ?? '').trim(), stderr: String(r.stderr ?? '').trim() }
  }

  const readRepoState = async () => {
    const localRaw = (await runGit(['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads/'])).stdout
    const branches = localRaw ? localRaw.split(/\r?\n/).filter(Boolean) : []
    const remoteRaw = await runGit(['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/remotes/'])
      .then((r) => r.stdout)
      .catch(() => '')
    const localSet = new Set(branches)
    const remoteBranches = remoteRaw
      ? remoteRaw
          .split(/\r?\n/)
          .map((x) => x.trim())
          .filter((x) => {
            if (!x || x.endsWith('/HEAD') || !x.includes('/')) return false
            const short = x.slice(x.indexOf('/') + 1)
            return Boolean(short) && !localSet.has(short)
          })
          .slice(0, 80)
      : []
    const current = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'])
      .then((r) => r.stdout)
      .catch(() => '')
    const detached = current
      ? ''
      : await runGit(['rev-parse', '--short', 'HEAD'])
          .then((r) => r.stdout)
          .catch(() => '')
    const upstream = current
      ? await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
          .then((r) => r.stdout)
          .catch(() => '')
      : ''
    let ahead = 0
    let behind = 0
    if (upstream) {
      const counts = await runGit(['rev-list', '--left-right', '--count', 'HEAD...@{u}'])
        .then((r) => r.stdout)
        .catch(() => '')
      const parts = counts.split(/\s+/)
      if (parts.length >= 2) {
        ahead = Number(parts[0]) || 0
        behind = Number(parts[1]) || 0
      }
    }
    const statusOut = await runGit(['status', '--porcelain'])
      .then((r) => r.stdout)
      .catch(() => '')
    const dirtyCount = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0
    return { current, detached, branches, remoteBranches, upstream, ahead, behind, dirtyCount }
  }

  void (async () => {
    try {
      let notice = ''
      let warning = ''
      if (action === 'git-refresh') {
        const hasRemote = await runGit(['remote'])
          .then((r) => Boolean(r.stdout.trim()))
          .catch(() => false)
        if (hasRemote) {
          try {
            await runGit(['fetch', '--prune', '--quiet'], 15_000)
            notice = '已同步远端分支与状态'
          } catch (fe) {
            warning = `远端同步失败，已刷新本地状态（${formatGitErr(fe)}）`
          }
        } else {
          notice = '已刷新本地分支状态'
        }
      } else if (action === 'git-switch') {
        if (deps.mode === 'read-only') throw new Error('只读模式下不允许切换分支')
        if (deps.hasActiveRuns) throw new Error('有任务正在运行，请等待当前轮次结束后再切换分支')
        const want = typeof cmd.branch === 'string' ? cmd.branch.trim() : ''
        if (!want) throw new Error('未指定目标分支')
        if (cmd.remote === true) {
          const remoteList = (await runGit(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/remotes/'])).stdout
            .split(/\r?\n/)
            .filter(Boolean)
          if (!remoteList.includes(want)) throw new Error(`远程分支不存在：${want}`)
          await runGit(['switch', '--track', '--', want], 15_000)
          notice = `已检出并切换到 ${want.slice(want.indexOf('/') + 1)}`
        } else {
          const localList = (await runGit(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'])).stdout
            .split(/\r?\n/)
            .filter(Boolean)
          if (!localList.includes(want)) throw new Error(`本地分支不存在：${want}`)
          await runGit(['switch', '--no-guess', '--', want], 15_000)
          notice = `已切换到分支 ${want}`
        }
      } else if (action === 'git-pull') {
        if (deps.mode === 'read-only') throw new Error('只读模式下不允许拉取代码')
        if (deps.hasActiveRuns) throw new Error('有任务正在运行，请等待当前轮次结束后再拉取')
        const curBranch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'])
          .then((r) => r.stdout)
          .catch(() => '')
        if (!curBranch) throw new Error('当前处于游离 HEAD 状态，请先切换到具体分支后再拉取')
        const pulled = await runGit(['pull'], 30_000)
        const combined = `${pulled.stdout}\n${pulled.stderr}`.trim()
        if (/Already up to date/i.test(combined)) {
          notice = `${curBranch} 已是最新，无需更新`
        } else {
          const summaryLine = combined
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-1)[0]
          notice = summaryLine ? `拉取成功：${summaryLine.slice(0, 120)}` : `分支 ${curBranch} 拉取完成`
        }
      }

      const repo = await readRepoState()
      deps.send({
        ...replyBase,
        ...repo,
        ...(notice ? { notice } : {}),
        ...(warning ? { warning } : {}),
      })
    } catch (e) {
      deps.send({ ...replyBase, error: formatGitErr(e) })
    }
  })()
}
