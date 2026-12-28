/**
 * Host 会话管理、历史回放、压缩、撤销、工作目录切换、用量查询与文件上下文辅助处理器。
 */

import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

let uiLogChain: Promise<void> = Promise.resolve()
import type { Audit } from '../../core/audit.ts'
import type { Checkpoints, Manifest } from '../../core/checkpoint.ts'
import type { Agent } from '../../core/loop.ts'
import type { MemoryStore } from '../../core/memory.ts'
import type { Policy } from '../../core/policy.ts'
import type { ReadModel } from '../../core/readmodel.ts'
import { Session } from '../../core/session.ts'
import type { JobManager } from '../../tools/jobs.ts'
import type { HostOpts, SendEvent } from '../protocol.ts'

export interface SessionUsageSnapshot {
  calls: number
  prompt: number
  completion: number
  cacheRead: number
  cacheWrite: number
  latestPrompt: number
  latestCacheRead: number
  latestModel: string
}

export interface SessionCommandCtx {
  opts: HostOpts
  logsRoot: string
  audit: Audit
  checkpoints: Checkpoints
  readModel: ReadModel | null
  jobManager: JobManager
  sessionPolicies: Map<string, Policy>
  send: SendEvent
  getSession: () => Session
  setSession: (s: Session) => void
  getAgent: () => Agent
  getMemory: () => MemoryStore
  globalMemory: MemoryStore
  hasActiveRun: (sid: string) => boolean
  getActiveSession: (sid: string) => Session | undefined
  stopSessionTurn: (sid: string) => Promise<boolean>
  attachReadModel: (s: Session) => void
  adoptSessionRoot: (s: Session) => Promise<void>
  applyRoot: (dir: string) => void
  rebuildAgent: (forSession?: Session) => Promise<void>
  meta: () => { cwd: string; model: string; baseURL: string; mode: string; version: string }
  state: () => Record<string, unknown>
  sessionUsage: (forSession?: Session) => SessionUsageSnapshot
  contextWindowFor: (model: string) => number | null
  questionPositions: () => Array<{ turn: number; eventIndex: number; text: string; at: number; answer: string }>
}

export interface SessionModifiedFile {
  path: string
  kind: 'M' | 'A'
  turn?: number
  note?: string
}

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'patch_file',
  'replace_file',
  'multi_edit',
  'create_file',
  'apply_patch',
  'write',
  'edit',
])

/** 收集当前会话相关的文件/目录上下文，供 fs-read / fs-tree 跨目录预览、修改标识与 Diff 计算使用 */
export async function collectSessionFileContext(
  session: Session | null,
  checkpoints: Checkpoints,
): Promise<{
  knownPaths: string[]
  extraDirs: string[]
  checkpoints: Manifest[]
  latestTurn?: number
  modifiedFiles: SessionModifiedFile[]
}> {
  const ckpts = session ? await checkpoints.list(session.id).catch(() => []) : []
  const knownPaths: string[] = []
  const extraDirs: string[] = []
  const seenPath = new Set<string>()
  const seenDir = new Set<string>()
  const pathKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const addKnown = (p: unknown) => {
    if (typeof p !== 'string') return
    const s = p.trim().replace(/^["'`]|["'`]$/g, '')
    if (!s || !isAbsolute(s)) return
    const norm = resolve(s)
    const key = pathKey(norm)
    if (!seenPath.has(key)) {
      seenPath.add(key)
      knownPaths.push(norm)
    }
    const d = dirname(norm)
    const dKey = pathKey(d)
    if (!seenDir.has(dKey)) {
      seenDir.add(dKey)
      extraDirs.push(d)
    }
  }
  const addDir = (d: unknown) => {
    if (typeof d !== 'string') return
    const s = d.trim().replace(/^["'`]|["'`]$/g, '')
    if (!s || !isAbsolute(s)) return
    const norm = resolve(s)
    const key = pathKey(norm)
    if (!seenDir.has(key)) {
      seenDir.add(key)
      extraDirs.push(norm)
    }
  }

  let latestTurn = 0
  const evs = session?.events ?? []
  const absPathRe = /[A-Za-z]:[\\/][^\s"'`<>|*?]+/g
  const turnPrompts = new Map<number, string>()
  const failedCallIds = new Set<string>()
  let curTurn = 0
  for (const ev of evs) {
    if (ev.kind === 'turn/start') {
      curTurn = ev.turn
      if (ev.turn > latestTurn) latestTurn = ev.turn
    } else if (ev.kind === 'user/message' && curTurn > 0 && !turnPrompts.has(curTurn) && ev.text?.trim()) {
      const snippet = ev.text.trim().replace(/\s+/g, ' ').slice(0, 42)
      turnPrompts.set(curTurn, snippet)
    } else if (ev.kind === 'tool/result' && !ev.ok) {
      failedCallIds.add(ev.callId)
    }
  }

  const modMap = new Map<string, SessionModifiedFile>()
  const recordMod = (rawPath: string, kind: 'M' | 'A', turn?: number, baseCwd?: string) => {
    const s = rawPath.trim().replace(/^["'`]|["'`]$/g, '')
    if (!s) return
    const full = isAbsolute(s) ? resolve(s) : baseCwd ? resolve(baseCwd, s) : ''
    if (!full) return
    const key = pathKey(full)
    const prompt = turn ? turnPrompts.get(turn) : undefined
    const note = turn
      ? `本任务第 ${turn} 轮${kind === 'A' ? '新建' : '修改'}${prompt ? `：${prompt}` : ''}`
      : `本任务${kind === 'A' ? '新建' : '修改'}`
    const prev = modMap.get(key)
    if (!prev || (turn ?? 0) >= (prev.turn ?? 0)) {
      // 如果最早该文件在本会话里是新建的，保持 'A' 语义更直观；否则用最新 kind
      const mergedKind: 'M' | 'A' = prev?.kind === 'A' ? 'A' : kind
      modMap.set(key, { path: full, kind: mergedKind, turn: turn ?? prev?.turn, note })
    }
  }

  // 1) 从 checkpoints 收集（按时间顺序，包含工具写前快照与 shadow gitTree 改动）
  for (const m of ckpts) {
    addDir(m.cwd)
    for (const f of m.files) {
      addKnown(f.path)
      if (!f.skipped) {
        recordMod(f.path, f.existed ? 'M' : 'A', m.turn, m.cwd)
      }
    }
    if (m.gitTree?.changedFiles?.length) {
      for (const rel of m.gitTree.changedFiles) {
        const full = isAbsolute(rel) ? resolve(rel) : resolve(m.cwd, rel)
        addKnown(full)
        recordMod(full, 'M', m.turn, m.cwd)
      }
    }
  }

  // 2) 从会话事件中补充已知路径与写文件工具调用（覆盖超出 checkpoint 保留轮次的历史改动）
  const sessionCwd =
    (evs.find((e) => e.kind === 'session/start') as { cwd?: string } | undefined)?.cwd ??
    session?.meta?.cwd ??
    ''
  for (let i = evs.length - 1; i >= 0; i--) {
    const ev = evs[i]!
    if (ev.kind === 'tool/call') {
      const a = ev.call.args as Record<string, unknown> | undefined
      if (a && typeof a === 'object') {
        for (const k of ['path', 'file', 'filePath', 'target', 'from', 'to', 'src', 'dest']) addKnown(a[k])
        for (const k of ['cwd', 'dir', 'directory', 'root']) addDir(a[k])
        if (typeof a.command === 'string') {
          for (const m of a.command.matchAll(absPathRe)) addKnown(m[0].replace(/[),.;:]+$/, ''))
        }
        const toolName = (ev.call.name ?? '').toLowerCase()
        if (WRITE_TOOL_NAMES.has(toolName) && !failedCallIds.has(ev.call.id)) {
          const p = (a.path ?? a.file ?? a.filePath ?? a.target) as unknown
          if (typeof p === 'string' && p.trim()) {
            const k: 'M' | 'A' = toolName === 'create_file' ? 'A' : 'M'
            recordMod(p, k, ev.turn, sessionCwd || undefined)
          }
        }
      }
    } else if (ev.kind === 'user/message' && ev.files?.length) {
      for (const f of ev.files) addKnown(f.path)
    } else if (ev.kind === 'assistant/message' && ev.text) {
      for (const m of ev.text.matchAll(absPathRe)) addKnown(m[0].replace(/[),.;:]+$/, ''))
    }
  }
  return {
    knownPaths,
    extraDirs,
    checkpoints: ckpts,
    latestTurn: latestTurn || undefined,
    modifiedFiles: [...modMap.values()],
  }
}

export async function handleSessionCommand(
  cmd: Record<string, unknown>,
  ctx: SessionCommandCtx,
): Promise<boolean> {
  const {
    opts,
    logsRoot,
    audit,
    checkpoints,
    readModel,
    jobManager,
    sessionPolicies,
    send,
    getSession,
    setSession,
    getAgent,
    getMemory,
    globalMemory,
    hasActiveRun,
    getActiveSession,
    stopSessionTurn,
    attachReadModel,
    adoptSessionRoot,
    applyRoot,
    rebuildAgent,
    meta,
    state,
    sessionUsage,
    contextWindowFor,
    questionPositions,
  } = ctx

  switch (cmd.cmd) {
    case 'query-usage': {
      const reqId = cmd.requestId ?? null
      const rawRange = String(cmd.range ?? 'today')
      const range =
        rawRange === 'today' ||
        rawRange === '24h' ||
        rawRange === '7d' ||
        rawRange === '30d' ||
        rawRange === 'month' ||
        rawRange === 'all'
          ? rawRange
          : 'today'
      const month = typeof cmd.month === 'string' && /^\d{4}-\d{2}$/.test(cmd.month) ? cmd.month : undefined
      const sessionTitles = new Map<string, string>()
      try {
        const list = await Session.list(opts.dataDir)
        for (const item of list) {
          if (item.id && item.title) sessionTitles.set(item.id, item.title)
        }
      } catch {
        /* 回落 audit.sqlite 里的 sessions 表 */
      }
      const cur = getSession()
      const curTitle = cur.title()
      if (cur.id && curTitle) sessionTitles.set(cur.id, curTitle)
      const report = audit.queryUsageReport({ range, month, recentLimit: 80, sessionTitles })
      send({ type: 'usage-report', requestId: reqId, report })
      return true
    }
    case 'cwd': {
      const dir = resolve(String(cmd.dir ?? ''))
      try {
        const st = await stat(dir)
        if (!st.isDirectory()) {
          send({ type: 'error', message: `不是有效的文件夹：${dir}` })
          return true
        }
      } catch {
        send({ type: 'error', message: `目录不存在或无权限访问：${dir}` })
        return true
      }
      const session = getSession()
      if (hasActiveRun(session.id) && !(await stopSessionTurn(session.id))) {
        send({ type: 'error', message: '这一轮没停下来（可能有工具不响应），稍后再切目录' })
        return true
      }
      session.meta.cwd = dir
      await Session.setMeta(opts.dataDir, session.id, { cwd: dir })
      readModel?.syncMeta([
        {
          id: session.id,
          title: session.title(),
          group: (session.meta.group ?? '').trim(),
          cwd: dir,
          updatedAt: session.events.length ? session.events[session.events.length - 1]!.at : Date.now(),
          turns: session.events.filter((e) => e.kind === 'turn/start').length,
        },
      ])
      applyRoot(dir)
      await rebuildAgent()
      if (!opts.dataDirSet && process.env.LOCALAPPDATA) {
        const stateDir = join(process.env.LOCALAPPDATA, 'PackLeader')
        void mkdir(stateDir, { recursive: true })
          .then(() => writeFile(join(stateDir, 'last-cwd.txt'), dir, 'utf8'))
          .catch(() => {})
      }
      send({ type: 'cwd', cwd: dir })
      return true
    }
    case 'new-session': {
      const group = typeof cmd.group === 'string' ? cmd.group.trim() : ''
      const next = await Session.create(opts.dataDir, meta())
      if (group) {
        await Session.setMeta(opts.dataDir, next.id, { group })
        next.meta.group = group
      }
      setSession(next)
      attachReadModel(next)
      await rebuildAgent()
      send(state())
      if (group) {
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
      }
      return true
    }
    case 'delete-session': {
      const id = String(cmd.id ?? '')
      if (hasActiveRun(id) && !(await stopSessionTurn(id))) {
        send({ type: 'error', message: '这一轮没停下来（可能有工具不响应），稍后再删' })
        return true
      }
      try {
        await Session.remove(opts.dataDir, id)
        readModel?.removeSession(id)
        await jobManager.killSession(id)
        sessionPolicies.delete(id)
        if (id === getSession().id) {
          const next = await Session.create(opts.dataDir, meta())
          setSession(next)
          attachReadModel(next)
          await rebuildAgent()
          send(state())
        }
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
      } catch (e) {
        send({ type: 'error', message: `删除会话失败：${(e as Error).message}` })
      }
      return true
    }
    case 'rename-session': {
      try {
        await Session.setMeta(opts.dataDir, String(cmd.id ?? ''), { title: String(cmd.title ?? '') })
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
      } catch (e) {
        send({ type: 'error', message: `重命名失败：${(e as Error).message}` })
      }
      return true
    }
    case 'group-session': {
      try {
        await Session.setMeta(opts.dataDir, String(cmd.id ?? ''), { group: String(cmd.group ?? '') })
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
      } catch (e) {
        send({ type: 'error', message: `分组失败：${(e as Error).message}` })
      }
      return true
    }
    case 'undo-memory': {
      const ids = Array.isArray(cmd.ids) ? (cmd.ids as unknown[]).filter((x): x is string => typeof x === 'string') : []
      try {
        const removedProj = await getMemory().remove(ids)
        const removedGlob = await globalMemory.remove(ids)
        const removed = [...removedProj, ...removedGlob]
        if (removed.length) {
          await getSession().append({ kind: 'memory/undone', ids: removed })
          send({ type: 'memory-undone', ids: removed })
        }
      } catch (e) {
        send({ type: 'error', message: `撤销记忆失败：${(e as Error).message}` })
      }
      return true
    }
    case 'list-sessions': {
      const items = await Session.list(opts.dataDir)
      readModel?.syncMeta(items)
      send({ type: 'sessions', items })
      return true
    }
    case 'search-sessions': {
      const query = String(cmd.query ?? '').trim()
      const requestId = Number(cmd.requestId ?? 0)
      if (!query) {
        send({ type: 'search-results', requestId, query: '', items: [] })
        return true
      }
      try {
        let items = readModel?.searchSessions(query, 30) ?? []
        if (!items.length && !readModel) {
          const all = await Session.list(opts.dataDir)
          const q = query.toLowerCase()
          items = all
            .filter((s) => s.title.toLowerCase().includes(q) || s.group.toLowerCase().includes(q))
            .map((s) => ({ ...s, snippet: '' }))
        }
        send({ type: 'search-results', requestId, query, items })
      } catch (e) {
        send({ type: 'error', message: `搜索失败：${(e as Error).message}` })
      }
      return true
    }
    case 'fork-session': {
      const session = getSession()
      const srcId = String(cmd.id ?? '').trim() || session.id
      const turn = typeof cmd.turn === 'number' && cmd.turn > 0 ? cmd.turn : undefined
      try {
        await session.flushIndex().catch(() => {})
        const forked = await Session.fork(opts.dataDir, srcId, turn)
        setSession(forked)
        attachReadModel(forked)
        await adoptSessionRoot(forked)
        await rebuildAgent()
        send(state())
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
        send({ type: 'notice', text: turn ? `已从第 ${turn} 轮分叉出新会话` : '已分叉出新会话' })
      } catch (e) {
        send({ type: 'error', message: `分叉会话失败：${(e as Error).message}` })
      }
      return true
    }
    case 'ui-log': {
      const now = Date.now()
      const d = new Date(now)
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
      const t0Env = Number(process.env.PL_PERF_T0)
      const mono = Number.isFinite(t0Env) && t0Env > 0 ? Math.max(0, now - t0Env) : undefined
      const runId = process.env.PL_PERF_RUN?.trim() || undefined
      const extra = cmd.data && typeof cmd.data === 'object' && !Array.isArray(cmd.data)
        ? (cmd.data as Record<string, unknown>)
        : {}
      const rec = {
        v: 1,
        src: 'ui',
        ...(runId ? { run: runId } : {}),
        ts: now,
        ...(mono !== undefined ? { mono } : {}),
        payload: {
          t: 'ui-log',
          level: String(cmd.level ?? 'warn'),
          name: String(cmd.name ?? 'ui-event'),
          ts: now,
          ...extra,
        },
      }
      // 异步串行落盘，避免同步 FS 阻塞 host 事件循环，同时防止并发写乱序
      const line = `${JSON.stringify(rec)}\n`
      const logFile = join(logsRoot, `ui-${ymd}.jsonl`)
      uiLogChain = uiLogChain
        .then(() => mkdir(logsRoot, { recursive: true }))
        .then(() => appendFile(logFile, line, 'utf8'))
        .catch(() => {})
      return true
    }
    case 'compact': {
      const session = getSession()
      if (hasActiveRun(session.id)) {
        send({ type: 'error', message: '当前会话正在运行，等这一轮结束后再执行 /compact' })
        return true
      }
      const t0 = Date.now()
      const turn = session.nextTurn()
      send({ type: 'turn-start', session: session.id, turn, text: '/compact（手动压缩上下文）' })
      await session.append({ kind: 'turn/start', turn })
      try {
        const isExternalCliSession = Boolean(
          (session.meta.agyConversationId ?? '').trim() ||
            (session.meta.codexThreadId ?? '').trim() ||
            /^agy:\/\//i.test(opts.baseURL ?? '') ||
            /^codex:\/\//i.test(opts.baseURL ?? ''),
        )
        if (isExternalCliSession) {
          // 外部 CLI（Antigravity ACP / Codex CLI）会话上下文托管在远端：
          // 提炼近期对话摘要落盘 compaction/summary，并清空外部会话 ID，下一轮自动以精炼摘要开启全新轻量线程
          const snippets: string[] = []
          let coveredTurns = 0
          let beforeChars = 0
          for (const ev of session.events) {
            if (ev.kind === 'turn/start') coveredTurns++
            if (ev.kind === 'user/message' && ev.text?.trim()) {
              beforeChars += ev.text.length
              snippets.push(`- 用户：${ev.text.trim().replace(/\s+/g, ' ').slice(0, 180)}`)
            } else if (ev.kind === 'assistant/message' && ev.text?.trim()) {
              beforeChars += ev.text.length
              snippets.push(`- 助手：${ev.text.trim().replace(/\s+/g, ' ').slice(0, 260)}`)
            }
          }
          const summary = snippets.length
            ? `前序对话精炼摘要（已重置外部 CLI 上下文，共 ${coveredTurns} 轮）：\n${snippets.slice(-12).join('\n')}`
            : '已重置外部 CLI 上下文，准备开启新的轻量对话线程。'
          const throughSeq = session.events[session.events.length - 1]?.seq ?? 0
          await session.append({
            kind: 'compaction/summary',
            summary,
            throughSeq,
            coveredTurns,
            beforeChars,
            afterChars: summary.length,
            mode: 'manual',
          })
          // 注意：setMeta 只处理 !== undefined 的字段，清空必须传空串
          session.meta = await Session.setMeta(opts.dataDir, session.id, {
            agyConversationId: '',
            codexThreadId: '',
          })
          const usage = sessionUsage(session)
          const win = contextWindowFor(usage.latestModel)
          const noticeText = '已重置外部 CLI 上下文线程，下一轮将携带精炼摘要重新开始'
          const resultText = `**已完成 CLI 会话上下文重置**\n\n- 覆盖范围：${coveredTurns} 轮对话\n- 说明：已清空旧的外部 CLI 远端上下文引用，下一轮发消息将自动携带以下精炼摘要开启新线程。\n\n---\n\n${summary}`
          await session.append({ kind: 'turn/end', turn, reason: 'done' })
          send({ type: 'assistant-end', session: session.id, text: resultText })
          send({ type: 'turn-end', session: session.id, turn, reason: 'done', ms: Date.now() - t0, text: resultText })
          send({ type: 'usage', session: session.id, ...usage, contextWindow: win })
          send({ type: 'notice', text: noticeText })
          return true
        }

        const r = await getAgent().compactNow('manual')
        const usage = sessionUsage(session)
        const win = contextWindowFor(usage.latestModel)
        const afterPct = win && usage.latestPrompt ? Math.round((usage.latestPrompt / win) * 100) : null
        let resultText: string
        let noticeText: string
        if (!r) {
          noticeText =
            afterPct !== null && afterPct >= 80
              ? `当前仅剩不可拆分的最近一步（上下文占用约 ${afterPct}%），无法继续压缩，建议开新会话。`
              : '没有可压缩的早期历史（当前会话内容已很精简），无需压缩。'
          resultText = noticeText
        } else {
          const pct = r.beforeChars > 0 ? Math.max(0, Math.round((1 - r.afterChars / r.beforeChars) * 100)) : 0
          const scope = r.coveredTurns > 0 ? `覆盖 ${r.coveredTurns} 轮` : '覆盖早期步骤'
          const pruneNote = r.prunedTools > 0 ? `，同时精简 ${r.prunedTools} 条大工具输出` : ''
          const ctxLine =
            afterPct !== null
              ? `\n- 压缩后上下文：约 ${afterPct}%（${usage.latestPrompt.toLocaleString()} / ${win!.toLocaleString()} tokens）`
              : ''
          noticeText = r.summary
            ? `已压缩早期上下文（${scope}${pruneNote}，约缩减 ${pct}%：${r.beforeChars} → ${r.afterChars} 字符）`
            : `已精简 ${r.prunedTools} 条大工具输出（约缩减 ${pct}%：${r.beforeChars} → ${r.afterChars} 字符）`
          resultText = r.summary
            ? `**已完成上下文压缩**\n\n- 压缩范围：${scope}${pruneNote}\n- 体积变化：${r.beforeChars.toLocaleString()} → ${r.afterChars.toLocaleString()} 字符（约缩减 ${pct}%）${ctxLine}\n\n---\n\n${r.summary}`
            : `**已精简工具输出**\n\n- 精简条目：${r.prunedTools} 条大工具输出\n- 体积变化：${r.beforeChars.toLocaleString()} → ${r.afterChars.toLocaleString()} 字符（约缩减 ${pct}%）${ctxLine}`
        }
        await session.append({ kind: 'turn/end', turn, reason: 'done' })
        send({ type: 'assistant-end', session: session.id, text: resultText })
        send({ type: 'turn-end', session: session.id, turn, reason: 'done', ms: Date.now() - t0, text: resultText })
        send({ type: 'usage', session: session.id, ...usage, contextWindow: win })
        send({ type: 'notice', text: noticeText })
      } catch (e) {
        const msg = `压缩失败：${(e as Error).message}`
        await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
        send({ type: 'assistant-end', session: session.id, text: msg })
        send({ type: 'turn-end', session: session.id, turn, reason: 'error', error: msg, ms: Date.now() - t0, text: msg })
        send({ type: 'error', message: msg })
      }
      return true
    }
    case 'undo': {
      const session = getSession()
      if (hasActiveRun(session.id)) {
        send({ type: 'error', message: '当前会话正在运行，先停止再撤销' })
        return true
      }
      try {
        const turn = typeof cmd.turn === 'number' && cmd.turn > 0 ? cmd.turn : undefined
        const r = await checkpoints.undo(session.id, turn, { force: cmd.force === true })
        if (!r.restored.length && !r.removed.length && !r.conflicts.length) {
          send({ type: 'notice', text: '本会话没有可撤销的文件改动' })
        } else {
          const parts: string[] = []
          if (r.restored.length) parts.push(`恢复 ${r.restored.length} 个文件`)
          if (r.removed.length) parts.push(`删除 ${r.removed.length} 个新建文件`)
          if (r.conflicts.length) parts.push(`${r.conflicts.length} 个冲突未覆盖`)
          send({ type: 'notice', text: `撤销完成：${parts.join('，')}` })
        }
      } catch (e) {
        send({ type: 'error', message: `撤销失败：${(e as Error).message}` })
      }
      return true
    }
    case 'load-session': {
      try {
        await getSession().flushIndex().catch(() => {})
        const targetId = String(cmd.id ?? '')
        const active = getActiveSession(targetId)
        let next: Session
        if (active) {
          next = active
        } else {
          next = await Session.open(opts.dataDir, targetId)
          attachReadModel(next)
        }
        setSession(next)
        await adoptSessionRoot(next)
        await rebuildAgent()
        send(state())
      } catch (e) {
        send({ type: 'error', message: `打开会话失败：${(e as Error).message}` })
      }
      return true
    }
    case 'history-slice': {
      const session = getSession()
      const requestId = Number(cmd.requestId ?? 0)
      const requestedSession = String(cmd.session ?? '')
      if (requestedSession !== session.id) return true
      const mode = String(cmd.mode ?? 'tail')
      const cursor = Math.max(0, Math.min(session.events.length, Number(cmd.cursor ?? session.events.length)))
      const target = Math.max(0, Math.min(session.events.length - 1, Number(cmd.target ?? 0)))
      const questions = questionPositions().map((q) => q.eventIndex)
      const questionBefore = (limit: number): number => {
        for (let i = questions.length - 1; i >= 0; i--) if (questions[i]! < limit) return questions[i]!
        return 0
      }
      const turnStart = (question: number): number => {
        for (let i = question; i >= 0; i--) if (session.events[i]?.kind === 'turn/start') return i
        return question
      }
      let from = 0
      let to = session.events.length
      let jumpTo: number | undefined
      const safeStart = (index: number): number => {
        for (let i = index; i >= 0; i--) {
          const k = session.events[i]?.kind
          if (k === 'step/start' || k === 'user/message' || k === 'turn/start') return i
        }
        return 0
      }
      if (mode === 'before') {
        to = cursor
        const backEvents = Math.max(8, Math.min(400, Number(cmd.tailEvents ?? 40)))
        const begin = Math.max(0, to - backEvents)
        from = begin === 0 ? 0 : safeStart(begin)
      } else if (mode === 'after') {
        from = cursor
        const question = questions.find((index) => index >= from)
        const next = question === undefined ? undefined : questions.find((index) => index > question)
        to = next === undefined ? session.events.length : turnStart(next)
      } else if (mode === 'around' || mode === 'active') {
        const question = questionBefore(target + 1)
        from = turnStart(question)
        const next = questions.find((index) => index > question)
        to = next === undefined ? session.events.length : turnStart(next)
        if (mode === 'around') jumpTo = question
      } else {
        const tailEvents = Math.max(8, Math.min(400, Number(cmd.tailEvents ?? 40)))
        from = safeStart(Math.max(0, session.events.length - tailEvents))
      }
      const maxBytes = Math.max(16 * 1024, Math.min(4 * 1024 * 1024, Number(cmd.maxBytes ?? 512 * 1024)))
      let bytes = 0
      let cut = to
      const bytesPer = session.eventBytes()
      for (let i = from; i < to; i++) {
        bytes += (bytesPer[i] ?? 0) + 1
        if (bytes > maxBytes && i > from) {
          cut = i
          break
        }
      }
      const turnAt = (index: number): number => {
        for (let i = Math.min(index, session.events.length - 1); i >= 0; i--) {
          const t = (session.events[i] as unknown as { turn?: unknown }).turn
          if (typeof t === 'number') return t
        }
        return 0
      }
      send({
        type: 'history-slice',
        session: session.id,
        requestId,
        mode,
        from,
        to: cut,
        truncated: cut < to,
        nextFrom: cut,
        turn: turnAt(from),
        jumpTo,
        events: session.events.slice(from, cut),
      })
      return true
    }
    case 'history-index': {
      const session = getSession()
      const requestId = Number(cmd.requestId ?? 0)
      const want = String(cmd.session ?? '')
      if (want && want !== session.id) return true
      readModel?.syncSession(session)
      send({
        type: 'history-index',
        requestId,
        session: session.id,
        historyCount: session.events.length,
        turns: readModel?.turns(session.id) ?? [],
        source: readModel ? 'sqlite' : 'none',
      })
      return true
    }
    case 'history-turn': {
      const session = getSession()
      const requestId = Number(cmd.requestId ?? 0)
      const turn = Number(cmd.turn ?? 0)
      const want = String(cmd.session ?? '')
      if (want && want !== session.id) return true
      let events = readModel?.eventsOfTurn(session.id, turn) ?? []
      if (!events.length && readModel) {
        readModel.syncSession(session)
        events = readModel.eventsOfTurn(session.id, turn)
      }
      send({
        type: 'history-turn',
        requestId,
        session: session.id,
        turn,
        events,
        source: readModel ? 'sqlite' : 'none',
      })
      return true
    }
    case 'resync': {
      send(state())
      send({ type: 'resync', ok: true })
      return true
    }
    case 'rebuild-readmodel': {
      try {
        const session = getSession()
        const items = await Session.list(opts.dataDir)
        let n = 0
        for (const it of items) {
          const s = it.id === session.id ? session : await Session.open(opts.dataDir, it.id)
          readModel?.syncSession(s)
          n++
        }
        readModel?.syncMeta(items)
        send({ type: 'notice', text: `读模型已重建：${n} 个会话` })
      } catch (e) {
        send({ type: 'error', message: `重建读模型失败：${(e as Error).message}` })
      }
      return true
    }
    default:
      return false
  }
}
