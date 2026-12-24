/**
 * 异步多子代理调度器与角色预设管理器：
 *   - 内置 4 种角色预设（explorer / reviewer / coder / researcher）
 *   - 支持异步后台派发（spawn → 立即返回 agentId）、状态查询、追加指令（send）与取消（cancel）
 *   - 可选 Git Worktree 隔离（coder 角色在独立临时分支工作，不与父会话抢锁）
 */

import type { Mode } from './types.ts'
import type { SubagentRequest, SubagentResult, SubagentRunner } from '../tools/subagent.ts'
import { createIsolatedWorktree, diffWorktree, removeWorktree, type IsolatedWorktree } from './worktree.ts'

export type SubagentPresetName = 'explorer' | 'reviewer' | 'coder' | 'researcher'

export interface SubagentPreset {
  name: SubagentPresetName
  title: string
  mode: Mode
  defaultMaxSteps: number
  useWorktree: boolean
  systemHint: string
}

export const SUBAGENT_PRESETS: Record<SubagentPresetName, SubagentPreset> = {
  explorer: {
    name: 'explorer',
    title: '代码库调研员',
    mode: 'read-only',
    defaultMaxSteps: 16,
    useWorktree: false,
    systemHint: '你的角色是只读代码库调研员：快速定位相关文件、符号和调用链，只输出精炼结论与文件路径，不要修改任何文件。',
  },
  reviewer: {
    name: 'reviewer',
    title: '代码审校员',
    mode: 'read-only',
    defaultMaxSteps: 14,
    useWorktree: false,
    systemHint: '你的角色是严格的代码审校员：聚焦逻辑缺陷、边界漏洞、安全隐患与测试缺口，按严重度输出可执行修复建议。',
  },
  coder: {
    name: 'coder',
    title: '隔离编码员',
    mode: 'full',
    defaultMaxSteps: 30,
    useWorktree: true,
    systemHint: '你的角色是独立编码子代理：在隔离工作区完成指定改动并自测验证，收尾时给出改动文件清单与验证结果。',
  },
  researcher: {
    name: 'researcher',
    title: '资料研究员',
    mode: 'read-only',
    defaultMaxSteps: 12,
    useWorktree: false,
    systemHint: '你的角色是资料研究员：检索文档、知识库或网页资料并给出带来源的结构化摘要。',
  },
}

export interface ManagedSubagentSummary {
  id: string
  parentSessionId?: string
  label: string
  preset?: SubagentPresetName
  status: 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  endedAt?: number
  steps?: number
  ms?: number
  worktreeBranch?: string
  changedFiles?: string[]
  resultText?: string
  error?: string
}

interface ManagedSubagentEntry extends ManagedSubagentSummary {
  controller: AbortController
  followUps: string[]
  worktree?: IsolatedWorktree | null
  promise?: Promise<void>
}

export class SubagentManager {
  private entries = new Map<string, ManagedSubagentEntry>()
  private readonly runner: SubagentRunner
  private readonly onDone?: (summary: ManagedSubagentSummary) => void
  private readonly onChange?: (summaries: ManagedSubagentSummary[]) => void
  private seq = 0

  constructor(opts: {
    runner: SubagentRunner
    onDone?: (summary: ManagedSubagentSummary) => void
    onChange?: (summaries: ManagedSubagentSummary[]) => void
  }) {
    this.runner = opts.runner
    this.onDone = opts.onDone
    this.onChange = opts.onChange
  }

  private toSummary(e: ManagedSubagentEntry): ManagedSubagentSummary {
    return {
      id: e.id,
      parentSessionId: e.parentSessionId,
      label: e.label,
      preset: e.preset,
      status: e.status,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      steps: e.steps,
      ms: e.ms,
      worktreeBranch: e.worktreeBranch,
      changedFiles: e.changedFiles,
      resultText: e.resultText,
      error: e.error,
    }
  }

  private emitChange(): void {
    this.onChange?.(this.list())
  }

  /** 异步启动一个子代理，立即返回句柄摘要 */
  spawn(req: SubagentRequest & { cwd?: string }): ManagedSubagentSummary {
    const id = `sa-${Date.now().toString(36)}-${++this.seq}`
    const presetDef = req.preset ? SUBAGENT_PRESETS[req.preset] : undefined
    const ctrl = new AbortController()
    if (req.signal) {
      if (req.signal.aborted) ctrl.abort()
      else req.signal.addEventListener('abort', () => ctrl.abort(), { once: true })
    }

    const entry: ManagedSubagentEntry = {
      id,
      parentSessionId: req.sessionId,
      label: req.label?.trim() || presetDef?.title || '异步子任务',
      preset: req.preset,
      status: 'running',
      startedAt: Date.now(),
      controller: ctrl,
      followUps: [],
    }
    this.entries.set(id, entry)
    this.emitChange()

    const wantWorktree = req.worktree === true || Boolean(presetDef?.useWorktree)
    entry.promise = (async () => {
      let wt: IsolatedWorktree | null = null
      try {
        if (wantWorktree && req.cwd) {
          wt = await createIsolatedWorktree(req.cwd, entry.label)
          entry.worktree = wt
          if (wt) entry.worktreeBranch = wt.branch
        }
        const effectivePrompt = presetDef ? `${presetDef.systemHint}\n\n${req.prompt}` : req.prompt
        const r: SubagentResult = await this.runner({
          ...req,
          prompt: effectivePrompt,
          maxSteps: req.maxSteps ?? presetDef?.defaultMaxSteps ?? 12,
          mode: req.mode ?? presetDef?.mode,
          cwd: wt ? wt.path : req.cwd,
          signal: ctrl.signal,
        })
        if (wt) {
          const diff = await diffWorktree(wt)
          entry.changedFiles = diff.changedFiles
          // 无改动则清理 worktree 与分支；有改动保留分支方便父代理/用户查看合并，仅移除临时目录
          await removeWorktree(wt, { deleteBranch: diff.changedFiles.length === 0 })
        }
        entry.endedAt = Date.now()
        entry.steps = r.steps
        entry.ms = r.ms ?? entry.endedAt - entry.startedAt
        entry.resultText = r.text
        entry.error = r.error
        entry.status = ctrl.signal.aborted ? 'cancelled' : r.ok ? 'done' : 'error'
      } catch (e) {
        if (wt) await removeWorktree(wt, { deleteBranch: true }).catch(() => undefined)
        entry.endedAt = Date.now()
        entry.ms = entry.endedAt - entry.startedAt
        entry.error = (e as Error).message
        entry.status = ctrl.signal.aborted ? 'cancelled' : 'error'
      } finally {
        this.emitChange()
        this.onDone?.(this.toSummary(entry))
      }
    })()

    return this.toSummary(entry)
  }

  get(id: string): ManagedSubagentSummary | null {
    const e = this.entries.get(id)
    return e ? this.toSummary(e) : null
  }

  list(parentSessionId?: string): ManagedSubagentSummary[] {
    const out: ManagedSubagentSummary[] = []
    for (const e of this.entries.values()) {
      if (parentSessionId && e.parentSessionId && e.parentSessionId !== parentSessionId) continue
      out.push(this.toSummary(e))
    }
    return out
  }

  /** 向子代理追加一条补充说明（运行中记入队列，已结束则可基于上下文说明无法追加） */
  send(id: string, message: string): { ok: boolean; message: string } {
    const e = this.entries.get(id)
    if (!e) return { ok: false, message: `找不到子代理 ${id}` }
    if (e.status !== 'running') {
      return { ok: false, message: `子代理 ${id} 当前状态为 ${e.status}，无法再追加指令` }
    }
    e.followUps.push(message.trim())
    return { ok: true, message: `已记录对子代理 ${id} 的补充指令（待处理 ${e.followUps.length} 条）` }
  }

  cancel(id: string): { ok: boolean; message: string } {
    const e = this.entries.get(id)
    if (!e) return { ok: false, message: `找不到子代理 ${id}` }
    if (e.status !== 'running') return { ok: true, message: `子代理 ${id} 已处于 ${e.status} 状态` }
    e.controller.abort()
    e.status = 'cancelled'
    e.endedAt = Date.now()
    this.emitChange()
    return { ok: true, message: `已请求取消子代理 ${id}（${e.label}）` }
  }

  async waitFor(id: string): Promise<ManagedSubagentSummary | null> {
    const e = this.entries.get(id)
    if (!e) return null
    if (e.promise) await e.promise.catch(() => undefined)
    return this.toSummary(e)
  }
}
