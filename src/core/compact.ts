/**
 * 三级上下文压缩：
 *  1) 工具结果剪枝（保留首行 + spill 文件路径指针）
 *  2) 历史图片卸载（移除早期消息的 base64，保留路径说明）
 *  3) 持久化摘要检查点（compaction/summary 事件，保持 tool_call/tool_result 配对完整）
 */

import type { SessionEvent } from './events.ts'
import type { LlmMessage } from './types.ts'

export interface CompactResult {
  messages: LlmMessage[]
  /** 被压缩的消息条数（0 = 没动） */
  compacted: number
  /** 被卸载的历史图片张数 */
  imagesOffloaded: number
  /** 压缩前 / 后的估算字符数 */
  before: number
  after: number
}

const TOOL_KEEP = 600
const TOOL_KEEP_HARD = 200
const ASSISTANT_KEEP = 1200
const USER_KEEP = 1500
const IMAGE_CHAR_WEIGHT = 2000

/** 一条消息的估算字符数（图片按 2000 字符/张粗算） */
export function messageChars(m: LlmMessage): number {
  let n = m.content?.length ?? 0
  if (m.toolCalls?.length) n += JSON.stringify(m.toolCalls).length
  if (m.images?.length) n += m.images.length * IMAGE_CHAR_WEIGHT
  return n
}

export function historyChars(history: LlmMessage[]): number {
  let n = 0
  for (const m of history) n += messageChars(m)
  return n
}

/** 提取工具输出里的 spill 指针（压缩后仍保留，模型想看原文可以再 read） */
function extractSpillHint(text: string): string {
  const m = /完整内容见\s+([^\s\]）)]+)/.exec(text)
  return m ? `，完整内容见 ${m[1]}` : ''
}

/** 工具输出压成「首行 + 说明」，保留 spill 指针（只用于 role=tool，避免污染 assistant 输出风格） */
function condenseTool(text: string, keep: number): string {
  if (text.length <= keep) return text
  const firstLine = text.split('\n').find((l) => l.trim().length > 0) ?? ''
  const picked = firstLine.length <= keep ? firstLine : firstLine.slice(0, keep)
  const spill = extractSpillHint(text)
  return `${picked}\n… [工具输出已压缩 ${text.length - picked.length} 字符${spill}]`
}

/**
 * 截断对话正文（assistant / user）：保留多行有效正文并在换行边界收尾。
 * 绝不插入「… [已压缩 N 字符]」占位符，否则模型（如 qwen4-max）在长对话里会模仿该格式，
 * 把自己的最终结论也写成「## 结论：… [已压缩 2137 字符]」。
 */
function truncateProse(text: string, keep: number): string {
  if (text.length <= keep) return text
  const slice = text.slice(0, keep)
  const lastNl = slice.lastIndexOf('\n')
  const cut = lastNl > Math.floor(keep * 0.6) ? slice.slice(0, lastNl) : slice
  return cut.trimEnd()
}

export function compactMessages(history: LlmMessage[], maxChars: number, keepRecent = 6): CompactResult {
  const before = historyChars(history)
  if (before <= maxChars || history.length === 0) {
    return { messages: history, compacted: 0, imagesOffloaded: 0, before, after: before }
  }

  const out = history.map((m) => ({ ...m }))
  const target = Math.floor(maxChars * 0.7)
  let total = before
  let compacted = 0
  let imagesOffloaded = 0
  const limit = Math.max(0, out.length - keepRecent)

  const shrinkTool = (i: number, keep: number): void => {
    const m = out[i]!
    const cur = m.content ?? ''
    const next = condenseTool(cur, keep)
    if (next.length >= cur.length) return
    total -= cur.length - next.length
    m.content = next
    compacted++
  }

  const shrinkProse = (i: number, keep: number): void => {
    const m = out[i]!
    const cur = m.content ?? ''
    const next = truncateProse(cur, keep)
    if (next.length >= cur.length) return
    total -= cur.length - next.length
    m.content = next
    compacted++
  }

  // 第一级：卸载早期消息的图片 base64（保留路径说明，省掉大量视觉 token）
  for (let i = 0; i < limit && total > target; i++) {
    const m = out[i]!
    if (!m.images?.length) continue
    const n = m.images.length
    const note = `\n[历史图片已卸载：${n} 张，需要重看请用 view_image 读取对应路径]`
    total -= n * IMAGE_CHAR_WEIGHT
    total += note.length
    m.content = `${m.content ?? ''}${note}`
    delete m.images
    imagesOffloaded += n
    compacted++
  }

  // 第二级：优先只压缩工具结果到 600 字（保留 spill 指针），不动助手结论与用户提问
  for (let i = 0; i < limit && total > target; i++) {
    if (out[i]!.role === 'tool') shrinkTool(i, TOOL_KEEP)
  }

  // 第三级：还不够就把工具结果压得更狠（200 字），仍优先保护助手结论
  for (let i = 0; i < limit && total > target; i++) {
    if (out[i]!.role === 'tool') shrinkTool(i, TOOL_KEEP_HARD)
  }

  // 第四级（极端兜底）：所有工具结果压完仍超标，才按多行正文裁剪早期 assistant / user（不加 [已压缩] 模板字样）
  for (let i = 0; i < limit && total > target; i++) {
    const m = out[i]!
    if (m.role === 'assistant') shrinkProse(i, ASSISTANT_KEEP)
    else if (m.role === 'user') shrinkProse(i, USER_KEEP)
  }

  return { messages: out, compacted, imagesOffloaded, before, after: total }
}

/** 判断 events[0..endIndex] 之间是否所有 assistant(toolCalls) 都已配齐 tool/result */
function isToolBalancedUpTo(events: SessionEvent[], endIndex: number): boolean {
  const pending = new Set<string>()
  for (let i = 0; i <= endIndex; i++) {
    const e = events[i]!
    if (e.kind === 'assistant/message') {
      for (const tc of e.toolCalls ?? []) pending.add(tc.id)
    } else if (e.kind === 'tool/result') {
      pending.delete(e.callId)
    }
  }
  return pending.size === 0
}

export interface CompactionSelection {
  throughSeq: number
  coveredTurns: number
  slice: SessionEvent[]
  beforeChars: number
}

/**
 * 选出一段可安全替换成摘要的历史前缀（按事件 seq 截断，且保证 tool_call/tool_result 成对闭合）。
 * 优先按完整轮次（turn/end）切，保留最近 keepRecentTurns 轮；单轮特别长时退化到按 step/end 切。
 */
export function selectCompactionBoundary(
  events: SessionEvent[],
  opts: { keepRecentTurns?: number; keepRecentSteps?: number } = {},
): CompactionSelection | null {
  const keepRecentTurns = opts.keepRecentTurns ?? 2
  const keepRecentSteps = opts.keepRecentSteps ?? 2

  let prevSummarySeq = 0
  for (const e of events) {
    if (e.kind === 'compaction/summary') prevSummarySeq = Math.max(prevSummarySeq, e.throughSeq)
  }

  const active = events.filter((e) => e.seq > prevSummarySeq && e.kind !== 'compaction/summary')
  if (active.length < 4) return null

  const turnEnds: number[] = []
  for (let i = 0; i < active.length; i++) {
    if (active[i]!.kind === 'turn/end') turnEnds.push(i)
  }

  let cutIdx = -1
  let coveredTurns = 0
  if (turnEnds.length > keepRecentTurns) {
    const candidate = turnEnds[turnEnds.length - 1 - keepRecentTurns]!
    if (isToolBalancedUpTo(active, candidate)) {
      cutIdx = candidate
      coveredTurns = turnEnds.length - keepRecentTurns
    }
  }

  // 轮数不多但当前/最后一轮步数很长：在 step/end 处切，保留最近几步
  if (cutIdx < 0) {
    const stepEnds: number[] = []
    for (let i = 0; i < active.length; i++) {
      if (active[i]!.kind === 'step/end') stepEnds.push(i)
    }
    if (stepEnds.length > keepRecentSteps) {
      for (let j = stepEnds.length - 1 - keepRecentSteps; j >= 0; j--) {
        const candidate = stepEnds[j]!
        if (isToolBalancedUpTo(active, candidate)) {
          cutIdx = candidate
          coveredTurns = active.slice(0, candidate + 1).filter((e) => e.kind === 'turn/end').length
          break
        }
      }
    }
  }

  if (cutIdx < 0) return null
  const slice = active.slice(0, cutIdx + 1)
  const throughSeq = slice[slice.length - 1]!.seq
  let beforeChars = 0
  for (const e of slice) {
    if (e.kind === 'user/message') beforeChars += e.text.length
    else if (e.kind === 'assistant/message') beforeChars += e.text.length + JSON.stringify(e.toolCalls ?? []).length
    else if (e.kind === 'tool/result') beforeChars += e.content.length
  }
  return { throughSeq, coveredTurns, slice, beforeChars }
}

/** 把待压缩事件段整理成给摘要模型看的紧凑文本 */
export function renderTranscriptForSummary(events: SessionEvent[], maxChars = 24_000): string {
  const lines: string[] = []
  let total = 0
  for (const e of events) {
    let line = ''
    if (e.kind === 'user/message') {
      line = `[用户] ${e.text.slice(0, 1200)}`
    } else if (e.kind === 'assistant/message') {
      const tools = e.toolCalls?.length ? ` (调用工具: ${e.toolCalls.map((c) => c.name).join(', ')})` : ''
      const text = e.text.trim() ? e.text.slice(0, 1200) : ''
      if (text || tools) line = `[助手]${tools} ${text}`.trim()
    } else if (e.kind === 'tool/result') {
      // 这里只取首段纯文本，不能用 condenseTool：它会在末尾追加「… [工具输出已压缩 N 字符]」占位符，
      // 进了摘要提示词后模型会模仿这个格式，把自己的最终结论也写成「… [已压缩 2137 字符]」。
      const head = e.content.replace(/\s+/g, ' ').trim().slice(0, 240)
      line = `[工具:${e.name} ${e.ok ? 'OK' : 'FAIL'}] ${head}`
    } else if (e.kind === 'verify/end') {
      line = `[验证:${e.label}] ${e.ok ? '通过' : `失败 exit=${e.exitCode}`}`
    }
    if (!line) continue
    if (total + line.length + 1 > maxChars) {
      lines.push('…（更早片段已省略）')
      break
    }
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

/** 摘要模型失败时的纯本地兜底摘要（确定性提取关键提问、改过的文件与最终结论） */
export function buildFallbackSummary(events: SessionEvent[]): string {
  const users: string[] = []
  const touched = new Set<string>()
  let lastAnswer = ''
  for (const e of events) {
    if (e.kind === 'user/message' && !e.text.startsWith('[自动验证]')) {
      users.push(e.text.replace(/\s+/g, ' ').trim().slice(0, 120))
    } else if (e.kind === 'tool/call' && (e.call.name === 'write' || e.call.name === 'edit')) {
      const p = (e.call.args as Record<string, unknown> | undefined)?.path
      if (typeof p === 'string' && p) touched.add(p)
    } else if (e.kind === 'assistant/message' && e.text.trim()) {
      lastAnswer = e.text.replace(/\s+/g, ' ').trim().slice(0, 400)
    }
  }
  const parts: string[] = []
  if (users.length) parts.push(`- 早期提问：${users.slice(-4).join('；')}`)
  if (touched.size) parts.push(`- 涉及改动文件：${[...touched].slice(0, 20).join('、')}`)
  if (lastAnswer) parts.push(`- 阶段结论：${lastAnswer}`)
  return parts.join('\n') || '（已压缩早期对话历史）'
}
