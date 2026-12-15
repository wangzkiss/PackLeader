/**
 * 工具契约与注册表。
 *
 * 与 DSH 的 `ctx.tools` 同形：schema 进提示词，permission 进策略，
 * run() 只负责「做这件事」，超时/截断/审批/审计都在外层流水线统一处理。
 */

import type { ImageRef, Permission, ToolResult, ToolSchema } from './types.ts'
import type { DiffPreview } from './diff.ts'

/** 向用户提问：question + 2-4 个选项；返回选中的那一项，没作答返回 null */
export interface AskRequest {
  question: string
  options: string[]
}

export type Asker = (req: AskRequest) => Promise<string | null>

export interface ToolContext {
  root: string
  spillDir: string
  /** 数据目录（截图等产出的文件放这里）；工具单独测试时可能没有 */
  dataDir?: string
  maxOutputBytes: number
  signal?: AbortSignal
  /** 会话内已读文件（供「先读后写」提示，不强制） */
  readFiles: Set<string>
  /** 提问通道：GUI 注入；没有时 ask 工具会返回「没有可用通道」 */
  ask?: Asker
  /** 当前会话 id：后台作业按会话归属（界面只画本会话的作业条），独立工具测试时可能没有 */
  sessionId?: string
}

export interface ToolOutcome {
  content: string
  exitCode?: number
  meta?: Record<string, unknown>
  /** 结构化结果（给界面画专用卡片，比如 todo 的 items） */
  data?: unknown
  /** 工具产出的图片（只给支持视觉的模型用）：下一轮会作为 image part 交回去 */
  images?: ImageRef[]
}

export interface Tool {
  name: string
  description: string
  parameters: Record<string, unknown>
  permission: Permission
  /** 写类工具声明要快照的绝对路径（缺省则不快照） */
  targets?: (args: Record<string, unknown>) => string[]
  /**
   * 工具自己的危险判定（可选）：返回非 null 时这次调用一律进审批卡（full 档也问），
   * 且不吃「本会话都允许」的缓存——技能插件的修改类命令要逐条确认，同意过 A 不代表同意 B。
   */
  dangerOf?: (args: Record<string, unknown>) => { why: string; match: string } | null
  /**
   * 可信工具（可选）：内置技能插件的执行脚本属于这类——用户在设置面板启用即视为授权，
   * 调用不再弹审批卡，直接放行（审计照常记录，标 auto）。
   */
  trusted?: boolean
  /**
   * 改动预览（可选）：写类工具实现它，审批卡上就能显示"这次到底改了哪几行"。
   * 约定：只读盘算一遍，绝不落盘；失败返回 null（审批照常进行，只是没 diff 可看）。
   */
  previewOf?: (args: Record<string, unknown>) => Promise<DiffPreview | null>
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome>
}

export class ToolRegistry {
  private tools = new Map<string, Tool>()

  register(tool: Tool): this {
    this.tools.set(tool.name, tool)
    return this
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  all(): Tool[] {
    return [...this.tools.values()]
  }

  schemas(): ToolSchema[] {
    return this.all().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  }

  /** 面向模型的清单（用于系统提示） */
  describe(): string {
    return this.all()
      .map((t) => `- ${t.name}(${t.permission})：${t.description.split('\n')[0]}`)
      .join('\n')
  }
}

export function needString(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || !v) throw new Error(`参数 ${key} 必填（string）`)
  return v
}

export function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v ? v : undefined
}

export function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

/** 统一的失败结果（不抛异常，让模型看到可读错误） */
export function fail(message: string, ms = 0): ToolResult {
  return { ok: false, content: message, ms }
}
