/**
 * subagent：把一件独立的调研/检索任务交给子会话去做，只把最终结论取回来。
 * 好处：子会话大量翻文件/搜索的过程不占用父会话上下文。
 * 由 host 注入 run 实现（子会话用同一套工具与提示、独立的临时事件流）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Tool } from '../core/tools.ts'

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

export function createSubagentTool(run: SubagentRunner): Tool {
  return {
    name: 'subagent',
    description:
      '把一件独立的调研/检索任务委派给子代理去跑，它有自己的上下文窗口，只把最终结论（摘要）返回给你——它翻文件/搜索的中间过程不占你的上下文。' +
      '适合「大范围搜索/读一堆文件后给结论」「独立的小实验」「查资料」。' +
      '子代理没有你的对话历史：prompt 必须自包含（目标、范围、要回答什么、输出格式）。' +
      '不要让两个子代理做相互依赖的事；子代理最多再嵌套 1 层。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '自包含的任务说明（目标、范围、要回答的问题、期望的输出格式）' },
        label: { type: 'string', description: '一句话任务名（可选，便于结果里辨认）' },
        max_steps: { type: 'integer', description: '子代理最多走多少步，默认 12（上限 40）' },
        model: { type: 'string', description: '可选：指定子代理使用的模型名（如审校/检索指定轻量模型），留空沿用当前会话模型' },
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
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '子任务'
      const maxSteps = Math.max(1, Math.min(40, Number(args.max_steps) || 12))
      const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
      return depthStore.run(curDepth + 1, async () => {
        try {
          const r = await run({ prompt, label, maxSteps, signal: ctx.signal, sessionId: ctx.sessionId, model })
          const head = `[subagent ${label}] ${r.ok ? '完成' : '失败'}${r.steps != null ? ` ${r.steps} 步` : ''}${r.ms != null ? ` ${(r.ms / 1000).toFixed(1)}s` : ''}`
          const body = (r.text || '').trim() || (r.error ? `[错误] ${r.error}` : '（子代理没有给出结论）')
          return { content: `${head}\n\n${body}`, exitCode: r.ok ? 0 : 1 }
        } catch (e) {
          return { content: `[subagent ${label}] 运行出错：${(e as Error).message}`, exitCode: 1 }
        }
      })
    },
  }
}