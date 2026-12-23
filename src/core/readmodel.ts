/**
 * UI 读模型：把 session.jsonl 投影成 SQLite（state.sqlite），供界面按轮分页读取。
 *
 * 约束和 audit.sqlite 一样：唯一真相是 session.jsonl，这里只是可重建的投影。
 * 写库失败不阻断主链路；界面要不到就走原来的 history-slice。
 *
 * 为什么不是直接让界面读内存：切会话时 UI 需要「先看到轮摘要，再按需展开某一轮」。
 * 摘要（提问 / 结论 / 工具清单 / 状态）在 state.sqlite 里一次查完，不用把整份
 * 事件回放一遍；事件正文只在展开某一轮时按 seq 区间取。
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Session } from './session.ts'
import type { SessionEvent } from './events.ts'

const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS turns (
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  user_text TEXT NOT NULL DEFAULT '',
  final_text TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  tool_count INTEGER NOT NULL DEFAULT 0,
  tools_json TEXT NOT NULL DEFAULT '[]',
  todo_json TEXT NOT NULL DEFAULT '[]',
  user_files_json TEXT NOT NULL DEFAULT '[]',
  segments_json TEXT NOT NULL DEFAULT '[]',
  error_text TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session_id, turn)
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
`

export interface TodoItem {
  text: string
  done: boolean
}

export type TurnSegment =
  | {
      kind: 'process'
      id: string
      startStep: number
      endStep: number
      thoughtCount: number
      thoughtChars: number
      thoughtMs: number
      thoughtPreview: string
      toolCount: number
      toolMs: number
      toolFailed: number
      toolNames: Array<{ name: string; count: number }>
      verifies?: Array<{ round: number; label: string; ok: boolean; ms?: number }>
    }
  | {
      kind: 'text'
      id: string
      step: number
      text: string
      isFinal?: boolean
    }
  | {
      kind: 'interjection'
      id: string
      step: number
      text: string
      files?: Array<{ name: string; path: string; bytes?: number }>
    }
  /** 轮内系统提示（如「上下文接近窗口上限，已自动压缩早期历史」）：首次发生就落进读模型，回看时能看到 */
  | {
      kind: 'notice'
      id: string
      step: number
      text: string
    }

export interface TurnSummary {
  turn: number
  startSeq: number
  endSeq: number
  status: string
  userText: string
  files?: Array<{ name: string; path: string; bytes?: number }>
  finalText: string
  startedAt: number
  endedAt: number
  ms: number
  steps: number
  toolCount: number
  tools: Array<{ id?: string; name: string; ok?: boolean; ms?: number }>
  todo: TodoItem[]
  segments?: TurnSegment[]
  /** 本轮异常中断时的具体错误信息（来自 turn/end.error） */
  error?: string
}

export interface SessionRow {
  id: string
  title: string
  group: string
  cwd: string
  updatedAt: number
  turns: number
  visible: boolean
}

export interface SearchHit {
  id: string
  title: string
  group: string
  cwd: string
  updatedAt: number
  turns: number
  snippet: string
  matchedTurn?: number
}

/** 一轮事件在数组里的区间：[from, to) */
interface TurnSpan {
  turn: number
  from: number
  to: number
}

const spansOf = (events: SessionEvent[]): TurnSpan[] => {
  const spans: TurnSpan[] = []
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.kind !== 'turn/start') continue
    const prev = spans[spans.length - 1]
    if (prev && prev.to === events.length) prev.to = i
    spans.push({ turn: e.turn, from: i, to: events.length })
  }
  // 最后一个 span 的 to 默认就是数组长度；上面每个新 turn 会把前一个收口
  return spans
}

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s)

/** todo_write 的结果正文：待办 1/3、[x] a、[ ] b 行 → 清单项 */
const parseTodo = (content: string): TodoItem[] => {
  const out: TodoItem[] = []
  for (const raw of content.split(String.fromCharCode(10))) {
    const line = raw.trimEnd()
    if (line.startsWith('[x] ')) out.push({ text: line.slice(4), done: true })
    else if (line.startsWith('[ ] ')) out.push({ text: line.slice(4), done: false })
  }
  return out
}

const previewLine = (s: string, max = 120): string => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const summaryOf = (events: SessionEvent[], span: TurnSpan): TurnSummary => {
  let userText = ''
  let seenInitialUser = false
  let userFiles: Array<{ name: string; path: string; bytes?: number }> = []
  let finalText = ''
  let status = 'running'
  let errorText = ''
  let startedAt = 0
  let endedAt = 0
  let steps = 0
  let stepNo = 1
  const tools: TurnSummary['tools'] = []
  let todo: TodoItem[] = []
  let compactionSummary: Extract<SessionEvent, { kind: 'compaction/summary' }> | null = null
  let pruneCount = 0
  let pruneBefore = 0
  let pruneAfter = 0
  // 轮内自动压缩（非手动 /compact）：累计只用于生成一条可见 notice
  let autoPruneTools = 0
  let autoPruneChars = 0

  // 先索引本轮 tool/result，避免工具调用与结果分离导致计数/状态不对齐
  const resultsById = new Map<string, { name: string; ok: boolean; ms: number }>()
  for (let i = span.from; i < span.to; i++) {
    const e = events[i]!
    if (e.kind === 'tool/result') {
      resultsById.set(e.callId, { name: e.name, ok: e.ok, ms: e.ms })
    }
  }

  type RawTextSegment = Extract<TurnSegment, { kind: 'text' }> & { _hadTools?: boolean }
  const segments: Array<TurnSegment | RawTextSegment> = []
  let segSeq = 0

  interface ProcAcc {
    startStep: number
    endStep: number
    thoughtCount: number
    thoughtChars: number
    thoughtMs: number
    thoughtPreview: string
    toolCount: number
    toolMs: number
    toolFailed: number
    counts: Map<string, number>
    verifies: Array<{ round: number; label: string; ok: boolean; ms?: number }>
  }
  let proc: ProcAcc | null = null
  const ensureProc = (): ProcAcc => {
    if (!proc) {
      proc = {
        startStep: stepNo,
        endStep: stepNo,
        thoughtCount: 0,
        thoughtChars: 0,
        thoughtMs: 0,
        thoughtPreview: '',
        toolCount: 0,
        toolMs: 0,
        toolFailed: 0,
        counts: new Map(),
        verifies: [],
      }
    } else if (stepNo > proc.endStep) {
      proc.endStep = stepNo
    }
    return proc
  }
  const flushProc = (): void => {
    if (!proc) return
    if (proc.thoughtCount > 0 || proc.toolCount > 0 || proc.verifies.length > 0) {
      const toolNames = [...proc.counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      segments.push({
        kind: 'process',
        id: `p-${segSeq++}`,
        startStep: proc.startStep,
        endStep: proc.endStep,
        thoughtCount: proc.thoughtCount,
        thoughtChars: proc.thoughtChars,
        thoughtMs: proc.thoughtMs,
        thoughtPreview: proc.thoughtPreview,
        toolCount: proc.toolCount,
        toolMs: proc.toolMs,
        toolFailed: proc.toolFailed,
        toolNames,
        ...(proc.verifies.length ? { verifies: proc.verifies } : {}),
      })
    }
    proc = null
  }

  const seenCallIds = new Set<string>()
  const addProcTool = (name: string, ok: boolean | undefined, ms: number): void => {
    const p = ensureProc()
    p.toolCount++
    p.toolMs += Math.max(0, ms)
    if (ok === false) p.toolFailed++
    p.counts.set(name, (p.counts.get(name) ?? 0) + 1)
  }

  for (let i = span.from; i < span.to; i++) {
    const e = events[i]!
    if (e.kind === 'turn/start') {
      startedAt = e.at
    } else if (e.kind === 'step/start') {
      steps++
      stepNo = e.step
    } else if (e.kind === 'user/message') {
      // 自动验证回灌不作为用户气泡/插话展示
      if (e.text.startsWith('[自动验证]')) continue
      const mappedFiles =
        Array.isArray(e.files) && e.files.length
          ? e.files.map((f) => ({ name: f.name, path: f.path, ...(typeof f.bytes === 'number' ? { bytes: f.bytes } : {}) }))
          : undefined
      if (!seenInitialUser) {
        seenInitialUser = true
        userText = clip(e.text, 2000)
        if (mappedFiles) userFiles = mappedFiles
      } else if (e.text.trim() || mappedFiles?.length) {
        flushProc()
        segments.push({
          kind: 'interjection',
          id: `u-${segSeq++}`,
          step: stepNo,
          text: clip(e.text, 2000),
          ...(mappedFiles ? { files: mappedFiles } : {}),
        })
      }
    } else if (e.kind === 'assistant/message') {
      const reasoning = e.reasoning.trim()
      if (reasoning) {
        const p = ensureProc()
        p.thoughtCount++
        p.thoughtChars += reasoning.length
        p.thoughtMs += Math.max(0, Number(e.ms ?? 0))
        p.thoughtPreview = previewLine(reasoning, 120)
      }
      if (e.text.trim()) {
        const clipped = clip(e.text, 20000)
        finalText = clipped
        flushProc()
        segments.push({
          kind: 'text',
          id: `t-${segSeq++}`,
          step: stepNo,
          text: clipped,
          _hadTools: Array.isArray(e.toolCalls) && e.toolCalls.length > 0,
        })
      }
    } else if (e.kind === 'tool/call') {
      const callId = e.call.id
      if (!seenCallIds.has(callId)) {
        seenCallIds.add(callId)
        const res = resultsById.get(callId)
        addProcTool(e.call.name, res?.ok, res?.ms ?? 0)
      }
    } else if (e.kind === 'tool/result') {
      tools.push({ id: e.callId, name: e.name, ok: e.ok, ms: e.ms })
      if (!seenCallIds.has(e.callId)) {
        seenCallIds.add(e.callId)
        addProcTool(e.name, e.ok, e.ms)
      }
      if (e.name === 'todo_write' && e.ok) {
        const parsed = parseTodo(String(e.content ?? ''))
        if (parsed.length) todo = parsed
      }
    } else if (e.kind === 'verify/end') {
      const p = ensureProc()
      p.verifies.push({ round: e.round, label: e.label, ok: e.ok, ms: e.ms })
    } else if (e.kind === 'compaction/summary') {
      compactionSummary = e
      // 轮内自动压缩（auto / overflow）：落一条 notice 段，回看对话时能看出这一轮压缩过早期历史。
      // 手动 /compact 轮没有 step/start（steps === 0），由下面的整轮投影显示，不重复。
      if (e.mode !== 'manual' && steps > 0) {
        flushProc()
        const pct = e.beforeChars > 0 ? Math.max(0, Math.round((1 - e.afterChars / e.beforeChars) * 100)) : 0
        const scope = e.coveredTurns > 0 ? `，覆盖 ${e.coveredTurns} 轮` : ''
        segments.push({
          kind: 'notice',
          id: `n-${segSeq++}`,
          step: stepNo,
          text: `${e.mode === 'overflow' ? '上下文超出模型窗口' : '上下文接近窗口上限'}，已自动压缩早期历史（约缩减 ${pct}%${scope}）`,
        })
      }
    } else if (e.kind === 'compaction/prune') {
      pruneCount++
      pruneBefore += e.charsBefore
      pruneAfter += e.charsAfter
      if (steps > 0) {
        // 连续的 prune 事件合并成一条（一次压缩可能精简好几条大工具输出）
        autoPruneTools++
        autoPruneChars += Math.max(0, e.charsBefore - e.charsAfter)
        const text = `上下文接近窗口上限，已自动精简 ${autoPruneTools} 条大工具输出（释放约 ${autoPruneChars} 字符）`
        const last = segments[segments.length - 1]
        if (last && last.kind === 'notice' && last.text.includes('已自动精简')) last.text = text
        else {
          flushProc()
          segments.push({ kind: 'notice', id: `n-${segSeq++}`, step: stepNo, text })
        }
      }
    } else if (e.kind === 'turn/end') {
      status = e.reason
      endedAt = e.at
      if (typeof e.error === 'string' && e.error.trim()) errorText = clip(e.error.trim(), 1000)
    }
  }
  flushProc()

  // 手动 /compact 任务轮（没有 user/message 与 assistant/message，仅含 compaction/* 事件）：
  // 投影成可见的对话记录，既让用户感知过程与结果，又不把 /compact 文本混进发给模型的历史
  if (!seenInitialUser && !finalText && (compactionSummary || pruneCount > 0)) {
    userText = '/compact（手动压缩上下文）'
    if (compactionSummary) {
      const pct =
        compactionSummary.beforeChars > 0
          ? Math.max(0, Math.round((1 - compactionSummary.afterChars / compactionSummary.beforeChars) * 100))
          : 0
      const scope = compactionSummary.coveredTurns > 0 ? `覆盖 ${compactionSummary.coveredTurns} 轮` : '覆盖早期步骤'
      const pruneNote = pruneCount > 0 ? `，同时精简 ${pruneCount} 条大工具输出` : ''
      finalText = clip(
        `**已完成上下文压缩**\n\n- 压缩范围：${scope}${pruneNote}\n- 体积变化：${compactionSummary.beforeChars.toLocaleString()} → ${compactionSummary.afterChars.toLocaleString()} 字符（约缩减 ${pct}%）\n\n---\n\n${compactionSummary.summary}`,
        20000,
      )
    } else {
      const pct = pruneBefore > 0 ? Math.max(0, Math.round((1 - pruneAfter / pruneBefore) * 100)) : 0
      finalText = `**已精简工具输出**\n\n- 精简条目：${pruneCount} 条大工具输出\n- 体积变化：${pruneBefore.toLocaleString()} → ${pruneAfter.toLocaleString()} 字符（约缩减 ${pct}%）`
    }
    segments.push({ kind: 'text', id: `t-${segSeq++}`, step: 1, text: finalText, isFinal: true })
  } else if (!seenInitialUser && !finalText && tools.length === 0 && segments.length === 0) {
    userText = '/compact（手动压缩上下文）'
    finalText = status === 'error' ? '压缩失败，请重试。' : '没有可压缩的早期历史，无需压缩。'
    segments.push({ kind: 'text', id: `t-${segSeq++}`, step: 1, text: finalText, isFinal: true })
  }

  // 标记最终结论：最后一条没有附带 toolCalls 的正文即本轮最终收尾结论
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!
    if (seg.kind === 'text') {
      if (!(seg as RawTextSegment)._hadTools) seg.isFinal = true
      break
    }
  }
  const cleanSegments: TurnSegment[] = segments.map((seg) => {
    if (seg.kind !== 'text') return seg
    const { _hadTools: _ignored, ...rest } = seg as RawTextSegment
    return rest
  })

  return {
    turn: span.turn,
    startSeq: events[span.from]?.seq ?? 0,
    endSeq: events[span.to - 1]?.seq ?? 0,
    status,
    ...(errorText ? { error: errorText } : {}),
    userText,
    ...(userFiles.length ? { files: userFiles } : {}),
    finalText,
    startedAt,
    endedAt,
    ms: startedAt && endedAt ? Math.max(0, endedAt - startedAt) : 0,
    steps,
    toolCount: tools.length,
    tools,
    todo,
    segments: cleanSegments,
  }
}

export class ReadModel {
  private readonly db: DatabaseSync
  private readonly stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  private readonly hasFts: boolean

  private constructor(db: DatabaseSync) {
    this.db = db
    db.exec(DDL)
    // 老库补列：投影随时可重建，这里只做最小升级
    try { db.exec("ALTER TABLE turns ADD COLUMN todo_json TEXT NOT NULL DEFAULT '[]'") } catch { /* 已经是新表 */ }
    try { db.exec("ALTER TABLE turns ADD COLUMN user_files_json TEXT NOT NULL DEFAULT '[]'") } catch { /* 已经是新表 */ }
    try { db.exec("ALTER TABLE turns ADD COLUMN segments_json TEXT NOT NULL DEFAULT '[]'") } catch { /* 已经是新表 */ }
    try { db.exec("ALTER TABLE turns ADD COLUMN error_text TEXT NOT NULL DEFAULT ''") } catch { /* 已经是新表 */ }
    // 全文检索表（FTS5 trigram 支持中英文子串）；老库升级时自动从 turns 回填
    let ftsOk = false
    try {
      db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(session_id UNINDEXED, turn UNINDEXED, user_text, final_text, tokenize='trigram')",
      )
      ftsOk = true
      const ftsCount = (db.prepare('SELECT COUNT(*) AS c FROM turns_fts').get() as { c: number } | undefined)?.c ?? 0
      if (ftsCount === 0) {
        const turnsCount = (db.prepare('SELECT COUNT(*) AS c FROM turns').get() as { c: number } | undefined)?.c ?? 0
        if (turnsCount > 0) {
          db.exec('INSERT INTO turns_fts(session_id, turn, user_text, final_text) SELECT session_id, turn, user_text, final_text FROM turns')
        }
      }
    } catch {
      ftsOk = false
    }
    this.hasFts = ftsOk
  }

  static open(dataDir: string): ReadModel | null {
    try {
      mkdirSync(dataDir, { recursive: true })
      const db = new DatabaseSync(join(dataDir, 'state.sqlite'))
      try {
        db.exec('PRAGMA journal_mode=WAL')
        db.exec('PRAGMA synchronous=NORMAL')
      } catch {
        /* 老版本 Node 不认这些 pragma 也无所谓 */
      }
      return new ReadModel(db)
    } catch {
      return null
    }
  }

  private stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
    let s = this.stmts.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.stmts.set(sql, s)
    }
    return s
  }

  private upsertSession(session: Session): void {
    const hasUser = session.events.some((e) => e.kind === 'user/message')
    const custom = (session.meta.title ?? '').trim()
    const group = (session.meta.group ?? '').trim()
    let cwd = (session.meta.cwd ?? '').trim()
    if (!cwd) {
      const startEv = session.events.find((e) => e.kind === 'session/start')
      if (startEv && startEv.kind === 'session/start' && startEv.cwd) cwd = startEv.cwd.trim()
    }
    this.stmt(
      `INSERT INTO sessions(id, title, group_name, cwd, updated_at, turns, visible)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, group_name=excluded.group_name, cwd=excluded.cwd,
         updated_at=excluded.updated_at, turns=excluded.turns, visible=excluded.visible`,
    ).run(
      session.id,
      session.title(),
      group,
      cwd,
      session.events.length ? session.events[session.events.length - 1]!.at : 0,
      session.events.filter((e) => e.kind === 'turn/start').length,
      hasUser || custom || group ? 1 : 0,
    )
  }

  /** 会话被删掉：投影跟着删，别让列表页留着一条打不开的会话 */
  removeSession(id: string): void {
    try {
      this.db.exec('BEGIN')
      this.stmt('DELETE FROM events WHERE session_id=?').run(id)
      this.stmt('DELETE FROM turns WHERE session_id=?').run(id)
      if (this.hasFts) this.stmt('DELETE FROM turns_fts WHERE session_id=?').run(id)
      this.stmt('DELETE FROM sessions WHERE id=?').run(id)
      this.db.exec('COMMIT')
    } catch {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
    }
  }

  /** 整份会话的元信息（列表页用，不碰事件正文） */
  syncMeta(
    items: Array<{ id: string; title: string; group: string; cwd?: string; updatedAt: number; turns: number }>,
  ): void {
    try {
      this.db.exec('BEGIN')
      for (const it of items) {
        this.stmt(
          `INSERT INTO sessions(id, title, group_name, cwd, updated_at, turns, visible)
           VALUES(?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(id) DO UPDATE SET
             title=excluded.title, group_name=excluded.group_name,
             cwd=CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
             updated_at=excluded.updated_at, turns=excluded.turns`,
        ).run(it.id, it.title, it.group ?? '', (it.cwd ?? '').trim(), it.updatedAt, it.turns)
      }
      this.db.exec('COMMIT')
    } catch {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
    }
  }

  listSessions(): SessionRow[] {
    try {
      return (this.stmt(
        `SELECT id, title, group_name, cwd, updated_at, turns, visible FROM sessions ORDER BY updated_at DESC`,
      ).all() as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        title: String(r.title ?? ''),
        group: String(r.group_name ?? ''),
        cwd: String(r.cwd ?? ''),
        updatedAt: Number(r.updated_at ?? 0),
        turns: Number(r.turns ?? 0),
        visible: Number(r.visible ?? 1) !== 0,
      }))
    } catch {
      return []
    }
  }

  private insertEvent(sessionId: string, e: SessionEvent): void {
    try {
      this.stmt(
        'INSERT OR IGNORE INTO events(session_id, seq, at, kind, payload) VALUES(?, ?, ?, ?, ?)',
      ).run(sessionId, e.seq, e.at, e.kind, JSON.stringify(e))
    } catch {
      /* 投影失败不影响真相 */
    }
  }

  private upsertTurn(sessionId: string, t: TurnSummary): void {
    try {
      this.stmt(
        `INSERT INTO turns(session_id, turn, start_seq, end_seq, status, user_text, final_text,
                           started_at, ended_at, ms, steps, tool_count, tools_json, todo_json, user_files_json, segments_json, error_text)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn) DO UPDATE SET
           start_seq=excluded.start_seq, end_seq=excluded.end_seq, status=excluded.status,
           user_text=excluded.user_text, final_text=excluded.final_text,
           started_at=excluded.started_at, ended_at=excluded.ended_at, ms=excluded.ms,
           steps=excluded.steps, tool_count=excluded.tool_count, tools_json=excluded.tools_json,
           todo_json=excluded.todo_json, user_files_json=excluded.user_files_json, segments_json=excluded.segments_json,
           error_text=excluded.error_text`,
      ).run(
        sessionId, t.turn, t.startSeq, t.endSeq, t.status, t.userText, t.finalText,
        t.startedAt, t.endedAt, t.ms, t.steps, t.toolCount, JSON.stringify(t.tools), JSON.stringify(t.todo),
        JSON.stringify(t.files ?? []), JSON.stringify(t.segments ?? []), t.error ?? '',
      )
      if (this.hasFts) {
        // FTS 索引合并所有阶段结论与中途插话，让侧边栏搜索能搜到中间结论
        const segTexts = (t.segments ?? [])
          .filter((seg): seg is Extract<TurnSegment, { kind: 'text' | 'interjection' }> => seg.kind === 'text' || seg.kind === 'interjection')
          .map((seg) => seg.text.trim())
          .filter(Boolean)
        const searchable = clip(segTexts.length ? segTexts.join('\n\n') : t.finalText, 40000)
        this.stmt('DELETE FROM turns_fts WHERE session_id=? AND turn=?').run(sessionId, t.turn)
        this.stmt('INSERT INTO turns_fts(session_id, turn, user_text, final_text) VALUES(?, ?, ?, ?)').run(
          sessionId, t.turn, t.userText, searchable,
        )
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * 增量同步一个会话：只写 DB 里还没有的 seq，然后重算受影响的轮摘要。
   * 建会话 / 切会话 / 查询前都可以调，重复调用不做事。
   */
  syncSession(session: Session): void {
    try {
      const row = this.stmt('SELECT MAX(seq) AS m FROM events WHERE session_id=?').get(session.id) as
        | { m: number | null }
        | undefined
      const last = Number(row?.m ?? 0)
      const fresh = session.events.filter((e) => e.seq > last)
      const spans = spansOf(session.events)
      const touched = new Set<number>()
      if (fresh.length) {
        const indexOf = new Map<number, TurnSpan>()
        for (const s of spans) for (let i = s.from; i < s.to; i++) indexOf.set(i, s)
        // 新事件落在哪几轮（user/message 没有 turn 字段，靠下标归属）
        for (let i = 0; i < session.events.length; i++) {
          if (session.events[i]!.seq <= last) continue
          const span = indexOf.get(i)
          if (span) touched.add(span.turn)
        }
      }
      // 防止未收尾轮次（onEvent 写入了 events 但未触发 turn/end）在 turns 表里缺行、end_seq 过期，或老库缺少 segments_json
      if (spans.length) {
        const existing = new Map<number, { endSeq: number; segJson: string }>()
        const rows = this.stmt('SELECT turn, end_seq, segments_json FROM turns WHERE session_id=?').all(session.id) as Array<{
          turn: number
          end_seq: number
          segments_json: string
        }>
        for (const r of rows) existing.set(Number(r.turn), { endSeq: Number(r.end_seq), segJson: String(r.segments_json ?? '[]') })
        for (const s of spans) {
          const endSeq = session.events[s.to - 1]?.seq ?? 0
          const dbRow = existing.get(s.turn)
          const needsBackfill =
            dbRow !== undefined &&
            dbRow.segJson === '[]' &&
            session.events.slice(s.from, s.to).some((ev) => ev.kind === 'assistant/message' || ev.kind === 'tool/result')
          if (dbRow === undefined || dbRow.endSeq < endSeq || needsBackfill) touched.add(s.turn)
        }
      }
      if (!fresh.length && !touched.size) {
        this.upsertSession(session)
        return
      }
      if (fresh.length) {
        this.db.exec('BEGIN')
        for (const e of fresh) this.insertEvent(session.id, e)
        this.db.exec('COMMIT')
      }
      for (const s of spans) if (touched.has(s.turn)) this.upsertTurn(session.id, summaryOf(session.events, s))
      this.upsertSession(session)
    } catch {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
    }
  }

  /** 从尾部倒查指定轮（或最后一轮）区间，避免长会话每次 onEvent 从头全量扫描 spansOf */
  private findTailTurnSpan(events: SessionEvent[], wantTurn?: number): TurnSpan | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!
      if (ev.kind !== 'turn/start') continue
      if (wantTurn !== undefined && ev.turn !== wantTurn) continue
      let to = events.length
      for (let j = i + 1; j < events.length; j++) {
        if (events[j]!.kind === 'turn/start') {
          to = j
          break
        }
      }
      return { turn: ev.turn, from: i, to }
    }
    return undefined
  }

  /** 落盘事件后顺手更新投影：合并到单一 SQLite 事务，减少同步写盘开销 */
  onEvent(session: Session, e: SessionEvent): void {
    // compaction/* 也要重算尾轮摘要：轮内自动压缩会投影成 notice 段，压缩完立刻刷新就能看到
    // （不然要等这一轮 turn/end）
    const needSummary =
      e.kind === 'turn/end' ||
      e.kind === 'user/message' ||
      e.kind === 'turn/start' ||
      e.kind === 'compaction/summary' ||
      e.kind === 'compaction/prune'
    if (!needSummary) {
      this.insertEvent(session.id, e)
      return
    }
    try {
      this.db.exec('BEGIN')
      this.insertEvent(session.id, e)
      const span =
        e.kind === 'turn/end' && typeof e.turn === 'number'
          ? this.findTailTurnSpan(session.events, e.turn)
          : this.findTailTurnSpan(session.events)
      if (span) this.upsertTurn(session.id, summaryOf(session.events, span))
      this.upsertSession(session)
      this.db.exec('COMMIT')
    } catch {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
    }
  }

  turns(sessionId: string): TurnSummary[] {
    try {
      return (this.stmt(
        `SELECT turn, start_seq, end_seq, status, user_text, final_text, started_at, ended_at,
                ms, steps, tool_count, tools_json, todo_json, user_files_json, segments_json, error_text
         FROM turns WHERE session_id=? ORDER BY turn`,
      ).all(sessionId) as Array<Record<string, unknown>>).map((r) => {
        const files = JSON.parse(String(r.user_files_json ?? '[]')) as NonNullable<TurnSummary['files']>
        const segments = JSON.parse(String(r.segments_json ?? '[]')) as TurnSegment[]
        const errorText = String(r.error_text ?? '')
        return {
          turn: Number(r.turn),
          startSeq: Number(r.start_seq),
          endSeq: Number(r.end_seq),
          status: String(r.status ?? 'running'),
          ...(errorText ? { error: errorText } : {}),
          userText: String(r.user_text ?? ''),
          ...(files.length ? { files } : {}),
          finalText: String(r.final_text ?? ''),
          startedAt: Number(r.started_at ?? 0),
          endedAt: Number(r.ended_at ?? 0),
          ms: Number(r.ms ?? 0),
          steps: Number(r.steps ?? 0),
          toolCount: Number(r.tool_count ?? 0),
          tools: JSON.parse(String(r.tools_json ?? '[]')) as TurnSummary['tools'],
          todo: JSON.parse(String(r.todo_json ?? '[]')) as TodoItem[],
          ...(segments.length ? { segments } : {}),
        }
      })
    } catch {
      return []
    }
  }

  /** 某一轮的事件正文（展开某一轮时才取；payload 就是 session.jsonl 里那一行） */
  eventsOfTurn(sessionId: string, turn: number): string[] {
    try {
      const t = this.stmt('SELECT start_seq, end_seq FROM turns WHERE session_id=? AND turn=?').get(sessionId, turn) as
        | { start_seq: number; end_seq: number }
        | undefined
      if (!t) return []
      const rows = this.stmt(
        'SELECT payload FROM events WHERE session_id=? AND seq>=? AND seq<=? ORDER BY seq',
      ).all(sessionId, t.start_seq, t.end_seq) as Array<{ payload: string }>
      return rows.map((r) => r.payload)
    } catch {
      return []
    }
  }

  /** 跨会话全文搜索：优先走 FTS5 trigram（≥3 字符），短词或不支持 FTS5 时退回 LIKE */
  searchSessions(query: string, limit = 30): SearchHit[] {
    const q = query.trim()
    if (!q) return []
    const lower = q.toLowerCase()
    const makeSnippet = (userText: string, finalText: string): string => {
      const pick = (src: string): string => {
        const flat = src.replace(/\s+/g, ' ').trim()
        if (!flat) return ''
        const idx = flat.toLowerCase().indexOf(lower)
        if (idx < 0) return ''
        const start = Math.max(0, idx - 24)
        const end = Math.min(flat.length, idx + q.length + 56)
        return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
      }
      return pick(userText) || pick(finalText) || userText.replace(/\s+/g, ' ').trim().slice(0, 80)
    }
    const bySession = new Map<string, SearchHit>()
    try {
      // 1) 标题/分组/工作目录匹配
      const like = `%${q}%`
      const titleRows = this.stmt(
        `SELECT id, title, group_name, cwd, updated_at, turns
         FROM sessions
         WHERE visible != 0 AND (title LIKE ? OR group_name LIKE ? OR cwd LIKE ?)
         ORDER BY updated_at DESC LIMIT ?`,
      ).all(like, like, like, limit) as Array<Record<string, unknown>>
      for (const r of titleRows) {
        const id = String(r.id)
        bySession.set(id, {
          id,
          title: String(r.title ?? ''),
          group: String(r.group_name ?? ''),
          cwd: String(r.cwd ?? ''),
          updatedAt: Number(r.updated_at ?? 0),
          turns: Number(r.turns ?? 0),
          snippet: '',
        })
      }

      // 2) 对话正文匹配（FTS5 trigram 要求查询词 ≥3 个字符；短词走 LIKE）
      let turnRows: Array<Record<string, unknown>> = []
      if (this.hasFts && [...q].length >= 3) {
        try {
          const escaped = `"${q.replace(/"/g, '""')}"`
          turnRows = this.stmt(
            `SELECT s.id, s.title, s.group_name, s.cwd, s.updated_at, s.turns,
                    f.turn, f.user_text, f.final_text
             FROM turns_fts f
             JOIN sessions s ON s.id = f.session_id
             WHERE turns_fts MATCH ? AND s.visible != 0
             ORDER BY s.updated_at DESC, f.turn DESC
             LIMIT ?`,
          ).all(escaped, limit * 3) as Array<Record<string, unknown>>
        } catch {
          turnRows = []
        }
      }
      if (!turnRows.length) {
        turnRows = this.stmt(
          `SELECT s.id, s.title, s.group_name, s.cwd, s.updated_at, s.turns,
                  t.turn, t.user_text, t.final_text, t.segments_json
           FROM turns t
           JOIN sessions s ON s.id = t.session_id
           WHERE s.visible != 0 AND (t.user_text LIKE ? OR t.final_text LIKE ? OR t.segments_json LIKE ?)
           ORDER BY s.updated_at DESC, t.turn DESC
           LIMIT ?`,
        ).all(like, like, like, limit * 3) as Array<Record<string, unknown>>
      }
      for (const r of turnRows) {
        const id = String(r.id)
        let extraText = String(r.final_text ?? '')
        if (!extraText.toLowerCase().includes(lower) && typeof r.segments_json === 'string' && r.segments_json.length > 2) {
          try {
            const segs = JSON.parse(r.segments_json) as TurnSegment[]
            const hitSeg = segs.find(
              (seg) => (seg.kind === 'text' || seg.kind === 'interjection') && seg.text.toLowerCase().includes(lower),
            )
            if (hitSeg && (hitSeg.kind === 'text' || hitSeg.kind === 'interjection')) extraText = hitSeg.text
          } catch {
            /* ignore */
          }
        }
        const snippet = makeSnippet(String(r.user_text ?? ''), extraText)
        const matchedTurn = Number(r.turn)
        const existing = bySession.get(id)
        if (!existing) {
          bySession.set(id, {
            id,
            title: String(r.title ?? ''),
            group: String(r.group_name ?? ''),
            cwd: String(r.cwd ?? ''),
            updatedAt: Number(r.updated_at ?? 0),
            turns: Number(r.turns ?? 0),
            snippet,
            matchedTurn,
          })
        } else if (!existing.snippet && snippet) {
          existing.snippet = snippet
          existing.matchedTurn = matchedTurn
        }
      }
      return [...bySession.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
    } catch {
      return []
    }
  }

  close(): void {
    try { this.db.close() } catch { /* ignore */ }
  }
}