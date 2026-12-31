/**
 * 长篇写作核心引擎：文件是唯一真相，索引与上下文包均为可重建投影。
 *
 * 目录布局（默认 <root>/novel/）：
 *   novel.json
 *   bible/{world,power-system,factions,glossary,rules}.md
 *   characters/{_index.json, <id>.md}
 *   outline/{master.md, volumes/v01.md, chapters/c0001.plan.md}
 *   chapters/v01/c0001.md
 *   memory/{summaries/c0001.json, state.json, threads.json, timeline.json}
 *   style/guide.md
 *   .index/entities.json
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import {
  buildWritingRulesText,
  detectGenreStyle,
  GENRE_STYLE_LABELS,
  type NovelGenreStyle,
} from './novel-rules.ts'
import { rebuildNovelFtsIndex, searchNovelFts, type FtsDocKind } from './novel-search.ts'

export { GENRE_STYLE_LABELS, type FtsDocKind, type NovelGenreStyle }

export interface NovelMeta {
  title: string
  genre: string[]
  /** 流派写作风格预设（general / lowkey / reversal / farming / epic / daily） */
  genreStyle?: NovelGenreStyle
  pov: string
  tense: string
  targetWords: number
  chapterWords: { min: number; target: number; max: number }
  currentVolume: string
  currentChapter: number
  taboo: string[]
  audience: string
  createdAt: number
  updatedAt: number
}

export interface CharacterIndexEntry {
  id: string
  name: string
  aliases: string[]
  faction?: string
  importance?: 'main' | 'supporting' | 'minor'
}

export interface CharacterLiveState {
  status?: string
  /** 真实境界/实力 */
  realm?: string
  /** 对外展示境界/实力（隐藏修为/扮猪吃虎类必备） */
  publicRealm?: string
  /** 境界变化历史轨迹 */
  realmHistory?: Array<{ chapter: string; realm?: string; publicRealm?: string }>
  location?: string
  items?: string[]
  relations?: Record<string, string>
  notes?: string[]
  lastChapter?: string
}

export interface StateChange {
  who: string
  field: 'status' | 'realm' | 'publicRealm' | 'location' | 'items' | 'relations' | 'notes' | string
  from?: string
  to?: string
  add?: string[]
  remove?: string[]
  target?: string
}

export interface QualityRecord {
  chapter: string
  score: number
  maxScore: number
  passed: boolean
  highIssues: number
  summary?: string
  reviewedAt: number
}

export interface QualitySummary {
  count: number
  avg: number
  trend: 'up' | 'down' | 'flat'
  latest?: QualityRecord
}

export interface ChapterSummary {
  id: string
  volume?: string
  title: string
  summary: string
  events: string[]
  characters: string[]
  stateChanges: StateChange[]
  newFacts: string[]
  threads: {
    opened: Array<string | { id: string; title: string; kind?: ThreadKind; plannedCloseAt?: string }>
    advanced: string[]
    closed: string[]
  }
  hook: string
  storyTime: string
  words: number
}

export type ThreadKind = 'mystery' | 'foreshadow' | 'promise' | 'conflict' | 'chekhov'

export interface NovelThread {
  id: string
  title: string
  kind: ThreadKind
  openedAt: string
  plannedCloseAt?: string
  status: 'open' | 'advanced' | 'closed'
  closedAt?: string
  notes: string[]
}

export interface TimelineEntry {
  chapter: string
  storyTime: string
  summary: string
}

export interface ChapterFrontmatter {
  id: string
  volume: string
  title: string
  status: 'draft' | 'reviewed' | 'committed'
  words: number
  pov?: string
  storyTime?: string
}

export interface LintIssue {
  level: 'error' | 'warn' | 'info'
  rule: string
  chapter?: string
  message: string
}

export interface ChapterBrief {
  id: string
  num: number
  volume: string
  title: string
  status: 'draft' | 'reviewed' | 'committed'
  words: number
  storyTime: string
  relPath: string
}

export interface NovelStatusReport {
  exists: boolean
  novelDir: string
  meta: NovelMeta | null
  totalWords: number
  chapterCount: number
  committedCount: number
  chapters: ChapterBrief[]
  threads: NovelThread[]
  openThreads: number
  overdueThreads: NovelThread[]
  characters: Array<CharacterIndexEntry & { state: CharacterLiveState }>
  quality?: QualitySummary
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const SAFE_VOL_RE = /^v\d{2,3}$/

export function formatChapterId(n: number): string {
  const num = Math.max(1, Math.floor(n))
  return `c${String(num).padStart(4, '0')}`
}

export function parseChapterNum(idOrNum: string | number): number {
  if (typeof idOrNum === 'number' && Number.isFinite(idOrNum)) return Math.max(1, Math.floor(idOrNum))
  const s = String(idOrNum ?? '').trim()
  const m = s.match(/^c?(\d+)$/i)
  if (!m) throw new Error(`无效章节编号：${s}`)
  return Math.max(1, Number(m[1]))
}

export function sanitizeId(raw: string, label = 'id'): string {
  const t = raw.trim()
  if (!SAFE_ID_RE.test(t)) throw new Error(`非法的 ${label}：${raw}（仅允许字母/数字/-/_）`)
  return t
}

export function sanitizeVolume(raw?: string): string {
  const t = (raw ?? 'v01').trim() || 'v01'
  if (!SAFE_VOL_RE.test(t)) throw new Error(`非法卷号：${t}（格式如 v01）`)
  return t
}

export interface NovelProjectSummary {
  novelDir: string
  relDir: string
  title: string
  chapterCount: number
  totalWords: number
  currentVolume?: string
  currentChapter?: number
  updatedAt: number
}

const SKIP_DISCOVER_DIRS = new Set([
  'node_modules',
  '.git',
  '.index',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'target',
  'out',
  'logs',
  'chapters',
  'memory',
  'outline',
  'characters',
  'bible',
  'style',
  'exports',
])

/** 将书名清洗为安全的单级子目录名（支持中英文，防止目录穿越与非法字符） */
export function sanitizeBookSubDir(title: string): string {
  const clean = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48)
  return clean || `book-${Date.now().toString(36)}`
}

/** 同步快速列出工作目录下所有包含 novel.json 的工程目录（供 contextHint / targets 等同步上下文使用） */
export function listNovelDirsSync(workspaceRoot: string, baseSubDir = 'novel'): Array<{ novelDir: string; relDir: string; title: string }> {
  const root = resolve(workspaceRoot)
  const seen = new Set<string>()
  const out: Array<{ novelDir: string; relDir: string; title: string }> = []
  const tryAdd = (dir: string) => {
    const abs = resolve(dir)
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    const metaPath = join(abs, 'novel.json')
    if (!existsSync(metaPath)) return
    seen.add(key)
    let title = basename(abs)
    try {
      const m = JSON.parse(readFileSync(metaPath, 'utf8')) as { title?: string }
      if (typeof m.title === 'string' && m.title.trim()) title = m.title.trim()
    } catch {
      /* ignore */
    }
    const rel = relative(root, abs).replace(/\\/g, '/') || '.'
    out.push({ novelDir: abs, relDir: rel, title })
  }

  const scanChildren = (parent: string) => {
    try {
      for (const ent of readdirSync(parent, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        if (ent.name.startsWith('.') || SKIP_DISCOVER_DIRS.has(ent.name.toLowerCase())) continue
        tryAdd(join(parent, ent.name))
      }
    } catch {
      /* ignore */
    }
  }

  const sub = baseSubDir.trim().replace(/^[/\\]+/, '') || 'novel'
  const baseDir = resolve(root, sub)
  tryAdd(baseDir)
  scanChildren(baseDir)
  if (sub !== 'novel') {
    const defDir = resolve(root, 'novel')
    tryAdd(defDir)
    scanChildren(defDir)
  }
  tryAdd(root)
  scanChildren(root)
  return out
}

/** 异步发现工作目录下全部本地小说工程（支持单书 <root>/novel 与多书 <root>/novel/<book>/ 并存） */
export async function discoverNovelProjects(workspaceRoot: string, baseSubDir = 'novel'): Promise<NovelProjectSummary[]> {
  const dirs = listNovelDirsSync(workspaceRoot, baseSubDir)
  const out: NovelProjectSummary[] = []
  for (const item of dirs) {
    try {
      const meta = await readMeta(item.novelDir)
      if (!meta) continue
      const chs = await listChapters(item.novelDir)
      const totalWords = chs.reduce((acc, c) => acc + c.words, 0)
      let updatedAt = meta.updatedAt || meta.createdAt || 0
      try {
        const st = await stat(join(item.novelDir, 'novel.json'))
        updatedAt = Math.max(updatedAt, Math.round(st.mtimeMs))
      } catch {
        /* ignore */
      }
      out.push({
        novelDir: item.novelDir,
        relDir: item.relDir,
        title: meta.title || item.title,
        chapterCount: chs.length,
        totalWords,
        currentVolume: meta.currentVolume,
        currentChapter: meta.currentChapter,
        updatedAt,
      })
    } catch {
      /* ignore */
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/** 校验并解析小说工程根目录，确保严格落在 workspace root 下，防止目录穿越 */
export function resolveNovelDir(workspaceRoot: string, subDir = 'novel'): string {
  const cleanSub = subDir.trim().replace(/^[/\\]+/, '') || 'novel'
  if (cleanSub === '.') return resolve(workspaceRoot)
  if (cleanSub.includes('..') || /^[a-zA-Z]:/.test(cleanSub)) {
    throw new Error(`非法工程子目录：${subDir}`)
  }
  const base = resolve(workspaceRoot)
  const target = resolve(base, cleanSub)
  const rel = relative(base, target)
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error(`工程目录越界：${subDir}`)
  }
  return target
}

/** 校验工程内相对路径，防止 ../ 穿越 */
export function safeNovelPath(novelDir: string, ...parts: string[]): string {
  const base = resolve(novelDir)
  const joined = resolve(base, ...parts)
  const rel = relative(base, joined)
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error(`非法路径越界：${parts.join('/')}`)
  }
  return joined
}

/** 统计中文字数 + 英文词数（去除空白与 Markdown 标记） */
export function countWords(text: string): number {
  const stripped = text
    .replace(/^---[\s\S]*?---\s*/, '')
    .replace(/[#>*_`~[\]()]/g, ' ')
    .trim()
  if (!stripped) return 0
  const cjk = (stripped.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length
  const latin = (stripped.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9]+/g) ?? []).length
  return cjk + latin
}

/** 粗略估算文本 token 数（中文约 1 字 ≈ 1.4 token，英文约 4 字符 ≈ 1 token） */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const rest = text.length - cjk
  return Math.ceil(cjk * 1.4 + rest / 3.8)
}

export function parseFrontmatter(raw: string): { fm: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { fm: {}, body: raw }
  const fm: Record<string, string> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    let v = line.slice(idx + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    if (k) fm[k] = v
  }
  return { fm, body: m[2]! }
}

export function serializeFrontmatter(fm: ChapterFrontmatter, body: string): string {
  const lines = [
    '---',
    `id: ${fm.id}`,
    `volume: ${fm.volume}`,
    `title: ${JSON.stringify(fm.title)}`,
    `status: ${fm.status}`,
    `words: ${fm.words}`,
  ]
  if (fm.pov) lines.push(`pov: ${fm.pov}`)
  if (fm.storyTime) lines.push(`storyTime: ${JSON.stringify(fm.storyTime)}`)
  lines.push('---', '')
  return `${lines.join('\n')}${body.trimStart()}\n`
}

async function readTextSafe(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

async function readJsonSafe<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export async function readMeta(novelDir: string): Promise<NovelMeta | null> {
  return readJsonSafe<NovelMeta | null>(join(novelDir, 'novel.json'), null)
}

export async function initNovel(
  novelDir: string,
  opts: {
    title: string
    genre?: string[]
    genreStyle?: string
    pov?: string
    tense?: string
    targetWords?: number
    chapterTarget?: number
    taboo?: string[]
    audience?: string
  },
): Promise<NovelMeta> {
  const metaPath = join(novelDir, 'novel.json')
  if (existsSync(metaPath)) {
    throw new Error(`小说工程已存在：${metaPath}（无需重复 init）`)
  }
  const now = Date.now()
  const chTarget = Math.max(500, Math.round(opts.chapterTarget ?? 3000))
  const genres = opts.genre?.length ? opts.genre : ['玄幻']
  const meta: NovelMeta = {
    title: opts.title.trim() || '未命名小说',
    genre: genres,
    genreStyle: detectGenreStyle(genres, opts.genreStyle),
    pov: opts.pov?.trim() || 'third-limited',
    tense: opts.tense?.trim() || 'past',
    targetWords: Math.max(10_000, Math.round(opts.targetWords ?? 1_000_000)),
    chapterWords: {
      min: Math.round(chTarget * 0.72),
      target: chTarget,
      max: Math.round(chTarget * 1.35),
    },
    currentVolume: 'v01',
    currentChapter: 0,
    taboo: opts.taboo ?? [],
    audience: opts.audience?.trim() || '男频',
    createdAt: now,
    updatedAt: now,
  }

  const dirs = [
    'bible',
    'characters',
    'outline/volumes',
    'outline/chapters',
    'chapters/v01',
    'memory/summaries',
    'style/samples',
    '.index',
  ]
  for (const d of dirs) await mkdir(join(novelDir, d), { recursive: true })

  await writeJson(metaPath, meta)
  await writeFile(join(novelDir, 'bible/world.md'), `# 世界观设定\n\n（待补充：时代背景、地理格局、核心矛盾）\n`, 'utf8')
  await writeFile(
    join(novelDir, 'bible/power-system.md'),
    `# 力量体系与境界\n\n按从低到高顺序排列（每行一个境界，用于一致性检查）：\n\n1. 凡人\n2. 炼气一层\n3. 炼气二层\n`,
    'utf8',
  )
  await writeFile(join(novelDir, 'bible/factions.md'), `# 势力与组织\n\n（待补充：宗门、王朝、商会与敌对阵营）\n`, 'utf8')
  await writeFile(
    join(novelDir, 'bible/glossary.md'),
    `# 专有名词表\n\n格式：\`标准写法 | 常见错写1, 常见错写2 | 说明\`\n`,
    'utf8',
  )
  await writeFile(join(novelDir, 'bible/rules.md'), `# 硬设定（不可违反）\n\n- （待补充核心世界法则）\n`, 'utf8')
  await writeJson(join(novelDir, 'characters/_index.json'), [])
  await writeFile(join(novelDir, 'outline/master.md'), `# 《${meta.title}》总纲\n\n- 核心卖点：\n- 主线脉络：\n- 终局规划：\n`, 'utf8')
  await writeFile(join(novelDir, 'outline/volumes/v01.md'), `# 第一卷（v01）卷纲\n\n- 卷目标：\n- 主要冲突：\n- 卷末高潮：\n`, 'utf8')
  await writeJson(join(novelDir, 'memory/state.json'), {})
  await writeJson(join(novelDir, 'memory/threads.json'), [])
  await writeJson(join(novelDir, 'memory/timeline.json'), [])
  await writeJson(join(novelDir, 'memory/quality.json'), [])
  await writeFile(
    join(novelDir, 'style/guide.md'),
    `# 文风指南\n\n- 人称：${meta.pov}\n- 节奏：段落精炼、每 600~800 字有情绪推进或信息增量、章末留钩子\n- 对话与旁白：严禁连续 ≥4 段无对话的纯旁白/内心戏；多人戏隔 2~3 段必有台词交锋，单人独处/修炼/试验戏隔 2~3 段穿插带引号的短促自语/低念或外部声响打断\n- 禁用词：\n`,
    'utf8',
  )
  return meta
}

export async function listChapters(novelDir: string): Promise<ChapterBrief[]> {
  const chaptersRoot = join(novelDir, 'chapters')
  let vols: string[]
  try {
    vols = (await readdir(chaptersRoot)).filter((v) => SAFE_VOL_RE.test(v)).sort()
  } catch {
    return []
  }
  const out: ChapterBrief[] = []
  for (const vol of vols) {
    let files: string[]
    try {
      files = (await readdir(join(chaptersRoot, vol))).filter((f) => /^c\d+\.md$/i.test(f)).sort()
    } catch {
      continue
    }
    for (const f of files) {
      const full = join(chaptersRoot, vol, f)
      const raw = await readTextSafe(full)
      const { fm, body } = parseFrontmatter(raw)
      const id = fm.id || basename(f, '.md')
      const num = parseChapterNum(id)
      const status = fm.status === 'committed' || fm.status === 'reviewed' ? fm.status : 'draft'
      const words = Number(fm.words) || countWords(body)
      out.push({
        id,
        num,
        volume: fm.volume || vol,
        title: fm.title || `第 ${num} 章`,
        status,
        words,
        storyTime: fm.storyTime || '',
        relPath: `chapters/${vol}/${f}`,
      })
    }
  }
  return out.sort((a, b) => a.num - b.num)
}

async function findChapterFile(novelDir: string, chapterNum: number, preferredVolume?: string): Promise<{ path: string; volume: string } | null> {
  const id = formatChapterId(chapterNum)
  if (preferredVolume && SAFE_VOL_RE.test(preferredVolume)) {
    const p = join(novelDir, 'chapters', preferredVolume, `${id}.md`)
    if (existsSync(p)) return { path: p, volume: preferredVolume }
  }
  const all = await listChapters(novelDir)
  const hit = all.find((c) => c.num === chapterNum)
  if (hit) return { path: join(novelDir, hit.relPath), volume: hit.volume }
  return null
}

function volumeNumber(v?: string): number {
  const m = String(v ?? '').match(/^v(\d+)$/i)
  return m ? Number(m[1]) : 0
}

function toStringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter(Boolean)
  if (typeof v === 'string') {
    const t = v.trim()
    return t ? [t] : []
  }
  return []
}

function normalizeCharacterState(st: CharacterLiveState | undefined): CharacterLiveState {
  if (!st || typeof st !== 'object') return {}
  return {
    ...st,
    ...(st.items !== undefined ? { items: toStringList(st.items) } : {}),
    ...(st.notes !== undefined ? { notes: toStringList(st.notes) } : {}),
  }
}

export async function getNovelStatus(novelDir: string): Promise<NovelStatusReport> {
  const meta = await readMeta(novelDir)
  if (!meta) {
    return {
      exists: false,
      novelDir,
      meta: null,
      totalWords: 0,
      chapterCount: 0,
      committedCount: 0,
      chapters: [],
      threads: [],
      openThreads: 0,
      overdueThreads: [],
      characters: [],
    }
  }
  const chapters = await listChapters(novelDir)
  const totalWords = chapters.reduce((acc, c) => acc + c.words, 0)
  const committedCount = chapters.filter((c) => c.status === 'committed').length
  const threads = await readJsonSafe<NovelThread[]>(join(novelDir, 'memory/threads.json'), [])
  const curVolNum = volumeNumber(meta.currentVolume)
  const openList = threads.filter((t) => t.status !== 'closed')
  const overdueThreads = openList.filter((t) => t.plannedCloseAt && volumeNumber(t.plannedCloseAt) > 0 && volumeNumber(t.plannedCloseAt) <= curVolNum)

  const charIdx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(join(novelDir, 'memory/state.json'), {})
  const characters = charIdx.map((c) => ({
    ...c,
    aliases: toStringList(c.aliases),
    state: normalizeCharacterState(stateMap[c.id]),
  }))
  const qRecords = await readJsonSafe<QualityRecord[]>(join(novelDir, 'memory/quality.json'), [])
  let quality: QualitySummary | undefined
  if (qRecords.length) {
    const avg = Number((qRecords.reduce((a, r) => a + r.score, 0) / qRecords.length).toFixed(1))
    const recent = qRecords.slice(-10)
    const trend: QualitySummary['trend'] =
      recent.length >= 2
        ? recent[recent.length - 1]!.score > recent[0]!.score
          ? 'up'
          : recent[recent.length - 1]!.score < recent[0]!.score
            ? 'down'
            : 'flat'
        : 'flat'
    quality = { count: qRecords.length, avg, trend, latest: qRecords[qRecords.length - 1] }
  }

  return {
    exists: true,
    novelDir,
    meta,
    totalWords,
    chapterCount: chapters.length,
    committedCount,
    chapters,
    threads,
    openThreads: openList.length,
    overdueThreads,
    characters,
    ...(quality ? { quality } : {}),
  }
}

export const BIBLE_TOPICS = ['world', 'power-system', 'factions', 'glossary', 'rules'] as const

export async function readBible(novelDir: string, opts: { topic?: string; keyword?: string }): Promise<string> {
  if (opts.topic) {
    const clean = sanitizeId(opts.topic.replace(/\.md$/i, ''), 'topic')
    const p = safeNovelPath(novelDir, 'bible', `${clean}.md`)
    const text = await readTextSafe(p)
    if (!text) return `设定文件不存在：bible/${clean}.md（可用：${BIBLE_TOPICS.join(' / ')}）`
    return `=== bible/${clean}.md ===\n${text}`
  }
  let files: string[]
  try {
    files = (await readdir(join(novelDir, 'bible'))).filter((f) => f.endsWith('.md')).sort()
  } catch {
    return 'bible/ 目录为空'
  }
  if (opts.keyword) {
    const re = new RegExp(opts.keyword, 'i')
    const hits: string[] = []
    for (const f of files) {
      const lines = (await readTextSafe(join(novelDir, 'bible', f))).split(/\r?\n/)
      lines.forEach((l, i) => {
        if (re.test(l)) hits.push(`bible/${f}:${i + 1}: ${l.trim().slice(0, 240)}`)
      })
    }
    return hits.length ? hits.join('\n') : `设定中未命中「${opts.keyword}」`
  }
  const sections: string[] = []
  for (const f of files) {
    const txt = await readTextSafe(join(novelDir, 'bible', f))
    sections.push(`=== bible/${f} ===\n${txt.trim()}`)
  }
  return sections.join('\n\n')
}

export async function updateBible(novelDir: string, topic: string, content: string): Promise<string> {
  const clean = sanitizeId(topic.replace(/\.md$/i, ''), 'topic')
  const p = safeNovelPath(novelDir, 'bible', `${clean}.md`)
  await mkdir(join(novelDir, 'bible'), { recursive: true })
  await writeFile(p, `${content.trimEnd()}\n`, 'utf8')
  return p
}

export async function resolveCharacterId(novelDir: string, query: string): Promise<CharacterIndexEntry | null> {
  const idx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const q = query.trim().toLowerCase()
  for (const c of idx) {
    if (c.id.toLowerCase() === q || c.name.toLowerCase() === q) return c
    if (c.aliases?.some((a) => a.toLowerCase() === q)) return c
  }
  return null
}

export async function readCharacter(novelDir: string, nameOrId?: string): Promise<string> {
  const idx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(join(novelDir, 'memory/state.json'), {})
  if (!nameOrId) {
    if (!idx.length) return '暂无人物卡（用 novel_write action=character_update 创建）'
    return idx
      .map((c) => {
        const st = stateMap[c.id]
        const parts = [
          `${c.name} (${c.id})`,
          c.importance ? `[${c.importance}]` : '',
          c.faction ? `阵营:${c.faction}` : '',
          st?.realm ? `境界:${st.realm}${st.publicRealm ? `(对外:${st.publicRealm})` : ''}` : '',
          st?.status ? `状态:${st.status}` : '',
          st?.location ? `位置:${st.location}` : '',
        ].filter(Boolean)
        return `- ${parts.join(' · ')}`
      })
      .join('\n')
  }
  const hit = await resolveCharacterId(novelDir, nameOrId)
  const id = hit ? hit.id : sanitizeId(nameOrId, 'character id')
  const card = await readTextSafe(safeNovelPath(novelDir, 'characters', `${id}.md`))
  const st = stateMap[id]
  if (!card && !st) return `找不到人物：${nameOrId}`
  const stateBlock = st ? `\n\n## 当前动态状态（memory/state.json）\n\`\`\`json\n${JSON.stringify(st, null, 2)}\n\`\`\`` : ''
  return `${card.trim()}${stateBlock}`
}

export async function updateCharacter(
  novelDir: string,
  opts: {
    id: string
    name: string
    aliases?: string[]
    faction?: string
    importance?: 'main' | 'supporting' | 'minor'
    content: string
    initialState?: CharacterLiveState
  },
): Promise<string> {
  const id = sanitizeId(opts.id, 'character id')
  const cardPath = safeNovelPath(novelDir, 'characters', `${id}.md`)
  await mkdir(join(novelDir, 'characters'), { recursive: true })
  await writeFile(cardPath, `${opts.content.trimEnd()}\n`, 'utf8')

  const idxPath = join(novelDir, 'characters/_index.json')
  const idx = await readJsonSafe<CharacterIndexEntry[]>(idxPath, [])
  const entry: CharacterIndexEntry = {
    id,
    name: opts.name.trim() || id,
    aliases: (opts.aliases ?? []).map((a) => a.trim()).filter(Boolean),
    ...(opts.faction ? { faction: opts.faction.trim() } : {}),
    importance: opts.importance ?? 'supporting',
  }
  const pos = idx.findIndex((c) => c.id === id)
  if (pos >= 0) idx[pos] = entry
  else idx.push(entry)
  await writeJson(idxPath, idx)

  if (opts.initialState) {
    const statePath = join(novelDir, 'memory/state.json')
    const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(statePath, {})
    stateMap[id] = { ...(stateMap[id] ?? {}), ...opts.initialState }
    await writeJson(statePath, stateMap)
  }
  return cardPath
}

export async function readOutline(
  novelDir: string,
  opts: { scope: 'master' | 'volume' | 'chapter'; volume?: string; chapter?: number },
): Promise<string> {
  if (opts.scope === 'master') {
    const t = await readTextSafe(join(novelDir, 'outline/master.md'))
    return t || '总纲为空（outline/master.md）'
  }
  if (opts.scope === 'volume') {
    const vol = sanitizeVolume(opts.volume)
    const t = await readTextSafe(safeNovelPath(novelDir, 'outline/volumes', `${vol}.md`))
    return t || `卷纲不存在：outline/volumes/${vol}.md`
  }
  if (!opts.chapter) throw new Error('scope=chapter 时必须提供 chapter 章节号')
  const cid = formatChapterId(opts.chapter)
  const t = await readTextSafe(safeNovelPath(novelDir, 'outline/chapters', `${cid}.plan.md`))
  return t || `章纲不存在：outline/chapters/${cid}.plan.md`
}

export async function updateOutline(
  novelDir: string,
  opts: { scope: 'master' | 'volume' | 'chapter'; volume?: string; chapter?: number; content: string },
): Promise<string> {
  if (opts.scope === 'master') {
    const p = join(novelDir, 'outline/master.md')
    await mkdir(join(novelDir, 'outline'), { recursive: true })
    await writeFile(p, `${opts.content.trimEnd()}\n`, 'utf8')
    return p
  }
  if (opts.scope === 'volume') {
    const vol = sanitizeVolume(opts.volume)
    const p = safeNovelPath(novelDir, 'outline/volumes', `${vol}.md`)
    await mkdir(join(novelDir, 'outline/volumes'), { recursive: true })
    await writeFile(p, `${opts.content.trimEnd()}\n`, 'utf8')
    return p
  }
  if (!opts.chapter) throw new Error('scope=chapter 时必须提供 chapter 章节号')
  const cid = formatChapterId(opts.chapter)
  const p = safeNovelPath(novelDir, 'outline/chapters', `${cid}.plan.md`)
  await mkdir(join(novelDir, 'outline/chapters'), { recursive: true })
  await writeFile(p, `${opts.content.trimEnd()}\n`, 'utf8')
  return p
}

export async function readChapter(
  novelDir: string,
  chapterNum: number,
  opts: { offset?: number; limit?: number } = {},
): Promise<string> {
  const hit = await findChapterFile(novelDir, chapterNum)
  if (!hit) return `章节不存在：${formatChapterId(chapterNum)}`
  const raw = await readTextSafe(hit.path)
  const lines = raw.split(/\r?\n/)
  const offset = Math.max(1, Math.round(opts.offset ?? 1))
  const limit = Math.min(2000, Math.max(1, Math.round(opts.limit ?? 2000)))
  const slice = lines.slice(offset - 1, offset - 1 + limit)
  const body = slice.map((l, i) => `${offset + i}| ${l}`).join('\n')
  const more = offset - 1 + limit < lines.length ? `\n…（共 ${lines.length} 行，续读传 offset=${offset + limit}）` : ''
  return `=== ${hit.volume}/${formatChapterId(chapterNum)}.md（第 ${offset}-${Math.min(lines.length, offset - 1 + slice.length)} 行）===\n${body}${more}`
}

/** 从 bible/power-system.md 解析有序境界列表 */
function parsePowerLevels(text: string): string[] {
  const levels: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:\d+[.)、]\s*|[-*]\s+)(.+)$/)
    if (!m) continue
    const name = m[1]!.split(/[（(:：|]/)[0]!.trim()
    if (name && name.length <= 24) levels.push(name)
  }
  return levels
}

/** 从 bible/glossary.md 解析 标准写法 | 错写1, 错写2 */
function parseGlossaryRules(text: string): Array<{ standard: string; wrong: string[] }> {
  const out: Array<{ standard: string; wrong: string[] }> = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().replace(/^[-*]\s+/, '').replace(/^`|`$/g, '')
    if (!t || t.startsWith('#') || t.startsWith('格式')) continue
    const parts = t.split('|').map((s) => s.trim())
    if (parts.length < 2) continue
    const standard = parts[0]!
    const wrong = parts[1]!
      .split(/[,，、/]/)
      .map((s) => s.trim())
      .filter((s) => s && s !== standard)
    if (standard && wrong.length) out.push({ standard, wrong })
  }
  return out
}

/** 从 style/guide.md 解析禁用词 */
function parseForbiddenWords(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/禁用词\s*[:：]\s*(.+)$/)
    if (!m) continue
    for (const w of m[1]!.split(/[,，、/\s]+/)) {
      const t = w.trim()
      if (t) out.push(t)
    }
  }
  return out
}

/** 判断当前工程/章节是否属于「中英双语精读」模式（与长篇网文写作走完全独立的检查规则，避免规则冲突） */
export function isBilingualProject(meta: NovelMeta | null, body = ''): boolean {
  if (meta) {
    const genres = Array.isArray(meta.genre) ? meta.genre.join(' ') : ''
    if (/双语|精读|bilingual/i.test(genres)) return true
    if (/中英双语|双语精读|bilingual/i.test(meta.title || '')) return true
    if (/学英语|英语精读|bilingual/i.test(meta.audience || '')) return true
  }
  if (body) {
    const vocabHits = body.match(/\*\*词汇精解\*\*/g)?.length ?? 0
    const quoteHits = body.match(/^\s*>\s*[A-Za-z["'‘“（(]/gm)?.length ?? 0
    if (vocabHits >= 1 && quoteHits >= 1) return true
  }
  return false
}

/** 中英双语精读专属确定性规则检查（独立于长篇网文规则，不检查 ai-cliche / ending-hook / unknown-realm / word-count 等） */
async function checkBilingualChapterText(
  novelDir: string,
  chapterNum: number,
  body: string,
  opts: { closeThreads?: string[] } = {},
): Promise<LintIssue[]> {
  const issues: LintIssue[] = []
  const cid = formatChapterId(chapterNum)

  // 1. 专有名词 / 译名统一检查（沿用 bible/glossary.md）
  const glossary = parseGlossaryRules(await readTextSafe(join(novelDir, 'bible/glossary.md')))
  for (const g of glossary) {
    for (const w of g.wrong) {
      if (body.includes(w)) {
        issues.push({
          level: 'error',
          rule: 'glossary',
          chapter: cid,
          message: `译名/专有名词疑似错写：「${w}」应为「${g.standard}」`,
        })
      }
    }
  }

  // 2. 伏笔关闭合法性检查（若提交时传了 closeThreads）
  if (opts.closeThreads?.length) {
    const threads = await readJsonSafe<NovelThread[]>(join(novelDir, 'memory/threads.json'), [])
    const byId = new Map(threads.map((t) => [t.id, t]))
    const byTitle = new Map(threads.map((t) => [t.title, t]))
    for (const tid of opts.closeThreads) {
      const hit = byId.get(tid) ?? byTitle.get(tid)
      if (!hit) {
        issues.push({ level: 'error', rule: 'thread-missing', chapter: cid, message: `试图关闭不存在的伏笔：${tid}` })
      } else if (hit.status === 'closed') {
        issues.push({ level: 'error', rule: 'thread-closed', chapter: cid, message: `伏笔 ${hit.id}（${hit.title}）已在 ${hit.closedAt || '此前'} 关闭，不能重复关闭` })
      }
    }
  }

  // 3. 双语三层体例解析检查：中文原句 → > 英文译文 → **词汇精解**（有效英文实词覆盖率 ≥ 70%，无音标 /.../，使用中文词性）
  const BILINGUAL_STOP_WORDS = new Set([
    'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'into', 'onto',
    'and', 'or', 'but', 'nor', 'so', 'yet', 'if', 'than', 'then',
    'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'have', 'has', 'had',
    'it', 'its', 'he', 'him', 'his', 'she', 'her', 'hers', 'they', 'them', 'their',
    'we', 'us', 'our', 'you', 'your', 'i', 'me', 'my',
    'this', 'that', 'these', 'those', 'there', 'here', 'not', 'no', 'yes',
  ])
  const extractEnContentWords = (text: string): Set<string> => {
    const set = new Set<string>()
    const matches = (text || '').toLowerCase().match(/[a-z]+(?:['’-][a-z]+)*/g) ?? []
    for (const raw of matches) {
      const w = raw.replace(/^['’-]+|['’-]+$/g, '')
      if (w.length <= 1 || BILINGUAL_STOP_WORDS.has(w)) continue
      set.add(w)
    }
    return set
  }

  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let blockCount = 0
  let missingEnBlocks = 0
  let lowVocabBlocks = 0
  let phoneticHits = 0
  const phoneticSamples: string[] = []
  let enPosHits = 0
  const enPosSamples: string[] = []

  let inHeader = true
  let curHasZh = false
  let curHasEn = false
  let curEnText = ''
  let curInVocab = false
  let curVocabCount = 0
  let curVocabCovered = 0

  const flushBlock = () => {
    if (!curHasZh) return
    blockCount++
    if (!curHasEn) {
      missingEnBlocks++
    } else {
      const enWords = extractEnContentWords(curEnText)
      const required = enWords.size <= 2 ? Math.max(1, enWords.size) : Math.max(2, Math.ceil(enWords.size * 0.7))
      if (curVocabCovered < required) lowVocabBlocks++
    }
    curHasZh = false
    curHasEn = false
    curEnText = ''
    curInVocab = false
    curVocabCount = 0
    curVocabCovered = 0
  }

  for (const rawLine of lines) {
    const t = rawLine.trim()
    if (!t) continue
    // 跳过文件头的一级标题与紧跟的体例说明 blockquote
    if (inHeader) {
      if (t.startsWith('# ')) continue
      if (t.startsWith('>') && !curHasZh) continue
      if (/^[-*_]{3,}$/.test(t)) {
        inHeader = false
        continue
      }
      inHeader = false
    }
    if (/^[-*_]{3,}$/.test(t)) {
      flushBlock()
      continue
    }
    // 兼容旧版段落/句序标题行
    if (/^#{2,4}\s+/.test(t)) {
      flushBlock()
      continue
    }
    if (t.startsWith('**词汇精解**') || t === '词汇精解') {
      curInVocab = true
      continue
    }
    if (curInVocab && /^[-*•]\s+/.test(t)) {
      curVocabCount++
      const bold = /\*\*([^*]+)\*\*/.exec(t)
      const headTerm = bold ? bold[1]! : t.replace(/^[-*•]\s+/, '').split(/[（(—\-|｜]/)[0] ?? ''
      curVocabCovered += Math.max(1, extractEnContentWords(headTerm).size)
      // 检查是否残留音标 /.../（排除 URL 如 http:// 或常见斜杠短语，匹配 IPA/音标字符）
      const ipaMatch = t.match(/\/[^/\s]{2,32}\//)
      if (ipaMatch && !/https?:\/\//.test(t) && /[ˈˌəɪʊɔɑæɛɜθðʃʒŋːa-zA-Z]/.test(ipaMatch[0])) {
        phoneticHits++
        if (phoneticSamples.length < 3) phoneticSamples.push(ipaMatch[0])
      }
      // 检查是否使用了英文词性缩写（如 *n.* / *adj.* / *v.* / *adv.*），提醒改为中文词性方便朗读
      const posMatch = t.match(/(?:\*|\b)(?:n|v|vt|vi|adj|adv|prep|conj|pron|int|num|art|aux)\.(?:\*|\s)/i)
      if (posMatch) {
        enPosHits++
        if (enPosSamples.length < 3) enPosSamples.push(posMatch[0].trim())
      }
      continue
    }
    if (t.startsWith('>')) {
      const enText = t.replace(/^>+\s*/, '').trim()
      if (enText) {
        curHasEn = true
        curEnText += (curEnText ? ' ' : '') + enText
      }
      curInVocab = false
      continue
    }
    // 新的中文原句开始：若上一句已有译文或词条，先结算上一块
    if (curHasZh && (curHasEn || curInVocab || curVocabCount > 0)) {
      flushBlock()
    }
    curHasZh = true
    curInVocab = false
  }
  flushBlock()

  if (blockCount === 0) {
    issues.push({
      level: 'error',
      rule: 'bilingual-empty',
      chapter: cid,
      message: '未检测到双语三层句块（中文原句 → > 英文译文 → **词汇精解**），请检查章节格式',
    })
  } else {
    if (missingEnBlocks > 0) {
      issues.push({
        level: 'error',
        rule: 'bilingual-missing-en',
        chapter: cid,
        message: `有 ${missingEnBlocks} 个中文句块缺少「> 英文译文」行（共 ${blockCount} 块）`,
      })
    }
    if (lowVocabBlocks > 0) {
      issues.push({
        level: 'warn',
        rule: 'bilingual-vocab-count',
        chapter: cid,
        message: `有 ${lowVocabBlocks} 个句块的「**词汇精解**」有效英文实词覆盖率低于 70%（共 ${blockCount} 块），请补充更多实词与短语讲解`,
      })
    }
    if (phoneticHits > 0) {
      issues.push({
        level: 'warn',
        rule: 'bilingual-phonetic',
        chapter: cid,
        message: `词汇精解中检测到 ${phoneticHits} 处音标（如 ${phoneticSamples.join('、')}），请改为括号内单词拼写（如（w-o-r-d））`,
      })
    }
    if (enPosHits > 0) {
      issues.push({
        level: 'warn',
        rule: 'bilingual-en-pos',
        chapter: cid,
        message: `词汇精解中检测到 ${enPosHits} 处英文词性缩写（如 ${enPosSamples.join('、')}），请改为中文词性（如 名词、动词、形容词、副词）方便中文朗读`,
      })
    }
  }

  return issues
}

/** 确定性规则一致性检查（零 token；自动区分「中英双语精读」与「长篇网文写作」两套独立规则） */
export async function checkChapterText(
  novelDir: string,
  chapterNum: number,
  body: string,
  opts: { stateChanges?: StateChange[]; storyTime?: string; closeThreads?: string[] } = {},
): Promise<LintIssue[]> {
  const issues: LintIssue[] = []
  const cid = formatChapterId(chapterNum)
  const meta = await readMeta(novelDir)
  if (isBilingualProject(meta, body)) {
    return checkBilingualChapterText(novelDir, chapterNum, body, { closeThreads: opts.closeThreads })
  }
  const words = countWords(body)

  if (meta) {
    if (words < meta.chapterWords.min) {
      issues.push({
        level: 'warn',
        rule: 'word-count',
        chapter: cid,
        message: `字数偏少：当前 ${words} 字（建议 ${meta.chapterWords.min}~${meta.chapterWords.max} 字）`,
      })
    } else if (words > meta.chapterWords.max) {
      issues.push({
        level: 'warn',
        rule: 'word-count',
        chapter: cid,
        message: `字数偏多：当前 ${words} 字（建议 ${meta.chapterWords.min}~${meta.chapterWords.max} 字）`,
      })
    }
    for (const taboo of meta.taboo) {
      if (taboo && body.includes(taboo)) {
        issues.push({ level: 'warn', rule: 'taboo', chapter: cid, message: `命中禁忌词「${taboo}」` })
      }
    }
  }

  // 专有名词错写检查
  const glossary = parseGlossaryRules(await readTextSafe(join(novelDir, 'bible/glossary.md')))
  for (const g of glossary) {
    for (const w of g.wrong) {
      if (body.includes(w)) {
        issues.push({
          level: 'error',
          rule: 'glossary',
          chapter: cid,
          message: `专有名词疑似错写：「${w}」应为「${g.standard}」`,
        })
      }
    }
  }

  // 禁用词检查
  const forbidden = parseForbiddenWords(await readTextSafe(join(novelDir, 'style/guide.md')))
  for (const w of forbidden) {
    if (body.includes(w)) {
      issues.push({ level: 'warn', rule: 'style-forbidden', chapter: cid, message: `正文出现文风禁用词「${w}」` })
    }
  }

  // 已退场/死亡人物检查
  const charIdx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(join(novelDir, 'memory/state.json'), {})
  const flashback = /回忆|昔日|当年|生前|遗言|梦中|想起/.test(body)
  for (const c of charIdx) {
    const st = stateMap[c.id]
    if (!st?.status || !/^(dead|已死|身亡|陨落)$/i.test(st.status.trim())) continue
    // 如果是在更早章节已死亡，且本章正文直接作为行动者出现且无回忆语境
    if (st.lastChapter && parseChapterNum(st.lastChapter) < chapterNum) {
      const names = [c.name, ...(c.aliases ?? [])].filter((n) => n.length >= 2)
      for (const n of names) {
        const activeRe = new RegExp(`${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[说喊笑道冷笑抬手转身走了]`)
        if (activeRe.test(body) && !flashback) {
          issues.push({
            level: 'error',
            rule: 'dead-character',
            chapter: cid,
            message: `已死亡角色「${c.name}」(${c.id}，于 ${st.lastChapter} 标为 ${st.status}) 在非回忆语境中活动出场`,
          })
          break
        }
      }
    }
  }

  // 境界单调性检查
  if (opts.stateChanges?.length) {
    const levels = parsePowerLevels(await readTextSafe(join(novelDir, 'bible/power-system.md')))
    if (levels.length >= 2) {
      for (const sc of opts.stateChanges) {
        if (sc.field !== 'realm' || !sc.to) continue
        const prevRealm = sc.from || stateMap[sc.who]?.realm
        if (!prevRealm) continue
        const fromIdx = levels.indexOf(prevRealm)
        const toIdx = levels.indexOf(sc.to)
        if (fromIdx >= 0 && toIdx >= 0 && toIdx < fromIdx) {
          issues.push({
            level: 'error',
            rule: 'realm-regression',
            chapter: cid,
            message: `角色 ${sc.who} 境界从「${prevRealm}」倒退到「${sc.to}」，请核对或注明原因`,
          })
        }
      }
    }
  }

  // 伏笔关闭合法性检查（兼容按 id 或 title 匹配）
  if (opts.closeThreads?.length) {
    const threads = await readJsonSafe<NovelThread[]>(join(novelDir, 'memory/threads.json'), [])
    const byId = new Map(threads.map((t) => [t.id, t]))
    const byTitle = new Map(threads.map((t) => [t.title, t]))
    for (const tid of opts.closeThreads) {
      const hit = byId.get(tid) ?? byTitle.get(tid)
      if (!hit) {
        issues.push({ level: 'error', rule: 'thread-missing', chapter: cid, message: `试图关闭不存在的伏笔：${tid}` })
      } else if (hit.status === 'closed') {
        issues.push({ level: 'error', rule: 'thread-closed', chapter: cid, message: `伏笔 ${hit.id}（${hit.title}）已在 ${hit.closedAt || '此前'} 关闭，不能重复关闭` })
      }
    }
  }

  // 局部改稿拼接重复句检测（相邻段落或跨分割线出现高度相似的首/末分句）
  {
    const nonSepParas = body
      .replace(/^\s*#\s+[^\r\n]+\r?\n?/, '')
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !/^[-—─*=~·\s]{2,}$/.test(p))
    const toBigrams = (s: string) => {
      const clean = s.replace(/[\s，,。！？、；：“”‘’「」『』（）()—\-…]/g, '')
      const set = new Set<string>()
      for (let i = 0; i + 1 < clean.length; i++) set.add(clean.slice(i, i + 2))
      return { clean, set }
    }
    const isSimilarClause = (a: string, b: string): boolean => {
      if (/[「」“”]/.test(a) && /[「」“”]/.test(b)) return false
      const ba = toBigrams(a)
      const bb = toBigrams(b)
      if (ba.clean.length < 6 || bb.clean.length < 6 || ba.set.size < 4 || bb.set.size < 4) return false
      let inter = 0
      for (const g of ba.set) if (bb.set.has(g)) inter++
      return inter / Math.min(ba.set.size, bb.set.size) >= 0.65
    }
    let foundRepeat = false
    for (let i = 0; i + 1 < nonSepParas.length && !foundRepeat; i++) {
      const aClauses = nonSepParas[i]!.split(/[，,。！？；\r\n]/).map((s) => s.trim()).filter(Boolean)
      const bHead = (nonSepParas[i + 1]!.split(/[，,。！？；\r\n]/).map((s) => s.trim()).filter(Boolean))[0] ?? ''
      if (!aClauses.length || !bHead) continue
      const candidates = [aClauses[0]!, aClauses[aClauses.length - 1]!]
      for (const ac of candidates) {
        if (isSimilarClause(ac, bHead)) {
          issues.push({
            level: 'warn',
            rule: 'local-repeat',
            chapter: cid,
            message: `相邻段落存在疑似改稿拼接重复句：「${ac.slice(0, 22)}」与「${bHead.slice(0, 22)}」，请通顺合并`,
          })
          foundRepeat = true
          break
        }
      }
    }
  }

  // 与前 3 章防复读（≥40 字连续片段重复）
  const cleanBody = body.replace(/\s+/g, '')
  if (cleanBody.length >= 40) {
    for (let prev = Math.max(1, chapterNum - 3); prev < chapterNum; prev++) {
      const hit = await findChapterFile(novelDir, prev)
      if (!hit) continue
      const prevBody = parseFrontmatter(await readTextSafe(hit.path)).body.replace(/\s+/g, '')
      if (prevBody.length < 40) continue
      // 每 5 字步进切 40 字窗口检查，单章 ~600 次极快，覆盖任意 ≥44 字连续重复
      let foundDup = false
      for (let i = 0; i + 40 <= cleanBody.length; i += 5) {
        const chunk = cleanBody.slice(i, i + 40)
        if (prevBody.includes(chunk)) {
          issues.push({
            level: 'warn',
            rule: 'duplicate-text',
            chapter: cid,
            message: `与第 ${prev} 章存在 ≥40 字重复片段：「${chunk.slice(0, 24)}…」`,
          })
          foundDup = true
          break
        }
      }
      if (foundDup) break
    }
  }

  // 时间线倒退检查（比较 storyTime 中的日期数字序列；章纲标明倒叙/回忆则放行）
  if (opts.storyTime) {
    const timeline = await readJsonSafe<TimelineEntry[]>(join(novelDir, 'memory/timeline.json'), [])
    const prevEntry = [...timeline]
      .filter((t) => parseChapterNum(t.chapter) < chapterNum)
      .sort((a, b) => parseChapterNum(b.chapter) - parseChapterNum(a.chapter))[0]
    if (prevEntry?.storyTime) {
      const extractNums = (s: string) => (s.match(/\d+/g) ?? []).map(Number)
      const a = extractNums(prevEntry.storyTime)
      const b = extractNums(opts.storyTime)
      if (a.length >= 2 && b.length >= 2) {
        let earlier = false
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
          if (b[i]! < a[i]!) {
            earlier = true
            break
          }
          if (b[i]! > a[i]!) break
        }
        if (earlier) {
          const plan = await readTextSafe(join(novelDir, 'outline/chapters', `${cid}.plan.md`))
          if (!/倒叙|插叙|回忆/.test(plan)) {
            issues.push({
              level: 'warn',
              rule: 'timeline-regression',
              chapter: cid,
              message: `故事时间「${opts.storyTime}」早于上一章（${prevEntry.chapter}：「${prevEntry.storyTime}」），且章纲未标注倒叙/回忆`,
            })
          }
        }
      }
    }
  }

  // 章末钩子启发式检查（仅对 ≥500 字的完整章节提示）
  if (words >= 500) {
    const tail = body.trim().slice(-300)
    const hasHook = /[？！?!]|忽然|突然|竟然|谁知|却见|暗处|阴影|杀机|危机|秘密|真相|冷笑|脚步声|异变/.test(tail)
    if (!hasHook) {
      issues.push({
        level: 'info',
        rule: 'ending-hook',
        chapter: cid,
        message: '章末最后 300 字未检测到明显悬念/冲突钩子，可考虑增强追读张力',
      })
    }
  }

  // 出戏元词检查：正文出现「第X章」回指（跳过首行标题）或「主角/男主/女主/主角色」
  const bodyNoHeading = body.replace(/^\s*#\s+[^\r\n]+\r?\n?/, '')
  const chRef = bodyNoHeading.match(/第\s*\d+\s*章/)
  if (chRef) {
    issues.push({
      level: 'warn',
      rule: 'meta-leak',
      chapter: cid,
      message: `正文出现章节号回指「${chRef[0]}」，请改用剧情内自然回指（如“上次那场风波”）`,
    })
  }
  const metaWord = bodyNoHeading.match(/(?:主角色|主角|男主|女主)/)
  if (metaWord) {
    issues.push({
      level: 'warn',
      rule: 'meta-leak',
      chapter: cid,
      message: `正文出现出戏元词「${metaWord[0]}」，请替换为具体人名或代词`,
    })
  }

  // AI 腔与水段检测：「不是…而是…/不是…，是…」高频、以及连续 ≥4 段长纯旁白无对话
  const notButHits = bodyNoHeading.match(/不是[^。！？\n]{1,18}?(?:，?\s*而是|，\s*是)/g) ?? []
  if (notButHits.length >= 4) {
    issues.push({
      level: 'warn',
      rule: 'ai-cliche',
      chapter: cid,
      message: `本章出现 ${notButHits.length} 次「不是…而是…」句式，易显 AI 腔，建议改写为直接陈述`,
    })
  }
  if (words >= 600) {
    const paras = bodyNoHeading
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 40)
    let streak = 0
    let streakStart = 0
    let maxStreak = 0
    let maxStart = 0
    for (let i = 0; i < paras.length; i++) {
      const p = paras[i]!
      if (/[「」“”"『』]/.test(p)) {
        streak = 0
      } else {
        if (streak === 0) streakStart = i
        streak++
        if (streak > maxStreak) {
          maxStreak = streak
          maxStart = streakStart
        }
      }
    }
    if (maxStreak >= 4) {
      const head = (paras[maxStart] ?? '').slice(0, 18).replace(/\s+/g, ' ')
      issues.push({
        level: maxStreak >= 6 ? 'warn' : 'info',
        rule: 'ai-cliche',
        chapter: cid,
        message: `检测到连续 ${maxStreak} 段无对话的纯旁白/内心戏（起于「${head}…」），请在其中穿插人物短对话、低念自语或动作交锋以提节奏`,
      })
    }
  }

  // 未定义境界词预警（当 bible/power-system.md 定义了境界表时启用）
  const powerLevels = parsePowerLevels(await readTextSafe(join(novelDir, 'bible/power-system.md')))
  if (powerLevels.length >= 2) {
    const COMMON_NON_REALM = new Set([
      '环境', '心境', '梦境', '边境', '处境', '困境', '绝境', '秘境', '幻境', '仙境', '意境', '语境', '情境', '境地', '境界', '国境', '入境', '出境', '逆境', '顺境', '险境', '佳境', '止境', '生境', '死境', '灵境',
      '星期', '日期', '预期', '早期', '中期', '后期', '近期', '时期', '学期', '假期', '定期', '长期', '短期', '限期', '过期', '到期', '初期', '末期', '晚期', '盛期', '前期', '工期', '档期', '花期', '佳期', '死期', '如期', '按期', '延期', '改期',
      '一层', '二层', '三层', '四层', '五层', '六层', '七层', '八层', '九层', '十层', '楼层', '表层', '深层', '高层', '底层', '外层', '内层', '中层', '上层', '下层', '基层', '阶层', '涂层', '云层', '岩层', '冰层', '气层', '皮层', '地层', '薄层', '厚层', '双层', '单层', '多层', '夹层',
    ])
    const commonList = [...COMMON_NON_REALM]
    const unknownSet = new Set<string>()
    for (const m of bodyNoHeading.matchAll(/([\u4e00-\u9fff]{2}[境期层])/g)) {
      const term = m[1]!
      if (COMMON_NON_REALM.has(term) || commonList.some((c) => term.endsWith(c))) continue
      const known = powerLevels.some((lv) => lv === term || lv.includes(term) || term.includes(lv))
      if (!known) unknownSet.add(term)
    }
    if (unknownSet.size > 0) {
      const sample = [...unknownSet].slice(0, 5).join('、')
      issues.push({
        level: 'warn',
        rule: 'unknown-realm',
        chapter: cid,
        message: `正文出现未在 bible/power-system.md 定义的疑似境界词：${sample}（请核对是否为自创境界或补充进力量体系）`,
      })
    }
  }

  // 核心角色长期失踪提醒（仅对 ≥5 章后的写作提示）
  if (chapterNum >= 5) {
    for (const c of charIdx) {
      const imp = c.importance ?? 'supporting'
      if (imp === 'minor') continue
      const st = stateMap[c.id]
      if (!st?.lastChapter) continue
      if (st.status && /^(dead|已死|身亡|陨落|退场|retired)$/i.test(st.status.trim())) continue
      const gap = chapterNum - parseChapterNum(st.lastChapter)
      const threshold = imp === 'main' ? 5 : 8
      if (gap < threshold) continue
      const names = [c.name, ...(c.aliases ?? [])].filter((n) => n.length >= 2)
      const mentioned = names.some((n) => body.includes(n))
      if (!mentioned) {
        issues.push({
          level: 'info',
          rule: 'missing-character',
          chapter: cid,
          message: `${imp === 'main' ? '主要' : '重要'}角色「${c.name}」已连续 ${gap} 章未出场（上次：${st.lastChapter}），建议顺手交代近况或标记退场`,
        })
      }
    }
  }

  return issues
}

/** 批量检查章节（供 novel check、看板全书检查、verify 闭环共用） */
export async function checkAllChapters(
  novelDir: string,
  opts: { chapter?: number; limit?: number } = {},
): Promise<{ checked: number; issues: LintIssue[] }> {
  const chapters = await listChapters(novelDir)
  const targets = opts.chapter
    ? chapters.filter((c) => c.num === opts.chapter)
    : opts.limit
      ? chapters.slice(-opts.limit)
      : chapters
  const allIssues: LintIssue[] = []
  for (const c of targets) {
    const raw = await readTextSafe(join(novelDir, c.relPath))
    const { body } = parseFrontmatter(raw)
    const list = await checkChapterText(novelDir, c.num, body, { storyTime: c.storyTime })
    allIssues.push(...list)
  }
  return { checked: targets.length, issues: allIssues }
}

export async function writeChapter(
  novelDir: string,
  opts: {
    chapter: number
    volume?: string
    title: string
    content: string
    pov?: string
    storyTime?: string
    status?: 'draft' | 'reviewed'
  },
): Promise<{ path: string; id: string; words: number; issues: LintIssue[] }> {
  const meta = await readMeta(novelDir)
  const volume = sanitizeVolume(opts.volume ?? meta?.currentVolume ?? 'v01')
  const id = formatChapterId(opts.chapter)
  const dir = safeNovelPath(novelDir, 'chapters', volume)
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${id}.md`)
  const body = parseFrontmatter(opts.content).body.trim()
  const words = countWords(body)
  const fm: ChapterFrontmatter = {
    id,
    volume,
    title: opts.title.trim() || `第 ${opts.chapter} 章`,
    status: opts.status ?? 'draft',
    words,
    ...(opts.pov ? { pov: opts.pov } : {}),
    ...(opts.storyTime ? { storyTime: opts.storyTime } : {}),
  }
  await writeFile(path, serializeFrontmatter(fm, body), 'utf8')
  const issues = await checkChapterText(novelDir, opts.chapter, body, { storyTime: opts.storyTime })
  return { path, id, words, issues }
}

/** 自然句边界截断，避免断在半词/半句上 */
function truncateAtSentenceBoundary(text: string, maxLen = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  const slice = clean.slice(0, maxLen)
  const lastPunc = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('，'),
  )
  if (lastPunc >= Math.floor(maxLen * 0.45)) {
    return `${slice.slice(0, lastPunc + 1)}…`
  }
  return `${slice}…`
}

/** 为伏笔生成规范短 ID（T001, T002...） */
function nextThreadId(existing: NovelThread[]): string {
  let maxNum = 0
  for (const t of existing) {
    const m = t.id.match(/^T(\d+)$/i)
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  return `T${String(maxNum + 1).padStart(3, '0')}`
}

/** 规范化角色标识：拒绝空值/undefined/null，并优先映射到 characters/_index.json 中的标准 id */
function normalizeCharKey(raw: unknown, charIdx: CharacterIndexEntry[]): string | null {
  if (typeof raw !== 'string') return null
  const t = raw.trim()
  if (!t || t === 'undefined' || t === 'null') return null
  const low = t.toLowerCase()
  for (const c of charIdx) {
    if (c.id.toLowerCase() === low || c.name.toLowerCase() === low) return c.id
    if (c.aliases?.some((a) => a.toLowerCase() === low)) return c.id
  }
  return t
}

export async function commitChapter(
  novelDir: string,
  opts: {
    chapter: number
    summary: string
    events?: string[]
    characters?: string[]
    stateChanges?: StateChange[]
    newFacts?: string[]
    threads?: ChapterSummary['threads']
    hook?: string
    storyTime?: string
    force?: boolean
  },
): Promise<{ id: string; words: number; issues: LintIssue[]; committed: boolean }> {
  const meta = await readMeta(novelDir)
  if (!meta) throw new Error('未初始化小说工程（请先 novel_write action=init）')

  const hit = await findChapterFile(novelDir, opts.chapter, meta.currentVolume)
  if (!hit) throw new Error(`找不到章节草稿 ${formatChapterId(opts.chapter)}，请先 chapter_write`)

  const raw = await readTextSafe(hit.path)
  const { fm, body } = parseFrontmatter(raw)
  const id = formatChapterId(opts.chapter)
  const words = countWords(body)
  const closeList = opts.threads?.closed ?? []

  // 规范化 stateChanges（兼容模型偶发传入 { id, change } 等非标结构）
  const charIdx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const normalizedStateChanges: StateChange[] = []
  for (const rawSc of opts.stateChanges ?? []) {
    if (!rawSc || typeof rawSc !== 'object') continue
    const rec = rawSc as unknown as Record<string, unknown>
    const who = normalizeCharKey(rec.who ?? rec.id ?? rec.character, charIdx)
    if (!who) continue
    const field = typeof rec.field === 'string' && rec.field.trim() ? rec.field.trim() : typeof rec.change === 'string' && rec.change.trim() ? 'notes' : ''
    const to = typeof rec.to === 'string' ? rec.to.trim() : typeof rec.change === 'string' ? rec.change.trim() : undefined
    const from = typeof rec.from === 'string' ? rec.from.trim() : undefined
    const target = typeof rec.target === 'string' ? rec.target.trim() : undefined
    const add = Array.isArray(rec.add) ? rec.add.map((x) => String(x ?? '').trim()).filter(Boolean) : undefined
    const remove = Array.isArray(rec.remove) ? rec.remove.map((x) => String(x ?? '').trim()).filter(Boolean) : undefined
    if (!field && !to && !add?.length && !remove?.length) continue
    normalizedStateChanges.push({
      who,
      field: field || 'notes',
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(add?.length ? { add } : {}),
      ...(remove?.length ? { remove } : {}),
      ...(target ? { target } : {}),
    })
  }

  const normalizedCharacters = [...new Set((opts.characters ?? []).map((c) => normalizeCharKey(c, charIdx)).filter((x): x is string => Boolean(x)))]

  const issues = await checkChapterText(novelDir, opts.chapter, body, {
    stateChanges: normalizedStateChanges,
    storyTime: opts.storyTime || fm.storyTime,
    closeThreads: closeList,
  })

  // 审校质量门禁：若本章已有 quality.json 记录，高危问题直接拦截，未达标给出预警
  const qRecords = await readJsonSafe<QualityRecord[]>(join(novelDir, 'memory/quality.json'), [])
  const qHit = qRecords.find((r) => r.chapter === id)
  if (qHit) {
    if (qHit.highIssues > 0) {
      issues.push({
        level: 'error',
        rule: 'quality-gate',
        chapter: id,
        message: `本章审校存在 ${qHit.highIssues} 项 P0 高危问题（${qHit.score}/${qHit.maxScore}），请修复并重新审校后再提交（或传 force=true）`,
      })
    } else if (!qHit.passed) {
      issues.push({
        level: 'warn',
        rule: 'quality-gate',
        chapter: id,
        message: `本章审校评分未达标（${qHit.score}/${qHit.maxScore}，需 ≥${Math.round(qHit.maxScore * 0.8)}），建议局部润色后再提交`,
      })
    }
  }

  const errors = issues.filter((i) => i.level === 'error')
  if (errors.length && !opts.force) {
    return { id, words, issues, committed: false }
  }

  // 1. 更新章节 frontmatter 为 committed
  const updatedFm: ChapterFrontmatter = {
    id,
    volume: hit.volume,
    title: fm.title || `第 ${opts.chapter} 章`,
    status: 'committed',
    words,
    ...(fm.pov ? { pov: fm.pov } : {}),
    ...(opts.storyTime || fm.storyTime ? { storyTime: opts.storyTime || fm.storyTime } : {}),
  }
  await writeFile(hit.path, serializeFrontmatter(updatedFm, body), 'utf8')

  // 2. 写章摘要
  const summaryObj: ChapterSummary = {
    id,
    volume: hit.volume,
    title: updatedFm.title,
    summary: opts.summary.trim(),
    events: opts.events ?? [],
    characters: normalizedCharacters,
    stateChanges: normalizedStateChanges,
    newFacts: opts.newFacts ?? [],
    threads: {
      opened: opts.threads?.opened ?? [],
      advanced: opts.threads?.advanced ?? [],
      closed: closeList,
    },
    hook: (opts.hook ?? '').trim(),
    storyTime: updatedFm.storyTime ?? '',
    words,
  }
  await writeJson(join(novelDir, 'memory/summaries', `${id}.json`), summaryObj)

  // 3. 更新人物动态状态 state.json（自动清理 undefined/null/空键）
  const statePath = join(novelDir, 'memory/state.json')
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(statePath, {})
  delete stateMap['undefined']
  delete stateMap['null']
  delete stateMap['']
  for (const cid of summaryObj.characters) {
    const cur = stateMap[cid] ?? {}
    cur.lastChapter = id
    stateMap[cid] = cur
  }
  for (const sc of summaryObj.stateChanges) {
    const cur = stateMap[sc.who] ?? {}
    cur.lastChapter = id
    if (sc.field === 'status' && sc.to) cur.status = sc.to
    else if (sc.field === 'realm' && sc.to) {
      cur.realm = sc.to
      cur.realmHistory = [...(cur.realmHistory ?? []), { chapter: id, realm: sc.to, ...(cur.publicRealm ? { publicRealm: cur.publicRealm } : {}) }]
    } else if (sc.field === 'publicRealm' && sc.to) {
      cur.publicRealm = sc.to
      cur.realmHistory = [...(cur.realmHistory ?? []), { chapter: id, ...(cur.realm ? { realm: cur.realm } : {}), publicRealm: sc.to }]
    } else if (sc.field === 'location' && sc.to) cur.location = sc.to
    else if (sc.field === 'items') {
      const set = new Set(toStringList(cur.items))
      for (const a of sc.add ?? []) set.add(a)
      if (sc.to) set.add(sc.to)
      for (const r of sc.remove ?? []) set.delete(r)
      cur.items = [...set]
    } else if (sc.field === 'relations' && sc.target && sc.to) {
      cur.relations = { ...(cur.relations ?? {}), [sc.target]: sc.to }
    } else if (sc.field === 'notes' && sc.to) {
      cur.notes = [...toStringList(cur.notes), `${id}: ${sc.to}`]
    } else if (sc.to) {
      cur.notes = [...toStringList(cur.notes), `${id}: ${sc.field}=${sc.to}`]
    }
    stateMap[sc.who] = cur
  }
  await writeJson(statePath, stateMap)

  // 4. 更新伏笔台账 threads.json（自动生成规范短 ID、按标题去重、自然句边界截断）
  const threadsPath = join(novelDir, 'memory/threads.json')
  const threads = await readJsonSafe<NovelThread[]>(threadsPath, [])
  const tById = new Map(threads.map((t) => [t.id, t]))
  const tByTitle = new Map(threads.map((t) => [t.title, t]))
  const shortNote = truncateAtSentenceBoundary(summaryObj.summary, 80)
  for (const op of summaryObj.threads.opened) {
    const rawItem = typeof op === 'string' ? { id: '', title: op.trim() } : op
    const rawTitle = (rawItem.title || rawItem.id || '').trim()
    if (!rawTitle) continue
    const explicitId = rawItem.id?.trim() ?? ''
    const isCleanId = SAFE_ID_RE.test(explicitId) && explicitId.length <= 24
    const existing = (explicitId ? tById.get(explicitId) : undefined) ?? tByTitle.get(rawTitle)
    if (!existing) {
      const tid = isCleanId ? explicitId : nextThreadId(threads)
      const nt: NovelThread = {
        id: tid,
        title: rawTitle,
        kind: rawItem.kind ?? 'foreshadow',
        openedAt: id,
        ...(rawItem.plannedCloseAt ? { plannedCloseAt: rawItem.plannedCloseAt } : {}),
        status: 'open',
        notes: [`${id}: ${shortNote}`],
      }
      threads.push(nt)
      tById.set(nt.id, nt)
      tByTitle.set(nt.title, nt)
    }
  }
  for (const adv of summaryObj.threads.advanced) {
    const t = tById.get(adv) ?? tByTitle.get(adv)
    if (t && t.status !== 'closed') {
      t.status = 'advanced'
      t.notes.push(`${id}: 推进（${summaryObj.title}）`)
    }
  }
  for (const cl of closeList) {
    const t = tById.get(cl) ?? tByTitle.get(cl)
    if (t) {
      t.status = 'closed'
      t.closedAt = id
      t.notes.push(`${id}: 收回（${summaryObj.title}）`)
    }
  }
  await writeJson(threadsPath, threads)

  // 5. 更新时间线 timeline.json
  if (summaryObj.storyTime) {
    const tlPath = join(novelDir, 'memory/timeline.json')
    const timeline = await readJsonSafe<TimelineEntry[]>(tlPath, [])
    const idx = timeline.findIndex((e) => e.chapter === id)
    const entry: TimelineEntry = { chapter: id, storyTime: summaryObj.storyTime, summary: summaryObj.summary }
    if (idx >= 0) timeline[idx] = entry
    else timeline.push(entry)
    timeline.sort((a, b) => parseChapterNum(a.chapter) - parseChapterNum(b.chapter))
    await writeJson(tlPath, timeline)
  }

  // 6. 推进 novel.json 进度
  meta.currentVolume = hit.volume
  meta.currentChapter = Math.max(meta.currentChapter, opts.chapter)
  meta.updatedAt = Date.now()
  await writeJson(join(novelDir, 'novel.json'), meta)

  // 7. 增量更新实体索引（失败不阻断 commit）
  await reindexNovel(novelDir).catch(() => {})

  return { id, words, issues, committed: true }
}

/** 重建实体倒排索引（.index/entities.json）与 SQLite FTS5 全文索引（.index/search.db） */
export async function reindexNovel(novelDir: string): Promise<{ chapters: number; entities: number; ftsDocs: number }> {
  const charIdx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const glossary = parseGlossaryRules(await readTextSafe(join(novelDir, 'bible/glossary.md')))
  const terms = new Map<string, string[]>()
  for (const c of charIdx) {
    terms.set(c.id, [c.name, ...(c.aliases ?? [])].filter((s) => s.length >= 2))
  }
  for (const g of glossary) {
    if (g.standard.length >= 2) terms.set(g.standard, [g.standard])
  }

  const chapters = await listChapters(novelDir)
  const index: Record<string, Array<{ chapter: string; line: number; snippet: string }>> = {}

  for (const ch of chapters) {
    const raw = await readTextSafe(join(novelDir, ch.relPath))
    const { body } = parseFrontmatter(raw)
    const lines = body.split(/\r?\n/)
    for (const [key, variants] of terms) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (!variants.some((v) => line.includes(v))) continue
        const list = (index[key] ??= [])
        if (list.length < 30) {
          list.push({ chapter: ch.id, line: i + 1, snippet: line.trim().slice(0, 160) })
        }
        break // 每章每个实体记一条代表性出现即可
      }
    }
  }

  await mkdir(join(novelDir, '.index'), { recursive: true })
  await writeJson(join(novelDir, '.index/entities.json'), index)
  const fts = await rebuildNovelFtsIndex(novelDir).catch(() => ({ docs: 0, chapters: chapters.length }))
  return { chapters: chapters.length, entities: Object.keys(index).length, ftsDocs: fts.docs }
}

/** 核心：按分层预算组装写作上下文包（不变前缀在前以吃满 Prompt Cache） */
export async function buildContextPack(
  novelDir: string,
  opts: { chapter: number; budgetTokens?: number },
): Promise<string> {
  const meta = await readMeta(novelDir)
  if (!meta) throw new Error('未初始化小说工程（请先 novel_write action=init）')

  const budget = Math.max(4000, Math.round(opts.budgetTokens ?? 24_000))
  const cid = formatChapterId(opts.chapter)
  const guide = await readTextSafe(join(novelDir, 'style/guide.md'))
  const rules = await readTextSafe(join(novelDir, 'bible/rules.md'))
  const master = await readTextSafe(join(novelDir, 'outline/master.md'))
  const volOutline = await readTextSafe(join(novelDir, 'outline/volumes', `${meta.currentVolume}.md`))
  const chPlan = await readTextSafe(join(novelDir, 'outline/chapters', `${cid}.plan.md`))

  const sections: Array<{ tag: string; title: string; content: string; tokens: number }> = []
  let used = 0
  const dropped: string[] = []

  const addLayer = (tag: string, title: string, content: string, maxTokens: number, mandatory = false) => {
    const clean = content.trim()
    if (!clean) return
    const remain = budget - used
    const limit = mandatory ? Math.max(maxTokens, 1500) : Math.min(maxTokens, remain)
    if (!mandatory && limit < 120) {
      dropped.push(`${tag}（预算已满）`)
      return
    }
    let text = clean
    let tk = estimateTokens(text)
    if (tk > limit) {
      // 按比例字符截断
      const keepChars = Math.max(120, Math.floor((text.length * limit) / tk))
      text = `${text.slice(0, keepChars)}\n…（已按预算裁剪）`
      tk = estimateTokens(text)
      dropped.push(`${tag}（裁剪至 ${tk} tokens）`)
    }
    sections.push({ tag, title, content: text, tokens: tk })
    used += tk
  }

  // L0 恒定层（最前，稳定命中 Prompt Cache）
  const customRules = await readTextSafe(join(novelDir, 'style/writing-rules.md'))
  const styleKey = meta.genreStyle ?? detectGenreStyle(meta.genre)
  const writingRules = buildWritingRulesText(styleKey, customRules)
  const l0 = [
    `书名：《${meta.title}》 · 类型：${meta.genre.join('/')} · 流派：${GENRE_STYLE_LABELS[styleKey]} · 人称：${meta.pov} · 目标字数：${meta.chapterWords.min}~${meta.chapterWords.max}（目标 ${meta.chapterWords.target}）`,
    meta.taboo.length ? `禁忌：${meta.taboo.join('、')}` : '',
    guide.trim(),
    rules.trim(),
    writingRules,
  ]
    .filter(Boolean)
    .join('\n\n')
  addLayer('L0', '【L0】写作约束与硬设定', l0, Math.min(2800, Math.round(budget * 0.16)), true)

  // L1-a 总纲与卷纲（跨章稳定）
  const l1a = [master.trim(), volOutline.trim()].filter(Boolean).join('\n\n')
  addLayer('L1-大纲', '【L1】总纲与当前卷纲', l1a, Math.round(budget * 0.14))

  // L6 远期卷摘要（跨章稳定）
  const prevVolSummary = await readTextSafe(join(novelDir, 'memory/summaries', `${meta.currentVolume}.json`))
  if (prevVolSummary) {
    addLayer('L6', '【L6】卷级摘要', prevVolSummary, Math.round(budget * 0.08))
  }

  // L3 出场人物卡与动态状态
  const charIdx = await readJsonSafe<CharacterIndexEntry[]>(join(novelDir, 'characters/_index.json'), [])
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(join(novelDir, 'memory/state.json'), {})
  const prevSum = opts.chapter > 1 ? await readJsonSafe<ChapterSummary | null>(join(novelDir, 'memory/summaries', `${formatChapterId(opts.chapter - 1)}.json`), null) : null

  const activeIds = new Set<string>()
  const planScan = `${chPlan}\n${prevSum?.hook ?? ''}`
  for (const c of charIdx) {
    const names = [c.id, c.name, ...(c.aliases ?? [])]
    if (names.some((n) => n && planScan.includes(n))) activeIds.add(c.id)
  }
  for (const id of prevSum?.characters ?? []) activeIds.add(id)
  if (activeIds.size === 0) {
    for (const c of charIdx.filter((x) => x.importance === 'main').slice(0, 6)) activeIds.add(c.id)
  }

  const charBlocks: string[] = []
  for (const id of activeIds) {
    const entry = charIdx.find((c) => c.id === id)
    const card = await readTextSafe(join(novelDir, 'characters', `${id}.md`))
    const st = stateMap[id]
    const stLine = st ? `当前状态：${JSON.stringify(st)}` : ''
    charBlocks.push(`### ${entry?.name ?? id} (${id})\n${stLine}\n${card.trim().slice(0, 800)}`)
  }
  if (charBlocks.length) {
    addLayer('L3', '【L3】出场人物与动态状态', charBlocks.join('\n\n'), Math.round(budget * 0.2))
  }

  // L4 相关未收伏笔
  const threads = await readJsonSafe<NovelThread[]>(join(novelDir, 'memory/threads.json'), [])
  const openThreads = threads.filter((t) => t.status !== 'closed')
  if (openThreads.length) {
    const tLines = openThreads
      .slice(0, 20)
      .map((t) => `- [${t.id}][${t.status}${t.plannedCloseAt ? `/计划:${t.plannedCloseAt}` : ''}] ${t.title}（埋于 ${t.openedAt}；${t.notes.slice(-1)[0] ?? ''}）`)
      .join('\n')
    addLayer('L4', '【L4】未收伏笔台账', tLines, Math.round(budget * 0.1))
  }

  // L2 近期层：前 2~5 章摘要 + 近期已确立事实/数值台账 + 上一章尾部 1500 字
  const recentParts: string[] = []
  const recentFacts: string[] = []
  for (let p = Math.max(1, opts.chapter - 5); p < opts.chapter; p++) {
    const s = await readJsonSafe<ChapterSummary | null>(join(novelDir, 'memory/summaries', `${formatChapterId(p)}.json`), null)
    if (s) {
      recentParts.push(`- ${s.id}《${s.title}》${s.storyTime ? `（${s.storyTime}）` : ''}：${s.summary}${s.hook ? `（章末钩子：${s.hook}）` : ''}`)
      for (const f of s.newFacts ?? []) {
        const cleanFact = f.trim()
        if (cleanFact) recentFacts.push(`- [${s.id}] ${cleanFact}`)
      }
    }
  }
  if (recentFacts.length) {
    recentParts.push(`\n### 近期已确立事实与数值台账（写新章务必保持口径一致）\n${recentFacts.slice(-18).join('\n')}`)
  }
  if (opts.chapter > 1) {
    const prevFile = await findChapterFile(novelDir, opts.chapter - 1, meta.currentVolume)
    if (prevFile) {
      const prevBody = parseFrontmatter(await readTextSafe(prevFile.path)).body.trim()
      if (prevBody) {
        recentParts.push(`\n### 上一章（${formatChapterId(opts.chapter - 1)}）结尾衔接\n${prevBody.slice(-1500)}`)
      }
    }
  }
  if (recentParts.length) {
    addLayer('L2', '【L2】近期剧情与上章结尾', recentParts.join('\n'), Math.round(budget * 0.24))
  }

  // L5 实体与历史情节检索层（利用余量：实体倒排 + SQLite FTS5 模糊召回）
  const entIndex = await readJsonSafe<Record<string, Array<{ chapter: string; line: number; snippet: string }>>>(join(novelDir, '.index/entities.json'), {})
  const refs: string[] = []
  const seenRef = new Set<string>()
  for (const id of activeIds) {
    const hits = entIndex[id] ?? []
    for (const h of hits.filter((x) => parseChapterNum(x.chapter) < Math.max(1, opts.chapter - 5)).slice(-3)) {
      const key = `${h.chapter}:${h.line}`
      if (seenRef.has(key)) continue
      seenRef.add(key)
      refs.push(`- [${id}] ${h.chapter}:${h.line} ${h.snippet}`)
    }
  }
  if (chPlan.trim() && opts.chapter > 6) {
    const ftsHits = await searchNovelFts(novelDir, chPlan.slice(0, 200), {
      limit: 6,
      kinds: ['summary', 'chapter'],
      maxChapter: Math.max(1, opts.chapter - 6),
    }).catch(() => [])
    for (const h of ftsHits) {
      if (seenRef.has(h.ref)) continue
      seenRef.add(h.ref)
      refs.push(`- [模糊召回/${h.kind}] ${h.ref}《${h.title}》 ${h.snippet}`)
    }
  }
  if (refs.length) {
    addLayer('L5', '【L5】历史关联片段检索', refs.slice(0, 15).join('\n'), Math.max(0, budget - used - 1800))
  }

  // L1-b 本章章纲放最后（离生成位置最近）
  addLayer(
    'L1-章纲',
    `【L1】本章章纲（${cid}）`,
    chPlan ||
      `（尚未编写 ${cid}.plan.md，建议先规划章纲：明确每个场景的目标字数预算、本集爽点/阶段收益与章末钩子）`,
    Math.round(budget * 0.14),
    true,
  )

  const header = `# 写作上下文包：第 ${opts.chapter} 章（${cid} · ${meta.currentVolume}）`
  const body = sections.map((s) => `## ${s.title}\n\n${s.content}`).join('\n\n')
  const manifest =
    `---\n装入明细（总计约 ${used} / ${budget} tokens）：` +
    sections.map((s) => `${s.tag} ${s.tokens}`).join(' · ') +
    (dropped.length ? `\n裁剪说明：${dropped.join('；')}` : '')

  return `${header}\n\n${body}\n\n${manifest}`
}

export async function searchNovel(
  novelDir: string,
  keyword: string,
  maxResults = 50,
  opts: { mode?: 'auto' | 'exact' | 'fuzzy'; kinds?: FtsDocKind[] } = {},
): Promise<string> {
  const mode = opts.mode ?? 'auto'
  const formatFts = async (prefix = ''): Promise<string> => {
    const hits = await searchNovelFts(novelDir, keyword, { limit: maxResults, kinds: opts.kinds })
    if (!hits.length) return `全书模糊检索未命中「${keyword}」`
    const kindLabel: Record<FtsDocKind, string> = { chapter: '正文', summary: '摘要', bible: '设定' }
    const lines = hits.map((h) => `- [${kindLabel[h.kind]}] ${h.ref}《${h.title}》：${h.snippet}`)
    return `${prefix}FTS5 模糊检索命中 ${hits.length} 条（按 BM25 相关度排序）：\n${lines.join('\n')}`
  }

  if (mode === 'fuzzy') return formatFts()

  let re: RegExp | null = null
  try {
    re = new RegExp(keyword, 'i')
  } catch (e) {
    if (mode === 'exact') throw new Error(`非法正则：${(e as Error).message}`)
  }
  const chapters = await listChapters(novelDir)
  const hits: string[] = []
  let total = 0
  if (re) {
    for (const ch of chapters) {
      const lines = parseFrontmatter(await readTextSafe(join(novelDir, ch.relPath))).body.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) continue
        total++
        if (hits.length < maxResults) {
          hits.push(`${ch.id}《${ch.title}》:${i + 1}: ${lines[i]!.trim().slice(0, 220)}`)
        }
      }
    }
  }
  if (!total) {
    if (mode === 'auto') {
      const ftsOut = await formatFts('精确匹配未命中，已自动切换 ')
      if (!ftsOut.startsWith('全书模糊检索未命中')) return ftsOut
    }
    return `全书未命中「${keyword}」（共检索 ${chapters.length} 章）`
  }
  const more = total > hits.length ? `\n…（共 ${total} 处命中，仅显示前 ${hits.length} 条）` : ''
  return hits.join('\n') + more
}

export async function exportNovel(novelDir: string, format: 'md' | 'txt' = 'md'): Promise<{ path: string; chapters: number; words: number }> {
  const meta = await readMeta(novelDir)
  if (!meta) throw new Error('未初始化小说工程')
  const chapters = await listChapters(novelDir)
  const parts: string[] = [format === 'md' ? `# ${meta.title}\n` : `${meta.title}\n${'='.repeat(20)}\n`]
  let totalWords = 0
  for (const ch of chapters) {
    const { body } = parseFrontmatter(await readTextSafe(join(novelDir, ch.relPath)))
    totalWords += ch.words
    if (format === 'md') parts.push(`## ${ch.title}\n\n${body.trim()}\n`)
    else parts.push(`\n${ch.title}\n\n${body.trim()}\n`)
  }
  const outName = `${meta.title.replace(/[\\/:*?"<>|]/g, '_') || 'novel'}.${format}`
  const outPath = safeNovelPath(novelDir, outName)
  await writeFile(outPath, parts.join('\n'), 'utf8')
  return { path: outPath, chapters: chapters.length, words: totalWords }
}

export async function statsNovel(novelDir: string): Promise<string> {
  const report = await getNovelStatus(novelDir)
  if (!report.exists || !report.meta) return '当前工作目录尚未初始化小说工程。'
  const byVol = new Map<string, { chapters: number; words: number }>()
  for (const c of report.chapters) {
    const v = byVol.get(c.volume) ?? { chapters: 0, words: 0 }
    v.chapters++
    v.words += c.words
    byVol.set(c.volume, v)
  }
  const pct = report.meta.targetWords > 0 ? ((report.totalWords / report.meta.targetWords) * 100).toFixed(2) : '0'
  const lines = [
    `《${report.meta.title}》统计：`,
    `- 总字数：${report.totalWords.toLocaleString()} / ${report.meta.targetWords.toLocaleString()}（${pct}%）`,
    `- 章节数：${report.chapterCount} 章（已提交 ${report.committedCount} 章）`,
    `- 伏笔：共 ${report.threads.length} 个，未收 ${report.openThreads} 个（当前卷到期 ${report.overdueThreads.length} 个）`,
    `- 人物：${report.characters.length} 位`,
  ]
  if (byVol.size) {
    lines.push('- 分卷进度：')
    for (const [vol, v] of byVol) {
      lines.push(`  - ${vol}: ${v.chapters} 章 / ${v.words.toLocaleString()} 字`)
    }
  }
  return lines.join('\n')
}

export async function resetIndex(novelDir: string): Promise<void> {
  await rm(join(novelDir, '.index'), { recursive: true, force: true }).catch(() => {})
}

/** 零 token 全书角色轨迹排查：扫描每章出场与角色名 ±40 字窗口内的境界词，标出变化点与疑似倒退 */
export async function trackCharacter(novelDir: string, nameOrId: string): Promise<string> {
  const query = nameOrId.trim()
  if (!query) throw new Error('必须提供角色名或 id')
  const hit = await resolveCharacterId(novelDir, query)
  const stateMap = await readJsonSafe<Record<string, CharacterLiveState>>(join(novelDir, 'memory/state.json'), {})
  const st = hit ? stateMap[hit.id] : undefined
  const names = hit
    ? [hit.name, ...(hit.aliases ?? [])].filter((n) => n.length >= 1)
    : [query]
  const displayName = hit ? `${hit.name} (${hit.id})` : query
  const levels = parsePowerLevels(await readTextSafe(join(novelDir, 'bible/power-system.md')))
  // 长词优先匹配（如「炼气三层」优先于「炼气」）
  const sortedLevels = [...levels].sort((a, b) => b.length - a.length)

  const chapters = await listChapters(novelDir)
  const appearances: Array<{ num: number; id: string; title: string; realm?: string; dist?: number; snippet?: string }> = []

  for (const ch of chapters) {
    const { body } = parseFrontmatter(await readTextSafe(join(novelDir, ch.relPath)))
    let firstPos = -1
    let matchedName = ''
    for (const n of names) {
      const idx = body.indexOf(n)
      if (idx >= 0 && (firstPos === -1 || idx < firstPos)) {
        firstPos = idx
        matchedName = n
      }
    }
    if (firstPos < 0) continue

    // 在角色每次出场位置 ±40 字窗口内找最近的境界词
    let bestRealm: string | undefined
    let bestDist = Infinity
    let bestSnippet = ''
    if (sortedLevels.length) {
      for (const n of names) {
        let from = 0
        while (from < body.length) {
          const pos = body.indexOf(n, from)
          if (pos < 0) break
          from = pos + n.length
          const winStart = Math.max(0, pos - 40)
          const winEnd = Math.min(body.length, pos + n.length + 40)
          const win = body.slice(winStart, winEnd)
          for (const lv of sortedLevels) {
            const lvIdx = win.indexOf(lv)
            if (lvIdx < 0) continue
            const absLv = winStart + lvIdx
            const dist = Math.abs(absLv - pos)
            if (dist < bestDist) {
              bestDist = dist
              bestRealm = lv
              bestSnippet = win.replace(/\s+/g, ' ').trim()
            }
          }
        }
      }
    }
    if (!bestSnippet) {
      bestSnippet = body.slice(Math.max(0, firstPos - 20), Math.min(body.length, firstPos + matchedName.length + 40)).replace(/\s+/g, ' ').trim()
    }
    appearances.push({
      num: ch.num,
      id: ch.id,
      title: ch.title,
      ...(bestRealm ? { realm: bestRealm, dist: bestDist } : {}),
      snippet: bestSnippet,
    })
  }

  const lines: string[] = [`# 角色轨迹排查：${displayName}`]
  if (st) {
    const stateDesc = [
      st.status ? `状态:${st.status}` : '',
      st.realm ? `真实境界:${st.realm}` : '',
      st.publicRealm ? `对外展示:${st.publicRealm}` : '',
      st.location ? `位置:${st.location}` : '',
      st.lastChapter ? `最近记录:${st.lastChapter}` : '',
    ].filter(Boolean)
    if (stateDesc.length) lines.push(`当前档案：${stateDesc.join(' · ')}`)
  }
  lines.push(`出场统计：共 ${appearances.length} / ${chapters.length} 章`)

  if (!appearances.length) {
    lines.push('全书正文中尚未检索到该角色出场。')
    return lines.join('\n')
  }

  // 境界变化点与倒退预警
  const withRealm = appearances.filter((a) => a.realm)
  if (withRealm.length) {
    lines.push('\n## 境界变化轨迹')
    let prevRealm = ''
    let prevIdx = -1
    for (const a of withRealm) {
      const curIdx = levels.indexOf(a.realm!)
      const regressed = prevIdx >= 0 && curIdx >= 0 && curIdx < prevIdx
      if (a.realm !== prevRealm || regressed) {
        const flag = regressed ? ' ⚠ 疑似倒退' : ''
        lines.push(`- ${a.id}《${a.title}》 → **${a.realm}**${flag}（距角色名 ${a.dist} 字）：…${a.snippet?.slice(0, 90)}…`)
        prevRealm = a.realm!
        prevIdx = curIdx
      }
    }
  } else if (sortedLevels.length) {
    lines.push('\n（正文中未在角色名 ±40 字内匹配到 `bible/power-system.md` 中的境界词）')
  }

  // 连续缺席统计
  const lastCh = chapters[chapters.length - 1]
  const lastApp = appearances[appearances.length - 1]!
  if (lastCh && lastCh.num - lastApp.num >= 3) {
    lines.push(`\n⚠ 缺席提示：自 ${lastApp.id} 后已连续 ${lastCh.num - lastApp.num} 章未出场（当前最新：${lastCh.id}）。`)
  }

  lines.push('\n## 最近出场明细')
  for (const a of appearances.slice(-12)) {
    lines.push(`- ${a.id}《${a.title}》${a.realm ? ` [${a.realm}]` : ''}：…${a.snippet?.slice(0, 80)}…`)
  }
  return lines.join('\n')
}

/** 记录章节审校评分到 memory/quality.json */
export async function recordQuality(
  novelDir: string,
  opts: {
    chapter: number
    score: number
    maxScore?: number
    highIssues?: number
    summary?: string
  },
): Promise<{ record: QualityRecord; avg: number; total: number }> {
  const meta = await readMeta(novelDir)
  if (!meta) throw new Error('未初始化小说工程（请先 novel_write action=init）')
  const cid = formatChapterId(opts.chapter)
  const maxScore = Math.max(1, Math.round(opts.maxScore ?? 40))
  const score = Math.max(0, Math.min(maxScore, Number(opts.score)))
  const highIssues = Math.max(0, Math.round(opts.highIssues ?? 0))
  const passed = score >= Math.round(maxScore * 0.8) && highIssues === 0
  const record: QualityRecord = {
    chapter: cid,
    score,
    maxScore,
    passed,
    highIssues,
    ...(opts.summary?.trim() ? { summary: opts.summary.trim().slice(0, 300) } : {}),
    reviewedAt: Date.now(),
  }
  const qPath = join(novelDir, 'memory/quality.json')
  const list = await readJsonSafe<QualityRecord[]>(qPath, [])
  const idx = list.findIndex((r) => r.chapter === cid)
  if (idx >= 0) list[idx] = record
  else list.push(record)
  list.sort((a, b) => parseChapterNum(a.chapter) - parseChapterNum(b.chapter))
  await writeJson(qPath, list)
  const avg = Number((list.reduce((a, r) => a + r.score, 0) / list.length).toFixed(1))
  return { record, avg, total: list.length }
}

/** 读取全书质量评分与趋势报告 */
export async function readQualityReport(novelDir: string): Promise<string> {
  const list = await readJsonSafe<QualityRecord[]>(join(novelDir, 'memory/quality.json'), [])
  if (!list.length) return '暂无审校评分记录（审校后可用 novel_write action=quality_record 落盘）。'
  const recent = list.slice(-20)
  const lines = ['# 章节审校质量评分', '']
  for (const r of recent) {
    const icon = r.passed ? '✓ 达标' : '✗ 需修'
    lines.push(`- ${r.chapter}：${r.score}/${r.maxScore} [${icon}] 高危:${r.highIssues}${r.summary ? ` — ${r.summary}` : ''}`)
  }
  const avg = (list.reduce((a, r) => a + r.score, 0) / list.length).toFixed(1)
  const passRate = Math.round((list.filter((r) => r.passed).length / list.length) * 100)
  const trend =
    recent.length >= 2
      ? recent[recent.length - 1]!.score > recent[0]!.score
        ? '↑ 上升'
        : recent[recent.length - 1]!.score < recent[0]!.score
          ? '↓ 下降'
          : '→ 持平'
      : '→'
  lines.push('', `统计：共评 ${list.length} 章 · 均分 ${avg} · 达标率 ${passRate}% · 趋势 ${trend}`)
  return lines.join('\n')
}

/** 跨章节安全批量替换：自动备份到 .backup/<ts>/，仅替换正文并重算 frontmatter.words，完成后重建索引 */
export async function batchReplaceChapters(
  novelDir: string,
  opts: {
    oldText: string
    newText: string
    fromChapter?: number
    toChapter?: number
    regex?: boolean
    dryRun?: boolean
  },
): Promise<{
  dryRun: boolean
  scanned: number
  modifiedChapters: number
  totalReplacements: number
  backupDir?: string
  details: Array<{ id: string; title: string; count: number }>
}> {
  if (!opts.oldText) throw new Error('old_text 不能为空')
  let re: RegExp | null = null
  if (opts.regex) {
    try {
      re = new RegExp(opts.oldText, 'g')
    } catch (e) {
      throw new Error(`非法正则：${(e as Error).message}`)
    }
  }

  const all = await listChapters(novelDir)
  const targets = all.filter((c) => {
    if (opts.fromChapter && c.num < opts.fromChapter) return false
    if (opts.toChapter && c.num > opts.toChapter) return false
    return true
  })

  const details: Array<{ id: string; title: string; count: number }> = []
  let totalReplacements = 0
  let backupDir: string | undefined

  for (const ch of targets) {
    const fullPath = join(novelDir, ch.relPath)
    const raw = await readTextSafe(fullPath)
    const { fm, body } = parseFrontmatter(raw)
    let count = 0
    let nextBody = body
    if (re) {
      re.lastIndex = 0
      nextBody = body.replace(re, (...args) => {
        count++
        return opts.newText.replace(/\$(\d+|&)/g, (m, g) => (g === '&' ? String(args[0]) : String(args[Number(g)] ?? m)))
      })
    } else {
      const parts = body.split(opts.oldText)
      count = parts.length - 1
      if (count > 0) nextBody = parts.join(opts.newText)
    }
    if (count === 0) continue

    totalReplacements += count
    details.push({ id: ch.id, title: ch.title, count })

    if (!opts.dryRun) {
      if (!backupDir) {
        backupDir = join(novelDir, '.backup', new Date().toISOString().replace(/[:.]/g, '-'))
        await mkdir(backupDir, { recursive: true })
      }
      await writeFile(join(backupDir, `${ch.id}.md`), raw, 'utf8')
      const words = countWords(nextBody)
      const nextFm: ChapterFrontmatter = {
        id: fm.id || ch.id,
        volume: fm.volume || ch.volume,
        title: fm.title || ch.title,
        status: fm.status === 'committed' || fm.status === 'reviewed' ? fm.status : 'draft',
        words,
        ...(fm.pov ? { pov: fm.pov } : {}),
        ...(fm.storyTime ? { storyTime: fm.storyTime } : {}),
      }
      await writeFile(fullPath, serializeFrontmatter(nextFm, nextBody), 'utf8')
    }
  }

  if (!opts.dryRun && details.length > 0) {
    await reindexNovel(novelDir).catch(() => {})
  }

  return {
    dryRun: Boolean(opts.dryRun),
    scanned: targets.length,
    modifiedChapters: details.length,
    totalReplacements,
    ...(backupDir ? { backupDir } : {}),
    details,
  }
}
