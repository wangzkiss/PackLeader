import type { RawEvent, SessionTurn, TurnSegment } from './types.ts'

export type MergedSessionTurn = SessionTurn & {
  /** 合并了哪些原始轮次号（仅合并时存在，如 [5, 6]） */
  mergedTurns?: number[]
}

const CONTINUE_EXACT = new Set([
  '继续完成刚才未完成的任务',
  '继续',
  '继续吧',
  '继续执行',
  '继续做',
  '接着做',
  '接着继续',
  '继续上面',
  '继续上面的任务',
  '继续刚才的任务',
  'continue',
  'go on',
  'resume',
])

/** 判断一条用户消息是否为「接续刚才中断任务」的继续指令 */
export function isContinueUserText(text: string | undefined): boolean {
  if (!text) return false
  const normalized = text
    .trim()
    .replace(/[。！!.,，\s]+$/g, '')
    .toLowerCase()
  return CONTINUE_EXACT.has(normalized)
}

function prefixSegments(segs: TurnSegment[] | undefined, turn: number, clearFinal: boolean): TurnSegment[] {
  if (!segs || segs.length === 0) return []
  return segs.map((seg, i) => {
    const id = `t${turn}-${seg.id || i}`
    if (seg.kind === 'text' && clearFinal && seg.isFinal) {
      return { ...seg, id, isFinal: false }
    }
    return { ...seg, id }
  })
}

/**
 * 将「前序轮次异常中断（error / cancelled / max-steps / running）+ 紧随其后的继续指令轮次」
 * 合并为同一轮展示，避免界面上一直残留「已中断」状态条和多余的「继续完成刚才未完成的任务」气泡。
 * 原始 session.jsonl 与后端事件完全不变，仅在展示层归并。
 */
export function mergeContinuedTurns(turns: SessionTurn[]): MergedSessionTurn[] {
  const out: MergedSessionTurn[] = []
  for (const cur of turns) {
    const prev = out[out.length - 1]
    const canMerge =
      Boolean(prev) &&
      prev!.status !== 'done' &&
      isContinueUserText(cur.userText) &&
      !(cur.files && cur.files.length > 0)

    if (!canMerge || !prev) {
      out.push(cur)
      continue
    }

    const prevSegs = prev.mergedTurns
      ? (prev.segments ?? []).map((seg: TurnSegment) => (seg.kind === 'text' && seg.isFinal ? { ...seg, isFinal: false } : seg))
      : prefixSegments(prev.segments, prev.turn, true)
    const curSegs = prefixSegments(cur.segments, cur.turn, false)
    const mergedSegs = prevSegs.length || curSegs.length ? [...prevSegs, ...curSegs] : undefined

    const merged: MergedSessionTurn = {
      ...prev,
      endSeq: cur.endSeq || prev.endSeq,
      endedAt: cur.endedAt || prev.endedAt,
      status: cur.status,
      error: cur.status === 'done' ? undefined : cur.error,
      finalText: cur.finalText || prev.finalText,
      ms: (prev.ms || 0) + (cur.ms || 0),
      steps: (prev.steps || 0) + (cur.steps || 0),
      toolCount: (prev.toolCount || 0) + (cur.toolCount || 0),
      tools: [...(prev.tools ?? []), ...(cur.tools ?? [])],
      todo: cur.todo && cur.todo.length > 0 ? cur.todo : prev.todo,
      ...(mergedSegs ? { segments: mergedSegs } : {}),
      mergedTurns: [...(prev.mergedTurns ?? [prev.turn]), cur.turn],
    }
    out[out.length - 1] = merged
  }
  return out
}

/** 将多轮合并的明细事件拼成单轮事件流（过滤后续轮次的合成续跑提示，保留原问题与全部过程） */
export function mergeDetailEvents(
  turnNums: number[],
  detailMap: Record<number, RawEvent[]>,
): RawEvent[] | undefined {
  const out: RawEvent[] = []
  for (let idx = 0; idx < turnNums.length; idx++) {
    const evs = detailMap[turnNums[idx]!]
    if (!evs) return undefined
    if (idx === 0) {
      for (const e of evs) {
        if (e.kind === 'turn/end') continue
        out.push(e)
      }
    } else {
      let skippedUser = false
      for (const e of evs) {
        if (e.kind === 'turn/start') continue
        if (!skippedUser && e.kind === 'user/message') {
          skippedUser = true
          continue
        }
        if (idx < turnNums.length - 1 && e.kind === 'turn/end') continue
        out.push(e)
      }
    }
  }
  return out
}
