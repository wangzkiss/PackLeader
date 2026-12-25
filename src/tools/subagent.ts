/**
 * subagent：把独立的调研/审校/隔离编码任务交给子代理去做，只把最终结论取回来。
 *   - 同步模式（默认）：等待子代理完成并直接返回结论；
 *   - 异步模式（async=true，需传入 SubagentManager）：立即返回 agentId，后台并发执行并在完成后通知；
 *   - 角色预设（preset）：explorer / reviewer / coder / researcher，支持 Git Worktree 隔离编码。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Tool } from '../core/tools.ts'
import type { Mode } from '../core/types.ts'
import {
  SUBAGENT_PRESETS,
  type SubagentManager,
  type SubagentPresetName,
} from '../core/subagent-manager.ts'
import { createIsolatedWorktree, finalizeWorktree, removeWorktree, type IsolatedWorktree } from '../core/worktree.ts'

export interface SubagentRequest {
  prompt: string
  /** 一句话任务名（进结果头部，便于父会话识别） */
  label?: string
  /** 最大步数，默认 12 */
  maxSteps?: number
  /** 取消信号（父会话被中止时连带取消子会话） */
  signal?: AbortSignal
  /** 发起调用的会话 id：子代理要沿用这个会话的供应商/模型，多会话并发下不能靠「当前会话」猜 */
  sessionId?: string
  /** 可选：覆盖子代理使用的模型名（如轻量审校/检索任务指定 flash 模型），留空沿用父会话模型 */
  model?: string
  /** 可选：内置角色预设（explorer / reviewer / coder / researcher） */
  preset?: SubagentPresetName
  /** 可选：覆盖子代理权限模式 */
  mode?: Mode
  /** 可选：覆盖子代理工作目录（Worktree 隔离时传入） */
  cwd?: string
  /** 可选：是否在独立 Git Worktree 中运行 */
  worktree?: boolean
  /** 可选：运行中补充指令队列（由 subagent_send 投递，桥接到子代理 Agent.insertQueue） */
  insertQueue?: Array<{ text: string; at: number }>
}

export interface SubagentResult {
  ok: boolean
  text: string
  steps?: number
  ms?: number
  error?: string
}

export type SubagentRunner = (req: SubagentRequest) => Promise<SubagentResult>

/**
 * 当前嵌套深度（防止子会话再无限套子会话）。
 * 用 AsyncLocalStorage 按调用链记：多个会话/子代理并发时不会互相抬高计数而误拒。
 */
const depthStore = new AsyncLocalStorage<number>()
export const SUBAGENT_MAX_DEPTH = 2

export function createSubagentTool(run: SubagentRunner, manager?: SubagentManager): Tool {
  return {
    name: 'subagent',
    description:
      '把一件独立的调研/审校/编码任务委派给子代理去跑，它有自己的上下文窗口，只把最终结论（摘要）返回给你——它翻文件/搜索的中间过程不占你的上下文。' +
      '支持 preset 角色预设（explorer/reviewer/coder/researcher），传入 async=true 可在后台并行派发并立即返回 agentId。' +
      '子代理没有你的对话历史：prompt 必须自包含（目标、范围、要回答什么、输出格式）。子代理最多再嵌套 1 层。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '自包含的任务说明（目标、范围、要回答的问题、期望的输出格式）' },
        label: { type: 'string', description: '一句话任务名（可选，便于结果里辨认）' },
        max_steps: { type: 'integer', description: '子代理最多走多少步，默认 12（上限 40）' },
        model: { type: 'string', description: '可选：指定子代理使用的模型名（如审校/检索指定轻量模型），留空沿用当前会话模型' },
        preset: {
          type: 'string',
          enum: ['explorer', 'reviewer', 'coder', 'researcher'],
          description: '可选：角色预设（explorer 只读调研 / reviewer 审校 / coder 隔离 worktree 编码 / researcher 查资料）',
        },
        async: { type: 'boolean', description: '可选：true 时异步后台并发执行并立即返回 agentId（默认 false 同步等待结论）' },
        worktree: { type: 'boolean', description: '可选：是否在独立 Git Worktree 中隔离执行（coder 预设默认开启）' },
      },
      required: ['prompt'],
    },
    permission: 'read',
    run: async (ctx, args) => {
      const prompt = String(args.prompt ?? '').trim()
      if (!prompt) return { content: 'prompt 不能为空', exitCode: 2 }
      const curDepth = depthStore.getStore() ?? 0
      if (curDepth >= SUBAGENT_MAX_DEPTH) {
        return { content: `子代理嵌套已达上限（${SUBAGENT_MAX_DEPTH} 层），请自己完成这一步。`, exitCode: 2 }
      }
      const rawPreset = typeof args.preset === 'string' ? args.preset.trim() : ''
      const preset = rawPreset && rawPreset in SUBAGENT_PRESETS ? (rawPreset as SubagentPresetName) : undefined
      const presetDef = preset ? SUBAGENT_PRESETS[preset] : undefined
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : (presetDef?.title ?? '子任务')
      const maxSteps = Math.max(1, Math.min(40, Number(args.max_steps) || presetDef?.defaultMaxSteps || 12))
      const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
      const wantAsync = args.async === true
      const wantWorktree = args.worktree === true

      if (wantAsync && manager) {
        const handle = depthStore.run(curDepth + 1, () =>
          manager.spawn({
            prompt,
            label,
            maxSteps,
            signal: ctx.signal,
            sessionId: ctx.sessionId,
            model,
            preset,
            worktree: wantWorktree,
            cwd: ctx.root,
          }),
        )
        return {
          content: `[subagent ${handle.label}] 已在后台异步启动（agentId=${handle.id}${handle.preset ? `, preset=${handle.preset}` : ''}）。可继续其他工作，或通过 subagent_status(agent_id="${handle.id}") 查看结果。`,
          meta: { agentId: handle.id, async: true },
        }
      }

      const effectivePrompt = presetDef ? `${presetDef.systemHint}\n\n${prompt}` : prompt
      const useWorktree = wantWorktree || Boolean(presetDef?.useWorktree)
      return depthStore.run(curDepth + 1, async () => {
        let wt: IsolatedWorktree | null = null
        try {
          if (useWorktree && ctx.root) {
            wt = await createIsolatedWorktree(ctx.root, label)
          }
          const r = await run({
            prompt: effectivePrompt,
            label,
            maxSteps,
            signal: ctx.signal,
            sessionId: ctx.sessionId,
            model,
            preset,
            mode: presetDef?.mode,
            cwd: wt ? wt.path : undefined,
            worktree: useWorktree,
          })
          let wtInfo = ''
          if (wt) {
            const branchName = wt.branch
            const fin = await finalizeWorktree(wt, label)
            wt = null
            if (fin.branchKept) {
              wtInfo = `\n隔离分支：${branchName}${fin.changedFiles.length ? `（改动文件：${fin.changedFiles.join(', ')}）` : '（已保存提交）'}`
            }
          }
          const head = `[subagent ${label}] ${r.ok ? '完成' : '失败'}${r.steps != null ? ` ${r.steps} 步` : ''}${r.ms != null ? ` ${(r.ms / 1000).toFixed(1)}s` : ''}`
          const body = (r.text || '').trim() || (r.error ? `[错误] ${r.error}` : '（子代理没有给出结论）')
          return { content: `${head}${wtInfo}\n\n${body}`, exitCode: r.ok ? 0 : 1 }
        } catch (e) {
          if (wt) await removeWorktree(wt, { deleteBranch: true }).catch(() => undefined)
          return { content: `[subagent ${label}] 运行出错：${(e as Error).message}`, exitCode: 1 }
        }
      })
    },
  }
}

/** 异步子代理控制面工具（按需延迟加载，平时零 Token 占位） */
export function createSubagentControlTools(manager: SubagentManager): Tool[] {
  const status: Tool = {
    name: 'subagent_status',
    description: '查询异步子代理的运行状态与完成结论（不传 agent_id 时列出当前会话全部子代理）。',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '子代理 ID（可选）' },
      },
    },
    permission: 'read',
    tier: 'deferred',
    category: 'subagent',
    keywords: ['subagent', 'status', 'agent', 'async'],
    async run(ctx, args) {
      const id = typeof args.agent_id === 'string' ? args.agent_id.trim() : ''
      if (id) {
        const s = manager.get(id)
        if (!s) return { content: `未找到子代理 ${id}`, exitCode: 1 }
        const parts = [
          `[${s.id}] ${s.label} · 状态=${s.status}${s.steps != null ? ` · ${s.steps}步` : ''}${s.ms != null ? ` · ${(s.ms / 1000).toFixed(1)}s` : ''}`,
        ]
        if (s.worktreeBranch) parts.push(`分支：${s.worktreeBranch}`)
        if (s.changedFiles?.length) parts.push(`改动文件（${s.changedFiles.length}）：${s.changedFiles.join(', ')}`)
        if (s.resultText) parts.push(`\n${s.resultText}`)
        if (s.error) parts.push(`\n[错误] ${s.error}`)
        return { content: parts.join('\n') }
      }
      const list = manager.list(ctx.sessionId)
      if (!list.length) return { content: '当前没有异步子代理记录。' }
      return {
        content: list
          .map((s) => `- ${s.id} [${s.status}] ${s.label}${s.worktreeBranch ? ` (${s.worktreeBranch})` : ''}`)
          .join('\n'),
      }
    },
  }

  const send: Tool = {
    name: 'subagent_send',
    description: '向运行中的异步子代理发送补充指令。',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '子代理 ID' },
        message: { type: 'string', description: '补充指令内容' },
      },
      required: ['agent_id', 'message'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'subagent',
    keywords: ['subagent', 'send', 'message'],
    async run(_ctx, args) {
      const id = String(args.agent_id ?? '').trim()
      const msg = String(args.message ?? '').trim()
      if (!id || !msg) return { content: 'agent_id 与 message 不能为空', exitCode: 2 }
      const r = manager.send(id, msg)
      return { content: r.message, exitCode: r.ok ? 0 : 1 }
    },
  }

  const cancel: Tool = {
    name: 'subagent_cancel',
    description: '取消正在运行的异步子代理。',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '子代理 ID' },
      },
      required: ['agent_id'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'subagent',
    keywords: ['subagent', 'cancel', 'stop'],
    async run(_ctx, args) {
      const id = String(args.agent_id ?? '').trim()
      if (!id) return { content: 'agent_id 不能为空', exitCode: 2 }
      const r = manager.cancel(id)
      return { content: r.message, exitCode: r.ok ? 0 : 1 }
    },
  }

  return [status, send, cancel]
}
