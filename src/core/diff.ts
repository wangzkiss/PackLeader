/**
 * 行级 diff：给"改文件前先看一眼改了什么"用。
 *
 * 为什么要有这个：审批卡以前只给一个文件路径和「write 需要写权限」，
 * 等于让人在看不见内容的情况下按「允许一次」。真实项目里没人敢这么按。
 *
 * 三条自我约束：
 *  - 绝不抛异常：审批卡生成失败不能把整轮卡死，宁可退回只有路径的旧样子
 *  - 有上限：超大文件、超长改动只给摘要，不让一张卡片撑爆界面
 *  - 纯函数：不读盘、不碰会话，输入两段文本，输出一段可显示的统一 diff
 */

export interface DiffResult {
  /** 可直接显示的 unified diff 文本（已按 path 头包装） */
  text: string
  added: number
  removed: number
  /** 是否因为太长被截断 */
  truncated: boolean
  /** 额外说明：新建文件 / 二进制 / 太大只给摘要 */
  note?: string
}

export interface DiffOptions {
  /** 显示在 ---/+++ 头里的路径（一般是相对 workspace 的路径） */
  path?: string
  /** 变化处上下保留几行，默认 3 */
  context?: number
  /** 最多输出多少行 diff 正文，默认 120 */
  maxLines?: number
  /** 单侧超过多少行就放弃逐行比对，只给摘要，默认 20000 */
  maxFileLines?: number
}

const DEFAULTS = { context: 3, maxLines: 120, maxFileLines: 20_000 }

/** 一侧太大或两侧都很大时，LCS 会吃掉内存：超过这个格子数就降级成"整段替换" */
const MAX_DP_CELLS = 4_000_000

type Op = { kind: 'keep' | 'del' | 'add'; text: string }

/** 统一按 LF 切行，并去掉行尾 \r —— 否则 CRLF 文件会被算成"每一行都改了" */
function splitLines(s: string): string[] {
  if (s === '') return []
  // 末尾那个换行不代表多一行空行，跟大多数 diff 工具保持一致
  const body = s.endsWith('\n') ? s.slice(0, -1) : s
  return body.split('\n').map((l) => l.replace(/\r$/, ''))
}

const looksBinary = (s: string): boolean => s.includes('\u0000')

/**
 * 最长公共子序列，返回操作序列。
 * 先剥掉公共前后缀，只在中间那段做 DP —— 改一个函数的场景下中间通常只有几十行。
 */
function diffLines(a: string[], b: string[]): { ops: Op[]; degraded: boolean } {
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const ops: Op[] = []
  for (let i = 0; i < pre; i++) ops.push({ kind: 'keep', text: a[i] ?? '' })

  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  let degraded = false

  if (midA.length === 0) {
    for (const t of midB) ops.push({ kind: 'add', text: t })
  } else if (midB.length === 0) {
    for (const t of midA) ops.push({ kind: 'del', text: t })
  } else if (midA.length * midB.length > MAX_DP_CELLS) {
    // 规模太大：不猜对齐关系，老实说"这段整个换了"。比卡住或给错位置强。
    degraded = true
    for (const t of midA) ops.push({ kind: 'del', text: t })
    for (const t of midB) ops.push({ kind: 'add', text: t })
  } else {
    const n = midA.length
    const m = midB.length
    const w = m + 1
    // dp[i][j] = midA[i..] 与 midB[j..] 的 LCS 长度（倒着填，回溯时从头走）
    const dp = new Int32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          midA[i] === midB[j]
            ? (dp[(i + 1) * w + j + 1] ?? 0) + 1
            : Math.max(dp[(i + 1) * w + j] ?? 0, dp[i * w + j + 1] ?? 0)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: 'keep', text: midA[i] ?? '' })
        i++
        j++
      } else if ((dp[(i + 1) * w + j] ?? 0) >= (dp[i * w + j + 1] ?? 0)) {
        ops.push({ kind: 'del', text: midA[i] ?? '' })
        i++
      } else {
        ops.push({ kind: 'add', text: midB[j] ?? '' })
        j++
      }
    }
    while (i < n) ops.push({ kind: 'del', text: midA[i++] ?? '' })
    while (j < m) ops.push({ kind: 'add', text: midB[j++] ?? '' })
  }

  for (let k = a.length - suf; k < a.length; k++) ops.push({ kind: 'keep', text: a[k] ?? '' })
  return { ops, degraded }
}

/** 把操作序列切成 hunk（变化处 ±context 行，相隔太远的断成两段） */
function toHunks(ops: Op[], context: number): Array<{ fromStart: number; toStart: number; lines: Op[] }> {
  const changed: number[] = []
  ops.forEach((op, i) => {
    if (op.kind !== 'keep') changed.push(i)
  })
  if (changed.length === 0) return []

  // 每处变化的保留区间 [from, to]，相邻/重叠的合并
  const spans: Array<[number, number]> = []
  for (const idx of changed) {
    const from = Math.max(0, idx - context)
    const to = Math.min(ops.length - 1, idx + context)
    const last = spans[spans.length - 1]
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else spans.push([from, to])
  }

  // 行号前缀：要算出每个 hunk 在原文件/新文件里从第几行开始
  const fromAt: number[] = new Array(ops.length)
  const toAt: number[] = new Array(ops.length)
  let f = 1
  let t = 1
  for (let i = 0; i < ops.length; i++) {
    fromAt[i] = f
    toAt[i] = t
    const op = ops[i]!
    if (op.kind !== 'add') f++
    if (op.kind !== 'del') t++
  }

  return spans.map(([from, to]) => ({
    fromStart: fromAt[from] ?? 1,
    toStart: toAt[from] ?? 1,
    lines: ops.slice(from, to + 1),
  }))
}

/**
 * 生成统一的 diff 文本。
 *
 * @param before 改之前的内容（文件不存在传空串）
 * @param after  改之后的内容
 */
export function unifiedDiff(before: string, after: string, opts: DiffOptions = {}): DiffResult {
  const context = opts.context ?? DEFAULTS.context
  const maxLines = opts.maxLines ?? DEFAULTS.maxLines
  const maxFileLines = opts.maxFileLines ?? DEFAULTS.maxFileLines
  const path = opts.path ?? 'file'

  if (before === after) {
    return { text: '', added: 0, removed: 0, truncated: false, note: '内容没有变化' }
  }
  if (looksBinary(before) || looksBinary(after)) {
    return { text: '', added: 0, removed: 0, truncated: false, note: '二进制文件，不显示内容' }
  }

  const a = splitLines(before)
  const b = splitLines(after)

  let note: string | undefined
  if (a.length > maxFileLines || b.length > maxFileLines) {
    // 上万行的文件逐行比对没意义，人也不会去读那张卡
    const added = Math.max(0, b.length - a.length)
    return {
      text: '',
      added,
      removed: Math.max(0, a.length - b.length),
      truncated: true,
      note: `文件太大（${a.length} → ${b.length} 行），只给行数变化`,
    }
  }

  const { ops, degraded } = diffLines(a, b)
  if (degraded) note = '改动过大，按整段替换显示'

  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.kind === 'add') added++
    else if (op.kind === 'del') removed++
  }

  const hunks = toHunks(ops, context)
  if (hunks.length === 0) {
    return { text: '', added: 0, removed: 0, truncated: false, note: '内容没有变化' }
  }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`]
  let shown = 0
  let truncated = false
  let hidden = 0

  for (const h of hunks) {
    const fromCount = h.lines.filter((l) => l.kind !== 'add').length
    const toCount = h.lines.filter((l) => l.kind !== 'del').length
    if (shown + h.lines.length + 1 > maxLines) {
      // 这一整段都放不下了：后面的变化只记数，不显示
      truncated = true
      hidden += h.lines.length
      continue
    }
    out.push(`@@ -${h.fromStart},${fromCount} +${h.toStart},${toCount} @@`)
    shown += 1
    for (const l of h.lines) {
      out.push(`${l.kind === 'keep' ? ' ' : l.kind === 'del' ? '-' : '+'}${l.text}`)
      shown++
    }
  }

  if (truncated) {
    out.push(`… 还有 ${hidden} 行未显示（改动太大，建议分几次改或直接看文件）`)
  }

  return { text: out.join('\n'), added, removed, truncated, note }
}

/** 单行摘要：「src/a.ts  +12 −3」 */
export function diffSummary(r: Pick<DiffResult, 'added' | 'removed'>): string {
  if (r.added === 0 && r.removed === 0) return '无内容变化'
  return `+${r.added} −${r.removed}`
}

/** 工具在审批前能给出的预览（不落盘，只算一遍会发生什么） */
export interface DiffPreview extends DiffResult {
  /** 相对 workspace 的路径，直接显示 */
  path: string
  /** 目标文件原本是否存在（不存在 = 新建） */
  created: boolean
}
