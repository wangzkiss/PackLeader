/**
 * 长篇小说本地全文模糊检索（基于 Node 24 内置 node:sqlite + FTS5 + 中文 bi-gram 分词）。
 *
 * 特点：
 *   - 零外部依赖（不装 Python / Chroma / 向量模型），索引落盘在 `.index/search.db`，随时可重建；
 *   - 中文按连续汉字切 bi-gram、英文数字按词保留，原生支持 BM25 相关性排序；
 *   - 同时索引三类来源：章节正文块（chapter）、章摘要/新事实/钩子（summary）、设定与人物卡（bible）；
 *   - 每次查询完立即 close，Windows 下不留文件句柄占用。
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type FtsDocKind = 'chapter' | 'summary' | 'bible'

export interface FtsSearchHit {
  kind: FtsDocKind
  ref: string
  title: string
  chapterNum: number
  snippet: string
  score: number
}

const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g
const LATIN_RUN_RE = /[A-Za-z0-9_]+/g
const STOP_WORDS = new Set([
  '的', '了', '在', '是', '吗', '呢', '吧', '啊', '呀', '哪', '哪个', '哪些', '哪里', '哪章', '几章',
  '什么', '怎么', '如何', '为什么', '关于', '之前', '以前', '曾经', '里面', '其中', '这个', '那个',
  '主角', '男主', '女主', '小说', '章节', '剧情', '时候', '出现', '提到', '得到', '获得', '发生',
])

/** 将中文按 bi-gram、英文数字按词切分为 FTS5 可索引 token 串 */
export function tokenizeForFts(text: string): string {
  if (!text) return ''
  const tokens: string[] = []
  for (const m of text.matchAll(CJK_RUN_RE)) {
    const run = m[0]!
    if (run.length === 1) {
      tokens.push(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2))
      }
    }
  }
  for (const m of text.matchAll(LATIN_RUN_RE)) {
    tokens.push(m[0]!.toLowerCase())
  }
  return tokens.join(' ')
}

/** 将自然语言或关键词查询转换为 FTS5 MATCH 表达式 */
export function buildFtsMatchQuery(rawQuery: string): string {
  const clean = rawQuery.trim()
  if (!clean) return ''
  // 按空白、标点以及常见中文虚词拆分意图片段
  const rawParts = clean
    .split(/[\s,，。！？!?、;；:：()（）「」『』“”"'《》<>[\]{}|/\\]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const clauses: string[] = []
  const seen = new Set<string>()
  const pushClause = (c: string) => {
    if (!c || seen.has(c)) return
    seen.add(c)
    clauses.push(c)
  }

  for (const part of rawParts) {
    // 提取其中的英文词
    for (const m of part.matchAll(LATIN_RUN_RE)) {
      const w = m[0]!.toLowerCase()
      if (w.length >= 2) pushClause(`"${w}"`)
    }
    // 提取其中的中文片段，去掉首尾常见虚词并按虚词切子词
    for (const m of part.matchAll(CJK_RUN_RE)) {
      const segs = m[0]!
        .split(/(?:在哪章|在几章|第几章|什么|怎么|为什么|的|了|在|是|吗|呢|哪|里|中|和|与|给|把|被|过|得到|获得|出现|提到|发生)/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && !STOP_WORDS.has(s))
      for (const seg of segs) {
        if (seg.length <= 4) {
          // 2~4 字实词作为短语精确相邻匹配（如「玄天玉佩」→ "玄天 天玉 玉佩"）
          const grams: string[] = []
          for (let i = 0; i < seg.length - 1; i++) grams.push(seg.slice(i, i + 2))
          pushClause(`"${grams.join(' ')}"`)
        } else {
          // 较长中文串拆成 2 字窗口 OR 匹配，提高召回率
          for (let i = 0; i < seg.length - 1; i++) {
            const g = seg.slice(i, i + 2)
            if (!STOP_WORDS.has(g)) pushClause(`"${g}"`)
          }
        }
      }
      // 如果过滤后什么都没剩下，退回原始片段 bi-gram
      if (segs.length === 0 && m[0]!.length >= 2) {
        for (let i = 0; i < m[0]!.length - 1; i++) {
          const g = m[0]!.slice(i, i + 2)
          if (!STOP_WORDS.has(g)) pushClause(`"${g}"`)
        }
      } else if (segs.length === 0 && m[0]!.length === 1 && !STOP_WORDS.has(m[0]!)) {
        pushClause(`"${m[0]!}"`)
      }
    }
  }

  return clauses.slice(0, 16).join(' OR ')
}

function parseFmQuick(raw: string): { title: string; id: string; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { title: '', id: '', body: raw }
  let title = ''
  let id = ''
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    let v = line.slice(idx + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    if (k === 'title') title = v
    if (k === 'id') id = v
  }
  return { title, id, body: m[2]! }
}

function chapterNumOf(id: string): number {
  const m = id.match(/(\d+)/)
  return m ? Number(m[1]) : 0
}

async function readTextSafe(p: string): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return ''
  }
}

/** 将长文本按行聚合成 ~350 字一段的检索块，保留起始行号 */
function chunkByLines(text: string, maxChars = 360): Array<{ line: number; text: string }> {
  const lines = text.split(/\r?\n/)
  const out: Array<{ line: number; text: string }> = []
  let startLine = 1
  let buf: string[] = []
  let len = 0
  const flush = () => {
    const joined = buf.join(' ').replace(/\s+/g, ' ').trim()
    if (joined) out.push({ line: startLine, text: joined })
    buf = []
    len = 0
  }
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) {
      if (len >= 120) flush()
      continue
    }
    if (buf.length === 0) startLine = i + 1
    buf.push(t)
    len += t.length
    if (len >= maxChars) flush()
  }
  flush()
  return out
}

const DB_REL = '.index/search.db'

/** 重建 SQLite FTS5 全文检索索引（.index/search.db） */
export async function rebuildNovelFtsIndex(novelDir: string): Promise<{ docs: number; chapters: number }> {
  const indexDir = join(novelDir, '.index')
  await mkdir(indexDir, { recursive: true })
  const dbPath = join(novelDir, DB_REL)
  await rm(dbPath, { force: true }).catch(() => {})

  const db = new DatabaseSync(dbPath)
  let docs = 0
  let chapters = 0
  try {
    db.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      CREATE TABLE docs (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        title TEXT NOT NULL,
        chapter_num INTEGER NOT NULL DEFAULT 0,
        raw_text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE docs_fts USING fts5(
        tokens,
        content='',
        tokenize='unicode61'
      );
    `)

    const insertDoc = db.prepare(
      'INSERT INTO docs (kind, ref, title, chapter_num, raw_text) VALUES (?, ?, ?, ?, ?)',
    )
    const insertFts = db.prepare('INSERT INTO docs_fts (rowid, tokens) VALUES (?, ?)')

    const addDoc = (kind: FtsDocKind, ref: string, title: string, chapterNum: number, rawText: string) => {
      const tokens = tokenizeForFts(`${title} ${rawText}`)
      if (!tokens) return
      const res = insertDoc.run(kind, ref, title, chapterNum, rawText.slice(0, 500))
      insertFts.run(Number(res.lastInsertRowid), tokens)
      docs++
    }

    db.exec('BEGIN')
    try {
      // 1. 章节正文分块
      const chaptersRoot = join(novelDir, 'chapters')
      const vols = await readdir(chaptersRoot).catch(() => [] as string[])
      for (const vol of vols.filter((v) => /^v\d{2,3}$/i.test(v)).sort()) {
        const files = (await readdir(join(chaptersRoot, vol)).catch(() => [] as string[]))
          .filter((f) => /^c\d+\.md$/i.test(f))
          .sort()
        for (const f of files) {
          const raw = await readTextSafe(join(chaptersRoot, vol, f))
          const { title, id, body } = parseFmQuick(raw)
          const cid = id || f.replace(/\.md$/i, '')
          const chNum = chapterNumOf(cid)
          chapters++
          for (const chunk of chunkByLines(body)) {
            addDoc('chapter', `${cid}:${chunk.line}`, title || cid, chNum, chunk.text)
          }
        }
      }

      // 2. 章节摘要 / 事件 / 新事实 / 钩子
      const sumDir = join(novelDir, 'memory/summaries')
      const sumFiles = (await readdir(sumDir).catch(() => [] as string[]))
        .filter((f) => /^c\d+\.json$/i.test(f))
        .sort()
      for (const f of sumFiles) {
        try {
          const s = JSON.parse(await readTextSafe(join(sumDir, f))) as {
            id?: string
            title?: string
            summary?: string
            events?: string[]
            newFacts?: string[]
            hook?: string
          }
          const cid = s.id || f.replace(/\.json$/i, '')
          const chNum = chapterNumOf(cid)
          const text = [
            s.summary ?? '',
            ...(s.events ?? []),
            ...(s.newFacts ?? []),
            s.hook ? `钩子：${s.hook}` : '',
          ]
            .filter(Boolean)
            .join('；')
          if (text) addDoc('summary', `${cid}(摘要)`, s.title || cid, chNum, text)
        } catch {
          /* 跳过损坏的摘要 JSON */
        }
      }

      // 3. 世界观设定与人物卡
      for (const sub of ['bible', 'characters'] as const) {
        const dir = join(novelDir, sub)
        const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.md')).sort()
        for (const f of files) {
          const raw = await readTextSafe(join(dir, f))
          for (const chunk of chunkByLines(raw, 400)) {
            addDoc('bible', `${sub}/${f}:${chunk.line}`, `${sub}/${f}`, 0, chunk.text)
          }
        }
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  } finally {
    db.close()
  }
  return { docs, chapters }
}

/** 执行 FTS5 + BM25 模糊全文检索；若索引不存在则按需自动构建 */
export async function searchNovelFts(
  novelDir: string,
  query: string,
  opts: { limit?: number; kinds?: FtsDocKind[]; maxChapter?: number } = {},
): Promise<FtsSearchHit[]> {
  const matchExpr = buildFtsMatchQuery(query)
  if (!matchExpr) return []

  const dbPath = join(novelDir, DB_REL)
  if (!existsSync(dbPath)) {
    await rebuildNovelFtsIndex(novelDir)
  }
  if (!existsSync(dbPath)) return []

  const limit = Math.max(1, Math.min(100, Math.round(opts.limit ?? 20)))
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
  try {
    const conds: string[] = ['docs_fts MATCH ?']
    const params: Array<string | number> = [matchExpr]
    if (opts.kinds?.length) {
      conds.push(`d.kind IN (${opts.kinds.map(() => '?').join(',')})`)
      params.push(...opts.kinds)
    }
    if (typeof opts.maxChapter === 'number' && opts.maxChapter > 0) {
      conds.push('(d.chapter_num = 0 OR d.chapter_num <= ?)')
      params.push(opts.maxChapter)
    }
    params.push(limit)

    const sql = `
      SELECT d.kind, d.ref, d.title, d.chapter_num, d.raw_text, bm25(docs_fts) AS rank
      FROM docs_fts
      JOIN docs d ON d.id = docs_fts.rowid
      WHERE ${conds.join(' AND ')}
      ORDER BY rank ASC
      LIMIT ?
    `
    const rows = db.prepare(sql).all(...params) as Array<{
      kind: FtsDocKind
      ref: string
      title: string
      chapter_num: number
      raw_text: string
      rank: number
    }>
    return rows.map((r) => ({
      kind: r.kind,
      ref: r.ref,
      title: r.title,
      chapterNum: r.chapter_num,
      snippet: r.raw_text.slice(0, 220),
      score: Number(r.rank),
    }))
  } finally {
    db.close()
  }
}
