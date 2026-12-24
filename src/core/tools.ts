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
  /** 提问通道：GUI 注入；没有时 ask 工具会返回「没有可用通道」 */
  ask?: Asker
  /** 当前会话 id：后台作业按会话归属（界面只画本会话的作业条），独立工具测试时可能没有 */
  sessionId?: string
  /** 延迟工具激活回调（由 Agent 注入，单调追加进当前会话可见工具集以保持 Prompt Cache 稳定） */
  activateTools?: (names: string[]) => void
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
  /** 工具加载层级：core 常驻请求体；deferred 仅在目录留一行摘要，模型调用 tool_search 后单调激活 */
  tier?: 'core' | 'deferred'
  /** 工具分组标签（如 mcp:github / runtime / skill），供延迟目录聚合与检索 */
  category?: string
  /** 供 tool_search 匹配的额外关键词 */
  keywords?: string[]
  /** 动态启用判定：返回 false 时不进 schemas()/describe()（省 token），仍保留 get() 兼容显式调用 */
  isEnabled?: () => boolean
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

  private isEnabled(t: Tool): boolean {
    return t.isEnabled ? t.isEnabled() : true
  }

  /** 是否存在已启用的延迟加载工具 */
  hasDeferred(): boolean {
    for (const t of this.tools.values()) {
      if (t.tier === 'deferred' && this.isEnabled(t)) return true
    }
    return false
  }

  /** 按名称/分组/关键词/描述搜索已启用的延迟工具 */
  searchDeferred(query: string, limit = 10): Tool[] {
    const q = query.trim().toLowerCase()
    const deferred = this.all().filter((t) => t.tier === 'deferred' && this.isEnabled(t))
    if (!q || q === '*' || q === 'all') return deferred.slice(0, limit)
    const tokens = q.split(/\s+/).filter(Boolean)
    const scored: Array<{ tool: Tool; score: number }> = []
    for (const t of deferred) {
      const hay = [t.name, t.category ?? '', ...(t.keywords ?? []), t.description].join(' ').toLowerCase()
      let score = 0
      if (t.name.toLowerCase().includes(q)) score += 10
      if ((t.category ?? '').toLowerCase().includes(q)) score += 6
      for (const tok of tokens) {
        if (t.name.toLowerCase().includes(tok)) score += 5
        else if (hay.includes(tok)) score += 2
      }
      if (score > 0) scored.push({ tool: t, score })
    }
    scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    return scored.slice(0, limit).map((x) => x.tool)
  }

  /** 返回当前对模型可见的工具列表（过滤未启用工具；deferred 工具需在 activated 集合中） */
  visible(activated?: ReadonlySet<string>): Tool[] {
    return this.all().filter((t) => {
      if (!this.isEnabled(t)) return false
      if (t.tier === 'deferred') return Boolean(activated?.has(t.name))
      return true
    })
  }

  schemas(activated?: ReadonlySet<string>): ToolSchema[] {
    return this.visible(activated).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  }

  /** 延迟工具池的极简一行目录（不展开完整 schema，大幅节省 token） */
  deferredCatalog(activated?: ReadonlySet<string>): string {
    const counts = new Map<string, number>()
    let total = 0
    for (const t of this.tools.values()) {
      if (t.tier !== 'deferred' || !this.isEnabled(t)) continue
      if (activated?.has(t.name)) continue
      const cat = t.category || 'extra'
      counts.set(cat, (counts.get(cat) ?? 0) + 1)
      total++
    }
    if (!total) return ''
    const parts = [...counts.entries()].map(([k, n]) => `${k}(${n})`).join('、')
    return `\n按需工具池（共 ${total} 个未加载：${parts}；需要时先调用 tool_search 激活）`
  }

  /** 面向模型的清单（用于系统提示） */
  describe(activated?: ReadonlySet<string>): string {
    const base = this.visible(activated)
      .map((t) => `- ${t.name}(${t.permission})：${t.description.split('\n')[0]}`)
      .join('\n')
    return `${base}${this.deferredCatalog(activated)}`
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
