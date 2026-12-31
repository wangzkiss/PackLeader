/**
 * 主循环：turn → step → tool batch，全程落事件。
 *
 * 与 DSH agent-loop 同构的最小实现：
 *   1. 请求前从日志投影消息（deriveMessages），不维护第二份状态
 *   2. 工具调用逐条过流水线：策略 → 审批 → 快照 → 执行 → 截断 → 审计
 *   3. 每一步结束落 step/end，每轮结束落 turn/end；崩溃只会丢最后一条
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Audit } from './audit.ts'
import type { ApprovalBroker } from './approval.ts'
import type { Checkpoints } from './checkpoint.ts'
import type { Policy } from './policy.ts'
import { dangerOf } from './policy.ts'
import type { Session } from './session.ts'
import type { Asker, Tool, ToolRegistry } from './tools.ts'
import {
  COMPACTION_INSTRUCTION,
  IMAGE_TOKEN_WEIGHT,
  buildFallbackSummary,
  collectPrunedToolMap,
  compactMessages,
  estimateEventTokens,
  estimateMessagesTokens,
  estimateTextTokens,
  findPrunableToolResults,
  renderTranscriptForSummary,
  selectCompactionBoundary,
} from './compact.ts'
import { RepeatToolGuard, callSignature } from './guard.ts'
import { invalidateAllReadCaches } from '../tools/fs.ts'
import type { Attachment, Decision, LlmMessage, ToolCall, ToolResult } from './types.ts'
import type { DiffPreview } from './diff.ts'
import { alreadyRanVerifier, detectVerifier, looksPassedDespiteExit, runVerifier, type VerifyResult } from './verify.ts'
import { estimateCallCostRmb } from './usage.ts'
import type { HookRunner } from './hooks.ts'
import { LlmError, type OpenAiClient } from '../llm/openai.ts'

export interface PendingInsert {
  text: string
  displayText?: string
  files?: Attachment[]
  at: number
}

export interface Renderer {
  onTurnStart?(turn: number, text: string, files?: Attachment[]): void
  onStepStart?(step: number): void
  onReasoning?(chunk: string): void
  onText?(chunk: string): void
  onAssistantEnd?(text: string): void
  /** ms 是这一次模型调用的耗时（含等待），性能日志用它统计慢调用 */
  onUsage?(usage: { prompt: number; completion: number; cacheRead: number; cacheWrite: number; contextTokens?: number; model: string; ms?: number }): void
  onToolStart?(call: ToolCall): void
  onToolEnd?(call: ToolCall, result: ToolResult): void
  onVerifyStart?(label: string, round: number): void
  onVerifyEnd?(r: VerifyResult, round: number): void
  onUserInsert?(text: string, files?: Attachment[]): void
  onNotice?(text: string): void
}

export interface AgentOptions {
  session: Session
  llm: OpenAiClient
  tools: ToolRegistry
  policy: Policy
  broker: ApprovalBroker
  checkpoints: Checkpoints
  audit: Audit
  dataDir: string
  renderer?: Renderer
  maxSteps?: number
  maxOutputBytes?: number
  /** 静态系统提示词（保持不变以利于上游 Prompt Cache 命中） */
  systemPrompt?: string
  /** 缓存安全的动态运行时上下文（如项目记忆）：仅在变化时作为 context/snapshot 追加在历史尾部 */
  runtimeContext?: () => Promise<string> | string
  signal?: AbortSignal
  /**
   * 验证闭环：改过文件后自动跑的项目测试。
   *  - undefined：自动识别（detectVerifier）
   *  - null：关掉
   *  - {label}：用指定的命令
   */
  verify?: { label: string } | null
  /** 验证失败后最多让它自己修几轮（默认 1，够用又不至于上头） */
  maxVerifyRounds?: number
  /** 验证超时，默认 180s */
  verifyTimeoutMs?: number
  /** 上下文压缩阈值（估算字符数，默认 240k ≈ 60k token） */
  maxContextChars?: number
  /** 当前模型上下文窗口大小（token 数，或动态读取函数）；提供后启用基于真实 token 的 pre-step 自动压力压缩 */
  contextWindow?: number | (() => number | null | undefined)
  /** 提问通道（GUI 注入；没有时 ask 工具会如实说没通道） */
  ask?: Asker
  /** 模型能不能看图（关掉时截图只给路径、不读 base64），默认开 */
  vision?: boolean
  /** 轮内待注入的插话队列（由宿主推入，循环在步骤边界统一落盘，避免与在途 LLM/工具调用因果倒置） */
  insertQueue?: PendingInsert[]
  /** 费用预算提醒与熔断护栏 */
  budget?: {
    perTurnRmb?: number
    dailyRmb?: number
    action?: 'warn' | 'pause'
    /** 查询今日已花费用（不含本轮）的回调 */
    dailySpentRmb?: () => number
  }
  /** 轻量快模型客户端（可选：压缩降级摘要等后台任务优先使用） */
  fastLlm?: OpenAiClient
  /** 主供应商连续故障时的自动 Fallback 备用供应商列表 */
  fallbackLlms?: Array<{ label: string; client: OpenAiClient }>
  /** 生命周期钩子执行器（PreToolUse / PostToolUse / TurnEnd） */
  hooks?: HookRunner
}

export interface CompactionOutcome {
  coveredTurns: number
  throughSeq: number
  beforeChars: number
  afterChars: number
  summary: string
  prunedTools: number
  prunedChars: number
}

export interface TurnResult {
  text: string
  steps: number
  toolCalls: number
  reason: 'done' | 'max-steps' | 'error' | 'cancelled'
  error?: string
}

// 单轮步数上限：复杂任务（多文件改动 + 验证闭环）40 步常常不够，中途被强制收尾；
// 提到 100 步，仍然有硬上限，不会无限跑。命令行 --max-steps 可覆盖。
const DEFAULT_MAX_STEPS = 100
const DEFAULT_MAX_OUTPUT = 64 * 1024

/**
 * 预算提醒窗口：剩余步数进到这个范围，每次请求末尾都提一句还剩几步（100 步 → 15 步）。
 * 提前打招呼，模型会自己收尾；不提醒的话它一路调工具，到第 maxSteps 步被硬掰断，任务停在半截。
 */
function budgetWarnAt(maxSteps: number): number {
  return Math.min(20, Math.max(5, Math.round(maxSteps * 0.15)))
}
/** 上下文压缩阈值：估算字符数超了就把早期的工具结果压成摘要 */
const DEFAULT_MAX_CONTEXT = 240_000

/** 按字节预算取一段前缀，不把多字节字符切碎 */
function headOfBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  // 最后一格可能正好落在 emoji 的代理对中间，退回去一个，别留下孤立代理项
  if (lo > 0 && isHighSurrogate(s.charCodeAt(lo - 1))) lo--
  return s.slice(0, lo)
}

/** 按字节预算取一段后缀，不把多字节字符切碎 */
function tailOfBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (Buffer.byteLength(s.slice(mid), 'utf8') <= maxBytes) hi = mid
    else lo = mid + 1
  }
  // 起点落在代理对的后半截时往后挪一格
  if (lo < s.length && isLowSurrogate(s.charCodeAt(lo))) lo++
  return s.slice(lo)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * 把超长输出裁到 max 字节以内：头 60% + 尾 25% 的字节预算。
 * 早先按「原内容的 60% 字符 + 25% 字符」切，758KB 的输出裁完还剩 645KB，
 * 64KB 的上限等于没设——按预算切才能真正把上下文压住。
 */
export function truncateOutput(
  content: string,
  max: number,
  spill?: string,
): { content: string; truncated: boolean; omittedChars: number } {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes <= max) return { content, truncated: false, omittedChars: 0 }
  const head = headOfBytes(content, Math.floor(max * 0.6))
  const tail = tailOfBytes(content, Math.floor(max * 0.25))
  const omitted = content.length - head.length - tail.length
  const where = spill ? `，完整内容见 ${spill}` : ''
  return {
    content: `${head}\n\n… [省略 ${omitted} 字符 / 共 ${bytes} 字节${where}] …\n\n${tail}`,
    truncated: true,
    omittedChars: omitted,
  }
}

/**
 * 重复调用时留在正文里的片段：头 200 字足已让模型认出「就是上次那个结果」，
 * 又不会把整段（有的上万字）再塞一遍上下文。
 */
function headOfDup(s: string, max = 200): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`
}

/** 自动压力压缩的绝对 token 封顶：即使模型宣称 200k~1M 窗口，超过 160k 也先压缩再发，控制首字节延迟与成本 */
const MAX_AUTO_COMPACT_THRESHOLD_TOKENS = 160_000

function isEmptyToolArgs(args: unknown): boolean {
  if (args == null) return true
  if (typeof args !== 'object' || Array.isArray(args)) return false
  return Object.keys(args as Record<string, unknown>).length === 0
}

function formatToolSpecHint(tool: Tool | undefined): string {
  if (!tool) return ''
  const schema = tool.parameters as {
    required?: string[]
    properties?: Record<string, { type?: string; description?: string }>
  }
  const req = Array.isArray(schema?.required) ? schema.required : []
  if (!req.length) return ''
  const props = schema?.properties ?? {}
  const lines = req.map((k) => {
    const p = props[k]
    const desc = p?.description ? `：${p.description.slice(0, 80)}` : ''
    return `  - ${k}${p?.type ? ` (${p.type})` : ''}${desc}`
  })
  return `[系统提示] 工具 ${tool.name} 的调用参数为空，必须提供以下参数：\n${lines.join('\n')}`
}

export class Agent {
  private opts: AgentOptions
  private insertQueue: PendingInsert[]
  /** 本会话内已授权「同类操作不再问」的 key（tool:目标） */
  private readonly sessionAllowed = new Set<string>()
  /** 本会话内通过 tool_search 激活的延迟工具名（单调追加，保 Prompt Cache） */
  private readonly activatedTools = new Set<string>()
  /** 可逐轮设置：GUI 点「停止」时中断当前轮，不需要重建 Agent */
  signal?: AbortSignal
  /** 当前正在等待审批的请求 id */
  pendingApproval: string | null = null
  /** 本轮上一次触发自动压缩的 step（用于短冷却防连续抖动） */
  private lastAutoCompactStep = -999
  /** 上下文压缩/剪枝代际号：每次压缩或剪枝后递增，用于清空同轮 seenCalls 去重表 */
  private compactionEpoch = 0

  constructor(opts: AgentOptions) {
    this.opts = opts
    this.signal = opts.signal
    this.insertQueue = opts.insertQueue ?? []
  }

  enqueueInsert(item: PendingInsert): void {
    this.insertQueue.push(item)
  }

  private hasPendingInserts(): boolean {
    return this.insertQueue.length > 0
  }

  /** 将轮内排队的插话在安全步骤边界落盘并通知渲染器，确保严格排在已完成步骤之后 */
  private async flushInserts(): Promise<number> {
    if (!this.insertQueue.length) return 0
    const { session, renderer } = this.opts
    const items = this.insertQueue.splice(0)
    for (const item of items) {
      await session.append({
        kind: 'user/message',
        text: item.text,
        ...(item.files?.length ? { files: item.files } : {}),
        interjection: true,
      })
      renderer?.onUserInsert?.(item.displayText ?? item.text, item.files)
    }
    return items.length
  }

  get session(): Session {
    return this.opts.session
  }

  private systemPrompt(): string {
    const { tools } = this.opts
    const base = this.opts.systemPrompt ?? ''
    const budgetMax = this.opts.maxSteps ?? DEFAULT_MAX_STEPS
    // 静态前缀：不含易变的工作目录 / 权限档 / 动态记忆，保证上游 Prompt Cache 稳定命中
    return [
      base,
      base ? '' : '你是一个在本机工作的软件工程助手。',
      '',
      '思考过程一律用中文：内部推理（显示在界面上的思考流）也用中文书写，不要出现英文的分析语句；',
      '代码、命令、路径、API 名、报错原文照原样保留，不必翻译。',
      '',
      '工作规则：',
      '1. 先读再改。改之前用一句话说明改什么，然后直接动手。',
      '2. 不要凭记忆猜文件内容，用 read；不要猜路径，用 glob/grep。',
      '3. 命令输出很长时自己挑重点，不要把整段贴回用户。',
      '4. 任务完成后给结论和验证方式，不要罗列过程。',
      `5. 预算意识：单轮最多 ${budgetMax} 步。剩 ${budgetWarnAt(budgetMax)} 步以内时，每次请求末尾都会提醒你还有几步，` +
        '那时立刻转入收尾——不再开新的探查，把已经改动的东西确认到可交付状态，把结论写出来。' +
        '证据够了就回答，不要为了“更全面”无限探索。',
      '6. 大文件别整篇翻：先用 grep 定位行号，再 read 带 offset/limit 精确取几段。同一个文件反复分页读通常说明该换搜索词了。',
      '7. 边界只管写和执行：读可以用绝对路径读 workspace 外的文件（全局配置、依赖源码、系统日志都行），写/删/执行才限制在工作目录内。',
      '8. 一件事要好几步做完（改多处、排查完再修、跨文件重构）时，先用 todo_write 写下执行方案（3–6 条、每条一句话），做完一条就更新一次；一两步的小事不用写。' +
        '界面上那张「执行方案」卡就是用户看的进度：写一次就再也不动＝看着像一步都没做，' +
        '所以每完成一项要把整份清单再写一遍（做完的打勾），收尾给结论之前必须更新到最终状态。',
      '9. 改界面要自己看一眼：构建成功、退出码 0 都不等于界面变对了。用 screenshot 截一张（可以先 click 展开菜单/切标签），对照预期逐条看图；用户给了设计稿/截图就先用 view_image 看一遍再动手，每改一轮重新截、重新对照。',
      '10. 等待服务就绪或发版生效时，不要在 shell 里用长 Start-Sleep / sleep 干等（如 60s/90s/150s）；优先用 waitfor 工具或带超时的状态探测（如 kubectl rollout status、短间隔条件轮询），就绪即刻返回。',
      '',
      '可用工具：',
      tools.describe(),
    ]
      .filter((s) => s !== '')
      .join('\n')
  }

  /**
   * 缓存安全的运行时上下文同步：把易变的 cwd / mode / 动态记忆拼成一份快照，
   * 仅当内容哈希较上一条 `context/snapshot` 变化时才追加到历史尾部，不碰 system 前缀。
   */
  private async syncRuntimeContext(): Promise<void> {
    const { policy, session } = this.opts
    const extra = this.opts.runtimeContext ? (await this.opts.runtimeContext()).trim() : ''
    const parts = [
      '[系统上下文，非用户提问]',
      `工作目录：${policy.root}`,
      `当前模式：${policy.mode}（read-only 只能读；plan 只能只读调研并用 plan_write 输出结构化计划待审阅；guarded 写/执行需逐条确认；full 不询问）`,
    ]
    if (policy.mode === 'plan') {
      parts.push('【当前处于 Plan Mode】严禁尝试写入源码或执行修改类命令；请充分只读探查后调用 plan_write 输出清晰方案并等待用户批准。')
    }
    if (extra) parts.push('', extra)
    const text = parts.join('\n')
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16)
    let lastHash = ''
    for (let i = session.events.length - 1; i >= 0; i--) {
      const ev = session.events[i]!
      if (ev.kind === 'context/snapshot') {
        lastHash = ev.hash
        break
      }
    }
    if (lastHash === hash) return
    await session.append({ kind: 'context/snapshot', text, hash })
  }

  private resolveContextWindow(): number | null {
    const raw = typeof this.opts.contextWindow === 'function' ? this.opts.contextWindow() : this.opts.contextWindow
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
  }

  private pressureSpec(contextWindow: number): { thresholdTokens: number; pruneReleaseTokens: number; retainTokens: number } {
    const headroom = contextWindow > 32_000 ? 16_000 : Math.floor(contextWindow * 0.15)
    const thresholdTokens = Math.max(
      1_000,
      Math.floor(Math.min(contextWindow * 0.8, contextWindow - headroom, MAX_AUTO_COMPACT_THRESHOLD_TOKENS)),
    )
    // 迟滞泄压目标（约 68% 窗口或封顶线 85%）：阶段 1 剪枝只有压到该线以下才跳过阶段 2，避免刚压到阈值附近下一步立刻二次触发
    const pruneReleaseTokens = Math.max(800, Math.floor(thresholdTokens * 0.85))
    const retainTokens = Math.max(500, Math.floor(Math.min(contextWindow, MAX_AUTO_COMPACT_THRESHOLD_TOKENS) * 0.16))
    return { thresholdTokens, pruneReleaseTokens, retainTokens }
  }

  /**
   * 估算当前模型可见上下文的 token 占用：
   *  - 若最新 `llm/usage` 之后未发生过全量摘要（`compaction/summary`），继续以真实 `usage.prompt` 为锚点：
   *    对后续 `compaction/prune` 按保守系数扣减释放量、对新消息累加增量（保留图片与真实分词口径，避免剪枝后估算跳变）
   *  - 仅在摘要检查点之后尚无新 `llm/usage` 时，按当前投影消息 + 工具 schema + 活跃图片占位估算
   */
  estimateCurrentContextTokens(): number {
    const { session, tools } = this.opts
    const events = session.events
    const { lastUsageIdx, lastSummaryIdx, prevSummarySeq } = session.contextMarkers
    if (lastUsageIdx >= 0 && lastUsageIdx > lastSummaryIdx) {
      const usageEv = events[lastUsageIdx]! as Extract<(typeof events)[number], { kind: 'llm/usage' }>
      const prunedMap = collectPrunedToolMap(events, prevSummarySeq)
      let delta = 0
      let prunedSavings = 0
      for (let i = lastUsageIdx + 1; i < events.length; i++) {
        const ev = events[i]!
        if (ev.kind === 'compaction/prune') {
          if (ev.targetSeq <= usageEv.seq && ev.charsBefore > ev.charsAfter) {
            // 保守按 4 字符 ≈ 1 token 扣减，避免高估剪枝收益导致误放行
            prunedSavings += Math.floor((ev.charsBefore - ev.charsAfter) / 4)
          }
          continue
        }
        delta += estimateEventTokens(ev, prunedMap)
      }
      return Math.max(0, usageEv.prompt - prunedSavings + delta)
    }
    const msgs: LlmMessage[] = [
      { role: 'system', content: this.systemPrompt() },
      ...session.deriveMessages({ vision: false }),
    ]
    let activeImages = 0
    if (this.opts.vision !== false) {
      for (const ev of events) {
        if (ev.seq <= prevSummarySeq) continue
        if (ev.kind === 'user/message') {
          activeImages += (ev.files ?? []).filter((f) => f.mime.startsWith('image/')).length
        } else if (ev.kind === 'tool/result') {
          activeImages += ev.images?.length ?? 0
        }
      }
    }
    const toolsTokens = estimateTextTokens(JSON.stringify(tools.schemas(this.activatedTools)))
    return estimateMessagesTokens(msgs) + activeImages * IMAGE_TOKEN_WEIGHT + toolsTokens
  }

  private messages(maxCharsOverride?: number): LlmMessage[] {
    const history = this.opts.session.deriveMessages({ vision: this.opts.vision })
    // 有 contextWindow 时优先由 pre-step 持久化检查点控水位，把内存滑动裁剪抬高到应急兜底线，避免每步改动前缀击穿 Prompt Cache
    const win = this.resolveContextWindow()
    const defaultBudget = win
      ? Math.max(this.opts.maxContextChars ?? DEFAULT_MAX_CONTEXT, Math.floor(win * 3.8))
      : (this.opts.maxContextChars ?? DEFAULT_MAX_CONTEXT)
    const { messages } = compactMessages(history, maxCharsOverride ?? defaultBudget)
    return [{ role: 'system', content: this.systemPrompt() }, ...messages]
  }

  /** pre-step 自动压力检查：达到 80% 水位线时触发两阶段压缩（先无模型剪枝，不够再生成摘要） */
  async compactIfNeeded(step?: number): Promise<CompactionOutcome | null> {
    if (this.signal?.aborted) return null
    const win = this.resolveContextWindow()
    if (!win) return null
    const spec = this.pressureSpec(win)
    const curTokens = this.estimateCurrentContextTokens()
    if (curTokens < spec.thresholdTokens) return null
    // 短冷却：刚自动压过 1~2 步内若未逼近 92% 溢出红线，不重复抖动
    if (typeof step === 'number' && step - this.lastAutoCompactStep < 2 && curTokens < Math.floor(win * 0.92)) {
      return null
    }
    const r = await this.compactNow('auto')
    if (r) {
      if (typeof step === 'number') this.lastAutoCompactStep = step
      if (r.summary) {
        const pct = r.beforeChars > 0 ? Math.max(0, Math.round((1 - r.afterChars / r.beforeChars) * 100)) : 0
        const prunePart = r.prunedTools > 0 ? `精简 ${r.prunedTools} 条大工具输出并` : ''
        this.opts.renderer?.onNotice?.(`上下文接近窗口上限，已自动${prunePart}压缩早期历史（约缩减 ${pct}%）`)
      } else if (r.prunedTools > 0) {
        this.opts.renderer?.onNotice?.(
          `上下文接近窗口上限，已自动精简 ${r.prunedTools} 条大工具输出（释放约 ${r.prunedChars} 字符）`,
        )
      }
    }
    return r
  }

  /**
   * 两阶段持久化上下文压缩（参考 deepseek-harness）：
   *  1) 先对超长 tool/result 做无模型头尾剪枝（compaction/prune），自动模式下若水位已降至阈值以下则直接跳过摘要模型调用
   *  2) 按 token 尾部保留预算选择工具配对平衡切点，复用原对话前缀（system + tools + prefix）发起摘要请求以命中 Prompt Cache
   *  3) 若复用前缀失败（如极端溢出）再降级为纯文本转写或本地确定性摘要，并校验摘要确实小于原文
   */
  async compactNow(mode: 'auto' | 'overflow' | 'manual' = 'manual'): Promise<CompactionOutcome | null> {
    const { session, llm, tools } = this.opts
    const win = this.resolveContextWindow()
    const spec = win ? this.pressureSpec(win) : null

    // 阶段 1：无模型持久化工具结果剪枝（不改原日志，deriveMessages 投影生效）
    const prunables = findPrunableToolResults(session.events)
    let prunedTools = 0
    let prunedChars = 0
    let prunedBefore = 0
    let prunedAfter = 0
    for (const item of prunables) {
      await session.append({
        kind: 'compaction/prune',
        targetSeq: item.targetSeq,
        callId: item.callId,
        content: item.content,
        charsBefore: item.charsBefore,
        charsAfter: item.charsAfter,
      })
      prunedTools++
      prunedBefore += item.charsBefore
      prunedAfter += item.charsAfter
      prunedChars += item.charsBefore - item.charsAfter
    }

    // 自动压力模式：剪枝后重新计量，只有降到迟滞泄压线（约 68% 窗口）以下才跳过阶段 2，避免刚压到 79% 过两步又二次触发
    if (mode === 'auto' && prunedTools > 0 && spec && this.estimateCurrentContextTokens() < spec.pruneReleaseTokens) {
      return {
        coveredTurns: 0,
        throughSeq: 0,
        beforeChars: prunedBefore,
        afterChars: prunedAfter,
        summary: '',
        prunedTools,
        prunedChars,
      }
    }

    // 阶段 2：按 token 预算选择尾部保留边界（单轮多步同样可安全压缩）
    const retainTokens =
      mode === 'overflow'
        ? 0
        : mode === 'manual'
          ? (win ? Math.max(500, Math.floor(win * 0.1)) : 4_000)
          : (spec?.retainTokens ?? 12_000)

    let sel = selectCompactionBoundary(session.events, { retainTokens })
    // 手动压缩在会话较短但确实有可压前缀时，允许退化到 retainTokens=0（只保留最后不可分割单元）
    if (!sel && mode === 'manual' && retainTokens > 0) {
      sel = selectCompactionBoundary(session.events, { retainTokens: 0 })
    }
    if (!sel) {
      if (prunedTools > 0) {
        this.compactionEpoch++
        invalidateAllReadCaches()
        return {
          coveredTurns: 0,
          throughSeq: 0,
          beforeChars: prunedBefore,
          afterChars: prunedAfter,
          summary: '',
          prunedTools,
          prunedChars,
        }
      }
      return null
    }

    // 优先复用原对话前缀（system + tools + 待压缩消息）+ 尾插指令，吃满上游 Prompt Cache
    let summary = ''
    // 摘要调用的用量：同样计费，必须记进用量与账本（否则缓存命中率偏高、报表少一次调用）
    let sumUsage:
      | { prompt: number; completion: number; cacheRead: number; cacheWrite?: number; ms: number; model: string }
      | undefined
    try {
      const prefix = session.deriveMessages({ vision: false, throughSeq: sel.throughSeq })
      const res = await llm.chat({
        messages: [
          { role: 'system', content: this.systemPrompt() },
          ...prefix,
          { role: 'user', content: COMPACTION_INSTRUCTION },
        ],
        tools: tools.schemas(this.activatedTools),
        signal: this.signal,
      })
      summary = res.text.trim()
      sumUsage = {
        prompt: res.usage.prompt,
        completion: res.usage.completion,
        cacheRead: res.usage.cacheRead,
        cacheWrite: res.usage.cacheWrite,
        ms: res.ms,
        model: llm.cfg.model,
      }
    } catch {
      summary = ''
    }

    // 前缀复用失败（例如严重溢出连前缀调用都超窗）时，退化到紧凑纯文本转写
    if (!summary) {
      sumUsage = undefined
      try {
        const transcript = renderTranscriptForSummary(sel.slice)
        const summaryLlm = this.opts.fastLlm ?? llm
        const res = await summaryLlm.chat({
          messages: [
            { role: 'system', content: COMPACTION_INSTRUCTION },
            { role: 'user', content: transcript },
          ],
          tools: [],
          signal: this.signal,
        })
        summary = res.text.trim()
        sumUsage = {
          prompt: res.usage.prompt,
          completion: res.usage.completion,
          cacheRead: res.usage.cacheRead,
          cacheWrite: res.usage.cacheWrite,
          ms: res.ms,
          model: summaryLlm.cfg.model,
        }
      } catch {
        summary = ''
      }
    }

    if (!summary) summary = buildFallbackSummary(sel.slice)

    // 非缩小拒绝保护：摘要不能比被替换的原文还大
    if (sel.beforeTokens > 0 && estimateTextTokens(summary) >= sel.beforeTokens) {
      const fallback = buildFallbackSummary(sel.slice)
      if (estimateTextTokens(fallback) < sel.beforeTokens) {
        summary = fallback
      } else if (prunedTools > 0) {
        this.compactionEpoch++
        invalidateAllReadCaches()
        return {
          coveredTurns: 0,
          throughSeq: 0,
          beforeChars: prunedBefore,
          afterChars: prunedAfter,
          summary: '',
          prunedTools,
          prunedChars,
        }
      } else {
        return null
      }
    }

    await session.append({
      kind: 'compaction/summary',
      summary,
      throughSeq: sel.throughSeq,
      coveredTurns: sel.coveredTurns,
      beforeChars: sel.beforeChars,
      afterChars: summary.length,
      mode,
      ...(sumUsage ? { usage: sumUsage } : {}),
    })
    if (sumUsage) {
      // 账本也要有这一条（它不在 llm/usage 事件里，syncAudit 重建时从 summary 事件补）
      let curTurn = 0
      for (let i = session.events.length - 1; i >= 0; i--) {
        const ev = session.events[i]!
        if (ev.kind === 'turn/start') {
          curTurn = ev.turn
          break
        }
      }
      this.opts.audit.recordLlmCall({
        sessionId: session.id,
        turn: curTurn,
        step: 0,
        model: sumUsage.model,
        msgs: 0,
        toolsN: 0,
        prompt: sumUsage.prompt,
        completion: sumUsage.completion,
        cacheRead: sumUsage.cacheRead,
        cacheWrite: sumUsage.cacheWrite ?? 0,
        ms: sumUsage.ms,
        finish: 'stop',
        at: Date.now(),
      })
    }
    this.compactionEpoch++
    invalidateAllReadCaches()
    return {
      coveredTurns: sel.coveredTurns,
      throughSeq: sel.throughSeq,
      beforeChars: sel.beforeChars,
      afterChars: summary.length,
      summary,
      prunedTools,
      prunedChars,
    }
  }

  /** 截断 + 溢出落盘：这是上下文不炸的关键 */
  private async truncate(content: string): Promise<{ content: string; truncated: boolean; spill?: string }> {
    const max = this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes <= max) return { content, truncated: false }

    const hash = createHash('sha256').update(content).digest('hex').slice(0, 12)
    const spillDir = join(this.opts.dataDir, 'spill')
    const spill = join(spillDir, `${Date.now()}-${hash}.log`)
    await mkdir(spillDir, { recursive: true }).catch(() => undefined)
    await writeFile(spill, content, 'utf8').catch(() => undefined)

    const clipped = truncateOutput(content, max, spill)
    return { content: clipped.content, truncated: true, spill }
  }

  private async executeTool(
    call: ToolCall,
    turn: number,
    step: number,
  ): Promise<{ result: ToolResult; decision?: Decision }> {
    const { tools, policy, broker, checkpoints, audit, session, renderer } = this.opts
    const startedAt = Date.now()
    renderer?.onToolStart?.(call)

    const tool = tools.get(call.name)
    if (!tool) {
      // 模型编了个不存在的工具也要留痕：这是提示词/工具描述该修的信号
      const error = `没有名为 ${call.name} 的工具`
      audit.recordToolCall({
        sessionId: session.id,
        turn,
        step,
        callId: call.id,
        tool: call.name,
        argsJson: JSON.stringify(call.args).slice(0, 2000),
        decision: 'unknown-tool',
        status: 'failed',
        ok: false,
        error,
        ms: 0,
        outBytes: 0,
        startedAt,
        finishedAt: Date.now(),
      })
      const result: ToolResult = { ok: false, content: error, ms: 0 }
      renderer?.onToolEnd?.(call, result)
      return { result }
    }

    const targets = (() => {
      try {
        return tool.targets?.(call.args) ?? []
      } catch {
        return []
      }
    })()

    // 1) 策略 + 危险命令升级（工具自己的 dangerOf 优先：技能插件的修改类命令逐条确认）
    const cmdText = String(call.args.command ?? call.args.cmd ?? '')
    const toolDanger = (() => {
      try {
        return tool.dangerOf?.(call.args) ?? null
      } catch {
        return null
      }
    })()
    const danger = toolDanger ?? (cmdText ? dangerOf(cmdText) : null)
    const allowKey = `${tool.name}:${targets[0] ?? (cmdText.slice(0, 120) || '*')}`
    // 所有 target 都要过边界：一次 move 有 from/to 两个，只看第一个等于没查；同时传入 tool.name 走细粒度权限规则
    let gate = policy.gate(tool.permission, targets, cmdText, tool.name)
    // 危险命令：full 档也要问一次（除非已被 deny 规则拦截）
    if (danger && gate !== 'deny') gate = 'ask'
    let decision: Decision | undefined
    let autoApproved = false
    if (gate === 'deny') {
      decision = 'denied'
      const outside = policy.outsideOf(targets)
      const reason =
        tool.permission === 'read'
          ? `权限规则禁止访问 ${tool.name}（${targets[0] ?? ''}）`
          : policy.mode === 'read-only'
            ? `read-only 模式下不允许 ${tool.name}`
            : policy.mode === 'plan'
              ? `plan 模式下禁止直接执行写操作 ${tool.name}，请先调用 plan_write 输出结构化计划待用户批准`
              : outside
              ? `路径越界（${policy.mode}）：${outside}`
              : `权限规则拒绝执行 ${tool.name}`
      const result: ToolResult = { ok: false, content: `已拒绝：${reason}`, ms: 0 }
      await session.append({ kind: 'approval/decided', reqId: `deny-${startedAt}`, decision })
      audit.recordApproval({
        sessionId: session.id,
        reqId: `deny-${startedAt}`,
        tool: tool.name,
        reason,
        decision,
        at: Date.now(),
      })
      audit.recordToolCall({
        sessionId: session.id,
        turn,
        step,
        callId: call.id,
        tool: tool.name,
        argsJson: JSON.stringify(call.args),
        decision,
        status: 'denied',
        ok: false,
        error: reason,
        ms: 0,
        outBytes: 0,
        startedAt,
        finishedAt: Date.now(),
      })
      renderer?.onToolEnd?.(call, result)
      return { result, decision }
    }

    // 2) 审批：本会话授权过的同类操作直接放行，其余问一次
    // 内置技能插件（trusted）：用户在设置面板启用即视为授权，脚本执行不弹审批卡，直接放行
    if (gate === 'ask' && tool.trusted) {
      const reqId = `ap-${startedAt}-${call.id}`
      decision = 'allowed-once'
      autoApproved = true
      await session.append({ kind: 'approval/decided', reqId, decision, auto: true })
      audit.recordApproval({
        sessionId: session.id,
        reqId,
        tool: tool.name,
        reason: '内置技能插件（已在设置中启用，免审批）',
        decision,
        at: Date.now(),
      })
    } else if (gate === 'ask') {
      const reqId = `ap-${startedAt}-${call.id}`
      const reason = danger
        ? `${tool.name} 命中危险操作：${danger.why}（${danger.match}）`
        : `${tool.name} 需要写权限`
      if (!toolDanger && this.sessionAllowed.has(allowKey)) {
        decision = 'allowed-session'
        autoApproved = true
        await session.append({ kind: 'approval/decided', reqId, decision, auto: autoApproved || undefined })
      } else {
        // --yes / PL_APPROVAL=allow 时没经过人，审计要能区分
        autoApproved = broker.policy !== 'ask'
        await session.append({ kind: 'approval/asked', reqId, tool: tool.name, reason })
        this.pendingApproval = reqId
        // 改动预览：让人在按「允许」之前看到具体改了哪几行，而不是只看到一个文件路径。
        // 取不到（工具不支持 / 读盘失败 / 改动注定失败）就给 undefined，审批照常弹。
        const preview = await this.previewFor(tool, call.args)
        decision = await broker.decide({
          reqId,
          tool: tool.name,
          reason,
          detail: danger ? `${danger.why}｜${cmdText.slice(0, 300)}` : targets[0] ?? JSON.stringify(call.args).slice(0, 300),
          diff: preview ?? undefined,
        })
        this.pendingApproval = null
        // 「本会话都允许」：只对这同一个工具 + 同一个目标生效；工具级危险（技能修改类命令）不缓存
        if (decision === 'allowed-session' && !toolDanger) this.sessionAllowed.add(allowKey)
        await session.append({ kind: 'approval/decided', reqId, decision, auto: autoApproved || undefined })
        audit.recordApproval({ sessionId: session.id, reqId, tool: tool.name, reason, decision, at: Date.now() })
      }

      if (decision !== 'allowed-once' && decision !== 'allowed-session') {
        const why = decision === 'denied' ? '用户拒绝' : decision === 'unavailable' ? '没有可用的审批通道' : '已取消'
        const result: ToolResult = { ok: false, content: `已拒绝（${why}）：${tool.name}`, ms: 0 }
        audit.recordToolCall({
          sessionId: session.id,
          turn,
          step,
          callId: call.id,
          tool: tool.name,
          argsJson: JSON.stringify(call.args),
          decision,
          status: 'denied',
          ok: false,
          error: why,
          ms: 0,
          outBytes: 0,
          startedAt,
          finishedAt: Date.now(),
        })
        renderer?.onToolEnd?.(call, result)
        return { result, decision }
      }
    }

    // 2.5) PreToolUse 生命周期钩子（可拦截危险/不合规调用）
    if (this.opts.hooks?.hasHooks('PreToolUse')) {
      const pre = await this.opts.hooks.run(
        'PreToolUse',
        { sessionId: session.id, turn, step, tool: tool.name, args: call.args, targets },
        { toolName: tool.name, signal: this.signal },
      )
      if (pre.blocked) {
        const result: ToolResult = { ok: false, content: `被 Hook 拦截：${pre.reason || tool.name}`, ms: 0 }
        renderer?.onToolEnd?.(call, result)
        return { result, decision: 'denied' }
      }
    }

    // 3) 写前快照：声明了 targets 的写工具做文件级快照；未声明 targets 的前台 shell 命令在 Git 仓库内做 Shadow Git 树快照
    let manifest: Awaited<ReturnType<Checkpoints['snapshot']>> | undefined
    let gitManifest: Awaited<ReturnType<Checkpoints['snapshotGitWorkspace']>> = null
    if (targets.length && tool.permission === 'write') {
      manifest = await checkpoints
        .snapshot(session.id, { turn, step, callId: call.id, cwd: policy.root }, targets)
        .catch(() => undefined)
    } else if (
      tool.permission === 'write' &&
      tool.name === 'shell' &&
      call.args.background !== true &&
      policy.mode !== 'read-only' &&
      policy.mode !== 'plan'
    ) {
      gitManifest = await checkpoints
        .snapshotGitWorkspace(session.id, { turn, step, callId: call.id, cwd: policy.root })
        .catch(() => null)
    }

    // 4) 执行
    const t0 = Date.now()
    let result: ToolResult
    try {
      const out = await tool.run(
        {
          root: policy.root,
          spillDir: join(this.opts.dataDir, 'spill'),
          maxOutputBytes: this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT,
          signal: this.signal,
          ask: this.opts.ask,
          sessionId: session.id,
          activateTools: (names: string[]) => {
            for (const n of names) this.activatedTools.add(n)
          },
        },
        call.args,
      )
      const t = await this.truncate(out.content)
      result = {
        ok: out.exitCode === undefined || out.exitCode === 0,
        content: t.content,
        truncated: t.truncated,
        spill: t.spill,
        exitCode: out.exitCode,
        ms: Date.now() - t0,
        meta: out.meta,
        data: out.data,
        images: out.images,
      }
    } catch (e) {
      result = { ok: false, content: `工具执行失败：${(e as Error).message}`, ms: Date.now() - t0 }
    }

    if (manifest) await checkpoints.finalize(session.id, manifest).catch(() => undefined)
    if (gitManifest) await checkpoints.finalizeGitWorkspace(session.id, gitManifest).catch(() => undefined)

    // 4.5) PostToolUse 生命周期钩子
    if (this.opts.hooks?.hasHooks('PostToolUse')) {
      void this.opts.hooks
        .run(
          'PostToolUse',
          { sessionId: session.id, turn, step, tool: tool.name, ok: result.ok, ms: result.ms, targets },
          { toolName: tool.name, signal: this.signal },
        )
        .catch(() => {})
    }

    // 技能门禁主动拦截（exitCode=3 或 [拒绝执行] 前缀）单独归入 denied，不与真实工具失败混淆
    const gateDenied = !result.ok && (result.exitCode === 3 || /^\s*\[拒绝执行\]/.test(result.content))

    audit.recordToolCall({
      sessionId: session.id,
      turn,
      step,
      callId: call.id,
      tool: tool.name,
      argsJson: JSON.stringify(call.args),
      decision: gateDenied ? 'denied' : (decision ?? 'allowed'),
      auto: autoApproved,
      status: result.ok ? 'done' : gateDenied ? 'denied' : 'failed',
      ok: result.ok,
      exitCode: result.exitCode,
      error: result.ok ? undefined : result.content.slice(0, 500),
      ms: result.ms,
      outBytes: Buffer.byteLength(result.content, 'utf8'),
      truncated: result.truncated,
      startedAt,
      finishedAt: Date.now(),
    })
    renderer?.onToolEnd?.(call, result)
    return { result, decision }
  }

  async runTurn(userText: string, files?: Attachment[]): Promise<TurnResult> {
    const { session, llm, renderer, audit, tools } = this.opts
    const turn = session.nextTurn()
    const maxSteps = this.opts.maxSteps ?? DEFAULT_MAX_STEPS
    const warnAt = budgetWarnAt(maxSteps)

    await session.append({ kind: 'turn/start', turn })
    await session.append({ kind: 'user/message', text: userText, ...(files?.length ? { files } : {}) })
    renderer?.onTurnStart?.(turn, userText, files)

    let finalText = ''
    let reason: TurnResult['reason'] = 'done'
    let errorReason: string | undefined
    let steps = 0
    let totalCalls = 0
    let mimicRetryUsed = false
    let pendingMimicCorrection = false
    let emptyMaxTokensRetryUsed = false
    let pendingEmptyMaxTokensCorrection = false

    // 验证闭环用的状态
    const maxVerifyRounds = this.opts.maxVerifyRounds ?? 1
    const touched = new Set<string>()
    // 本轮模型自己跑通过的 shell 命令：收尾时若已经跑过同一条测试就不再重复跑
    const ranVerifyCmds: string[] = []
    let verifyRound = 0
    let stepBase = 0

    // 本回合内出现过的 tool+args，用于省去大段重复正文；repeatGuard 检测连续及周期重复并给建议性提醒
    const seenCalls = new Map<string, { step: number; tool: string; path?: string; dupHits: number }>()
    let seenCompactionEpoch = this.compactionEpoch
    const repeatGuard = new RepeatToolGuard()
    let consecutiveEmptyArgFails = 0
    let lastStepFingerprint = ''
    let consecutiveIdenticalSteps = 0
    let maxRepeatStreakInStep = 0
    let lastRepeatToolName = ''
    let userMsgCount = session.userMessageCount
    let turnCostRmb = 0
    let budgetAlerted = false
    let budgetApprovedToContinue = false
    this.lastAutoCompactStep = -999

    try {
      for (;;) {
        for (let i = 1; i <= maxSteps; i++) {
          // step 编号跨验证轮次连续递增，日志里不会出现两个 step 1
          const step = stepBase + i
          if (this.signal?.aborted) {
            reason = 'cancelled'
            break
          }
          // 中途插话（user/message 增加）后清零重复护栏计数与同轮去重表
          if ((await this.flushInserts()) > 0) {
            repeatGuard.reset()
            seenCalls.clear()
            consecutiveEmptyArgFails = 0
            lastStepFingerprint = ''
            consecutiveIdenticalSteps = 0
          }
          if (seenCompactionEpoch !== this.compactionEpoch) {
            seenCompactionEpoch = this.compactionEpoch
            seenCalls.clear()
          }
          const curUserMsgs = session.userMessageCount
          if (curUserMsgs !== userMsgCount) {
            userMsgCount = curUserMsgs
            repeatGuard.reset()
            consecutiveEmptyArgFails = 0
            lastStepFingerprint = ''
            consecutiveIdenticalSteps = 0
          }
          steps = step
        await session.append({ kind: 'step/start', turn, step })
        renderer?.onStepStart?.(step)
        // 仅在每轮第 1 步同步运行时上下文：不改动 system 前缀（保 Prompt Cache），
        // 也不在轮内调完 remember 等工具后突然追加上下文快照导致模型误判为用户新提问
        if (i === 1 && verifyRound === 0) await this.syncRuntimeContext()
        // pre-step 自动压力检查：达到 80% 窗口水位时主动压缩，避免拖到服务端 400 溢出
        await this.compactIfNeeded(step)

        const buildStepMessages = (maxCharsOverride?: number): LlmMessage[] => {
          const msgs = this.messages(maxCharsOverride)
          // 预算将尽：在本次请求末尾临时插一条提醒（不落历史，会话回放不受影响）。
          // 目的是让它自己转入收尾，而不是一路调工具、到第 maxSteps 步被硬掰断。
          const stepsLeft = maxSteps - i
          // 最后一步（剩 0 步）不插：紧接着就强制收尾，插了只是噪音
          if (stepsLeft > 0 && stepsLeft <= warnAt) {
            msgs.push({
              role: 'user',
              content:
                stepsLeft <= 3
                  ? `[系统] 只剩 ${stepsLeft} 步：现在必须收尾，不要再调用工具，直接用这一条消息给出最终结论——做了什么、验证结果如何、还差什么。`
                  : `[系统] 本轮预算还剩 ${stepsLeft} 步（上限 ${maxSteps} 步）。开始收尾：不再开新的探查，把改动确认到可交付状态，把结论整理好。`,
            })
          }
          if (pendingMimicCorrection) {
            pendingMimicCorrection = false
            msgs.push({
              role: 'user',
              content:
                '[系统] 你刚才的回复被错误写成了「[已压缩 … 字符]」占位符。请直接输出完整的最终结论与修复建议，不要使用任何省略或「[已压缩]」字样。',
            })
          }
          if (pendingEmptyMaxTokensCorrection) {
            pendingEmptyMaxTokensCorrection = false
            msgs.push({
              role: 'user',
              content:
                '[系统] 你刚才的思考过程耗尽了单次输出上限（max_tokens），导致没有输出任何正文结论。请立刻停止展开长思考、不要再调用任何工具，直接用简洁清晰的中文给出最终结论与建议。',
            })
          }
          return msgs
        }

        const isEmptyMaxTokensRetryStep = pendingEmptyMaxTokensCorrection
        let messages = buildStepMessages()
        let res: Awaited<ReturnType<OpenAiClient['chat']>>
        try {
          const onRetry = ({ attempt, maxRetries, delayMs, reason }: { attempt: number; maxRetries: number; delayMs: number; reason: string }) => {
            renderer?.onNotice?.(
              `模型请求失败（${reason.slice(0, 80)}），${Math.max(1, Math.round(delayMs / 1000))} 秒后第 ${attempt}/${maxRetries} 次重试…`,
            )
          }
          const onSlowFirstByte = (elapsedMs: number) => {
            renderer?.onNotice?.(`模型首包响应较慢（已等待 ${Math.round(elapsedMs / 1000)} 秒），仍在等待响应…`)
          }
          res = await this.chatWithFallback({
            messages,
            tools: isEmptyMaxTokensRetryStep ? [] : tools.schemas(this.activatedTools),
            signal: this.signal,
            onText: (c) => renderer?.onText?.(c),
            onReasoning: (c) => renderer?.onReasoning?.(c),
            onRetry,
            onSlowFirstByte,
          })
        } catch (err) {
          // 上下文超长（400/413）：自动触发压缩（持久摘要或激进裁剪）并重试一次
          if (err instanceof LlmError && err.code === 'context-overflow' && !this.signal?.aborted) {
            renderer?.onNotice?.('上下文超出模型窗口，正在自动压缩历史并重试…')
            const compacted = await this.compactNow('overflow')
            const tightBudget = compacted
              ? undefined
              : Math.max(12_000, Math.floor((this.opts.maxContextChars ?? DEFAULT_MAX_CONTEXT) / 3))
            messages = buildStepMessages(tightBudget)
            res = await llm.chat({
              messages,
              tools: tools.schemas(this.activatedTools),
              signal: this.signal,
              onText: (c) => renderer?.onText?.(c),
              onReasoning: (c) => renderer?.onReasoning?.(c),
            })
          } else if (err instanceof LlmError && err.code === 'content-filter' && !this.signal?.aborted) {
            // 内容安全审核 400（如 data_inspection_failed）：多由长历史中某段早期工具输出触发，
            // 自动压缩/缩减早期历史后重试一次，避免直接把整轮作废。
            renderer?.onNotice?.('模型触发内容安全审核，正在自动精简早期历史并重试一次…')
            const compacted = await this.compactNow('overflow').catch(() => null)
            const tightBudget = compacted
              ? undefined
              : Math.max(12_000, Math.floor((this.opts.maxContextChars ?? DEFAULT_MAX_CONTEXT) / 3))
            messages = buildStepMessages(tightBudget)
            res = await llm.chat({
              messages,
              tools: tools.schemas(this.activatedTools),
              signal: this.signal,
              onText: (c) => renderer?.onText?.(c),
              onReasoning: (c) => renderer?.onReasoning?.(c),
            })
          } else if (
            err instanceof LlmError &&
            err.code === 'invalid-image' &&
            !this.signal?.aborted &&
            messages.some((m) => m.images?.length)
          ) {
            // 某些图片虽然通过本地文件头校验，但可能仍被特定模型/网关拒收（截断、分辨率超限、不支持 WebP/GIF 等）：
            // 自动剥离消息中的图片附件并重试一次，避免永久锁死整条会话。
            renderer?.onNotice?.('模型接口拒绝解析历史中的图片，已自动跳过图片并重试…')
            messages = messages.map((m) => {
              if (!m.images?.length) return m
              const { images: _dropped, ...rest } = m
              const note = `\n[系统提示：此消息附带的 ${m.images.length} 张图片被模型接口拒绝（格式不支持或已损坏），本次请求已自动跳过]`
              return { ...rest, content: `${m.content}${note}` }
            })
            res = await llm.chat({
              messages,
              tools: tools.schemas(this.activatedTools),
              signal: this.signal,
              onText: (c) => renderer?.onText?.(c),
              onReasoning: (c) => renderer?.onReasoning?.(c),
            })
          } else {
            throw err
          }
        }

        await session.append({
          kind: 'assistant/message',
          text: res.text,
          reasoning: res.reasoning,
          toolCalls: res.toolCalls,
          ms: res.ms,
          finish: res.finish,
        })
        await session.append({
          kind: 'llm/usage',
          turn,
          step,
          prompt: res.usage.prompt,
          completion: res.usage.completion,
          cacheRead: res.usage.cacheRead,
          cacheWrite: res.usage.cacheWrite,
          ms: res.ms,
          model: llm.cfg.model,
        })
        renderer?.onUsage?.({
          prompt: res.usage.prompt,
          completion: res.usage.completion,
          cacheRead: res.usage.cacheRead,
          cacheWrite: res.usage.cacheWrite,
          model: llm.cfg.model,
          ms: res.ms,
        })
        audit.recordLlmCall({
          sessionId: session.id,
          turn,
          step,
          model: llm.cfg.model,
          msgs: messages.length,
          toolsN: tools.visible(this.activatedTools).length,
          prompt: res.usage.prompt,
          completion: res.usage.completion,
          cacheRead: res.usage.cacheRead,
          cacheWrite: res.usage.cacheWrite,
          ms: res.ms,
          finish: res.finish,
          at: Date.now(),
        })
        renderer?.onAssistantEnd?.(res.text)
        if (res.text) finalText = res.text

        // 费用预算护栏：按步累加实时费用，超限时按 warn / pause 处理
        const budget = this.opts.budget
        if (budget && (budget.perTurnRmb || budget.dailyRmb) && !budgetApprovedToContinue) {
          turnCostRmb += estimateCallCostRmb(llm.cfg.model, res.usage)
          const dailyTotal = (budget.dailySpentRmb ? budget.dailySpentRmb() : 0) + turnCostRmb
          const hitTurn = typeof budget.perTurnRmb === 'number' && budget.perTurnRmb > 0 && turnCostRmb >= budget.perTurnRmb
          const hitDaily = typeof budget.dailyRmb === 'number' && budget.dailyRmb > 0 && dailyTotal >= budget.dailyRmb
          if (hitTurn || hitDaily) {
            const detailMsg = hitTurn
              ? `本轮费用已达 ¥${turnCostRmb.toFixed(4)}（上限 ¥${budget.perTurnRmb!.toFixed(2)}）`
              : `今日累计费用已达 ¥${dailyTotal.toFixed(4)}（上限 ¥${budget.dailyRmb!.toFixed(2)}）`
            if (budget.action === 'pause' && res.toolCalls.length > 0) {
              const reqId = `budget-${Date.now()}`
              const dec = await this.opts.broker.decide({
                reqId,
                tool: 'budget',
                reason: `费用预算触发熔断：${detailMsg}，是否允许继续本轮执行？`,
                detail: detailMsg,
              })
              if (dec === 'allowed-once' || dec === 'allowed-session') {
                budgetApprovedToContinue = true
                renderer?.onNotice?.(`已放行预算上限，继续执行（${detailMsg}）`)
              } else {
                renderer?.onNotice?.(`已按预算熔断终止本轮：${detailMsg}`)
                reason = 'cancelled'
                await session.append({ kind: 'step/end', turn, step, toolCalls: 0 })
                break
              }
            } else if (!budgetAlerted) {
              budgetAlerted = true
              renderer?.onNotice?.(`费用预算提醒：${detailMsg}`)
            }
          }
        }

        if (!res.toolCalls.length) {
          await session.append({ kind: 'step/end', turn, step, toolCalls: 0 })
          // 防模仿兜底：若模型把最终结论误输出成了「… [已压缩 N 字符]」占位符，自动纠偏重答一次
          const trimmed = (res.text ?? '').trim()
          if (
            !mimicRetryUsed &&
            trimmed.length > 0 &&
            trimmed.length < 240 &&
            /\[(?:工具输出)?已压缩\s+\d+\s*字符/.test(trimmed) &&
            i < maxSteps &&
            !this.signal?.aborted
          ) {
            mimicRetryUsed = true
            pendingMimicCorrection = true
            renderer?.onNotice?.('检测到模型回复异常截断，正在自动重新生成完整结论…')
            continue
          }
          // 思考耗尽输出上限（Anthropic: max_tokens / OpenAI: length）且正文为空：自动禁止工具并精简思考重答 1 次；仍为空则显式告警，不再静默标为已完成
          const isMaxTokensFinish = res.finish === 'max_tokens' || res.finish === 'length'
          if (isMaxTokensFinish && !trimmed) {
            if (!emptyMaxTokensRetryUsed && i < maxSteps && !this.signal?.aborted) {
              emptyMaxTokensRetryUsed = true
              pendingEmptyMaxTokensCorrection = true
              renderer?.onNotice?.(
                `模型思考耗尽单次输出上限（${res.usage.completion} tokens），未输出正文，正在自动精简思考并直接生成结论…`,
              )
              continue
            }
            const warnMsg =
              `模型思考过程耗尽单次输出上限（max_tokens，已消耗 ${res.usage.completion} tokens），未能输出正文结论。` +
              '建议调低思考等级、执行 /compact 压缩上下文，或发送「直接给出结论」重试。'
            renderer?.onNotice?.(warnMsg)
            finalText = warnMsg
            errorReason = warnMsg
            reason = 'error'
            break
          }
          if (isMaxTokensFinish && trimmed) {
            renderer?.onNotice?.(
              `回复达到单次输出上限（${res.usage.completion} tokens）被截断，可发送「继续」补全剩余内容。`,
            )
          }
          // 最后一步在途期间若收到了插话，不能直接结束本轮把插话吞掉：立刻落盘并继续下一步响应
          const injected = await this.flushInserts()
          if (injected > 0 && i < maxSteps && !this.signal?.aborted) {
            userMsgCount = session.events.filter((e) => e.kind === 'user/message').length
            repeatGuard.reset()
            continue
          }
          break
        }

        // 只读工具可以同时跑（查文件没有副作用），写类工具必须独占执行；
        // 不管谁先跑完，tool/call 与 tool/result 都按模型给的顺序落，
        // 这样下次请求里 tool 消息的顺序永远和 tool_calls 对齐（顺序错了模型会串台）
        const batches: Array<{ parallel: boolean; calls: ToolCall[] }> = []
        for (const call of res.toolCalls) {
          const readonly = tools.get(call.name)?.permission === 'read'
          const tail = batches[batches.length - 1]
          if (readonly && tail?.parallel) tail.calls.push(call)
          else batches.push({ parallel: readonly, calls: [call] })
        }

        maxRepeatStreakInStep = 0
        let maxRepeatWindowCountInStep = 0
        lastRepeatToolName = ''
        const stepTextTrim = (res.text ?? '').trim()
        const stepFp =
          stepTextTrim.length >= 16
            ? `${stepTextTrim}\u0000${res.toolCalls.map((c) => callSignature(c.name, c.args)).join('|')}`
            : ''
        if (stepFp && stepFp === lastStepFingerprint) {
          consecutiveIdenticalSteps++
        } else {
          lastStepFingerprint = stepFp
          consecutiveIdenticalSteps = stepFp ? 1 : 0
        }
        for (let b = 0; b < batches.length; b++) {
          const batch = batches[b]!
          // 若在执行完前一批工具期间收到了用户插话，跳过后续尚未开始的批次，尽快把控制权交回模型响应新指令
          if (b > 0 && this.hasPendingInserts()) {
            for (const call of batch.calls) {
              totalCalls++
              await session.append({ kind: 'tool/call', turn, step, call })
              renderer?.onToolStart?.(call)
              const skipped: ToolResult = {
                ok: false,
                content: '[已跳过：用户中途插入了新指令，请先阅读并响应用户的最新指令]',
                ms: 0,
              }
              await session.append({
                kind: 'tool/result',
                callId: call.id,
                name: call.name,
                ok: false,
                content: skipped.content,
                ms: 0,
              })
              renderer?.onToolEnd?.(call, skipped)
            }
            continue
          }
          // 重复判断要在执行前按顺序算好：批里出现两个相同调用时，后一个要被告知
          const dupInfos: Array<{ step: number; dupHits: number } | undefined> = []
          for (const call of batch.calls) {
            totalCalls++
            await session.append({ kind: 'tool/call', turn, step, call })
            const sig = callSignature(call.name, call.args)
            const prev = seenCalls.get(sig)
            if (prev === undefined) {
              dupInfos.push(undefined)
              const p = (call.args as Record<string, unknown> | undefined)?.path
              seenCalls.set(sig, { step, tool: call.name, path: typeof p === 'string' ? p : undefined, dupHits: 0 })
            } else {
              prev.dupHits++
              dupInfos.push({ step: prev.step, dupHits: prev.dupHits })
            }
          }
          const run = (call: ToolCall) => this.executeTool(call, turn, step)
          const outcomes = batch.parallel
            ? await Promise.all(batch.calls.map(run))
            : [await run(batch.calls[0]!)]
          for (let k = 0; k < batch.calls.length; k++) {
            const call = batch.calls[k]!
            const { result } = outcomes[k]!
            // 一字不差的重复调用：
            //  - 若模型坚持再次 read 且工具已重新返回真实正文（dupHits >= 2 且非 [未变]），直接透传原文解开死锁；
            //  - 首次重复的大段结果（>= 1024 字）省略正文防撑爆上下文；
            //  - 短结果（< 1024 字，如 SQL 聚合数值）保留原文并附提示。
            const dupInfo = dupInfos[k]
            if (dupInfo !== undefined) {
              const isForcedFreshRead =
                call.name === 'read' && dupInfo.dupHits >= 2 && !result.content.startsWith('[未变]')
              if (!isForcedFreshRead) {
                const before = result.content.length
                if (before >= 1024) {
                  result.content =
                    `[提示] 这一步的调用与第 ${dupInfo.step} 步完全相同，结果同上，正文已省略` +
                    `（原本 ${before} 字）。若确实没变化，就换别的查法。` +
                    (result.ok ? '' : `\n原文：${headOfDup(result.content)}`)
                } else {
                  result.content = `[提示] 这一步的调用与第 ${dupInfo.step} 步完全相同，请直接利用已有结果、不要反复重查：\n${result.content}`
                }
              }
            }
            // 连续或周期重复护栏（3/5/8 次）：附带提醒，并记录连续/窗口重复次数供死循环熔断判断
            const guard = repeatGuard.observe(call.name, call.args)
            if (call.name !== 'waitfor') {
              if (guard.streak > maxRepeatStreakInStep) {
                maxRepeatStreakInStep = guard.streak
                lastRepeatToolName = call.name
              }
              if (guard.count > maxRepeatWindowCountInStep) {
                maxRepeatWindowCountInStep = guard.count
                if (!lastRepeatToolName) lastRepeatToolName = call.name
              }
            }
            if (guard.reminder) {
              result.content = `${result.content}\n\n${guard.reminder}`
            }
            // 空参数 {} 导致的缺参失败检测：首次回喂工具必填参数 spec，连续 ≥2 次熔断本轮避免死循环
            const toolDef = tools.get(call.name)
            const hasRequired = Array.isArray((toolDef?.parameters as { required?: string[] } | undefined)?.required)
              && ((toolDef?.parameters as { required?: string[] }).required!.length > 0)
            const isEmptyArgFail =
              !result.ok &&
              isEmptyToolArgs(call.args) &&
              (hasRequired || /必填|缺少.*参数|required/i.test(result.content))
            if (isEmptyArgFail) {
              consecutiveEmptyArgFails++
              const specHint = formatToolSpecHint(toolDef)
              if (specHint && !result.content.includes(specHint)) {
                result.content = `${result.content}\n\n${specHint}`
              }
            } else {
              consecutiveEmptyArgFails = 0
            }
            // 只有真的写成功了才算"改过文件"，后面据此决定要不要跑验证，并失效该文件的读去重缓存
            if (result.ok && (call.name === 'write' || call.name === 'edit' || call.name === 'novel_write')) {
              // 又改了文件，之前跑过的测试结论就过时了
              ranVerifyCmds.length = 0
              const p = (call.args as Record<string, unknown> | undefined)?.path
              if (typeof p === 'string' && p) {
                touched.add(p)
                for (const [kSig, meta] of seenCalls) {
                  if (meta.path === p) seenCalls.delete(kSig)
                }
              } else if (call.name === 'novel_write') {
                const act = String((call.args as Record<string, unknown> | undefined)?.action ?? '')
                if (act === 'chapter_write' || act === 'chapter_commit') {
                  touched.add(`novel:${act}`)
                }
              }
            }
            if (result.ok && call.name === 'shell') {
              const c = (call.args as Record<string, unknown> | undefined)?.command
              if (typeof c === 'string' && c.trim()) ranVerifyCmds.push(c)
            }
            await session.append({
              kind: 'tool/result',
              callId: call.id,
              name: call.name,
              ok: result.ok,
              content: result.content,
              exitCode: result.exitCode,
              truncated: result.truncated,
              spill: result.spill,
              ms: result.ms,
              images: result.images,
            })
          }
        }
        await session.append({ kind: 'step/end', turn, step, toolCalls: res.toolCalls.length })
        // 连续 ≥2 次空参数工具调用失败：直接熔断本轮，避免在截断/解析异常的死路上继续浪费上下文
        if (consecutiveEmptyArgFails >= 2) {
          const lastCall = res.toolCalls[res.toolCalls.length - 1]
          const specHint = formatToolSpecHint(lastCall ? tools.get(lastCall.name) : undefined)
          const msg =
            `模型连续 ${consecutiveEmptyArgFails} 次发出空参数工具调用（可能因流式输出截断或工具参数解析失败），已自动中止本轮以避免无效循环。` +
            (specHint ? `\n${specHint}` : '')
          renderer?.onNotice?.(msg)
          finalText = msg
          errorReason = msg
          reason = 'error'
          break
        }
        // 死循环硬熔断：连续 ≥3 步回复与工具调用完全一致、连续 ≥5 次相同语义调用同一工具、或滑动窗口内周期打转 ≥8 次
        if (consecutiveIdenticalSteps >= 3 || maxRepeatStreakInStep >= 5 || maxRepeatWindowCountInStep >= 8) {
          const toolSummary = res.toolCalls.map((c) => c.name).join(', ') || lastRepeatToolName || 'tool'
          const msg =
            consecutiveIdenticalSteps >= 3
              ? `检测到模型连续 ${consecutiveIdenticalSteps} 步输出完全相同的回复与工具调用（${toolSummary}），已自动熔断中止本轮以避免死循环。`
              : maxRepeatStreakInStep >= 5
                ? `检测到模型连续 ${maxRepeatStreakInStep} 次以相同命令/参数重复调用 ${lastRepeatToolName || toolSummary}，已自动熔断中止本轮以避免死循环。`
                : `检测到模型在近期步骤中累计 ${maxRepeatWindowCountInStep} 次循环重复调用 ${lastRepeatToolName || toolSummary}，已自动熔断中止本轮以避免死循环。`
          renderer?.onNotice?.(msg)
          finalText = msg
          errorReason = msg
          reason = 'error'
          break
        }
        // 步骤收口后立刻把期间排队的插话落盘：严格排在本步 assistant + tool/result 之后，
        // 下一轮 LLM 请求的末尾就是用户的最新指令，彻底避免因果倒置
        if ((await this.flushInserts()) > 0) {
          userMsgCount = session.events.filter((e) => e.kind === 'user/message').length
          repeatGuard.reset()
        }

        if (i === maxSteps) {
          reason = 'max-steps'
          renderer?.onNotice?.(
            `已达单轮步数上限（${maxSteps} 步），转入收尾：不再调用工具，下面这条是模型的收尾结论`,
          )
          // 收尾：不给工具，逼它把已经看到的东西整理成答案（生产 agent 的常见做法）
          const wrapMessages: LlmMessage[] = [
            ...this.messages(),
            {
              role: 'user',
              content:
                `[系统] 本轮步数已达上限（${maxSteps} 步），不能再调用工具。` +
                '请直接基于上面已获得的信息给出最终回答：先说做完了什么、验证结果如何，再说没做完的部分和下一步该查哪——没有再调工具的机会了。',
            },
          ]
          const wrap = await llm.chat({
            messages: wrapMessages,
            tools: [],
            signal: this.signal,
            onText: (c) => renderer?.onText?.(c),
            onReasoning: (c) => renderer?.onReasoning?.(c),
          })
          await session.append({
            kind: 'assistant/message',
            text: wrap.text,
            reasoning: wrap.reasoning,
            toolCalls: [],
            ms: wrap.ms,
            finish: wrap.finish,
          })
          await session.append({
            kind: 'llm/usage',
            turn,
            step: step + 1,
            prompt: wrap.usage.prompt,
            completion: wrap.usage.completion,
            cacheRead: wrap.usage.cacheRead,
            cacheWrite: wrap.usage.cacheWrite,
            ms: wrap.ms,
            model: llm.cfg.model,
          })
          renderer?.onUsage?.({
            prompt: wrap.usage.prompt,
            completion: wrap.usage.completion,
            cacheRead: wrap.usage.cacheRead,
            cacheWrite: wrap.usage.cacheWrite,
            model: llm.cfg.model,
            ms: wrap.ms,
          })
          audit.recordLlmCall({
            sessionId: session.id,
            turn,
            step: step + 1,
            model: llm.cfg.model,
            msgs: wrapMessages.length,
            toolsN: 0,
            prompt: wrap.usage.prompt,
            completion: wrap.usage.completion,
            cacheRead: wrap.usage.cacheRead,
            cacheWrite: wrap.usage.cacheWrite,
            ms: wrap.ms,
            finish: wrap.finish,
            at: Date.now(),
          })
          renderer?.onAssistantEnd?.(wrap.text)
          if (wrap.text) finalText = wrap.text
        }
        }

        // ---- 验证闭环：这一轮改过文件，就在收尾前跑一遍项目测试 ----
        stepBase += maxSteps
        if (reason !== 'done' || this.signal?.aborted) break
        const v = await this.maybeVerify(turn, touched, verifyRound, maxVerifyRounds, ranVerifyCmds)
        if (!v.retry) break
        verifyRound++
        if (v.message) await session.append({ kind: 'user/message', text: v.message })
      }
    } catch (e) {
      reason = this.signal?.aborted ? 'cancelled' : 'error'
      const message = (e as Error).message
      await session.append({ kind: 'turn/end', turn, reason, error: message })
      this.syncAudit()
      throw e
    }

    await session.append({ kind: 'turn/end', turn, reason, ...(errorReason ? { error: errorReason } : {}) })
    this.syncAudit()
    if (this.opts.hooks?.hasHooks('TurnEnd')) {
      void this.opts.hooks
        .run('TurnEnd', { sessionId: session.id, turn, reason, steps, toolCalls: totalCalls })
        .catch(() => {})
    }
    ;(globalThis as any).gc?.()
    return { text: finalText, steps, toolCalls: totalCalls, reason, ...(errorReason ? { error: errorReason } : {}) }
  }

  /**
   * 跑一次验证，并把结论决定成"继续修"还是"收尾"。
   * 只在真改过文件、且认得出测试入口时才动手。
   */
  /** 主供应商连续遇到可重试故障（429/5xx/超时）时，按序自动降级到备用供应商 */
  private async chatWithFallback(opts: Parameters<OpenAiClient['chat']>[0]): ReturnType<OpenAiClient['chat']> {
    const { llm, fallbackLlms, renderer } = this.opts
    try {
      return await llm.chat(opts)
    } catch (primaryErr) {
      if (
        !(primaryErr instanceof LlmError) ||
        !primaryErr.retryable ||
        !fallbackLlms?.length ||
        this.signal?.aborted
      ) {
        throw primaryErr
      }
      let lastErr: unknown = primaryErr
      for (const fb of fallbackLlms) {
        if (this.signal?.aborted) break
        renderer?.onNotice?.(
          `主模型请求失败（${primaryErr.message.slice(0, 80)}），正在自动切换至备用供应商 ${fb.label} 重试…`,
        )
        try {
          return await fb.client.chat(opts)
        } catch (err) {
          lastErr = err
          if (!(err instanceof LlmError) || !err.retryable) throw err
        }
      }
      throw lastErr
    }
  }

  /**
   * 改动预览：写类工具实现 previewOf 时给出一段 diff 文本。
   * 任何异常都吞掉返回 null —— 生成预览失败不能把一次审批变成一次崩溃。
   */
  private async previewFor(tool: Tool, args: Record<string, unknown>): Promise<DiffPreview | null> {
    if (!tool.previewOf) return null
    try {
      return await tool.previewOf(args)
    } catch {
      return null
    }
  }

  private async maybeVerify(
    turn: number,
    touched: Set<string>,
    round: number,
    maxVerifyRounds: number,
    ranCmds: readonly string[] = [],
  ): Promise<{ retry: boolean; message?: string }> {
    const { session, renderer, policy } = this.opts
    if (this.opts.verify === null) return { retry: false }
    if (touched.size === 0) return { retry: false }

    const verifier =
      this.opts.verify === null
        ? null
        : this.opts.verify
          ? { label: this.opts.verify.label, reason: 'explicit' }
          : detectVerifier(policy.root)
    if (!verifier) {
      if (round === 0) {
        renderer?.onNotice?.(
          '这一轮改了文件，但没认出项目的测试入口（package.json 的 test script / Cargo.toml / go.mod / pytest），跳过自动验证',
        )
      }
      return { retry: false }
    }

    // 本轮模型已经自己跑通同一条命令（比如提交前刚跑过 npm test），收尾时不必再替它跑一遍
    if (round === 0 && alreadyRanVerifier(ranCmds, verifier)) {
      renderer?.onNotice?.(`本轮已经自己跑过 \`${verifier.label}\`，跳过自动验证`)
      return { retry: false }
    }

    renderer?.onVerifyStart?.(verifier.label, round + 1)
    await session.append({ kind: 'verify/start', turn, round: round + 1, label: verifier.label })
    const r = await runVerifier(verifier, {
      root: policy.root,
      timeoutMs: this.opts.verifyTimeoutMs,
      signal: this.signal,
    })
    await session.append({
      kind: 'verify/end',
      turn,
      round: round + 1,
      label: verifier.label,
      ok: r.ok,
      exitCode: r.exitCode,
      ms: r.ms,
      output: r.output,
      timedOut: r.timedOut,
    })
    renderer?.onVerifyEnd?.(r, round + 1)
    if (r.ok) return { retry: false }

    // 超时 / 输出全绿但退出码异常：这都不是"代码坏了"，而是"没验证成"。
    // 这时候让模型"按输出修"是纯害处——输出里没有可修的东西，它只能瞎改。
    if (r.timedOut || looksPassedDespiteExit(r.output)) {
      const why = r.timedOut
        ? `验证超时（${Math.round(r.ms / 1000)}s），没得出结论`
        : `输出显示全部通过，但退出码是 ${r.exitCode}（测试进程可能被中断）`
      renderer?.onNotice?.(`${why}。没有改动任何代码，失败输出留给你判断`)
      return { retry: false }
    }

    if (round >= maxVerifyRounds) {
      renderer?.onNotice?.(`验证仍未通过（已让它自己修 ${round} 次），停在这里，失败输出留给你判断`)
      return { retry: false }
    }

    // 走到这里只剩"真的失败了"这一种：超时与假失败已在上面分流
    return {
      retry: true,
      message:
        `[自动验证] 你改完文件后，我跑了 \`${verifier.label}\`，结果是失败（退出码 ${r.exitCode}）。\n` +
        '请按下面的输出把它修好，然后给出最终回答；不要只说"应该没问题"。\n\n' +
        '```\n' +
        r.output.slice(0, 6000) +
        '\n```',
    }
  }

  syncAudit(): void {
    const { session, audit, policy } = this.opts
    audit.upsertSession({
      id: session.id,
      title: session.title(),
      cwd: policy.root,
      model: this.opts.llm.cfg.model,
      mode: policy.mode,
      createdAt: session.events[0]?.at ?? Date.now(),
      updatedAt: session.events[session.events.length - 1]?.at ?? Date.now(),
      turns: session.turnCount,
      events: session.events.length,
    })
  }
}
