/**
 * 记忆：按工作目录分文件 + 全局个人偏好（global.jsonl）长期保存的「事实」。
 *
 * 布局：
 *   - 项目记忆：<数据目录>/memory/<cwd 指纹>.jsonl
 *   - 全局偏好：<数据目录>/memory/global.jsonl（跨所有工作目录生效）
 * 一行一条 { id, text, at, cwd }。
 *
 * 写入时自动做归一化去重（同义重复/高度包含会合并更新时间戳，避免重复刷屏）；
 * 同时提供 update / remove / dedupe / listAllMemoryBuckets 供记忆管理面板使用。
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export type MemoryScope = 'project' | 'global'

export type MemoryCategory = 'preference' | 'architecture' | 'gotcha' | 'workflow' | 'fact'

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'preference',
  'architecture',
  'gotcha',
  'workflow',
  'fact',
] as const

export const GLOBAL_MEMORY_KEY = 'global'

export interface MemoryMetaInput {
  category?: MemoryCategory
  tags?: string[]
  relatedPaths?: string[]
  confidence?: number
  expiresAt?: number
}

export interface MemoryItem {
  id: string
  text: string
  at: number
  cwd: string
  scope?: MemoryScope
  category?: MemoryCategory
  tags?: string[]
  relatedPaths?: string[]
  confidence?: number
  hitCount?: number
  lastUsedAt?: number
  expiresAt?: number
}

export interface MemoryBucket {
  key: string
  scope: MemoryScope
  cwd: string
  items: MemoryItem[]
}

/** 同一个目录写法不同（大小写、斜杠方向）要映射到同一个文件 */
export function memoryKey(cwd: string): string {
  const norm = resolve(cwd).replace(/\\/g, '/').toLowerCase()
  return createHash('sha1').update(norm).digest('hex').slice(0, 12)
}

/** 归一化文本用于去重比较：压缩空白、去末尾标点、小写 */
export function normalizeMemoryText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。！!.,，；;：:]+$/g, '')
    .toLowerCase()
}

/** 判断两条记忆是否实质重复（归一化完全一致，或较短一条 ≥10 字且被较长一条完整包含） */
function isDuplicateMemory(a: string, b: string): boolean {
  const na = normalizeMemoryText(a)
  const nb = normalizeMemoryText(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 10 && longer.includes(shorter) && shorter.length / longer.length >= 0.72) {
    return true
  }
  return false
}

export class MemoryStore {
  readonly cwd: string
  readonly key: string
  readonly scope: MemoryScope
  readonly file: string
  /** 同一实例的读写串行化：撤销/编辑/去重是重写文件，和追加撞上就会丢行 */
  private lock: Promise<unknown> = Promise.resolve()

  constructor(dataDir: string, cwd: string, opts?: { key?: string; scope?: MemoryScope }) {
    this.scope = opts?.scope ?? 'project'
    this.cwd = this.scope === 'global' ? '' : resolve(cwd)
    this.key = opts?.key ?? (this.scope === 'global' ? GLOBAL_MEMORY_KEY : memoryKey(this.cwd))
    this.file = join(dataDir, 'memory', `${this.key}.jsonl`)
  }

  /** 全局个人偏好记忆库（跨所有工作目录生效） */
  static forGlobal(dataDir: string): MemoryStore {
    return new MemoryStore(dataDir, '', { key: GLOBAL_MEMORY_KEY, scope: 'global' })
  }

  /** 按桶 key 打开（管理面板编辑/删除/去重历史项目目录记忆用） */
  static forKey(dataDir: string, key: string, cwd = ''): MemoryStore {
    const clean = key.trim()
    if (!/^[a-z0-9_-]{3,32}$/i.test(clean)) throw new Error('无效的记忆分区 key')
    if (clean === GLOBAL_MEMORY_KEY) return MemoryStore.forGlobal(dataDir)
    return new MemoryStore(dataDir, cwd || dataDir, { key: clean, scope: 'project' })
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn)
    this.lock = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async readUnlocked(): Promise<MemoryItem[]> {
    let text = ''
    try {
      text = await readFile(this.file, 'utf8')
    } catch {
      return []
    }
    const out: MemoryItem[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const v = JSON.parse(line) as MemoryItem
        if (v && typeof v.id === 'string' && typeof v.text === 'string') {
          out.push({ ...v, scope: this.scope })
        }
      } catch {
        // 半个行（写到一半崩了）：跳过，不阻断
      }
    }
    return out
  }

  private async writeAllUnlocked(items: MemoryItem[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const body = items.map((i) => JSON.stringify(i)).join('\n')
    await writeFile(this.file, items.length ? `${body}\n` : '', 'utf8')
  }

  async all(): Promise<MemoryItem[]> {
    return this.readUnlocked()
  }

  /** 写入一条记忆；若与已有条目实质重复则自动合并（保留信息更全的一条并刷新时间） */
  async add(text: string, meta?: MemoryMetaInput): Promise<MemoryItem> {
    return this.withLock(async () => {
      const clean = text.trim()
      const cleanTags = meta?.tags?.map((t) => t.trim()).filter(Boolean).slice(0, 10)
      const cleanPaths = meta?.relatedPaths?.map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean).slice(0, 10)
      const category = meta?.category && MEMORY_CATEGORIES.includes(meta.category) ? meta.category : undefined
      const confidence =
        typeof meta?.confidence === 'number' && Number.isFinite(meta.confidence)
          ? Math.max(0, Math.min(1, meta.confidence))
          : undefined
      const expiresAt =
        typeof meta?.expiresAt === 'number' && Number.isFinite(meta.expiresAt) && meta.expiresAt > 0
          ? meta.expiresAt
          : undefined

      const existing = await this.readUnlocked()
      const dupIdx = existing.findIndex((it) => isDuplicateMemory(it.text, clean))
      if (dupIdx >= 0) {
        const prev = existing[dupIdx]!
        const mergedTags = [...new Set([...(prev.tags ?? []), ...(cleanTags ?? [])])].slice(0, 10)
        const mergedPaths = [...new Set([...(prev.relatedPaths ?? []), ...(cleanPaths ?? [])])].slice(0, 10)
        const merged: MemoryItem = {
          ...prev,
          text: clean.length >= prev.text.length ? clean : prev.text,
          at: Date.now(),
          cwd: this.scope === 'global' ? '' : prev.cwd || this.cwd,
          scope: this.scope,
          ...(category || prev.category ? { category: category ?? prev.category } : {}),
          ...(mergedTags.length ? { tags: mergedTags } : {}),
          ...(mergedPaths.length ? { relatedPaths: mergedPaths } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }
        existing.splice(dupIdx, 1)
        existing.push(merged)
        await this.writeAllUnlocked(existing)
        return merged
      }
      const item: MemoryItem = {
        id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        text: clean,
        at: Date.now(),
        cwd: this.cwd,
        scope: this.scope,
        ...(category ? { category } : {}),
        ...(cleanTags?.length ? { tags: cleanTags } : {}),
        ...(cleanPaths?.length ? { relatedPaths: cleanPaths } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      }
      await mkdir(dirname(this.file), { recursive: true })
      await appendFile(this.file, `${JSON.stringify(item)}\n`, 'utf8')
      return item
    })
  }

  /** 编辑指定 id 的记忆正文 */
  async update(id: string, text: string): Promise<MemoryItem | null> {
    const clean = text.trim()
    if (!clean) return null
    return this.withLock(async () => {
      const items = await this.readUnlocked()
      const idx = items.findIndex((i) => i.id === id)
      if (idx < 0) return null
      const next: MemoryItem = { ...items[idx]!, text: clean, at: Date.now() }
      items[idx] = next
      await this.writeAllUnlocked(items)
      return next
    })
  }

  /** 撤销/删除：返回真正删掉的 id（不存在的 id 静默忽略） */
  async remove(ids: string[]): Promise<string[]> {
    const drop = new Set(ids)
    if (!drop.size) return []
    return this.withLock(async () => {
      const items = await this.readUnlocked()
      const kept = items.filter((i) => !drop.has(i.id))
      const removed = items.filter((i) => drop.has(i.id)).map((i) => i.id)
      if (!removed.length) return []
      await this.writeAllUnlocked(kept)
      return removed
    })
  }

  /** 整理去重：清理历史累积的重复/高度重叠记忆，保留信息更全且更新的一条 */
  async dedupe(): Promise<{ removed: number; kept: number }> {
    return this.withLock(async () => {
      const items = await this.readUnlocked()
      if (items.length <= 1) return { removed: 0, kept: items.length }
      const kept: MemoryItem[] = []
      for (const cur of items) {
        const idx = kept.findIndex((k) => isDuplicateMemory(k.text, cur.text))
        if (idx >= 0) {
          const prev = kept[idx]!
          kept[idx] = {
            ...cur,
            text: cur.text.length >= prev.text.length ? cur.text : prev.text,
            at: Math.max(prev.at, cur.at),
          }
        } else {
          kept.push(cur)
        }
      }
      const removed = items.length - kept.length
      if (removed > 0) await this.writeAllUnlocked(kept)
      return { removed, kept: kept.length }
    })
  }
}

/** 扫描数据目录下的全部记忆桶：全局个人偏好置顶 + 当前工作目录次之 + 其余项目按最近更新时间倒序 */
export async function listAllMemoryBuckets(dataDir: string, currentCwd?: string): Promise<MemoryBucket[]> {
  const dir = join(dataDir, 'memory')
  const curKey = currentCwd ? memoryKey(currentCwd) : ''
  const map = new Map<string, MemoryBucket>()

  // 始终包含全局桶与当前工作目录桶（即使为空，方便用户直接手动添加）
  const globalStore = MemoryStore.forGlobal(dataDir)
  map.set(GLOBAL_MEMORY_KEY, {
    key: GLOBAL_MEMORY_KEY,
    scope: 'global',
    cwd: '',
    items: await globalStore.all(),
  })
  if (currentCwd && curKey) {
    const curStore = new MemoryStore(dataDir, currentCwd)
    map.set(curKey, {
      key: curKey,
      scope: 'project',
      cwd: resolve(currentCwd),
      items: await curStore.all(),
    })
  }

  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch {
    names = []
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const key = name.slice(0, -6)
    if (map.has(key) || !/^[a-z0-9_-]{3,32}$/i.test(key)) continue
    try {
      const store = MemoryStore.forKey(dataDir, key)
      const items = await store.all()
      if (!items.length) continue
      const inferredCwd = items.find((i) => i.cwd)?.cwd ?? ''
      map.set(key, { key, scope: 'project', cwd: inferredCwd, items })
    } catch {
      /* ignore */
    }
  }

  const buckets = [...map.values()]
  const latestAt = (b: MemoryBucket) => (b.items.length ? Math.max(...b.items.map((i) => i.at || 0)) : 0)
  buckets.sort((a, b) => {
    if (a.scope === 'global') return -1
    if (b.scope === 'global') return 1
    if (a.key === curKey) return -1
    if (b.key === curKey) return 1
    return latestAt(b) - latestAt(a)
  })
  return buckets
}

// ---------- 结构化混合检索（Node 22 原生 SQLite FTS5 + 中文 bi-gram + 路径加权 + 生命周期过滤） ----------

export interface MemorySearchOptions {
  path?: string
  category?: MemoryCategory
  limit?: number
  now?: number
}

export interface MemorySearchHit {
  item: MemoryItem
  score: number
}

/** 将中英文混合文本切分为适配 FTS5 的词元（中文拆 bi-gram，英文/数字保留词干） */
function tokenizeForFts(text: string): string {
  const clean = text.toLowerCase().trim()
  if (!clean) return ''
  const out: string[] = []
  const ascii = clean.match(/[a-z0-9_./-]+/g)
  if (ascii) out.push(...ascii)
  const cjkRuns = clean.match(/[\u4e00-\u9fff]+/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        out.push(run)
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          out.push(run.slice(i, i + 2))
        }
      }
    }
  }
  return out.join(' ')
}

const CATEGORY_BOOST: Record<MemoryCategory, number> = {
  gotcha: 1.35,
  architecture: 1.25,
  preference: 1.2,
  workflow: 1.15,
  fact: 1.0,
}

/**
 * 混合检索长期记忆：
 *   1. 自动过滤已过期（expiresAt < now）与不符 category 的条目；
 *   2. 优先使用 Node 22 原生 `node:sqlite` FTS5（中文 bi-gram + BM25）计算文本相关性，不可用时无缝回落词元重合评分；
 *   3. 叠加 tags 命中、relatedPaths 路径前缀命中、category 权重与时间新鲜度。
 */
export async function searchMemories(
  items: readonly MemoryItem[],
  query: string,
  opts: MemorySearchOptions = {},
): Promise<MemorySearchHit[]> {
  const now = opts.now ?? Date.now()
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10))
  const pathHint = (opts.path ?? '').trim().replace(/\\/g, '/').toLowerCase()
  const q = query.trim()

  const alive = items.filter((it) => {
    if (it.expiresAt && it.expiresAt < now) return false
    if (opts.category && it.category !== opts.category) return false
    return true
  })
  if (!alive.length) return []

  const textScores = new Map<string, number>()
  if (q) {
    const qTokens = tokenizeForFts(q).split(/\s+/).filter(Boolean)
    let usedSqlite = false
    if (qTokens.length) {
      try {
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(':memory:')
        try {
          db.exec('CREATE VIRTUAL TABLE mem_fts USING fts5(id UNINDEXED, body)')
          const ins = db.prepare('INSERT INTO mem_fts(id, body) VALUES (?, ?)')
          for (const it of alive) {
            const corpus = [it.text, ...(it.tags ?? []), ...(it.relatedPaths ?? [])].join(' ')
            ins.run(it.id, tokenizeForFts(corpus))
          }
          const matchExpr = qTokens
            .slice(0, 16)
            .map((t) => `"${t.replace(/"/g, '""')}"`)
            .join(' OR ')
          const rows = db
            .prepare('SELECT id, -bm25(mem_fts) AS rank FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rank DESC LIMIT 100')
            .all(matchExpr) as Array<{ id: string; rank: number }>
          for (const r of rows) {
            textScores.set(r.id, Math.max(0.5, Number(r.rank) + 1))
          }
          usedSqlite = true
        } finally {
          db.close()
        }
      } catch {
        usedSqlite = false
      }
    }

    if (!usedSqlite) {
      const qLower = q.toLowerCase()
      for (const it of alive) {
        const hay = [it.text, ...(it.tags ?? []), ...(it.relatedPaths ?? [])].join(' ').toLowerCase()
        let s = hay.includes(qLower) ? 4 : 0
        for (const tok of qTokens) {
          if (hay.includes(tok)) s += 1
        }
        if (s > 0) textScores.set(it.id, s)
      }
    }
  }

  const hits: MemorySearchHit[] = []
  for (const it of alive) {
    const baseText = q ? (textScores.get(it.id) ?? 0) : 1
    let pathBoost = 0
    if (pathHint && it.relatedPaths?.length) {
      for (const rp of it.relatedPaths) {
        const normRp = rp.replace(/\\/g, '/').toLowerCase()
        if (normRp && (pathHint.includes(normRp) || normRp.includes(pathHint))) {
          pathBoost = Math.max(pathBoost, 3.0)
        }
      }
    }
    if (q && baseText <= 0 && pathBoost <= 0) continue

    const catBoost = CATEGORY_BOOST[it.category ?? 'fact'] ?? 1.0
    const ageDays = Math.max(0, (now - (it.lastUsedAt ?? it.at ?? now)) / 86_400_000)
    const recency = 1 / (1 + ageDays / 60)
    const conf = it.confidence ?? 1.0
    const score = (baseText + pathBoost) * catBoost * conf * (0.7 + 0.3 * recency)
    hits.push({ item: it, score })
  }

  hits.sort((a, b) => b.score - a.score || (b.item.at ?? 0) - (a.item.at ?? 0))
  return hits.slice(0, limit)
}
