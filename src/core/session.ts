/**
 * Session：append-only JSONL 事件日志 + 模型历史投影。
 *
 * 布局：
 *   <data>/sessions/<id>/session.jsonl
 *
 * 为什么不写数据库：一个会话一个文件，崩溃最多丢最后一行；拷走即备份；
 * 审计库只是投影，随时可由这些 jsonl 重建（见 core/audit.ts rebuild）。
 */

import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { EventInput, SessionEvent } from './events.ts'
import type { ImagePart, LlmMessage } from './types.ts'
import { collectPrunedToolMap, frameCompactedSummary } from './compact.ts'
import { detectImageMime } from './image.ts'

/**
 * 缺结果的工具调用补这句：会话里只要有一条 assistant(tool_calls) 没有对应 tool 消息，
 * 之后每一次请求都会被服务端 400 拒掉（「must be followed by tool messages」），
 * 会话等于永久报废。投影时补一条占位，模型能看懂「那次调用没结果」，可以重来。
 */
const MISSING_TOOL_RESULT = '[中断] 这次工具调用没有执行完（进程中断、窗口被关或用户中止），结果已丢失。需要就重新调用一次。'

/** deriveMessages 图片 base64 LRU 缓存：按 path + mtimeMs + size 命中，并做真实魔数校验防止损坏图锁死会话 */
const IMAGE_B64_CACHE_LIMIT = 48
const imageB64Cache = new Map<string, { mtimeMs: number; size: number; part: ImagePart | null }>()
function readImageBase64Cached(path: string): ImagePart | null {
  try {
    const st = statSync(path)
    const hit = imageB64Cache.get(path)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      imageB64Cache.delete(path)
      imageB64Cache.set(path, hit)
      return hit.part
    }
    const buf = readFileSync(path)
    const mime = detectImageMime(buf)
    const part: ImagePart | null = mime ? { mime, dataBase64: buf.toString('base64') } : null
    imageB64Cache.delete(path)
    imageB64Cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, part })
    if (imageB64Cache.size > IMAGE_B64_CACHE_LIMIT) {
      const oldest = imageB64Cache.keys().next().value
      if (oldest !== undefined) imageB64Cache.delete(oldest)
    }
    return part
  } catch {
    return null
  }
}

/** 会话元信息：不进入 session.jsonl，避免污染模型历史投影 */
export interface SessionMeta {
  /** 自定义标题；空/缺省 = 用首条用户消息自动生成 */
  title?: string
  /** 分组名；空/缺省 = 未分组 */
  group?: string
  /** 这个会话的工作目录：切会话时工具根跟着它走（缺省 = 启动时的工作目录） */
  cwd?: string
  /** 这个会话独立的供应商 id（只对本对话生效；缺省 = 沿用全局默认设置） */
  providerId?: string
  /** 这个会话独立的模型名（只对本对话生效；缺省 = 沿用全局默认设置） */
  model?: string
  /** 这个会话独立的思考等级（只对本对话生效；缺省 = 沿用全局默认设置） */
  reasoning?: 'auto' | 'low' | 'medium' | 'high'
  /** 若使用本机 Codex CLI，记录对应的 Codex thread_id 供多轮 resume */
  codexThreadId?: string
  /** 若使用本机 Antigravity CLI (agy)，记录对应的 conversation_id 供多轮 resume */
  agyConversationId?: string
  /** 最近一轮由哪种外部执行器（codex-cli / agy-cli）处理；用于识别「HTTP ↔ CLI / CLI ↔ CLI」中途切换供应商 */
  externalStyle?: string
  /** 分叉来源会话 id（从历史轮次 fork 时记录） */
  parentSession?: string
  /** 从来源会话的第几轮分叉 */
  forkedFromTurn?: number
}

/** id 会直接拼进路径，所有对外接 id 的入口都得先过这道 */
function assertSessionId(id: string): void {
  if (!/^s-[a-z0-9]+-[a-z0-9]+$/.test(id)) throw new Error(`非法会话 id：${id}`)
}

/** 一轮的事件区间：给界面按轮懒渲染用（先画一行轮摘要，滚到跟前再补细节） */
export interface SessionTurnRange {
  turn: number
  /** 含 turn/start，到下一个 turn/start 为止（最后一个到文件尾） */
  from: number
  to: number
  /** 这一轮的第一句人话：用户消息，没有就取助手正文，用于摘要行 */
  label: string
  /** 这一轮里的工具调用次数 */
  tools: number
  at: number
}

/**
 * 会话索引：sessions/<id>/index.json。
 *
 * 为什么要有它：list() 只要标题 / 轮数 / 时间，却得把每个会话的 jsonl 整份读进来解析
 * （181 个会话冷启动实测 168ms，用户点开会话列表就在干等）。索引在写入时顺手维护，
 * 列表页只读这一份小文件。
 *
 * size / mtimeMs / metaSig 是 jsonl 与 meta.json 的指纹：对不上说明索引过期
 * （手工改过日志、旧版本写的会话），回退到全量解析并重建，绝不拿过期数据糊弄界面。
 */
export interface SessionIndex {
  v: 2
  size: number
  mtimeMs: number
  metaSig: string
  title: string
  group: string
  cwd?: string
  updatedAt: number
  turns: number
  visible: boolean
  /** 每个 user/message 在 events 里的下标（左侧提问索引用它） */
  questions: number[]
  /** 每轮的事件区间，供界面按轮懒渲染 */
  outline: SessionTurnRange[]
  /** 最后一条助手正文的开头，骨架屏和列表预览用，不必读全文 */
  lastText: string
  /** 首条用户消息原文（自动标题从它来，改标题时不必重读 jsonl） */
  firstUser: string
  /** 每个事件的 JSON 字节长度：history-slice 按字节切时不用逐条 stringify */
  byteLens: number[]
}

/** 摘要行里的一句话：压空白 + 截断 */
function squash(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 自动标题：首条用户消息压成一行，超长截断 */
function autoTitle(firstUser: string): string {
  const t = firstUser.replace(/\s+/g, ' ').trim()
  if (!t) return '新对话'
  return t.length > 48 ? `${t.slice(0, 48)}…` : t
}

/** 归属目录：优先 meta.json 里的 cwd（用户切换目录后会更新），兜底取首条 session/start 的 cwd */
function sessionCwd(events: SessionEvent[], meta: SessionMeta): string {
  const fromMeta = (meta.cwd ?? '').trim()
  if (fromMeta) return fromMeta
  for (const e of events) {
    if (e.kind === 'session/start' && e.cwd) return e.cwd.trim()
  }
  return ''
}

const INDEX_FILE = 'index.json'

/** 由事件数组重算索引（不含指纹部分，调用方补） */
function buildIndexParts(
  events: SessionEvent[],
  meta: SessionMeta,
): Omit<SessionIndex, 'v' | 'size' | 'mtimeMs' | 'metaSig'> {
  const questions: number[] = []
  const outline: SessionTurnRange[] = []
  const byteLens: number[] = []
  let cur: SessionTurnRange | null = null
  let lastText = ''
  let firstUser = ''
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    byteLens.push(Buffer.byteLength(JSON.stringify(e), 'utf8'))
    if (e.kind === 'user/message') {
      questions.push(i)
      if (!firstUser) firstUser = e.text
    }
    if (e.kind === 'turn/start') {
      if (cur) {
        cur.to = i
        outline.push(cur)
      }
      cur = { turn: e.turn, from: i, to: events.length, label: '', tools: 0, at: e.at }
    }
    if (cur) {
      if (e.kind === 'user/message' && !cur.label) cur.label = squash(e.text, 60)
      else if (e.kind === 'assistant/message' && !cur.label && e.text.trim()) cur.label = squash(e.text, 60)
      if (e.kind === 'tool/call') cur.tools++
    }
    if (e.kind === 'assistant/message' && e.text.trim()) lastText = squash(e.text, 80)
  }
  if (cur) outline.push(cur)
  const last = events.length ? events[events.length - 1]! : null
  const custom = (meta.title ?? '').trim()
  const cwd = sessionCwd(events, meta)
  return {
    title: custom || autoTitle(firstUser),
    group: (meta.group ?? '').trim(),
    cwd,
    updatedAt: last ? last.at : 0,
    turns: outline.length,
    // 只有 session/start 的空会话不进列表（删掉当前会话后 host 会立刻新建一个空会话接着用）
    visible: events.some((e) => e.kind === 'user/message') || Boolean(custom) || Boolean((meta.group ?? '').trim()),
    questions,
    outline,
    lastText,
    firstUser,
    byteLens,
  }
}

async function readIndexFile(dir: string): Promise<SessionIndex | null> {
  try {
    const v = JSON.parse(await readFile(join(dir, INDEX_FILE), 'utf8')) as SessionIndex
    return v && v.v === 2 && Array.isArray(v.byteLens) && typeof v.cwd === 'string' ? v : null
  } catch {
    return null
  }
}

/** 写索引：先写临时文件再改名，半个索引文件比没有还糟 */
async function writeIndexFile(dir: string, idx: SessionIndex): Promise<void> {
  const p = join(dir, INDEX_FILE)
  await writeFile(`${p}.tmp`, JSON.stringify(idx), 'utf8')
  await rename(`${p}.tmp`, p)
}

const summaryCache = new Map<
  string,
  {
    jsonl: { mtimeMs: number; size: number }
    meta: { mtimeMs: number; size: number } | null
    title: string
    group: string
    cwd: string
    updatedAt: number
    turns: number
    /** 有内容才进列表：空壳会话（只写了 session/start，或干脆还没落盘）不算一"条"对话 */
    visible: boolean
  }
>()

async function statOrNull(p: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const s = await stat(p)
    return { mtimeMs: s.mtimeMs, size: s.size }
  } catch {
    return null
  }
}

async function readMeta(dir: string): Promise<SessionMeta> {
  try {
    const raw = await readFile(join(dir, 'meta.json'), 'utf8')
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' ? (v as SessionMeta) : {}
  } catch {
    // 没有 meta.json 是常态（老会话、新建会话），不是错误
    return {}
  }
}

export function newSessionId(now = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 6)
  return `s-${now.toString(36)}-${rand}`
}

export class Session {
  readonly id: string
  readonly dir: string
  readonly file: string
  events: SessionEvent[]
  meta: SessionMeta
  /** 事件落盘后的旁路（UI 读模型用）：只做投影，不改会话语义 */
  onAppend?: (event: SessionEvent) => void
  private seq: number
  /** 索引缓存：append 时增量维护、节流落盘；open/create 后建一次 */
  private idx: SessionIndex | null = null
  private idxTimer: ReturnType<typeof setTimeout> | null = null
  private idxDirty = false
  private dirEnsured = false
  /** 增量维护的轻量统计与游标：避免 runTurn / syncAudit / estimateCurrentContextTokens 每步全表扫描 */
  private _indexedLen = 0
  private _userMessageCount = 0
  private _turnCount = 0
  private _maxTurn = 0
  private _firstUserText: string | null = null
  private _lastUsageIdx = -1
  private _lastSummaryIdx = -1
  private _lastMutationIdx = -1
  private _prevSummarySeq = 0

  private constructor(id: string, dir: string, events: SessionEvent[], meta: SessionMeta) {
    this.id = id
    this.dir = dir
    this.file = join(dir, 'session.jsonl')
    this.events = events
    this.meta = meta
    this.seq = events.length ? events[events.length - 1]!.seq : 0
    this.syncCounters()
  }

  private trackEvent(e: SessionEvent, idx: number): void {
    if (e.kind === 'user/message') {
      this._userMessageCount++
      if (this._firstUserText === null) this._firstUserText = e.text
    } else if (e.kind === 'turn/start') {
      this._turnCount++
      if (e.turn > this._maxTurn) this._maxTurn = e.turn
    } else if (e.kind === 'llm/usage') {
      this._lastUsageIdx = idx
    } else if (e.kind === 'compaction/summary') {
      this._lastSummaryIdx = idx
      this._lastMutationIdx = idx
      if (e.throughSeq > this._prevSummarySeq) this._prevSummarySeq = e.throughSeq
    } else if (e.kind === 'compaction/prune') {
      this._lastMutationIdx = idx
    }
  }

  private syncCounters(): void {
    const len = this.events.length
    if (len === this._indexedLen) return
    if (len < this._indexedLen) {
      this._indexedLen = 0
      this._userMessageCount = 0
      this._turnCount = 0
      this._maxTurn = 0
      this._firstUserText = null
      this._lastUsageIdx = -1
      this._lastSummaryIdx = -1
      this._lastMutationIdx = -1
      this._prevSummarySeq = 0
    }
    for (let i = this._indexedLen; i < len; i++) {
      this.trackEvent(this.events[i]!, i)
    }
    this._indexedLen = len
  }

  static async create(
    dataDir: string,
    meta: { cwd: string; model: string; baseURL: string; mode: string; version: string },
  ): Promise<Session> {
    const id = newSessionId()
    const dir = join(dataDir, 'sessions', id)
    await mkdir(dir, { recursive: true })
    const session = new Session(id, dir, [], { cwd: meta.cwd })
    await session.append({ kind: 'session/start', id, ...meta })
    // 工作目录另存一份到 meta.json：切会话时只读这个小文件就能恢复工具根，
    // 不必为了拿一个路径把整份 session.jsonl 解析一遍
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(session.meta, null, 2)}\n`, 'utf8')
    await session.saveIndex()
    return session
  }

  static async open(dataDir: string, id: string): Promise<Session> {
    const dir = join(dataDir, 'sessions', id)
    const file = join(dir, 'session.jsonl')
    const text = await readFile(file, 'utf8')
    const events: SessionEvent[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line) as SessionEvent)
      } catch {
        // 崩溃留下的半行：忽略，不阻断恢复
      }
    }
    const s = new Session(id, dir, events, await readMeta(dir))
    // 打开时顺手建一次索引：下次 list() 只读 index.json，不用再把整份 jsonl 解析一遍
    await s.saveIndex()
    return s
  }

  /** 最近一个会话（按 session.jsonl 的 mtime） */
  static async latest(dataDir: string): Promise<Session | null> {
    const root = join(dataDir, 'sessions')
    const ids = await readdir(root).catch(() => [] as string[])
    let best: { id: string; mtime: number } | null = null
    for (const id of ids) {
      try {
        const s = await stat(join(root, id, 'session.jsonl'))
        if (!best || s.mtimeMs > best.mtime) best = { id, mtime: s.mtimeMs }
      } catch {
        /* 空目录 */
      }
    }
    return best ? Session.open(dataDir, best.id) : null
  }

  static async list(
    dataDir: string,
  ): Promise<Array<{ id: string; title: string; group: string; cwd: string; updatedAt: number; turns: number }>> {
    const root = join(dataDir, 'sessions')
    const ids = await readdir(root).catch(() => [] as string[])
    const out: Array<{ id: string; title: string; group: string; cwd: string; updatedAt: number; turns: number }> = []
    for (const id of ids) {
      try {
        const dir = join(root, id)
        const jsonl = await statOrNull(join(dir, 'session.jsonl'))
        if (!jsonl) continue
        const meta = await statOrNull(join(dir, 'meta.json'))
        const hit = summaryCache.get(id)
        const sameJsonl =
          hit && hit.jsonl.mtimeMs === jsonl.mtimeMs && hit.jsonl.size === jsonl.size
        const sameMeta =
          hit &&
          ((hit.meta === null && meta === null) ||
            (hit.meta !== null && meta !== null && hit.meta.mtimeMs === meta.mtimeMs && hit.meta.size === meta.size))
        if (hit && sameJsonl && sameMeta) {
          if (hit.visible) {
            out.push({ id, title: hit.title, group: hit.group, cwd: hit.cwd, updatedAt: hit.updatedAt, turns: hit.turns })
          }
          continue
        }
        // 进程内没缓存：先看落盘的 index.json（跨进程、冷启动也快）
        const metaSig = meta ? `${meta.size}:${meta.mtimeMs}` : 'none'
        const idx = await readIndexFile(dir)
        if (idx && idx.size === jsonl.size && idx.mtimeMs === jsonl.mtimeMs && idx.metaSig === metaSig) {
          const cwd = (idx.cwd ?? '').trim()
          summaryCache.set(id, {
            jsonl,
            meta,
            title: idx.title,
            group: idx.group,
            cwd,
            updatedAt: idx.updatedAt,
            turns: idx.turns,
            visible: idx.visible,
          })
          if (idx.visible) {
            out.push({ id, title: idx.title, group: idx.group, cwd, updatedAt: idx.updatedAt, turns: idx.turns })
          }
          continue
        }
        const s = await Session.open(dataDir, id)
        const item = {
          id,
          title: s.title(),
          group: (s.meta.group ?? '').trim(),
          cwd: sessionCwd(s.events, s.meta),
          updatedAt: s.events.length ? s.events[s.events.length - 1]!.at : 0,
          turns: s.events.filter((e) => e.kind === 'turn/start').length,
        }
        // 只有 session/start 的空会话不进列表：删掉当前会话后 host 会立刻新建一个空会话接着用，
        // 要是它也占一行，界面上就变成"删掉一个新对话、又冒出一个新对话"。
        // 给了标题/分组的（老数据、手工 meta.json）仍然留着，免得把用户明确命名过的会话藏起来。
        const visible =
          s.events.some((e) => e.kind === 'user/message') || Boolean((s.meta.title ?? '').trim()) || Boolean(item.group)
        summaryCache.set(id, {
          jsonl,
          meta,
          title: item.title,
          group: item.group,
          cwd: item.cwd,
          updatedAt: item.updatedAt,
          turns: item.turns,
          visible,
        })
        if (visible) out.push(item)
      } catch {
        /* 忽略损坏会话 */
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 删除会话：连同它的 checkpoint 一起删。
   * 只删 checkpoints 会留下悬空引用（undo 指向已经不存在的会话），只删会话则留一堆垃圾。
   */
  static async remove(dataDir: string, id: string): Promise<void> {
    assertSessionId(id)
    const dir = join(dataDir, 'sessions', id)
    // 先摘掉 session.jsonl：内存里可能还有该会话实例挂着 800ms 的索引落盘定时器
    // （append 后 scheduleIndexSave），saveIndex() 会先 stat 这个文件，文件不在就直接返回，
    // 否则它会在 rm 递归删目录的当口写出 index.json.tmp，Windows 上 rmdir 就会报 ENOTEMPTY
    await rm(join(dir, 'session.jsonl'), { force: true }).catch(() => undefined)
    // Windows 上目录里刚有文件被删/被杀软扫描时 rm 可能短暂 ENOTEMPTY/EBUSY，重试几次再放弃
    const opts = { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }
    await rm(dir, opts)
    await rm(join(dataDir, 'ckpt', id), opts)
    // 附件也归会话：留着就是孤儿文件，用户还会以为"删干净了"
    await rm(join(dataDir, 'files', id), opts)
  }

  /**
   * 从已有会话的指定轮次（含该轮完整事件）分叉出一个新会话。
   * 省略 upToTurn 时复制整个会话；原会话日志完全不动。
   */
  static async fork(dataDir: string, sourceId: string, upToTurn?: number): Promise<Session> {
    assertSessionId(sourceId)
    const src = await Session.open(dataDir, sourceId)
    let cut = src.events.length
    if (typeof upToTurn === 'number' && upToTurn > 0) {
      const startIdx = src.events.findIndex((e) => e.kind === 'turn/start' && e.turn === upToTurn)
      if (startIdx >= 0) {
        cut = src.events.length
        for (let i = startIdx + 1; i < src.events.length; i++) {
          if (src.events[i]!.kind === 'turn/start') {
            cut = i
            break
          }
        }
      }
    }
    const newId = newSessionId()
    const dir = join(dataDir, 'sessions', newId)
    await mkdir(dir, { recursive: true })
    const prefix = src.events.slice(0, cut)
    // 附件目录按会话隔离：不分叉的话旧路径指向原会话，删掉原会话后分叉会话的图片就静默消失。
    // 复制整份 files/<src> 到 files/<newId>，并把事件里记录的绝对路径改写到新目录。
    const srcFiles = join(dataDir, 'files', sourceId)
    const dstFiles = join(dataDir, 'files', newId)
    const filesCopied = await cp(srcFiles, dstFiles, { recursive: true }).then(() => true).catch(() => false)
    const rebasePath = (p: string): string =>
      filesCopied && (p === srcFiles || p.startsWith(`${srcFiles}${sep}`)) ? dstFiles + p.slice(srcFiles.length) : p
    const copied: SessionEvent[] = []
    let seq = 0
    for (const ev of prefix) {
      seq++
      if (ev.kind === 'session/start') {
        copied.push({ ...ev, seq, id: newId })
      } else if (ev.kind === 'user/message' && ev.files?.length) {
        copied.push({ ...ev, seq, files: ev.files.map((f) => ({ ...f, path: rebasePath(f.path) })) })
      } else if (ev.kind === 'tool/result' && ev.images?.length) {
        copied.push({ ...ev, seq, images: ev.images.map((img) => ({ ...img, path: rebasePath(img.path) })) })
      } else {
        copied.push({ ...ev, seq })
      }
    }
    // 撤销快照同样按会话 id 存放：不复制的话分叉会话点撤销永远提示「没有可撤销改动」。
    // 指定了 upToTurn 时只保留该轮及之前的快照（分叉后的历史里没有后面的轮次）。
    const srcCkpt = join(dataDir, 'ckpt', sourceId)
    const dstCkpt = join(dataDir, 'ckpt', newId)
    const ckptCopied = await cp(srcCkpt, dstCkpt, { recursive: true }).then(() => true).catch(() => false)
    if (ckptCopied && typeof upToTurn === 'number' && upToTurn > 0) {
      const dirs = await readdir(dstCkpt).catch(() => [] as string[])
      for (const d of dirs) {
        const turn = Number(d.split('-')[0])
        if (Number.isFinite(turn) && turn > upToTurn) {
          await rm(join(dstCkpt, d), { recursive: true, force: true }).catch(() => undefined)
        }
      }
    }
    const rawTitle = src.title()
    const suffix = typeof upToTurn === 'number' && upToTurn > 0 ? ` (第${upToTurn}轮分支)` : ' (分支)'
    const nextMeta: SessionMeta = {
      ...(src.meta.cwd ? { cwd: src.meta.cwd } : {}),
      ...(src.meta.group ? { group: src.meta.group } : {}),
      ...(src.meta.providerId ? { providerId: src.meta.providerId } : {}),
      ...(src.meta.model ? { model: src.meta.model } : {}),
      ...(src.meta.reasoning ? { reasoning: src.meta.reasoning } : {}),
      title: rawTitle.endsWith('分支)') ? rawTitle : `${rawTitle}${suffix}`,
      parentSession: sourceId,
      ...(typeof upToTurn === 'number' && upToTurn > 0 ? { forkedFromTurn: upToTurn } : {}),
    }
    const file = join(dir, 'session.jsonl')
    const body = copied.map((e) => JSON.stringify(e)).join('\n')
    await writeFile(file, body ? `${body}\n` : '', 'utf8')
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(nextMeta, null, 2)}\n`, 'utf8')
    const forked = new Session(newId, dir, copied, nextMeta)
    await forked.saveIndex()
    return forked
  }

  /**
   * 改标题 / 分组：写 sessions/<id>/meta.json。
   * 没传的字段保持原样；传空串表示清掉（回到自动标题 / 未分组）。
   */
  static async setMeta(dataDir: string, id: string, patch: SessionMeta): Promise<SessionMeta> {
    assertSessionId(id)
    const dir = join(dataDir, 'sessions', id)
    const next: SessionMeta = { ...(await readMeta(dir)) }
    if (patch.title !== undefined) {
      const t = patch.title.trim()
      if (t) next.title = t
      else delete next.title
    }
    if (patch.group !== undefined) {
      const g = patch.group.trim()
      if (g) next.group = g
      else delete next.group
    }
    if (patch.cwd !== undefined) {
      const c = patch.cwd.trim()
      if (c) next.cwd = c
      else delete next.cwd
    }
    if (patch.providerId !== undefined) {
      const pid = patch.providerId.trim()
      if (pid) next.providerId = pid
      else delete next.providerId
    }
    if (patch.model !== undefined) {
      const m = patch.model.trim()
      if (m) next.model = m
      else delete next.model
    }
    if (patch.reasoning !== undefined) {
      const r = patch.reasoning
      if (r === 'auto' || r === 'low' || r === 'medium' || r === 'high') next.reasoning = r
      else delete next.reasoning
    }
    if (patch.codexThreadId !== undefined) {
      const tid = patch.codexThreadId.trim()
      if (tid) next.codexThreadId = tid
      else delete next.codexThreadId
    }
    if (patch.agyConversationId !== undefined) {
      const cid = patch.agyConversationId.trim()
      if (cid) next.agyConversationId = cid
      else delete next.agyConversationId
    }
    if (patch.externalStyle !== undefined) {
      const st = patch.externalStyle.trim()
      if (st) next.externalStyle = st
      else delete next.externalStyle
    }
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    // 索引里的标题 / 分组跟着改：否则列表页要等下一次全量解析才看得到新名字
    const idx = await readIndexFile(dir)
    if (idx) {
      const custom = (next.title ?? '').trim()
      idx.title = custom || autoTitle(idx.firstUser ?? '')
      idx.group = (next.group ?? '').trim()
      if (next.cwd) idx.cwd = next.cwd
      else if (patch.cwd !== undefined) idx.cwd = ''
      idx.visible = idx.questions.length > 0 || Boolean(custom) || Boolean(idx.group)
      const mst = await statOrNull(join(dir, 'meta.json'))
      idx.metaSig = mst ? `${mst.size}:${mst.mtimeMs}` : 'none'
      try {
        await writeIndexFile(dir, idx)
      } catch {
        /* 写不进去就等下次 list 重建 */
      }
    }
    return next
  }

  async append(payload: EventInput): Promise<SessionEvent> {
    const event = { seq: this.seq + 1, at: Date.now(), ...payload } as SessionEvent
    this.seq = event.seq
    this.events.push(event)
    if (this._indexedLen === this.events.length - 1) {
      this.trackEvent(event, this._indexedLen)
      this._indexedLen = this.events.length
    } else {
      this.syncCounters()
    }
    if (!this.dirEnsured) {
      await mkdir(dirname(this.file), { recursive: true })
      this.dirEnsured = true
    }
    const body = JSON.stringify(event)
    await appendFile(this.file, `${body}\n`, 'utf8')
    this.touchIndex(event, Buffer.byteLength(body, 'utf8'))
    this.onAppend?.(event)
    return event
  }

  /**
   * append 之后增量维护索引：只改这一条事件影响到的几个字段。
   * 流式输出时 append 很密集（每个增量一个事件），每次都重算全表会把写日得拖成 O(n²)。
   */
  private touchIndex(event: SessionEvent, bytes: number): void {
    if (!this.idx) {
      // 首次 append（新建会话）：先按「这条事件之前」的事件建索引，再把这条并进去。
      // 拿 this.events 全量建的话这条会被算两次（byteLens 多一条，history-slice 按字节切就错位）。
      this.idx = { v: 2, size: 0, mtimeMs: 0, metaSig: '', ...buildIndexParts(this.events.slice(0, -1), this.meta) }
    }
    const idx = this.idx
    idx.byteLens.push(bytes)
    idx.updatedAt = event.at
    const custom = (this.meta.title ?? '').trim()
    if (event.kind === 'user/message') {
      idx.questions.push(this.events.length - 1)
      if (!idx.firstUser) idx.firstUser = event.text
    }
    if (event.kind === 'turn/start') {
      const prev = idx.outline[idx.outline.length - 1]
      if (prev && prev.to === this.events.length - 1) prev.to = this.events.length
      idx.outline.push({ turn: event.turn, from: this.events.length - 1, to: this.events.length, label: '', tools: 0, at: event.at })
      idx.turns = idx.outline.length
    }
    const cur = idx.outline[idx.outline.length - 1]
    if (cur) {
      if (event.kind === 'user/message' && !cur.label) cur.label = squash(event.text, 60)
      else if (event.kind === 'assistant/message' && !cur.label && event.text.trim()) cur.label = squash(event.text, 60)
      if (event.kind === 'tool/call') cur.tools++
    }
    if (event.kind === 'assistant/message' && event.text.trim()) idx.lastText = squash(event.text, 80)
    idx.title = custom || autoTitle(idx.firstUser)
    idx.visible = idx.questions.length > 0 || Boolean(custom) || Boolean(idx.group)
    this.idxDirty = true
    this.scheduleIndexSave()
  }

  /** 索引落盘节流：流式输出时每条事件写一次 index.json 是白费 IO，攒 800ms 写一次 */
  private scheduleIndexSave(): void {
    if (this.idxTimer) return
    this.idxTimer = setTimeout(() => {
      this.idxTimer = null
      void this.saveIndex()
    }, 800)
    this.idxTimer.unref?.()
  }

  /** 把节流中的索引立刻落盘（进程退出、切会话前调） */
  async flushIndex(): Promise<void> {
    if (this.idxTimer) {
      clearTimeout(this.idxTimer)
      this.idxTimer = null
    }
    if (this.idxDirty) await this.saveIndex()
  }

  /** 轮区间：界面先画轮摘要行，滚到跟前再展开细节 */
  outline(): SessionTurnRange[] {
    if (this.idx) return this.idx.outline
    return buildIndexParts(this.events, this.meta).outline
  }

  /** 每个事件的 JSON 字节数（不含换行）：history-slice 按字节切时不用逐条 stringify */
  eventBytes(): number[] {
    if (this.idx) return this.idx.byteLens
    return this.events.map((e) => Buffer.byteLength(JSON.stringify(e), 'utf8'))
  }

  private async saveIndex(): Promise<void> {
    const st = await statOrNull(this.file)
    if (!st) return
    const mst = await statOrNull(join(this.dir, 'meta.json'))
    const parts = this.idx ?? buildIndexParts(this.events, this.meta)
    // 以磁盘上的 meta.json 为准：setMeta() 是静态方法，改不到内存里这个实例的 this.meta；
    // 它写完之后这边排队中的定时落盘如果拿旧内存覆盖回去，index.json 里的自定义标题
    // 会被悄悄改回自动标题（list() 之后就读到旧名字）
    const metaNow = await readMeta(this.dir)
    this.meta = metaNow
    const custom = (metaNow.title ?? '').trim()
    const group = (metaNow.group ?? '').trim()
    const cwd = sessionCwd(this.events, metaNow)
    const next: SessionIndex = {
      ...parts,
      v: 2,
      title: custom || autoTitle(parts.firstUser ?? ''),
      group,
      cwd,
      visible: parts.questions.length > 0 || Boolean(custom) || Boolean(group),
      size: st.size,
      mtimeMs: st.mtimeMs,
      metaSig: mst ? `${mst.size}:${mst.mtimeMs}` : 'none',
    }
    this.idx = next
    this.idxDirty = false
    try {
      await writeIndexFile(this.dir, next)
    } catch {
      // 索引写不进去不影响主流程：下次 list() 会回退到全量解析并重建
    }
  }

  get lastSeq(): number {
    return this.seq
  }

  get userMessageCount(): number {
    this.syncCounters()
    return this._userMessageCount
  }

  get turnCount(): number {
    this.syncCounters()
    return this._turnCount
  }

  get contextMarkers(): { lastUsageIdx: number; lastSummaryIdx: number; lastMutationIdx: number; prevSummarySeq: number } {
    this.syncCounters()
    return {
      lastUsageIdx: this._lastUsageIdx,
      lastSummaryIdx: this._lastSummaryIdx,
      lastMutationIdx: this._lastMutationIdx,
      prevSummarySeq: this._prevSummarySeq,
    }
  }

  title(): string {
    const custom = (this.meta.title ?? '').trim()
    if (custom) return custom
    this.syncCounters()
    if (this._firstUserText === null) return '新对话'
    const t = this._firstUserText.replace(/\s+/g, ' ').trim()
    return t.length > 48 ? `${t.slice(0, 48)}…` : t || '新对话'
  }

  nextTurn(): number {
    this.syncCounters()
    return this._maxTurn + 1
  }

  /**
   * 模型历史：只由持久事件投影，绝不额外拼装。
   *
   * 工具产出的截图（tool/result.images）会被投影成紧跟这批工具结果之后的一条 user 消息：
   * tool 消息只能放文本，图片得单独给；但又不能插在 tool_calls → tool 中间（顺序一乱模型就串台），
   * 所以先攒着，等下一批 tool/result 结束才 flush。
   * vision === false 时只给路径、不读 base64（给不支持看图的模型时不能硬塞图片）。
   */
  deriveMessages(opts: { vision?: boolean; throughSeq?: number } = {}): LlmMessage[] {
    const out: LlmMessage[] = []
    const maxSeq = opts.throughSeq
    // 查找最新的持久化压缩检查点：覆盖 seq <= throughSeq 的早期事件
    let lastSummary: Extract<SessionEvent, { kind: 'compaction/summary' }> | undefined
    let lastSnapshotBeforeSummary: Extract<SessionEvent, { kind: 'context/snapshot' }> | undefined
    let hasSnapshotAfterSummary = false
    for (const e of this.events) {
      // 只认 throughSeq 上界以内的摘要（与下方 snapshot 的过滤口径一致）
      if (e.kind === 'compaction/summary' && (maxSeq === undefined || e.seq <= maxSeq)) lastSummary = e
    }
    if (lastSummary) {
      for (const e of this.events) {
        if (e.kind !== 'context/snapshot') continue
        if (e.seq <= lastSummary.throughSeq) lastSnapshotBeforeSummary = e
        else if (maxSeq === undefined || e.seq <= maxSeq) hasSnapshotAfterSummary = true
      }
      if (lastSnapshotBeforeSummary && !hasSnapshotAfterSummary) {
        out.push({ role: 'user', content: lastSnapshotBeforeSummary.text })
      }
      out.push({ role: 'user', content: frameCompactedSummary(lastSummary.summary, lastSummary.coveredTurns) })
    }
    const minSeq = lastSummary ? lastSummary.throughSeq : 0
    const prunedToolMap = collectPrunedToolMap(this.events, minSeq)
    const pendingPaths: string[] = []
    const pendingImages: ImagePart[] = []
    const stepInterjections: LlmMessage[] = []
    let inStep = false
    const flushShots = (): void => {
      if (!pendingPaths.length) return
      const paths = pendingPaths.splice(0).join('、')
      const images = pendingImages.splice(0)
      out.push({
        role: 'user',
        content: images.length
          ? `[截图] 上面工具产出的图片（${paths}）。`
          : opts.vision === false
            ? `[截图] 已存到 ${paths}（设置里关掉了看图，图片没有发给模型）。`
            : `[截图] 路径 ${paths}（图片文件已丢失、损坏或格式不受支持，已跳过发送）。`,
        ...(images.length ? { images } : {}),
      })
    }
    const flushStepInterjections = (): void => {
      if (!stepInterjections.length) return
      flushShots()
      out.push(...stepInterjections.splice(0))
    }
    for (const e of this.events) {
      if (e.seq <= minSeq) continue
      if (maxSeq !== undefined && e.seq > maxSeq) break
      if (e.kind === 'compaction/summary' || e.kind === 'compaction/prune') continue
      if (e.kind === 'step/start') {
        if (inStep) flushStepInterjections()
        inStep = true
        continue
      }
      if (e.kind === 'step/end' || e.kind === 'turn/end' || e.kind === 'turn/start') {
        inStep = false
        flushStepInterjections()
        continue
      }
      if (e.kind === 'tool/result') {
        const pruned = prunedToolMap.get(e.seq)
        const baseText = pruned ?? e.content
        const spillSuffix =
          e.truncated && !baseText.includes('完整内容见')
            ? `\n[输出已截断，完整内容见 ${e.spill ?? 'spill 文件'}]`
            : ''
        out.push({
          role: 'tool',
          toolCallId: e.callId,
          content: `${baseText}${spillSuffix}`,
        })
        for (const img of e.images ?? []) {
          pendingPaths.push(img.path)
          if (opts.vision === false) continue
          const part = readImageBase64Cached(img.path)
          if (part !== null) {
            pendingImages.push(part)
          }
        }
      } else {
        // 一批 tool/result 到此结束，截图可以补上了
        flushShots()
        if (e.kind === 'context/snapshot') {
          // 若紧跟在本轮首条 user/message 之后（step 1 开头写入），投影到该 user/message 之前，
          // 让用户真实提问始终排在最后、不被上下文快照盖住
          const prev = out[out.length - 1]
          if (prev && prev.role === 'user' && !prev.content.startsWith('[系统上下文') && !prev.content.startsWith('[运行时上下文]')) {
            out.splice(out.length - 1, 0, { role: 'user', content: e.text })
          } else {
            out.push({ role: 'user', content: e.text })
          }
        } else if (e.kind === 'user/message') {
          // 图片存在 attachment 目录里，请求前才读成 base64（带 mtime+size LRU 缓存）：日志里不存二进制
          const images =
            opts.vision === false
              ? []
              : (e.files ?? [])
                  .filter((f) => f.mime.startsWith('image/'))
                  .map((f) => readImageBase64Cached(f.path))
                  .filter((x): x is ImagePart => x !== null)
          const isInterjection = Boolean(e.interjection || inStep)
          const content = isInterjection
            ? `[用户中途补充指令，请优先响应并按此调整后续步骤]\n${e.text}`
            : e.text
          const msg: LlmMessage = { role: 'user', content, ...(images.length ? { images } : {}) }
          if (inStep) {
            // 兼容旧日志：插话若落在 step/start 与 step/end 之间（例如正在等 LLM 返回时直接写入），
            // 投影时推迟到该步结束后，防止被旧的 assistant/tool 盖在后面造成因果倒置
            stepInterjections.push(msg)
          } else {
            out.push(msg)
          }
        } else if (e.kind === 'assistant/message') {
          out.push({ role: 'assistant', content: e.text, toolCalls: (e.toolCalls ?? []).length ? e.toolCalls : undefined })
        }
      }
    }
    flushShots()
    flushStepInterjections()
    // 插话（界面上的「插一句」）是在某一轮跑到一半时 append 进日志的，落点常常正好在
    // assistant(tool_calls) 与它的 tool/result 之间。带 tool_calls 的 assistant 后面必须
    // 紧跟对应的 tool 消息，中间夹一条 user 会让服务端把整批工具结果判为无效 ——
    // 表现就是「插话没生效」：模型照旧按老计划走，那句提醒等于没发。
    // 这里不改日志，只在投影结果上把这句 user 挪到这批工具结果之后。
    //
    // 顺带把「缺结果」的调用补成占位行：工具跑到一半进程被杀（关窗口、Ctrl+C、崩溃）时，
    // 日志里会留下 assistant(tool_calls) 而没有对应的 tool/result。原样投影出去，服务端
    // 每次请求都回 400「must be followed by tool messages」，整个会话从此永久卡死。
    function hoistInterjections(msgs: LlmMessage[]): void {
      // 思路：一趟扫过去，遇到「带 tool_calls 的 assistant」就把它后面属于这批的 tool 消息
      // 全部收齐，夹在中间的其它消息（插话）排到这批 tool 之后。这样产出的序列永远满足
      // 「assistant(tool_calls) → 紧跟着它的 tool 消息」。
      const out2: LlmMessage[] = []
      let i = 0
      while (i < msgs.length) {
        const m = msgs[i]!
        out2.push(m)
        i++
        if (m.role !== 'assistant' || !m.toolCalls?.length) continue
        const ids = m.toolCalls.map((c) => c.id)
        const want = new Set(ids)
        const tools: LlmMessage[] = []
        const strays: LlmMessage[] = []
        // 往后看：连续的 tool 属于这批；夹在其中的非 tool 先攒着；遇到别的东西就停
        while (i < msgs.length) {
          const n = msgs[i]!
          if (n.role === 'tool' && want.has(n.toolCallId ?? '')) {
            tools.push(n)
            i++
            continue
          }
          // 非 tool：这批结果还没收齐时可能是被插话打断，记下来；收齐之后遇到的就不是打断，
          // 而是下一段对话，停止。不属于这批的 tool 也停：交给它自己的 assistant 认领。
          if (tools.length < ids.length && n.role !== 'tool') {
            strays.push(n)
            i++
            continue
          }
          break
        }
        const got = new Set(tools.map((t) => t.toolCallId))
        const missing: LlmMessage[] = ids
          .filter((id) => !got.has(id))
          .map((id) => ({ role: 'tool', toolCallId: id, content: MISSING_TOOL_RESULT }))
        out2.push(...tools, ...missing, ...strays)
      }
      msgs.length = 0
      msgs.push(...out2)
    }

    // 反向的孤儿：tool 消息前面没有对应的调用（历史被裁剪、或日志被手工改过），
    // 服务端同样会拒收。这种消息对模型也没有信息量，直接丢掉。
    function dropOrphanToolMessages(msgs: LlmMessage[]): void {
      const known = new Set<string>()
      const out2: LlmMessage[] = []
      for (const m of msgs) {
        if (m.role === 'assistant') for (const c of m.toolCalls ?? []) known.add(c.id)
        if (m.role === 'tool' && !known.has(m.toolCallId ?? '')) continue
        out2.push(m)
      }
      msgs.length = 0
      msgs.push(...out2)
    }

    hoistInterjections(out)
    dropOrphanToolMessages(out)
    return out
  }
}
