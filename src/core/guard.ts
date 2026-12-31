/**
 * 建议性循环卫生护栏：检测模型以完全相同的参数反复调用同一工具
 * （包括连续相同调用 A→A→A，以及多步周期打转 A→B→C→A→B→C）。
 *
 * 借鉴 deepseek-harness `repeat-tool-reminder` 的核心原则：
 *  - 仅建议，不否决：绝不阻断合法的重复调用（比如轮询构建或复查文件），只附带提醒
 *  - 深度键排序规范化：`{a:1, b:2}` 与 `{b:2, a:1}` 视为同一签名
 *  - 排除无害工具（如 `todo_write`）：既不计数也不打断已有的重复链
 *  - 新用户消息（含插话）到来时 reset() 清零计数
 */

export interface RepeatGuardOptions {
  /** 触发提醒的重复次数（同时适用于连续重复与滑动窗口内频次），默认 [3, 5, 8] */
  thresholds?: number[]
  /** 滑动窗口大小（检测多步周期打转 A→B→C→A→B→C），默认 24 */
  windowSize?: number
  /** 豁免工具名，默认 ['todo_write'] */
  exclude?: string[]
  /** 详细提醒里展示的参数预览最大长度，默认 300 */
  previewChars?: number
}

/** 深度键排序后的稳定 JSON 字符串，使参数对象键序不同也能精确判重 */
export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v
    if (seen.has(v)) return '[Circular]'
    seen.add(v)
    if (Array.isArray(v)) return v.map(normalize)
    const obj = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(obj).sort()) {
      const val = obj[k]
      if (val !== undefined) out[k] = normalize(val)
    }
    return out
  }
  try {
    return JSON.stringify(normalize(value)) ?? ''
  } catch {
    return String(value ?? '')
  }
}

/** 纯展示/说明类参数键：不改变工具实际执行效果，判重时忽略（防止模型仅递增 description 如「第60次重跑」绕过死循环检测） */
const NON_FUNCTIONAL_ARG_KEYS = new Set(['description', 'explanation', 'toolSummary'])

/** 剥离纯说明字段并对 shell 命令做轻量空白归一化，生成语义稳定的判重参数 */
function normalizeArgsForSignature(name: string, args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const src = args as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    if (NON_FUNCTIONAL_ARG_KEYS.has(k)) continue
    if (name === 'shell' && k === 'command' && typeof v === 'string') {
      out[k] = v.trim().replace(/\s+/g, ' ')
    } else {
      out[k] = v
    }
  }
  return out
}

export function callSignature(name: string, args: unknown): string {
  return `${name}:${canonicalJson(normalizeArgsForSignature(name, args))}`
}

export class RepeatToolGuard {
  private readonly thresholds: Set<number>
  private readonly firstThreshold: number
  private readonly windowSize: number
  private readonly exclude: Set<string>
  private readonly previewChars: number
  private lastSig = ''
  private streak = 0
  private recent: string[] = []

  constructor(opts: RepeatGuardOptions = {}) {
    const list = (opts.thresholds ?? [3, 5, 8]).filter((n) => Number.isInteger(n) && n >= 2).sort((a, b) => a - b)
    this.thresholds = new Set(list.length ? list : [3, 5, 8])
    this.firstThreshold = Math.min(...this.thresholds)
    this.windowSize = Math.max(6, opts.windowSize ?? 24)
    this.exclude = new Set(opts.exclude ?? ['todo_write'])
    this.previewChars = opts.previewChars ?? 300
  }

  /** 新用户指令到来时清零重复链与滑动窗口 */
  reset(): void {
    this.lastSig = ''
    this.streak = 0
    this.recent = []
  }

  /** 观察一次工具调用（无论成功、失败还是被拒绝），命中连续或周期重复阈值时返回建议性提醒 */
  observe(name: string, args: unknown): { count: number; streak: number; reminder?: string } {
    if (this.exclude.has(name)) return { count: 0, streak: 0 }
    const sig = callSignature(name, args)
    if (sig === this.lastSig) {
      this.streak++
    } else {
      this.lastSig = sig
      this.streak = 1
    }
    this.recent.push(sig)
    if (this.recent.length > this.windowSize) this.recent.shift()

    let windowCount = 0
    for (const s of this.recent) {
      if (s === sig) windowCount++
    }

    const previewOf = (): string => {
      const raw = canonicalJson(args)
      return raw.length > this.previewChars ? `${raw.slice(0, this.previewChars)}…` : raw
    }

    // 1) 连续相同调用优先（精确给出连续次数）
    if (this.thresholds.has(this.streak)) {
      if (this.streak === this.firstThreshold) {
        return {
          count: this.streak,
          streak: this.streak,
          reminder: `[护栏提醒] 你已连续 ${this.streak} 次以完全相同的参数调用 ${name}。请先分析上一次结果，再决定换一种查法还是直接收尾。`,
        }
      }
      return {
        count: this.streak,
        streak: this.streak,
        reminder:
          `[护栏提醒] 你已连续 ${this.streak} 次以完全相同的参数调用 ${name}（参数：${previewOf()}）。` +
          '继续重复相同调用不会带来新信息，请立刻调整思路、换用其他工具，或基于已有证据给出结论。',
      }
    }

    // 2) 非连续但滑动窗口内高频重复（捕获 A→B→C→A→B→C 周期性打转）
    if (windowCount > this.streak && this.thresholds.has(windowCount)) {
      if (windowCount === this.firstThreshold) {
        return {
          count: windowCount,
          streak: this.streak,
          reminder:
            `[护栏提醒] 你在最近 ${this.recent.length} 次工具调用中已第 ${windowCount} 次以完全相同的参数调用 ${name}（疑似循环重复）。` +
            '请先汇总前面已拿到的结果，再决定换一种查法还是直接收尾。',
        }
      }
      return {
        count: windowCount,
        streak: this.streak,
        reminder:
          `[护栏提醒] 你在最近 ${this.recent.length} 次工具调用中已第 ${windowCount} 次以完全相同的参数调用 ${name}（参数：${previewOf()}）。` +
          '已陷入周期性循环重复，继续重跑相同查询不会带来新信息，请立刻停止循环并基于已有证据直接作答。',
      }
    }

    return { count: Math.max(this.streak, windowCount), streak: this.streak }
  }
}
