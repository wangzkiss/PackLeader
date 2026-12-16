/**
 * Host Git 分支处理器：支持查询分支、同步刷新（fetch --prune）、本地/远程分支切换与拉取（pull）。
 * 全部以非阻塞异步方式执行，避免网络或大仓库操作卡住主 stdin 事件循环。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Mode } from '../core/types.ts'
import type { SendEvent } from './protocol.ts'

const execFileAsync = promisify(execFile)

const GIT_MAX_BUFFER = 8 * 1024 * 1024
const MAX_LOCAL_BRANCHES = 200
const MAX_REMOTE_BRANCHES = 100

/** 只读 git-branches 查询的在途取消器：新查询到来时立刻中止旧的在途子进程，避免大仓库并发堆叠 */
let activeReadController: AbortController | null = null

export interface GitHandlerDeps {
  root: string
  mode: Mode
  /** 正在运行中的会话各自的工作目录；只阻止与当前仓库重叠的写操作（switch/pull），其他项目独立放行 */
  activeRunRoots?: string[]
  /** 兼容旧调用方（未传 activeRunRoots 时回退） */
  hasActiveRuns?: boolean
  send: SendEvent
}

function normPath(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

function findGitRoot(dir: string): string | null {
  let cur = resolve(dir)
  for (;;) {
    if (existsSync(join(cur, '.git'))) return cur
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

/** 判断两个工作目录是否属于同一个 Git 仓库（或存在父子目录包含关系） */
export function sharesGitWorkspace(dirA: string, dirB: string): boolean {
  const na = normPath(dirA)
  const nb = normPath(dirB)
  if (na === nb) return true
  const ga = findGitRoot(dirA)
  const gb = findGitRoot(dirB)
  if (ga && gb) return normPath(ga) === normPath(gb)
  const pa = na.endsWith(sep) ? na : na + sep
  const pb = nb.endsWith(sep) ? nb : nb + sep
  return na.startsWith(pb) || nb.startsWith(pa)
}

export interface ParsedGitStatus {
  current: string
  detached: string
  upstream: string
  ahead: number
  behind: number
  dirtyCount: number
}

/** 解析 `git status --porcelain=v2 --branch` 输出：一次进程调用拿到当前分支、上游、领先/落后和脏文件数 */
export function parsePorcelainV2Status(stdout: string): ParsedGitStatus {
  let current = ''
  let oid = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  let dirtyCount = 0

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith('# ')) {
      if (rawLine.startsWith('# branch.oid ')) {
        oid = rawLine.slice('# branch.oid '.length).trim()
      } else if (rawLine.startsWith('# branch.head ')) {
        const head = rawLine.slice('# branch.head '.length).trim()
        current = head === '(detached)' ? '' : head
      } else if (rawLine.startsWith('# branch.upstream ')) {
        upstream = rawLine.slice('# branch.upstream '.length).trim()
      } else if (rawLine.startsWith('# branch.ab ')) {
        const m = rawLine.slice('# branch.ab '.length).trim().match(/^\+(\d+)\s+-(\d+)$/)
        if (m) {
          ahead = Number(m[1]) || 0
          behind = Number(m[2]) || 0
        }
      }
      continue
    }
    dirtyCount++
  }

  const detached = !current && oid && oid !== '(initial)' ? oid.slice(0, 7) : ''
  return { current, detached, upstream, ahead, behind, dirtyCount }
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

function isAbortErr(e: unknown): boolean {
  const err = e as { name?: string; code?: string } | null
  return err?.name === 'AbortError' || err?.code === 'ABORT_ERR'
}

export function handleGitCommand(cmd: Record<string, unknown>, deps: GitHandlerDeps): void {
  const action = String(cmd.cmd)
  const summaryOnly = action === 'git-branches' && cmd.summaryOnly === true
  const targetRoot = deps.root
  const replyBase = {
    type: 'git-branches',
    action,
    cwd: targetRoot,
    requestId: cmd.requestId ?? null,
    ...(summaryOnly ? { summaryOnly: true } : {}),
  }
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

  let controller: AbortController | null = null
  if (action === 'git-branches') {
    activeReadController?.abort()
    controller = new AbortController()
    activeReadController = controller
  }

  const runGit = async (
    args: string[],
    opts: { timeout?: number; readOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ stdout: string; stderr: string }> => {
    const fullArgs = opts.readOnly ? ['--no-optional-locks', ...args] : args
    const r = await execFileAsync('git', fullArgs, {
      cwd: targetRoot,
      timeout: opts.timeout ?? 6_000,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      signal: opts.signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    return { stdout: String(r.stdout ?? '').trim(), stderr: String(r.stderr ?? '').trim() }
  }

  const readSummary = async (signal?: AbortSignal): Promise<ParsedGitStatus> => {
    const { stdout } = await runGit(['status', '--porcelain=v2', '--branch'], {
      timeout: 8_000,
      readOnly: true,
      signal,
    })
    return parsePorcelainV2Status(stdout)
  }

  const readRepoState = async (signal?: AbortSignal) => {
    if (summaryOnly) {
      const st = await readSummary(signal)
      return { ...st }
    }

    // 并发执行状态查询与分支枚举，并用 --count 限制输出量，避免几千个分支的大仓库阻塞或撑爆缓冲区
    const [st, localRaw, remoteRaw] = await Promise.all([
      readSummary(signal),
      runGit(
        ['for-each-ref', `--count=${MAX_LOCAL_BRANCHES}`, '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads/'],
        { timeout: 8_000, readOnly: true, signal },
      ).then((r) => r.stdout),
      runGit(
        [
          'for-each-ref',
          `--count=${MAX_REMOTE_BRANCHES + 40}`,
          '--sort=-committerdate',
          '--format=%(refname:lstrip=2)',
          'refs/remotes/',
        ],
        { timeout: 8_000, readOnly: true, signal },
      )
        .then((r) => r.stdout)
        .catch(() => ''),
    ])

    const branches = localRaw ? localRaw.split(/\r?\n/).filter(Boolean) : []
    // 确保当前分支一定出现在本地列表里（即使仓库本地分支超过 MAX_LOCAL_BRANCHES 且当前分支较老）
    if (st.current && !branches.includes(st.current)) {
      branches.unshift(st.current)
    }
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
          .slice(0, MAX_REMOTE_BRANCHES)
      : []

    return { ...st, branches, remoteBranches }
  }

  void (async () => {
    try {
      let notice = ''
      let warning = ''
      if (action === 'git-refresh') {
        const hasRemote = await runGit(['remote'], { readOnly: true })
          .then((r) => Boolean(r.stdout.trim()))
          .catch(() => false)
        if (hasRemote) {
          try {
            await runGit(['fetch', '--prune', '--quiet'], { timeout: 15_000 })
            notice = '已同步远端分支与状态'
          } catch (fe) {
            warning = `远端同步失败，已刷新本地状态（${formatGitErr(fe)}）`
          }
        } else {
          notice = '已刷新本地分支状态'
        }
      } else if (action === 'git-switch') {
        if (deps.mode === 'read-only') throw new Error('只读模式下不允许切换分支')
        const blocked = deps.activeRunRoots
          ? deps.activeRunRoots.some((r) => sharesGitWorkspace(r, targetRoot))
          : Boolean(deps.hasActiveRuns)
        if (blocked) throw new Error('当前工作目录（同一仓库）有对话正在运行，请等待该轮结束后再切换分支')
        const want = typeof cmd.branch === 'string' ? cmd.branch.trim() : ''
        if (!want) throw new Error('未指定目标分支')
        if (cmd.remote === true) {
          const exists = await runGit(['show-ref', '--verify', '--quiet', `refs/remotes/${want}`], { readOnly: true })
            .then(() => true)
            .catch(() => false)
          if (!exists) throw new Error(`远程分支不存在：${want}`)
          await runGit(['switch', '--track', '--', want], { timeout: 15_000 })
          notice = `已检出并切换到 ${want.slice(want.indexOf('/') + 1)}`
        } else {
          const exists = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${want}`], { readOnly: true })
            .then(() => true)
            .catch(() => false)
          if (!exists) throw new Error(`本地分支不存在：${want}`)
          await runGit(['switch', '--no-guess', '--', want], { timeout: 15_000 })
          notice = `已切换到分支 ${want}`
        }
      } else if (action === 'git-pull') {
        if (deps.mode === 'read-only') throw new Error('只读模式下不允许拉取代码')
        const blocked = deps.activeRunRoots
          ? deps.activeRunRoots.some((r) => sharesGitWorkspace(r, targetRoot))
          : Boolean(deps.hasActiveRuns)
        if (blocked) throw new Error('当前工作目录（同一仓库）有对话正在运行，请等待该轮结束后再拉取')
        const curBranch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true })
          .then((r) => r.stdout)
          .catch(() => '')
        if (!curBranch) throw new Error('当前处于游离 HEAD 状态，请先切换到具体分支后再拉取')
        const pulled = await runGit(['pull'], { timeout: 30_000 })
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

      const repo = await readRepoState(controller?.signal)
      if (controller?.signal.aborted) return
      deps.send({
        ...replyBase,
        ...repo,
        ...(notice ? { notice } : {}),
        ...(warning ? { warning } : {}),
      })
    } catch (e) {
      if (controller?.signal.aborted || isAbortErr(e)) return
      deps.send({ ...replyBase, error: formatGitErr(e) })
    } finally {
      if (controller && activeReadController === controller) {
        activeReadController = null
      }
    }
  })()
}
