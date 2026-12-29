/**
 * 本地 TXT 小说导入、编码自动识别、智能分章与书架持久化。
 *
 * 落盘结构：<dataDir>/books/<bookId>/
 *   - meta.json             书籍元信息 + 章节目录（不含正文，列表秒加载）
 *   - chapters/c0001.txt    按章切分后的 UTF-8 正文（翻章秒开，原文件移动/删除不受影响）
 */

import { createHash } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'

export interface ImportedChapterMeta {
  num: number
  id: string
  title: string
  chars: number
}

export interface BookBookmark {
  id: string
  chapter: number
  chapterTitle: string
  paraIdx?: number
  excerpt: string
  createdAt: number
}

export interface ImportedBookMeta {
  id: string
  title: string
  /** 文档类型：txt = 导入长篇/电子书，article = 独立上传的本地 Markdown/文章 */
  kind?: 'txt' | 'article'
  /** 内容指纹（SHA-256 前 16 位），用于跨端云同步去重与绑定 */
  contentHash?: string
  /** 最近一次同步到云端的时间戳 */
  cloudSyncedAt?: number
  sourcePath: string
  encoding: string
  importedAt: number
  totalChars: number
  chapterCount: number
  chapters: ImportedChapterMeta[]
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarks?: BookBookmark[]
}

const MAX_TXT_BYTES = 50 * 1024 * 1024 // 50 MB 上限，足够覆盖千万字长篇
const FALLBACK_CHUNK_CHARS = 4000

const CHAPTER_HEADING_RE =
  /^\s*(?:第\s*[零一二三四五六七八九十百千万两0-9]{1,9}\s*[章节回卷集幕部篇话](?:\s|$|[：:·\-—、.])|(?:Chapter|CHAPTER)\s+\d+(?:\s|$|[：:·\-—.])|(?:序章|序言|楔子|引子|前言|尾声|终章|番外|后记|完本感言)(?:\s|$|[：:·\-—]))/

/**
 * 自动识别中文 TXT 编码：
 *   1. UTF-8 BOM / UTF-16LE BOM / UTF-16BE BOM
 *   2. 严格 UTF-8（fatal: true）
 *   3. GB18030（超集，完全兼容 GBK / GB2312）
 */
export function decodeTxtBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Node TextDecoder 支持 utf-16be
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return { text, encoding: 'utf-8' }
  } catch {
    const text = new TextDecoder('gb18030').decode(buf)
    return { text, encoding: 'gb18030' }
  }
}

/** 统计有效汉字/字母/数字字数 */
function countBodyChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

/** 智能分章：优先按章节标题切分；无明显章节标题时按 ~4000 字自然段切分 */
export function splitTxtIntoChapters(rawText: string, bookTitle: string): Array<{ title: string; content: string }> {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')

  const headingIndices: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.length > 64) continue
    if (CHAPTER_HEADING_RE.test(trimmed)) {
      headingIndices.push(i)
    }
  }

  // 至少识别到 2 个章节标题才按章节切分，避免正文里偶发一句「第一章…」把整本书切歪
  if (headingIndices.length >= 2) {
    const chapters: Array<{ title: string; content: string }> = []
    const firstIdx = headingIndices[0]!
    if (firstIdx > 0) {
      const preface = lines.slice(0, firstIdx).join('\n').trim()
      if (countBodyChars(preface) >= 40) {
        chapters.push({ title: '序 / 前言', content: `# 序 / 前言\n\n${preface}\n` })
      }
    }
    for (let k = 0; k < headingIndices.length; k++) {
      const start = headingIndices[k]!
      const end = k + 1 < headingIndices.length ? headingIndices[k + 1]! : lines.length
      const title = lines[start]!.trim()
      const body = lines.slice(start + 1, end).join('\n').trim()
      if (!body && k + 1 < headingIndices.length && end - start <= 2) {
        // 可能是空卷标，依然保留以免丢目录，但若完全空则跳过
        continue
      }
      chapters.push({ title, content: `# ${title}\n\n${body}\n` })
    }
    if (chapters.length > 0) return chapters
  }

  // 无章节标题：按自然段聚合成 ~4000 字/节
  const paras = normalized
    .split(/\n{2,}|\n/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!paras.length) {
    return [{ title: bookTitle || '第 1 节', content: `# ${bookTitle || '第 1 节'}\n\n` }]
  }

  const out: Array<{ title: string; content: string }> = []
  let buf: string[] = []
  let bufChars = 0
  const flush = () => {
    if (!buf.length) return
    const idx = out.length + 1
    const title = out.length === 0 && bufChars < FALLBACK_CHUNK_CHARS && paras.length === buf.length
      ? bookTitle || '全文'
      : `第 ${idx} 节`
    out.push({ title, content: `# ${title}\n\n${buf.join('\n\n')}\n` })
    buf = []
    bufChars = 0
  }

  for (const p of paras) {
    buf.push(p)
    bufChars += p.length
    if (bufChars >= FALLBACK_CHUNK_CHARS) flush()
  }
  flush()
  return out
}

const booksRoot = (dataDir: string): string => join(dataDir, 'books')
const pad4 = (n: number): string => String(n).padStart(4, '0')
const safeBookId = (id: string): boolean => /^[a-zA-Z0-9_-]{4,64}$/.test(id)

/** 导入一个本地 TXT 文件到书架 */
export async function importTxtBook(dataDir: string, filePath: string): Promise<ImportedBookMeta> {
  const cleanPath = String(filePath ?? '').trim()
  if (!cleanPath) throw new Error('文件路径不能为空')
  const st = await stat(cleanPath)
  if (!st.isFile()) throw new Error('所选路径不是文件')
  if (st.size === 0) throw new Error('文件内容为空')
  if (st.size > MAX_TXT_BYTES) throw new Error('TXT 文件超过 50 MB 上限')

  const buf = await readFile(cleanPath)
  const { text, encoding } = decodeTxtBuffer(buf)
  const ext = extname(cleanPath).toLowerCase()
  const isArticle = ext === '.md' || ext === '.markdown'
  const rawName = basename(cleanPath, ext).trim() || (isArticle ? '未命名文章' : '未命名小说')
  const contentHash = createHash('sha256').update(buf).digest('hex').slice(0, 16)
  const chaptersRaw =
    isArticle && text.length <= 16_000
      ? [{ title: rawName, content: text.trimStart().startsWith('#') ? text : `# ${rawName}\n\n${text}\n` }]
      : splitTxtIntoChapters(text, rawName)

  const id = `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const dir = join(booksRoot(dataDir), id)
  const chDir = join(dir, 'chapters')
  await mkdir(chDir, { recursive: true })

  const chapters: ImportedChapterMeta[] = []
  let totalChars = 0
  for (let i = 0; i < chaptersRaw.length; i++) {
    const ch = chaptersRaw[i]!
    const num = i + 1
    const chId = `c${pad4(num)}`
    const chars = countBodyChars(ch.content)
    totalChars += chars
    chapters.push({ num, id: chId, title: ch.title, chars })
    await writeFile(join(chDir, `${chId}.txt`), ch.content, 'utf8')
  }

  const meta: ImportedBookMeta = {
    id,
    title: rawName,
    kind: isArticle ? 'article' : 'txt',
    contentHash,
    sourcePath: cleanPath,
    encoding,
    importedAt: Date.now(),
    totalChars,
    chapterCount: chapters.length,
    chapters,
  }
  await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  return meta
}

/** 列出已导入的本地 TXT 书籍（按导入时间倒序） */
export async function listImportedBooks(dataDir: string): Promise<ImportedBookMeta[]> {
  const root = booksRoot(dataDir)
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const books: ImportedBookMeta[] = []
  for (const name of entries) {
    if (!safeBookId(name)) continue
    try {
      const raw = await readFile(join(root, name, 'meta.json'), 'utf8')
      const meta = JSON.parse(raw) as ImportedBookMeta
      if (meta && meta.id && Array.isArray(meta.chapters)) {
        books.push(meta)
      }
    } catch {
      /* 忽略损坏目录 */
    }
  }
  books.sort((a, b) => Math.max(b.lastReadAt || 0, b.importedAt || 0) - Math.max(a.lastReadAt || 0, a.importedAt || 0))
  return books
}

async function readBookMeta(dataDir: string, bookId: string): Promise<ImportedBookMeta> {
  if (!safeBookId(bookId)) throw new Error('无效的书籍 ID')
  const file = join(booksRoot(dataDir), bookId, 'meta.json')
  const raw = await readFile(file, 'utf8')
  const meta = JSON.parse(raw) as ImportedBookMeta
  if (!meta || !meta.id) throw new Error('书籍元数据损坏')
  return meta
}

async function writeBookMeta(dataDir: string, bookId: string, meta: ImportedBookMeta): Promise<void> {
  const file = join(booksRoot(dataDir), bookId, 'meta.json')
  await writeFile(file, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

/** 重命名已导入书籍 */
export async function renameImportedBook(dataDir: string, bookId: string, title: string): Promise<ImportedBookMeta> {
  const clean = title.trim()
  if (!clean) throw new Error('书名不能为空')
  const meta = await readBookMeta(dataDir, bookId)
  meta.title = clean.slice(0, 80)
  await writeBookMeta(dataDir, bookId, meta)
  return meta
}

/** 更新阅读进度 / 书签 / 云同步状态 */
export async function updateBookMeta(
  dataDir: string,
  bookId: string,
  patch: {
    title?: string
    lastChapter?: number
    lastPara?: number
    lastReadAt?: number
    bookmarks?: BookBookmark[]
    contentHash?: string
    cloudSyncedAt?: number
  },
): Promise<ImportedBookMeta> {
  const meta = await readBookMeta(dataDir, bookId)
  if (typeof patch.title === 'string' && patch.title.trim()) {
    meta.title = patch.title.trim().slice(0, 80)
  }
  if (typeof patch.lastChapter === 'number' && Number.isInteger(patch.lastChapter) && patch.lastChapter >= 1) {
    meta.lastChapter = Math.min(meta.chapterCount || patch.lastChapter, patch.lastChapter)
  }
  if (typeof patch.lastPara === 'number' && Number.isInteger(patch.lastPara) && patch.lastPara >= 0) {
    meta.lastPara = patch.lastPara
  }
  if (typeof patch.lastReadAt === 'number' && patch.lastReadAt > 0) {
    meta.lastReadAt = patch.lastReadAt
  }
  if (Array.isArray(patch.bookmarks)) {
    meta.bookmarks = patch.bookmarks.slice(0, 200)
  }
  if (typeof patch.contentHash === 'string' && patch.contentHash.trim()) {
    meta.contentHash = patch.contentHash.trim()
  }
  if (typeof patch.cloudSyncedAt === 'number' && patch.cloudSyncedAt > 0) {
    meta.cloudSyncedAt = patch.cloudSyncedAt
  }
  await writeBookMeta(dataDir, bookId, meta)
  return meta
}

export interface BookSyncBundle {
  version: 1
  contentHash: string
  meta: ImportedBookMeta
  chapters: Array<{ num: number; id: string; title: string; content: string }>
}

/** 确保书籍具有稳定内容哈希（兼容旧版导入的书籍），并导出完整可压缩同步包 */
export async function exportBookBundle(dataDir: string, bookId: string): Promise<BookSyncBundle> {
  const meta = await readBookMeta(dataDir, bookId)
  const chapters: Array<{ num: number; id: string; title: string; content: string }> = []
  const hash = createHash('sha256')
  for (const ch of meta.chapters) {
    const content = await readImportedChapter(dataDir, bookId, ch.num).catch(() => '')
    chapters.push({ num: ch.num, id: ch.id, title: ch.title, content })
    hash.update(ch.title)
    hash.update('\0')
    hash.update(content)
  }
  const contentHash = meta.contentHash || hash.digest('hex').slice(0, 16)
  if (!meta.contentHash) {
    meta.contentHash = contentHash
    await writeBookMeta(dataDir, bookId, meta)
  }
  return { version: 1, contentHash, meta, chapters }
}

/** 将云端下载的同步包解包写入本地书架（若已存在相同 contentHash 则就地更新进度） */
export async function restoreBookFromBundle(
  dataDir: string,
  bundle: BookSyncBundle,
  progressOverride?: { title?: string; lastChapter?: number; lastPara?: number; lastReadAt?: number; bookmarks?: BookBookmark[] },
): Promise<ImportedBookMeta> {
  const existing = (await listImportedBooks(dataDir)).find(
    (b) => b.contentHash && b.contentHash === bundle.contentHash,
  )
  const id = existing?.id || `b-${bundle.contentHash}`
  const dir = join(booksRoot(dataDir), id)
  const chDir = join(dir, 'chapters')
  await mkdir(chDir, { recursive: true })

  const chaptersMeta: ImportedChapterMeta[] = []
  let totalChars = 0
  for (let i = 0; i < bundle.chapters.length; i++) {
    const ch = bundle.chapters[i]!
    const num = ch.num || i + 1
    const chId = `c${pad4(num)}`
    const chars = countBodyChars(ch.content)
    totalChars += chars
    chaptersMeta.push({ num, id: chId, title: ch.title, chars })
    await writeFile(join(chDir, `${chId}.txt`), ch.content, 'utf8')
  }

  const meta: ImportedBookMeta = {
    id,
    title: (progressOverride?.title || bundle.meta.title || '云端书籍').slice(0, 80),
    kind: bundle.meta.kind === 'article' ? 'article' : 'txt',
    contentHash: bundle.contentHash,
    cloudSyncedAt: Date.now(),
    sourcePath: existing?.sourcePath || bundle.meta.sourcePath || 'cloud',
    encoding: bundle.meta.encoding || 'utf-8',
    importedAt: existing?.importedAt || bundle.meta.importedAt || Date.now(),
    totalChars,
    chapterCount: chaptersMeta.length,
    chapters: chaptersMeta,
    lastChapter: progressOverride?.lastChapter ?? existing?.lastChapter ?? bundle.meta.lastChapter,
    lastPara: progressOverride?.lastPara ?? existing?.lastPara ?? bundle.meta.lastPara,
    lastReadAt: progressOverride?.lastReadAt ?? existing?.lastReadAt ?? bundle.meta.lastReadAt,
    bookmarks: progressOverride?.bookmarks ?? existing?.bookmarks ?? bundle.meta.bookmarks,
  }
  await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  return meta
}

export interface BookSearchHit {
  chapter: number
  title: string
  snippet: string
}

/** 书内全文搜索：按章节扫描命中，返回前 limit 条 */
export async function searchImportedBook(
  dataDir: string,
  bookId: string,
  query: string,
  limit = 60,
): Promise<BookSearchHit[]> {
  const q = query.trim()
  if (!q) return []
  const meta = await readBookMeta(dataDir, bookId)
  const lower = q.toLowerCase()
  const hits: BookSearchHit[] = []
  for (const ch of meta.chapters) {
    if (hits.length >= limit) break
    let text = ''
    try {
      text = await readImportedChapter(dataDir, bookId, ch.num)
    } catch {
      continue
    }
    const idx = text.toLowerCase().indexOf(lower)
    if (idx < 0) continue
    const start = Math.max(0, idx - 24)
    const end = Math.min(text.length, idx + q.length + 56)
    const flat = text.slice(start, end).replace(/\s+/g, ' ').trim()
    hits.push({
      chapter: ch.num,
      title: ch.title,
      snippet: `${start > 0 ? '…' : ''}${flat}${end < text.length ? '…' : ''}`,
    })
  }
  return hits
}

/** 读取已导入书籍的指定章节正文 */
export async function readImportedChapter(dataDir: string, bookId: string, chapterNum: number): Promise<string> {
  if (!safeBookId(bookId)) throw new Error('无效的书籍 ID')
  if (!Number.isInteger(chapterNum) || chapterNum < 1) throw new Error('无效的章节号')
  const file = join(booksRoot(dataDir), bookId, 'chapters', `c${pad4(chapterNum)}.txt`)
  return await readFile(file, 'utf8')
}

/** 从书架删除一本已导入的书籍 */
export async function deleteImportedBook(dataDir: string, bookId: string): Promise<void> {
  if (!safeBookId(bookId)) throw new Error('无效的书籍 ID')
  await rm(join(booksRoot(dataDir), bookId), { recursive: true, force: true })
}
