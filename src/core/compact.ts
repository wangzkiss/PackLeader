/**
 * 分层上下文压缩（参考 deepseek-harness 的缓存友好策略）：
 *  1) 持久化工具结果剪枝（compaction/prune：头尾保留 + spill 指针，不改原日志，优先无模型释放空间）
 *  2) 按 Token 预算保留尾部 + 工具配对闭合切分（单轮多步同样可安全压缩，不再卡在 turn/end）
 *  3) 持久化摘要检查点（compaction/summary：复用原对话前缀吃满 Prompt Cache，8 段结构化工作记忆 + 旧摘要去重合并）
 *  4) 内存级紧急兜底裁剪（compactMessages：仅在极端溢出时触发，避免平时每步滑动修改前缀击穿缓存）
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
export const IMAGE_TOKEN_WEIGHT = 1000

/** 工具结果持久化剪枝的默认预算（与 deepseek-harness 对齐） */
export const PRUNE_DEFAULTS = {
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
} as const

export const PRUNE_MARKER = '\n\n[... 工具输出中间部分已省略 ...]\n\n'
export const SUMMARY_OPEN_TAG = '<compacted-summary>'
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * 复用原对话前缀的摘要指令：作为最后一条 user 消息追加在原 system + tools + 历史前缀之后，
 * 使上游 KV Cache 可以直接命中，同时输出固定 8 段结构化工作记忆并合并旧 checkpoint。
 */
export const COMPACTION_INSTRUCTION = [
  '你现在作为上下文压缩引擎。请将上面的历史对话压缩为一份结构化工作备忘，确保后续模型在不丢失关键信息的前提下无缝衔接当前任务。',
  '',
  '请严格按以下 Markdown 章节顺序输出，保留所有章节，用简洁要点列表（不要写大段散文）；某节无内容时写「(无)」，不要省略章节：',
  '',
  '## 原始目标与约束',
  '- [用户最初及演变后的核心需求、明确限制和偏好；关键措辞可原样保留]',
  '',
  '## 关键技术上下文',
  '- [涉及的架构、模块、框架、协议与约定]',
  '',
  '## 相关文件与代码',
  '- [精确文件路径：作用、已做改动、关键符号/函数签名]',
  '',
  '## 错误与修复记录',
  '- [遇到的报错原文、根因分析、修复方式及用户纠偏]',
  '',
  '## 待办事项',
  '- [用户明确要求但尚未完成的工作]',
  '',
  '## 当前进展',
  '- [截至此检查点正在推进的具体状态与验证结果]',
  '',
  '## 下一步行动',
  '- [紧接当前上下文应立即执行的下一步，若无则写「(无)」]',
  '',
  '## 关键决策与背景',
  '- [设计取舍与理由、环境信息、尚未解决的疑问]',
  '',
  '规则：',
  '- 总长度控制在 800~1500 字左右，优先保留精确文件路径、命令、报错字符串、标识符、数值与函数签名。',
  '- 忠实记录用户的反馈与纠偏，不要编造未出现的事实。',
  '- 不要提及本次压缩请求本身，也不要说「上下文已压缩」。',
  '- 只输出备忘正文，不要调用任何工具。',
  `- 如果上文中已经包含 ${SUMMARY_OPEN_TAG} 块，说明那是更早的检查点：不要原样照抄，请保留仍然有效的事实、丢弃已过时的信息，并与新增对话合并为一份统一的新备忘。`,
].join('\n')

const CHECKPOINT_PREAMBLE =
  '以下是系统自动生成的早期对话工作备忘（用于释放上下文窗口）。请将其视为已确立的背景事实，直接基于后续消息继续推进任务，无需复述或提及本备忘。'

/** 包装摘要为持久检查点正文 */
export function frameCompactedSummary(summary: string, coveredTurns = 0): string {
  const clean = summary.trim()
  const turnsLabel = coveredTurns > 0 ? `（覆盖前 ${coveredTurns} 轮）` : ''
  if (clean.includes(SUMMARY_OPEN_TAG)) {
    return `${CHECKPOINT_PREAMBLE}${turnsLabel}\n\n${clean}`
  }
  return `${CHECKPOINT_PREAMBLE}${turnsLabel}\n\n${SUMMARY_OPEN_TAG}\n${clean}\n${SUMMARY_CLOSE_TAG}`
}

/**
 * 轻量中英混合 Token 估算（零依赖）：
 * CJK 字符约 1.1 token/字，ASCII 与代码约 1 token / 3.5 字符。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk * 1.1 + other / 3.5)
}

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

/** 一条消息的估算 token 数 */
export function estimateMessageTokens(m: LlmMessage): number {
  let n = 6 + estimateTextTokens(m.content ?? '')
  if (m.toolCalls?.length) n += estimateTextTokens(JSON.stringify(m.toolCalls))
  if (m.images?.length) n += m.images.length * IMAGE_TOKEN_WEIGHT
  return n
}

export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  let n = 0
  for (const m of messages) n += estimateMessageTokens(m)
  return n
}

/** 收集最新压缩检查点之后生效的 tool/result 剪枝映射（targetSeq -> pruned content） */
export function collectPrunedToolMap(events: readonly SessionEvent[], minSeq = 0): Map<number, string> {
  const map = new Map<number, string>()
  for (const e of events) {
    if (e.seq <= minSeq) continue
    if (e.kind === 'compaction/prune') {
      map.set(e.targetSeq, e.content)
    }
  }
  return map
}

/** 单条会话事件的估算 token 数（非消息类事件返回 0） */
export function estimateEventTokens(e: SessionEvent, prunedMap?: ReadonlyMap<number, string>): number {
  if (e.kind === 'user/message') {
    const imgCount = (e.files ?? []).filter((f) => f.mime.startsWith('image/')).length
    return 6 + estimateTextTokens(e.text) + imgCount * IMAGE_TOKEN_WEIGHT
  }
  if (e.kind === 'assistant/message') {
    const tc = e.toolCalls?.length ? estimateTextTokens(JSON.stringify(e.toolCalls)) : 0
    return 6 + estimateTextTokens(e.text) + tc
  }
  if (e.kind === 'tool/result') {
    const text = prunedMap?.get(e.seq) ?? e.content
    const imgCount = e.images?.length ?? 0
    return 6 + estimateTextTokens(text) + imgCount * IMAGE_TOKEN_WEIGHT
  }
  if (e.kind === 'context/snapshot') {
    return 6 + estimateTextTokens(e.text)
  }
  return 0
}

/** 提取工具输出里的 spill 指针（压缩后仍保留，模型想看原文可以再 read） */
function extractSpillHint(text: string): string {
  const m = /完整内容见\s+([^\s\]）)]+)/.exec(text)
  return m ? `，完整内容见 ${m[1]}` : ''
}

/**
 * 确定性头尾保留剪枝（按 Unicode code point 切分，不撕裂代理对）。
 * 不含「已压缩 N 字符」字样，避免模型在正文中模仿该格式。
 */
export function pruneToolResultText(
  text: string,
  opts: { thresholdChars?: number; headChars?: number; tailChars?: number; spill?: string } = {},
): string | null {
  const thresholdChars = opts.thresholdChars ?? PRUNE_DEFAULTS.thresholdChars
  const headChars = opts.headChars ?? PRUNE_DEFAULTS.headChars
  const tailChars = opts.tailChars ?? PRUNE_DEFAULTS.tailChars
  const points = Array.from(text)
  if (points.length <= thresholdChars) return null
  const head = points.slice(0, headChars).join('')
  const tail = tailChars > 0 ? points.slice(Math.max(headChars, points.length - tailChars)).join('') : ''
  const spillPath = opts.spill ? `，完整内容见 ${opts.spill}` : extractSpillHint(text)
  const spillAlreadyKept = spillPath && (head.includes(spillPath) || tail.includes(spillPath))
  const marker = spillPath && !spillAlreadyKept
    ? `\n\n[... 工具输出中间部分已省略${spillPath} ...]\n\n`
    : PRUNE_MARKER
  const next = `${head}${marker}${tail}`
  return Array.from(next).length < points.length ? next : null
}

export interface PrunableToolResult {
  targetSeq: number
  callId: string
  content: string
  charsBefore: number
  charsAfter: number
}

/** 扫描当前活跃历史中超过预算、尚未剪枝的 tool/result 事件 */
export function findPrunableToolResults(
  events: readonly SessionEvent[],
  opts: { thresholdChars?: number; headChars?: number; tailChars?: number; keepRecentTools?: number } = {},
): PrunableToolResult[] {
  let prevSummarySeq = 0
  for (const e of events) {
    if (e.kind === 'compaction/summary') prevSummarySeq = Math.max(prevSummarySeq, e.throughSeq)
  }
  const prunedMap = collectPrunedToolMap(events, prevSummarySeq)
  const toolEvents: Array<Extract<SessionEvent, { kind: 'tool/result' }>> = []
  for (const e of events) {
    if (e.seq <= prevSummarySeq) continue
    if (e.kind === 'tool/result') toolEvents.push(e)
  }
  const keepRecent = Math.max(0, opts.keepRecentTools ?? 0)
  const cutoff = Math.max(0, toolEvents.length - keepRecent)
  const out: PrunableToolResult[] = []
  for (let i = 0; i < cutoff; i++) {
    const e = toolEvents[i]!
    const current = prunedMap.get(e.seq) ?? e.content
    const next = pruneToolResultText(current, {
      thresholdChars: opts.thresholdChars,
      headChars: opts.headChars,
      tailChars: opts.tailChars,
      spill: e.spill,
    })
    if (next === null) continue
    out.push({
      targetSeq: e.seq,
      callId: e.callId,
      content: next,
      charsBefore: current.length,
      charsAfter: next.length,
    })
  }
  return out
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

/**
 * 判断在 endIndex 处切分是否会拆散「调用在前半段、结果在后半段」的 tool_call / tool_result 配对。
 * 历史上因进程中断/崩溃留下的孤立 tool_call（后续根本不存在对应 tool/result）不应阻断切分：
 * 它们在 deriveMessages 里本就会补占位符，被纳入摘要反而能一并清理，绝不能让整个会话从此永久无法压缩。
 */
function isToolBalancedUpTo(events: readonly SessionEvent[], endIndex: number): boolean {
  const afterResultIds = new Set<string>()
  for (let i = endIndex + 1; i < events.length; i++) {
    const e = events[i]!
    if (e.kind === 'tool/result') afterResultIds.add(e.callId)
  }
  if (afterResultIds.size === 0) return true
  for (let i = 0; i <= endIndex; i++) {
    const e = events[i]!
    if (e.kind === 'assistant/message') {
      for (const tc of e.toolCalls ?? []) {
        if (afterResultIds.has(tc.id)) return false
      }
    }
  }
  return true
}

function isMessageEvent(e: SessionEvent): boolean {
  return e.kind === 'user/message' || e.kind === 'assistant/message' || e.kind === 'tool/result'
}

export interface CompactionSelection {
  throughSeq: number
  coveredTurns: number
  slice: SessionEvent[]
  beforeChars: number
  beforeTokens: number
}

/**
 * 选出一段可安全替换成摘要的历史前缀（按事件 seq 截断，且保证 tool_call/tool_result 成对闭合）。
 *
 * 两种选择策略：
 *  1) 给定 `retainTokens`（推荐，参考 deepseek-harness）：从末尾往前累加估算 token 直到凑够保留尾部，
 *     再向前对齐到最近的工具配对平衡边界；单轮多步同样可安全压缩，`retainTokens = 0` 时仅保留最后不可分割单元。
 *  2) 未给 `retainTokens`（兼容旧调用）：优先按完整轮次（turn/end）切，保留最近 keepRecentTurns 轮；
 *     单轮很长时退化到按 step/end 切，仍无切点则按尾部平衡消息边界切。
 */
export function selectCompactionBoundary(
  events: readonly SessionEvent[],
  opts: { keepRecentTurns?: number; keepRecentSteps?: number; retainTokens?: number } = {},
): CompactionSelection | null {
  let prevSummarySeq = 0
  for (const e of events) {
    if (e.kind === 'compaction/summary') prevSummarySeq = Math.max(prevSummarySeq, e.throughSeq)
  }

  const prunedMap = collectPrunedToolMap(events, prevSummarySeq)
  const active = events.filter(
    (e) => e.seq > prevSummarySeq && e.kind !== 'compaction/summary' && e.kind !== 'compaction/prune',
  )
  const msgIndices: number[] = []
  for (let i = 0; i < active.length; i++) {
    if (isMessageEvent(active[i]!)) msgIndices.push(i)
  }
  if (msgIndices.length < 2) return null

  let cutIdx = -1

  if (opts.retainTokens !== undefined) {
    // 策略 1：按 token 预算从尾部保留，再向前寻找最近的工具配对平衡切点
    const retainTokens = Math.max(0, opts.retainTokens)
    let accumulated = 0
    let keepFromMsgPos = msgIndices.length
    for (let pos = msgIndices.length - 1; pos >= 0; pos--) {
      const idx = msgIndices[pos]!
      accumulated += estimateEventTokens(active[idx]!, prunedMap)
      keepFromMsgPos = pos
      if (accumulated >= retainTokens) break
    }
    // 从 keepFromMsgPos - 1 往前找一个平衡切点（确保切点后仍至少保留最后不可分割单元）
    for (let pos = keepFromMsgPos - 1; pos >= 0; pos--) {
      const candidate = msgIndices[pos]!
      if (isToolBalancedUpTo(active, candidate)) {
        cutIdx = candidate
        break
      }
    }
  } else {
    // 策略 2（兼容旧调用）：按 turn/end → step/end → 最后平衡消息边界逐级退化
    const keepRecentTurns = opts.keepRecentTurns ?? 2
    const keepRecentSteps = opts.keepRecentSteps ?? 2

    const turnEnds: number[] = []
    for (let i = 0; i < active.length; i++) {
      if (active[i]!.kind === 'turn/end') turnEnds.push(i)
    }
    if (turnEnds.length > keepRecentTurns) {
      const candidate = turnEnds[turnEnds.length - 1 - keepRecentTurns]!
      if (isToolBalancedUpTo(active, candidate)) {
        cutIdx = candidate
      }
    }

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
            break
          }
        }
      }
    }
  }

  if (cutIdx < 0) return null

  // 若切点后面紧跟本步的 step/end 或 turn/end（且中间没有新消息），一并纳入切点避免残留空壳边界事件
  while (cutIdx + 1 < active.length) {
    const next = active[cutIdx + 1]!
    if (next.kind === 'step/end' || next.kind === 'turn/end' || next.kind === 'llm/usage') {
      cutIdx++
    } else {
      break
    }
  }

  const slice = active.slice(0, cutIdx + 1)
  if (!slice.some(isMessageEvent)) return null

  const throughSeq = slice[slice.length - 1]!.seq
  const coveredTurns = slice.filter((e) => e.kind === 'turn/end').length
  let beforeChars = 0
  let beforeTokens = 0
  for (const e of slice) {
    beforeTokens += estimateEventTokens(e, prunedMap)
    if (e.kind === 'user/message') beforeChars += e.text.length
    else if (e.kind === 'assistant/message') beforeChars += e.text.length + JSON.stringify(e.toolCalls ?? []).length
    else if (e.kind === 'tool/result') beforeChars += (prunedMap.get(e.seq) ?? e.content).length
  }
  return { throughSeq, coveredTurns, slice, beforeChars, beforeTokens }
}

/** 把待压缩事件段整理成给摘要模型看的紧凑文本（前缀复用失败时的降级路径） */
export function renderTranscriptForSummary(events: readonly SessionEvent[], maxChars = 24_000): string {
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
export function buildFallbackSummary(events: readonly SessionEvent[]): string {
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
