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
  PRIMARY KEY (session_id, turn)
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
`

export interface TodoItem {
  text: string
  done: boolean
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

const summaryOf = (events: SessionEvent[], span: TurnSpan): TurnSummary => {
  let userText = ''
  let userFiles: Array<{ name: string; path: string; bytes?: number }> = []
  let finalText = ''
  let status = 'running'
  let startedAt = 0
  let endedAt = 0
  let steps = 0
  const tools: TurnSummary['tools'] = []
  let todo: TodoItem[] = []
  for (let i = span.from; i < span.to; i++) {
    const e = events[i]!
    if (e.kind === 'turn/start') startedAt = e.at
    else if (e.kind === 'user/message') {
      // 只认这一轮最初的用户提问：自动验证回灌（[自动验证]）和中途插话不能覆盖掉原问题
      if (!userText && !e.text.startsWith('[自动验证]')) {
        userText = clip(e.text, 2000)
        if (Array.isArray(e.files) && e.files.length) {
          userFiles = e.files.map((f) => ({ name: f.name, path: f.path, ...(typeof f.bytes === 'number' ? { bytes: f.bytes } : {}) }))
        }
      }
    }
    else if (e.kind === 'assistant/message') {
      if (e.text.trim()) finalText = clip(e.text, 20000)
    }
    else if (e.kind === 'step/start') steps++
    else if (e.kind === 'tool/result') {
      tools.push({ id: e.callId, name: e.name, ok: e.ok, ms: e.ms })
      if (e.name === 'todo_write' && e.ok) {
        const parsed = parseTodo(String(e.content ?? ''))
        if (parsed.length) todo = parsed
      }
    } else if (e.kind === 'turn/end') {
      status = e.reason
      endedAt = e.at
    }
  }
  return {
    turn: span.turn,
    startSeq: events[span.from]?.seq ?? 0,
    endSeq: events[span.to - 1]?.seq ?? 0,
    status,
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
      session.meta.cwd ?? '',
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
  syncMeta(items: Array<{ id: string; title: string; group: string; updatedAt: number; turns: number }>): void {
    try {
      this.db.exec('BEGIN')
      for (const it of items) {
        this.stmt(
          `INSERT INTO sessions(id, title, group_name, updated_at, turns, visible)
           VALUES(?, ?, ?, ?, ?, 1)
           ON CONFLICT(id) DO UPDATE SET
             title=excluded.title, group_name=excluded.group_name,
             updated_at=excluded.updated_at, turns=excluded.turns`,
        ).run(it.id, it.title, it.group ?? '', it.updatedAt, it.turns)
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
                           started_at, ended_at, ms, steps, tool_count, tools_json, todo_json, user_files_json)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn) DO UPDATE SET
           start_seq=excluded.start_seq, end_seq=excluded.end_seq, status=excluded.status,
           user_text=excluded.user_text, final_text=excluded.final_text,
           started_at=excluded.started_at, ended_at=excluded.ended_at, ms=excluded.ms,
           steps=excluded.steps, tool_count=excluded.tool_count, tools_json=excluded.tools_json,
           todo_json=excluded.todo_json, user_files_json=excluded.user_files_json`,
      ).run(
        sessionId, t.turn, t.startSeq, t.endSeq, t.status, t.userText, t.finalText,
        t.startedAt, t.endedAt, t.ms, t.steps, t.toolCount, JSON.stringify(t.tools), JSON.stringify(t.todo),
        JSON.stringify(t.files ?? []),
      )
      if (this.hasFts) {
        this.stmt('DELETE FROM turns_fts WHERE session_id=? AND turn=?').run(sessionId, t.turn)
        this.stmt('INSERT INTO turns_fts(session_id, turn, user_text, final_text) VALUES(?, ?, ?, ?)').run(
          sessionId, t.turn, t.userText, t.finalText,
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
      // 防止未收尾轮次（onEvent 写入了 events 但未触发 turn/end）在 turns 表里缺行或 end_seq 过期
      if (spans.length) {
        const existing = new Map<number, number>()
        const rows = this.stmt('SELECT turn, end_seq FROM turns WHERE session_id=?').all(session.id) as Array<{
          turn: number
          end_seq: number
        }>
        for (const r of rows) existing.set(Number(r.turn), Number(r.end_seq))
        for (const s of spans) {
          const endSeq = session.events[s.to - 1]?.seq ?? 0
          const dbEnd = existing.get(s.turn)
          if (dbEnd === undefined || dbEnd < endSeq) touched.add(s.turn)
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

  /** 落盘事件后顺手更新投影：事件本身、所在轮摘要、会话行 */
  onEvent(session: Session, e: SessionEvent): void {
    this.insertEvent(session.id, e)
    if (e.kind === 'turn/end' && typeof e.turn === 'number') {
      const span = spansOf(session.events).find((s) => s.turn === e.turn)
      if (span) this.upsertTurn(session.id, summaryOf(session.events, span))
      this.upsertSession(session)
    } else if (e.kind === 'user/message' || e.kind === 'turn/start') {
      const spans = spansOf(session.events)
      const lastSpan = spans[spans.length - 1]
      if (lastSpan) this.upsertTurn(session.id, summaryOf(session.events, lastSpan))
      this.upsertSession(session)
    }
  }

  turns(sessionId: string): TurnSummary[] {
    try {
      return (this.stmt(
        `SELECT turn, start_seq, end_seq, status, user_text, final_text, started_at, ended_at,
                ms, steps, tool_count, tools_json, todo_json, user_files_json
         FROM turns WHERE session_id=? ORDER BY turn`,
      ).all(sessionId) as Array<Record<string, unknown>>).map((r) => {
        const files = JSON.parse(String(r.user_files_json ?? '[]')) as NonNullable<TurnSummary['files']>
        return {
          turn: Number(r.turn),
          startSeq: Number(r.start_seq),
          endSeq: Number(r.end_seq),
          status: String(r.status ?? 'running'),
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
      // 1) 标题/分组匹配
      const like = `%${q}%`
      const titleRows = this.stmt(
        `SELECT id, title, group_name, updated_at, turns
         FROM sessions
         WHERE visible != 0 AND (title LIKE ? OR group_name LIKE ?)
         ORDER BY updated_at DESC LIMIT ?`,
      ).all(like, like, limit) as Array<Record<string, unknown>>
      for (const r of titleRows) {
        const id = String(r.id)
        bySession.set(id, {
          id,
          title: String(r.title ?? ''),
          group: String(r.group_name ?? ''),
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
            `SELECT s.id, s.title, s.group_name, s.updated_at, s.turns,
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
          `SELECT s.id, s.title, s.group_name, s.updated_at, s.turns,
                  t.turn, t.user_text, t.final_text
           FROM turns t
           JOIN sessions s ON s.id = t.session_id
           WHERE s.visible != 0 AND (t.user_text LIKE ? OR t.final_text LIKE ?)
           ORDER BY s.updated_at DESC, t.turn DESC
           LIMIT ?`,
        ).all(like, like, limit * 3) as Array<Record<string, unknown>>
      }
      for (const r of turnRows) {
        const id = String(r.id)
        const snippet = makeSnippet(String(r.user_text ?? ''), String(r.final_text ?? ''))
        const matchedTurn = Number(r.turn)
        const existing = bySession.get(id)
        if (!existing) {
          bySession.set(id, {
            id,
            title: String(r.title ?? ''),
            group: String(r.group_name ?? ''),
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