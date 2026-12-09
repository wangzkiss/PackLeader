/**
 * 建议性循环卫生护栏：检测模型连续以完全相同的参数反复调用同一工具。
 *
 * 借鉴 deepseek-harness `repeat-tool-reminder` 的核心原则：
 *  - 仅建议，不否决：绝不阻断合法的重复调用（比如轮询构建或复查文件），只附带提醒
 *  - 深度键排序规范化：`{a:1, b:2}` 与 `{b:2, a:1}` 视为同一签名
 *  - 排除无害工具（如 `todo_write`）：既不计数也不打断已有的重复链
 *  - 新用户消息（含插话）到来时 reset() 清零计数
 */

export interface RepeatGuardOptions {
  /** 触发提醒的连续重复次数，默认 [3, 5, 8] */
  thresholds?: number[]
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

export function callSignature(name: string, args: unknown): string {
  return `${name}:${canonicalJson(args)}`
}

export class RepeatToolGuard {
  private readonly thresholds: Set<number>
  private readonly firstThreshold: number
  private readonly exclude: Set<string>
  private readonly previewChars: number
  private lastSig = ''
  private streak = 0

  constructor(opts: RepeatGuardOptions = {}) {
    const list = (opts.thresholds ?? [3, 5, 8]).filter((n) => Number.isInteger(n) && n >= 2).sort((a, b) => a - b)
    this.thresholds = new Set(list.length ? list : [3, 5, 8])
    this.firstThreshold = Math.min(...this.thresholds)
    this.exclude = new Set(opts.exclude ?? ['todo_write'])
    this.previewChars = opts.previewChars ?? 300
  }

  /** 新用户指令到来时清零重复链 */
  reset(): void {
    this.lastSig = ''
    this.streak = 0
  }

  /** 观察一次工具调用（无论成功、失败还是被拒绝），命中阈值时返回建议性提醒 */
  observe(name: string, args: unknown): { count: number; reminder?: string } {
    if (this.exclude.has(name)) return { count: 0 }
    const sig = callSignature(name, args)
    if (sig === this.lastSig) {
      this.streak++
    } else {
      this.lastSig = sig
      this.streak = 1
    }
    if (!this.thresholds.has(this.streak)) return { count: this.streak }
    if (this.streak === this.firstThreshold) {
      return {
        count: this.streak,
        reminder: `[护栏提醒] 你已连续 ${this.streak} 次以完全相同的参数调用 ${name}。请先分析上一次结果，再决定换一种查法还是直接收尾。`,
      }
    }
    const raw = canonicalJson(args)
    const preview = raw.length > this.previewChars ? `${raw.slice(0, this.previewChars)}…` : raw
    return {
      count: this.streak,
      reminder:
        `[护栏提醒] 你已连续 ${this.streak} 次以完全相同的参数调用 ${name}（参数：${preview}）。` +
        '继续重复相同调用不会带来新信息，请立刻调整思路、换用其他工具，或基于已有证据给出结论。',
    }
  }
}
