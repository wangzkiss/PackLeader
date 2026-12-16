import type {
  LiveFile,
  LiveTurn,
  RawEvent,
  SessionTurn,
  ToolImage,
  ToolRow,
  TurnSegment,
  VerifyItem,
} from './types.ts'

export type ProcessEntry =
  | {
      kind: 'thought'
      id: string
      step: number
      text: string
      ms: number
      startedAt?: number
      live?: boolean
    }
  | {
      kind: 'tool'
      id: string
      row: ToolRow
    }
  | {
      kind: 'approval'
      id: string
      tool: string
      decision: string
    }
  | {
      kind: 'verify'
      id: string
      round: number
      label: string
      status: 'running' | 'ok' | 'fail'
      ms?: number
      exitCode?: number
      output?: string
    }

export interface ProcessBlock {
  kind: 'process'
  id: string
  startStep: number
  endStep: number
  /** true = 有完整 entries（实时态或已加载 history-turn）；false = 仅读模型摘要 */
  detailed: boolean
  entries: ProcessEntry[]
  thoughtCount: number
  thoughtChars: number
  thoughtMs: number
  thoughtPreview: string
  toolCount: number
  toolMs: number
  toolFailed: number
  toolRunning: number
  toolNames: Array<{ name: string; count: number }>
  verifies: Array<{ round: number; label: string; status: 'running' | 'ok' | 'fail'; ms?: number }>
  active?: boolean
}

export interface TextBlock {
  kind: 'text'
  id: string
  step: number
  text: string
  isFinal: boolean
  streaming?: boolean
}

export interface InterjectionBlock {
  kind: 'interjection'
  id: string
  step: number
  text: string
  files?: LiveFile[]
}

/** 轮内系统提示行（自动压缩上下文等）：不折叠，常驻显示在对话流里 */
export interface NoticeBlock {
  kind: 'notice'
  id: string
  step: number
  text: string
}

export type TimelineBlock = ProcessBlock | TextBlock | InterjectionBlock | NoticeBlock

export interface TurnTimelineModel {
  blocks: TimelineBlock[]
  memories: string[]
  stageCount: number
  processCount: number
}

export const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const total = Math.floor(s)
  const m = Math.floor(total / 60)
  const rest = total % 60
  return `${m}m${String(rest).padStart(2, '0')}s`
}

export const previewLine = (s: string, max = 120): string => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export const argsSummary = (name: string, args: unknown): string => {
  const a = (args ?? {}) as Record<string, unknown>
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string) : '')
  if (name === 'todo_write') return '维护执行方案'
  if (
    name === 'read' ||
    name === 'write' ||
    name === 'edit' ||
    name === 'list' ||
    name === 'stat' ||
    name === 'hash' ||
    name === 'outline'
  ) {
    const path = str('path')
    const line = a.start_line ?? a.line ?? a.start
    return path && line ? `${path}:${line}` : path
  }
  if (name === 'grep') return [str('pattern'), str('path')].filter(Boolean).join(' · ')
  if (name === 'glob') return str('pattern')
  if (name === 'find') return str('name') || str('pattern')
  if (name === 'shell') return str('cmd') || str('command')
  if (name === 'screenshot') return str('target') || 'screen'
  if (name === 'remember') return String(a.text ?? '').slice(0, 80)
  try {
    const raw = JSON.stringify(a)
    return raw === '{}' ? '' : raw.slice(0, 120)
  } catch {
    return ''
  }
}

interface ProcBuilder {
  startStep: number
  endStep: number
  entries: ProcessEntry[]
  thoughtCount: number
  thoughtChars: number
  thoughtMs: number
  thoughtPreview: string
  toolCount: number
  toolMs: number
  toolFailed: number
  toolRunning: number
  counts: Map<string, number>
  verifies: ProcessBlock['verifies']
}

const createTimelineBuilder = () => {
  const blocks: TimelineBlock[] = []
  let seq = 0
  let entrySeq = 0
  let proc: ProcBuilder | null = null

  const ensureProc = (step: number): ProcBuilder => {
    if (!proc) {
      proc = {
        startStep: step,
        endStep: step,
        entries: [],
        thoughtCount: 0,
        thoughtChars: 0,
        thoughtMs: 0,
        thoughtPreview: '',
        toolCount: 0,
        toolMs: 0,
        toolFailed: 0,
        toolRunning: 0,
        counts: new Map(),
        verifies: [],
      }
    } else if (step > proc.endStep) {
      proc.endStep = step
    }
    return proc
  }

  const flushProc = (): void => {
    if (!proc) return
    if (proc.entries.length > 0) {
      const toolNames = [...proc.counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      blocks.push({
        kind: 'process',
        id: `p-${seq++}`,
        startStep: proc.startStep,
        endStep: proc.endStep,
        detailed: true,
        entries: proc.entries,
        thoughtCount: proc.thoughtCount,
        thoughtChars: proc.thoughtChars,
        thoughtMs: proc.thoughtMs,
        thoughtPreview: proc.thoughtPreview,
        toolCount: proc.toolCount,
        toolMs: proc.toolMs,
        toolFailed: proc.toolFailed,
        toolRunning: proc.toolRunning,
        toolNames,
        verifies: proc.verifies,
      })
    }
    proc = null
  }

  const addThought = (step: number, text: string, ms: number, opts?: { startedAt?: number; live?: boolean }): void => {
    const trimmed = text.trim()
    if (!trimmed) return
    const p = ensureProc(step)
    p.thoughtCount++
    p.thoughtChars += trimmed.length
    p.thoughtMs += Math.max(0, ms)
    p.thoughtPreview = previewLine(trimmed, 120)
    p.entries.push({
      kind: 'thought',
      id: `th-${entrySeq++}`,
      step,
      text,
      ms: Math.max(0, ms),
      ...(opts?.startedAt ? { startedAt: opts.startedAt } : {}),
      ...(opts?.live ? { live: true } : {}),
    })
  }

  const addTool = (step: number, row: ToolRow): void => {
    const p = ensureProc(step)
    p.toolCount++
    p.toolMs += Math.max(0, row.ms ?? 0)
    if (row.status === 'run') p.toolRunning++
    else if (row.ok === false || row.status === 'fail') p.toolFailed++
    p.counts.set(row.name, (p.counts.get(row.name) ?? 0) + 1)
    p.entries.push({
      kind: 'tool',
      id: row.id || `tl-${entrySeq++}`,
      row,
    })
  }

  const addApproval = (step: number, tool: string, decision: string): void => {
    const p = ensureProc(step)
    p.entries.push({ kind: 'approval', id: `ap-${entrySeq++}`, tool, decision })
  }

  const addVerify = (step: number, v: VerifyItem): void => {
    const p = ensureProc(step)
    p.verifies.push({ round: v.round, label: v.label, status: v.status, ms: v.ms })
    p.entries.push({
      kind: 'verify',
      id: `vf-${v.round}-${entrySeq++}`,
      round: v.round,
      label: v.label,
      status: v.status,
      ms: v.ms,
      exitCode: v.exitCode,
      output: v.output,
    })
  }

  const addText = (step: number, text: string, opts?: { isFinal?: boolean; streaming?: boolean }): TextBlock | null => {
    if (!text.trim()) return null
    flushProc()
    const blk: TextBlock = {
      kind: 'text',
      id: `t-${seq++}`,
      step,
      text,
      isFinal: Boolean(opts?.isFinal),
      ...(opts?.streaming ? { streaming: true } : {}),
    }
    blocks.push(blk)
    return blk
  }

  const addInterjection = (step: number, text: string, files?: LiveFile[]): void => {
    if (!text.trim() && !(files?.length ?? 0)) return
    flushProc()
    blocks.push({
      kind: 'interjection',
      id: `u-${seq++}`,
      step,
      text,
      ...(files?.length ? { files } : {}),
    })
  }

  const addNotice = (step: number, text: string): void => {
    if (!text.trim()) return
    flushProc()
    blocks.push({ kind: 'notice', id: `n-${seq++}`, step, text })
  }

  const finish = (memories: string[] = []): TurnTimelineModel => {
    flushProc()
    let stageCount = 0
    let processCount = 0
    for (const b of blocks) {
      if (b.kind === 'process') processCount++
      else if (b.kind === 'text' && !b.isFinal) stageCount++
    }
    return { blocks, memories, stageCount, processCount }
  }

  return { addThought, addTool, addApproval, addVerify, addText, addInterjection, addNotice, finish, blocks }
}

/** 实时运行轮次 → 统一时间线模型 */
export function buildLiveTimeline(live: LiveTurn): TurnTimelineModel {
  const b = createTimelineBuilder()
  const running = live.status === 'running'
  const steps = live.steps.length
    ? live.steps
    : [{ n: Math.max(1, live.step || 1), reasoning: live.reasoning, text: live.text, tools: live.tools }]

  let placedVerifyCount = 0
  let lastTextRef: { block: TextBlock; hadTools: boolean } | null = null

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]!
    const isLast = i === steps.length - 1
    const hasText = Boolean(st.text.trim())
    const isLiveThought = isLast && running && !hasText && st.tools.length === 0 && Boolean(st.reasoning.trim())

    if (st.reasoning.trim()) {
      b.addThought(st.n, st.reasoning, st.reasoningMs ?? 0, {
        startedAt: st.reasoningStartedAt,
        live: isLiveThought,
      })
    }

    if (hasText) {
      const streaming = isLast && running && !st.textDone && st.tools.length === 0
      const blk = b.addText(st.n, st.text, { isFinal: false, streaming })
      if (blk) lastTextRef = { block: blk, hadTools: st.tools.length > 0 }
    }

    for (const tool of st.tools) {
      b.addTool(st.n, tool)
    }

    if (st.verifies?.length) {
      for (const v of st.verifies) {
        b.addVerify(st.n, v)
        placedVerifyCount++
      }
    }

    if (st.interjections?.length) {
      for (const inj of st.interjections) {
        b.addInterjection(st.n, inj.text, inj.files)
      }
    }
  }

  // 兜底：若 live.verifies 里有未挂到 step 的项（如旧快照），补到末尾过程组
  if (live.verifies.length > placedVerifyCount) {
    const lastStepNo = steps[steps.length - 1]?.n ?? Math.max(1, live.step || 1)
    for (let i = placedVerifyCount; i < live.verifies.length; i++) {
      b.addVerify(lastStepNo, live.verifies[i]!)
    }
  }

  // 运行中收到的系统提示（如「已自动压缩早期历史」）：常驻显示在对话流末尾
  if (live.notices?.length) {
    const lastStepNo = steps[steps.length - 1]?.n ?? Math.max(1, live.step || 1)
    for (const n of live.notices) b.addNotice(lastStepNo, n.text)
  }

  const model = b.finish(live.memories.map((m) => m.text))

  // 标记最终结论：最后一条正文若本身未附带工具调用，且后面没有新的工具或插话，则视为最终结论
  if (lastTextRef && !lastTextRef.hadTools) {
    const idx = model.blocks.indexOf(lastTextRef.block)
    const afterHasWork = model.blocks
      .slice(idx + 1)
      .some((blk) => blk.kind === 'interjection' || (blk.kind === 'process' && blk.toolCount > 0))
    if (!afterHasWork) {
      lastTextRef.block.isFinal = true
    }
  }

  // 标记当前活跃过程组（运行中默认保持展开）
  if (running) {
    for (let i = model.blocks.length - 1; i >= 0; i--) {
      const blk = model.blocks[i]!
      if (blk.kind === 'process') {
        const isTrailing = i === model.blocks.length - 1
        const hasRunningWork =
          blk.toolRunning > 0 ||
          blk.verifies.some((v) => v.status === 'running') ||
          blk.entries.some((e) => e.kind === 'thought' && e.live)
        if (isTrailing || hasRunningWork) blk.active = true
        break
      }
    }
  }

  let stageCount = 0
  for (const blk of model.blocks) {
    if (blk.kind === 'text' && !blk.isFinal) stageCount++
  }
  model.stageCount = stageCount
  return model
}

/** 历史事件明细（history-turn） → 统一时间线模型 */
export function buildDetailTimeline(events: RawEvent[]): TurnTimelineModel {
  const results = new Map<string, { name: string; ok: boolean; content: string; ms: number; images?: ToolImage[] }>()
  for (const e of events) {
    if (e.kind === 'tool/result') {
      const images = Array.isArray(e.images) ? (e.images as ToolImage[]) : undefined
      results.set(String(e.callId ?? ''), {
        name: String(e.name ?? ''),
        ok: Boolean(e.ok),
        content: String(e.content ?? ''),
        ms: Number(e.ms ?? 0),
        ...(images?.length ? { images } : {}),
      })
    }
  }
  const decided = new Map<string, string>()
  for (const e of events) {
    if (e.kind === 'approval/decided') decided.set(String(e.reqId ?? ''), String(e.decision ?? ''))
  }

  const b = createTimelineBuilder()
  const memories: string[] = []
  const seenCallIds = new Set<string>()
  let seenInitialUser = false
  let stepNo = 1
  let seenStep = false
  // 轮内自动压缩（与 src/core/readmodel.ts 的 notice 段同一口径：连续 prune 合并成一条）
  let pruneTools = 0
  let pruneChars = 0
  const lastNotice = () => {
    const last = b.blocks[b.blocks.length - 1]
    return last && last.kind === 'notice' ? last : null
  }
  let lastTextRef: { block: TextBlock; hadTools: boolean } | null = null

  for (const e of events) {
    switch (e.kind) {
      case 'step/start': {
        stepNo = Number(e.step ?? stepNo + 1)
        seenStep = true
        break
      }
      case 'user/message': {
        const text = String(e.text ?? '')
        if (text.startsWith('[自动验证]')) break
        const files = Array.isArray(e.files)
          ? (e.files as Array<{ name?: string; path?: string; bytes?: number }>).map((f) => ({
              name: String(f.name ?? '附件'),
              path: String(f.path ?? ''),
              ...(typeof f.bytes === 'number' ? { bytes: f.bytes } : {}),
            }))
          : undefined
        if (!seenInitialUser) {
          seenInitialUser = true
        } else {
          b.addInterjection(stepNo, text, files)
        }
        break
      }
      case 'assistant/message': {
        const reasoning = String(e.reasoning ?? '')
        const ms = Number(e.ms ?? 0)
        if (reasoning.trim()) b.addThought(stepNo, reasoning, ms)
        const text = String(e.text ?? '')
        if (text.trim()) {
          const toolCalls = Array.isArray(e.toolCalls) ? e.toolCalls : []
          const blk = b.addText(stepNo, text, { isFinal: false })
          if (blk) lastTextRef = { block: blk, hadTools: toolCalls.length > 0 }
        }
        break
      }
      case 'tool/call': {
        const call = e.call as { id?: string; name?: string; args?: unknown } | undefined
        const id = String(call?.id ?? '')
        if (id && seenCallIds.has(id)) break
        if (id) seenCallIds.add(id)
        const res = results.get(id)
        const name = String(call?.name ?? res?.name ?? '')
        b.addTool(stepNo, {
          id,
          name,
          summary: argsSummary(name, call?.args),
          status: res ? (res.ok ? 'ok' : 'fail') : 'run',
          ok: res?.ok,
          ms: res?.ms ?? 0,
          preview: res?.content ?? '',
          args: call?.args,
          step: stepNo,
          ...(res?.images?.length ? { images: res.images } : {}),
        })
        break
      }
      case 'tool/result': {
        const id = String(e.callId ?? '')
        if (id && seenCallIds.has(id)) break
        if (id) seenCallIds.add(id)
        const name = String(e.name ?? '')
        const images = Array.isArray(e.images) ? (e.images as ToolImage[]) : undefined
        b.addTool(stepNo, {
          id,
          name,
          summary: '',
          status: e.ok ? 'ok' : 'fail',
          ok: Boolean(e.ok),
          ms: Number(e.ms ?? 0),
          preview: String(e.content ?? ''),
          step: stepNo,
          ...(images?.length ? { images } : {}),
        })
        break
      }
      case 'approval/asked': {
        b.addApproval(stepNo, String(e.tool ?? ''), decided.get(String(e.reqId ?? '')) ?? '待定')
        break
      }
      case 'verify/end': {
        b.addVerify(stepNo, {
          round: Number(e.round ?? 1),
          label: String(e.label ?? ''),
          status: e.ok ? 'ok' : 'fail',
          ms: typeof e.ms === 'number' ? e.ms : undefined,
          exitCode: typeof e.exitCode === 'number' ? e.exitCode : undefined,
          output: typeof e.output === 'string' ? e.output : undefined,
        })
        break
      }
      case 'memory/saved': {
        const items = (e.items as Array<{ text?: string }>) ?? []
        for (const it of items) if (it.text) memories.push(String(it.text))
        break
      }
      case 'compaction/summary': {
        const mode = String(e.mode ?? '')
        // 手动 /compact 轮没有 step/start，那轮由读模型的整段文本展示，这里不重复出提示
        if (mode !== 'manual' && seenStep) {
          const before = Number(e.beforeChars ?? 0)
          const after = Number(e.afterChars ?? 0)
          const pct = before > 0 ? Math.max(0, Math.round((1 - after / before) * 100)) : 0
          const turns = Number(e.coveredTurns ?? 0)
          b.addNotice(
            stepNo,
            `${mode === 'overflow' ? '上下文超出模型窗口' : '上下文接近窗口上限'}，已自动压缩早期历史（约缩减 ${pct}%${turns > 0 ? `，覆盖 ${turns} 轮` : ''}）`,
          )
        }
        break
      }
      case 'compaction/prune': {
        if (seenStep) {
          pruneTools++
          pruneChars += Math.max(0, Number(e.charsBefore ?? 0) - Number(e.charsAfter ?? 0))
          const text = `上下文接近窗口上限，已自动精简 ${pruneTools} 条大工具输出（释放约 ${pruneChars} 字符）`
          const prev = lastNotice()
          if (prev && prev.text.includes('已自动精简')) prev.text = text
          else b.addNotice(stepNo, text)
        }
        break
      }
      default:
        break
    }
  }

  const model = b.finish(memories)
  if (lastTextRef && !lastTextRef.hadTools) {
    lastTextRef.block.isFinal = true
  }
  let stageCount = 0
  for (const blk of model.blocks) {
    if (blk.kind === 'text' && !blk.isFinal) stageCount++
  }
  model.stageCount = stageCount
  return model
}

/** 读模型摘要（history-index，无需拉取 history-turn 即可直接展示所有阶段结论 + 过程折叠条） */
export function buildSummaryTimeline(t: SessionTurn): TurnTimelineModel {
  const segs: TurnSegment[] = Array.isArray(t.segments) && t.segments.length ? t.segments : []
  if (segs.length > 0) {
    const blocks: TimelineBlock[] = segs.map((seg) => {
      if (seg.kind === 'process') {
        return {
          kind: 'process',
          id: seg.id,
          startStep: seg.startStep,
          endStep: seg.endStep,
          detailed: false,
          entries: [],
          thoughtCount: seg.thoughtCount,
          thoughtChars: seg.thoughtChars,
          thoughtMs: seg.thoughtMs,
          thoughtPreview: seg.thoughtPreview,
          toolCount: seg.toolCount,
          toolMs: seg.toolMs,
          toolFailed: seg.toolFailed,
          toolRunning: 0,
          toolNames: seg.toolNames,
          verifies: (seg.verifies ?? []).map((v) => ({
            round: v.round,
            label: v.label,
            status: v.ok ? ('ok' as const) : ('fail' as const),
            ms: v.ms,
          })),
        }
      }
      if (seg.kind === 'interjection') {
        return {
          kind: 'interjection',
          id: seg.id,
          step: seg.step,
          text: seg.text,
          files: seg.files,
        }
      }
      if (seg.kind === 'notice') {
        return { kind: 'notice', id: seg.id, step: seg.step, text: seg.text }
      }
      return {
        kind: 'text',
        id: seg.id,
        step: seg.step,
        text: seg.text,
        isFinal: Boolean(seg.isFinal),
      }
    })
    let stageCount = 0
    let processCount = 0
    for (const blk of blocks) {
      if (blk.kind === 'process') processCount++
      else if (blk.kind === 'text' && !blk.isFinal) stageCount++
    }
    return { blocks, memories: [], stageCount, processCount }
  }

  // 老读模型兜底：没有 segments 时退回「单过程条 + 最终结论」
  const blocks: TimelineBlock[] = []
  if (t.toolCount > 0 || t.steps > 1) {
    const counts = new Map<string, number>()
    let toolMs = 0
    let toolFailed = 0
    for (const tool of t.tools) {
      toolMs += tool.ms ?? 0
      if (tool.ok === false) toolFailed++
      counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
    }
    blocks.push({
      kind: 'process',
      id: 'p-0',
      startStep: 1,
      endStep: Math.max(1, t.steps || 1),
      detailed: false,
      entries: [],
      thoughtCount: 0,
      thoughtChars: 0,
      thoughtMs: 0,
      thoughtPreview: '',
      toolCount: t.toolCount,
      toolMs,
      toolFailed,
      toolRunning: 0,
      toolNames: [...counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      verifies: [],
    })
  }
  if (t.finalText.trim()) {
    blocks.push({
      kind: 'text',
      id: 't-1',
      step: Math.max(1, t.steps || 1),
      text: t.finalText,
      isFinal: true,
    })
  }
  return {
    blocks,
    memories: [],
    stageCount: 0,
    processCount: blocks.filter((b) => b.kind === 'process').length,
  }
}
