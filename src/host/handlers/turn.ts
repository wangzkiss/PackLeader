/**
 * Host 轮次运行控制器：
 *   - createRunRenderer：多会话隔离的流式事件渲染器 + LiveTurn 快照维护
 *   - prepareAttachments：文本/图片附件入库
 *   - createTurnController：startTurn / stopSessionTurn / runSubagent 及 task/insert/approve/abort/job-kill/job-clear/answer 命令处理
 */

import { isAbsolute, resolve } from 'node:path'
import { ingestFiles } from '../../core/attach.ts'
import type { Audit } from '../../core/audit.ts'
import type { Checkpoints } from '../../core/checkpoint.ts'
import type { Agent, PendingInsert, Renderer } from '../../core/loop.ts'
import { MemoryStore } from '../../core/memory.ts'
import type { PerfLog } from '../../core/perf.ts'
import { Policy } from '../../core/policy.ts'
import { loadPlan } from '../../core/plan.ts'
import { discoverCustomCommands, expandCustomCommand } from '../../core/project-rules.ts'
import { Session } from '../../core/session.ts'
import type { Provider, ReasoningEffort } from '../../core/settings.ts'
import { PREVIEW_CHARS, TurnTimeline } from '../../core/timeline.ts'
import type { Attachment, Decision, ToolCall } from '../../core/types.ts'
import { LLM_DEFAULT_TIMEOUTS, resolveApiStyle, type OpenAiClient } from '../../llm/openai.ts'
import { findTurnRunner } from '../../llm/runner.ts'
import type { Job, JobManager } from '../../tools/jobs.ts'
import type { SubagentRunner } from '../../tools/subagent.ts'
import type { HostApprover, HostAsker, HostOpts, SendEvent } from '../protocol.ts'
import { summarizeCall } from '../protocol.ts'
import type { SessionUsageSnapshot } from './sessions.ts'

export interface LiveToolRow {
  id: string
  name: string
  summary: string
  status: 'run' | 'ok' | 'fail'
  ok?: boolean
  ms?: number
  preview?: string
  args?: unknown
  step: number
  images?: Array<{ path: string; mime?: string }>
}

export interface LiveStepSnapshot {
  n: number
  reasoning: string
  reasoningMs?: number
  reasoningStartedAt?: number
  text: string
  textDone?: boolean
  tools: LiveToolRow[]
  verifies?: Array<{
    round: number
    label: string
    status: 'running' | 'ok' | 'fail'
    ms?: number
    exitCode?: number
    output?: string
  }>
  interjections?: Array<{ text: string; files?: Attachment[]; at?: number }>
}

export interface LiveTurnSnapshot {
  turn: number
  userText: string
  files: Attachment[]
  startedAt: number
  step: number
  reasoning: string
  text: string
  tools: LiveToolRow[]
  steps: LiveStepSnapshot[]
  verifies: Array<{
    round: number
    label: string
    status: 'running' | 'ok' | 'fail'
    ms?: number
    exitCode?: number
    output?: string
  }>
  todo: Array<{ text: string; done: boolean }>
  memories: Array<{ id: string; text: string }>
}

export interface ActiveRun {
  sessionId: string
  session: Session
  root: string
  agent: Agent
  memory: MemoryStore
  controller: AbortController
  promise?: Promise<void>
  stopWatchdog?: ReturnType<typeof setTimeout>
  timeline: TurnTimeline
  reasonT0: number
  turnPerf: { t0: number; deltas: number; texts: number; firstMs: number } | null
  step: number
  liveTurn: LiveTurnSnapshot | null
  insertQueue: PendingInsert[]
}

export interface TurnControllerCtx {
  opts: HostOpts
  llm: OpenAiClient
  audit: Audit
  checkpoints: Checkpoints
  perf: PerfLog
  lagState: { busy: boolean }
  approver: HostApprover
  asker: HostAsker
  jobManager: JobManager
  globalMemory: MemoryStore
  activeRuns: Map<string, ActiveRun>
  send: SendEvent
  getSession: () => Session
  getMemory: () => MemoryStore
  getProviderList: () => Provider[]
  getAgyPath: () => string
  getAgyAddDirs: () => string[]
  rootOf: (s: Session) => string
  policyOf: (s: Session) => Policy
  meta: () => { cwd: string; model: string; baseURL: string; mode: string; version: string }
  attachReadModel: (s: Session) => void
  sessionLlmConfig: (forSession?: Session) => {
    provider: Provider | undefined
    providerId: string
    model: string
    baseURL: string
    apiKey: string
    reasoning: ReasoningEffort
    contextWindow: number | null
  }
  sessionUsage: (forSession?: Session) => SessionUsageSnapshot
  contextWindowFor: (model: string) => number | null
  questionPositions: (
    forSession?: Session,
  ) => Array<{ eventIndex: number; seq: number; text: string; answer: string; at: number }>
  createToolsForRoot: (rootDir: string, mem: MemoryStore) => ReturnType<typeof import('../../tools/index.ts').createDefaultTools>
  buildAgent: (
    forSession?: Session,
    overrides?: {
      memory?: MemoryStore
      tools?: ReturnType<typeof import('../../tools/index.ts').createDefaultTools>
      renderer?: Renderer
      signal?: AbortSignal
      insertQueue?: PendingInsert[]
      noApproval?: boolean
      policy?: Policy
      maxSteps?: number
    },
  ) => Promise<Agent>
  formatMemoryContext: (projectItems: Array<{ text: string }>, globalItems?: Array<{ text: string }>) => string
}

export interface TurnController {
  startTurn: (targetSession: Session, text: string, paths: string[]) => void
  stopSessionTurn: (sid: string) => Promise<boolean>
  notifyJobDone: (job: Job) => void
  runSubagent: SubagentRunner
  handleCommand: (cmd: Record<string, unknown>) => Promise<boolean>
}

export function createTurnController(ctx: TurnControllerCtx): TurnController {
  const {
    opts,
    llm,
    audit,
    checkpoints,
    perf,
    lagState,
    approver,
    asker,
    jobManager,
    globalMemory,
    activeRuns,
    send,
    getSession,
    getMemory,
    getProviderList,
    getAgyPath,
    getAgyAddDirs,
    rootOf,
    policyOf,
    meta,
    attachReadModel,
    sessionLlmConfig,
    sessionUsage,
    contextWindowFor,
    questionPositions,
    createToolsForRoot,
    buildAgent,
    formatMemoryContext,
  } = ctx

  const createRunRenderer = (run: ActiveRun): Renderer => {
    const sid = run.sessionId
    const emit = (e: Record<string, unknown>): void => send({ ...e, session: sid })
    const closeThought = (): void => {
      if (!run.reasonT0) return
      const ms = Math.max(0, Date.now() - run.reasonT0)
      run.timeline.closeThought(ms)
      if (run.liveTurn) {
        const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
        if (cur) {
          cur.reasoningMs = (cur.reasoningMs ?? 0) + ms
          cur.reasoningStartedAt = undefined
        }
      }
      run.reasonT0 = 0
    }
    return {
      onTurnStart: (turn, text, files) => {
        run.turnPerf = { t0: Date.now(), deltas: 0, texts: 0, firstMs: 0 }
        lagState.busy = true
        run.step = 1
        run.liveTurn = {
          turn,
          userText: text,
          files: files ?? [],
          startedAt: run.turnPerf.t0,
          step: 1,
          reasoning: '',
          text: '',
          tools: [],
          steps: [{ n: 1, reasoning: '', text: '', tools: [] }],
          verifies: [],
          todo: [],
          memories: [],
        }
        emit({ type: 'turn-start', turn, text, files: files ?? [] })
        emit({
          type: 'index',
          historyCount: run.session.events.length,
          questions: questionPositions(run.session),
        })
      },
      onStepStart: (step) => {
        closeThought()
        run.step = step
        if (run.liveTurn) {
          run.liveTurn.step = step
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (!cur || cur.reasoning || cur.text || cur.tools.length || cur.verifies?.length || cur.interjections?.length) {
            run.liveTurn.steps.push({ n: step, reasoning: '', text: '', tools: [] })
          } else {
            cur.n = step
          }
        }
        emit({ type: 'step', step })
      },
      onText: (delta) => {
        closeThought()
        run.timeline.answer()
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.text += delta
            run.liveTurn.text = cur.text
          } else {
            run.liveTurn.text += delta
          }
        }
        if (run.turnPerf) {
          run.turnPerf.texts++
          if (!run.turnPerf.firstMs) {
            run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
            perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'text' })
          }
        }
        emit({ type: 'text', delta })
      },
      onReasoning: (delta) => {
        if (!run.reasonT0) run.reasonT0 = Date.now()
        run.timeline.reason(delta)
        if (run.liveTurn) {
          run.liveTurn.reasoning += delta
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.reasoning += delta
            if (!cur.reasoningStartedAt) cur.reasoningStartedAt = run.reasonT0
          }
        }
        if (run.turnPerf) {
          run.turnPerf.deltas++
          if (!run.turnPerf.firstMs) {
            run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
            perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'reasoning' })
          }
        }
        emit({ type: 'reasoning', delta })
      },
      onAssistantEnd: (text) => {
        closeThought()
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            if (text) cur.text = text
            cur.textDone = true
          }
          if (text) run.liveTurn.text = text
        }
        emit({ type: 'assistant-end', text })
      },
      onUsage: (usage) => {
        if (usage.ms && usage.ms > 0) {
          perf.span('llm', usage.ms, {
            model: usage.model,
            prompt: usage.prompt,
            completion: usage.completion,
            cache_read: usage.cacheRead,
          })
        }
        const agg = sessionUsage(run.session)
        emit({
          type: 'context-usage',
          ...usage,
          totalCalls: agg.calls,
          totalPrompt: agg.prompt,
          totalCompletion: agg.completion,
          totalCacheRead: agg.cacheRead,
          totalCacheWrite: agg.cacheWrite,
          contextWindow: contextWindowFor(usage.model),
        })
      },
      onNotice: (text) => emit({ type: 'notice', text }),
      onToolStart: (call: ToolCall) => {
        closeThought()
        if (run.turnPerf && !run.turnPerf.firstMs) {
          run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
          perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'tool' })
        }
        const summary = summarizeCall(call.name, call.args)
        run.timeline.toolStart(call, summary)
        if (run.liveTurn) {
          const row: LiveToolRow = {
            id: call.id,
            name: call.name,
            summary,
            status: 'run',
            args: call.args,
            step: run.liveTurn.step,
          }
          run.liveTurn.tools.push(row)
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) cur.tools.push({ ...row })
        }
        emit({ type: 'tool-start', id: call.id, name: call.name, summary, args: call.args })
      },
      onToolEnd: (call: ToolCall, result) => {
        run.timeline.toolEnd(call.id, { ok: result.ok, ms: result.ms, content: result.content })
        if (result.ms >= 5000) perf.span('slow-tool', result.ms, { tool: call.name, ok: result.ok })
        if (result.ok && call.name === 'plan_write') {
          void loadPlan(opts.dataDir, sid)
            .then((plan) => {
              if (plan) send({ type: 'plan', session: sid, plan })
            })
            .catch(() => {})
        }
        if (result.ok && (call.name === 'write' || call.name === 'edit' || call.name === 'novel_write')) {
          const rawP = (call.args as Record<string, unknown> | undefined)?.path
          const metaP = (result.meta as Record<string, unknown> | undefined)?.path
          const p =
            typeof rawP === 'string' && rawP.trim()
              ? rawP.trim()
              : typeof metaP === 'string' && metaP.trim()
                ? metaP.trim()
                : ''
          if (p) {
            const absP = isAbsolute(p) ? resolve(p) : resolve(opts.root, p)
            send({ type: 'file-changed', path: absP })
          }
        }
        const preview = result.content.slice(0, PREVIEW_CHARS)
        const images = result.images ?? []
        if (run.liveTurn) {
          const patch = (list: LiveToolRow[]): void => {
            for (const t of list) {
              if (t.id !== call.id) continue
              t.status = result.ok ? 'ok' : 'fail'
              t.ok = result.ok
              t.ms = result.ms
              t.preview = preview
              if (images.length) t.images = images
            }
          }
          patch(run.liveTurn.tools)
          for (const st of run.liveTurn.steps) patch(st.tools)
          const data = result.data as { items?: Array<{ text: string; done: boolean }> } | undefined
          if (call.name === 'todo_write' && Array.isArray(data?.items)) {
            run.liveTurn.todo = data.items
          }
        }
        emit({
          type: 'tool-end',
          id: call.id,
          name: call.name,
          ok: result.ok,
          ms: result.ms,
          bytes: result.content.length,
          preview,
          error: result.ok ? '' : result.content.slice(0, 500),
          data: result.data,
          images,
        })
      },
      onVerifyStart: (label, round) => {
        if (run.liveTurn) {
          const item = { round, label, status: 'running' as const }
          run.liveTurn.verifies.push({ ...item })
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.verifies = cur.verifies ?? []
            cur.verifies.push({ ...item })
          }
        }
        emit({ type: 'verify-start', label, round })
      },
      onVerifyEnd: (r, round) => {
        if (r.ms && r.ms > 0) {
          perf.span('verify', r.ms, { label: r.label, ok: r.ok, round })
        }
        const out = r.output.slice(0, 3000)
        if (run.liveTurn) {
          const patchVerify = (list: LiveTurnSnapshot['verifies']): boolean => {
            const hit = list.find((v) => v.round === round && v.status === 'running')
            if (!hit) return false
            hit.label = r.label || hit.label
            hit.status = r.ok ? 'ok' : 'fail'
            hit.ms = r.ms
            hit.exitCode = r.exitCode
            hit.output = out
            return true
          }
          const doneItem = {
            round,
            label: r.label,
            status: (r.ok ? 'ok' : 'fail') as 'ok' | 'fail',
            ms: r.ms,
            exitCode: r.exitCode,
            output: out,
          }
          if (!patchVerify(run.liveTurn.verifies)) run.liveTurn.verifies.push({ ...doneItem })
          let patchedStep = false
          for (let i = run.liveTurn.steps.length - 1; i >= 0; i--) {
            const st = run.liveTurn.steps[i]!
            if (st.verifies && patchVerify(st.verifies)) {
              patchedStep = true
              break
            }
          }
          if (!patchedStep) {
            const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
            if (cur) {
              cur.verifies = cur.verifies ?? []
              cur.verifies.push({ ...doneItem })
            }
          }
        }
        emit({
          type: 'verify-end',
          label: r.label,
          round,
          ok: r.ok,
          exitCode: r.exitCode,
          ms: r.ms,
          timedOut: r.timedOut,
          output: out,
        })
      },
      onUserInsert: (text, files) => {
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.interjections = cur.interjections ?? []
            cur.interjections.push({ text, ...(files?.length ? { files } : {}), at: Date.now() })
          }
        }
        emit({ type: 'user-insert', text, files: files ?? [] })
        emit({
          type: 'index',
          historyCount: run.session.events.length,
          questions: questionPositions(run.session),
        })
      },
    }
  }

  const prepare = async (
    text: string,
    paths: string[],
    forSession: Session = getSession(),
  ): Promise<{ text: string; files?: Attachment[] }> => {
    if (!paths.length) return { text }
    const ing = await ingestFiles(opts.dataDir, forSession.id, paths, { vision: opts.vision })
    if (ing.attachments.length) return { text: `${text}\n\n${ing.text}`, files: ing.attachments }
    return { text: `${text}\n\n[附件] 指定的 ${paths.length} 个文件都没读到（可能已被删除或没有权限）` }
  }

  const notifyJobDone = (job: Job): void => {
    const target = job.sessionId ? activeRuns.get(job.sessionId) : (activeRuns.values().next().value as ActiveRun | undefined)
    const line = `[后台作业完成] ${job.id} ${job.status}${job.exitCode != null ? ` exit=${job.exitCode}` : ''}${job.description ? `（${job.description}）` : ''}，用 job_output(job="${job.id}") 取输出。`
    if (target && (!job.sessionId || activeRuns.get(job.sessionId))) {
      target.insertQueue.push({ text: line, at: Date.now() })
      return
    }
    send({ type: 'notice', text: line })
  }

  const runSubagent: SubagentRunner = async ({ prompt, label, maxSteps, signal, sessionId, model, mode, cwd, insertQueue }) => {
    const t0 = Date.now()
    let sub: Session | null = null
    try {
      const curSession = getSession()
      const parent =
        sessionId && sessionId !== curSession.id
          ? await Session.open(opts.dataDir, sessionId).catch(() => curSession)
          : curSession
      const parentEff = sessionLlmConfig(parent)
      const wantModel = (model && model.trim()) || parentEff.model
      const effectiveRoot = cwd?.trim() || rootOf(parent)
      sub = await Session.create(opts.dataDir, { ...meta(), cwd: effectiveRoot, model: wantModel, baseURL: parentEff.baseURL })
      sub.meta = await Session.setMeta(opts.dataDir, sub.id, {
        cwd: effectiveRoot,
        providerId: parentEff.providerId,
        model: wantModel,
        reasoning: parentEff.reasoning,
      })
      // 仅当在独立 Worktree（cwd 与父工作区不同）中运行时才允许 coder 预设的非只读权限；同工作区默认强制 read-only 防越权
      const isIsolated = Boolean(cwd && resolve(cwd) !== resolve(rootOf(parent)))
      const subMode = isIsolated && mode ? mode : 'read-only'
      const subAgent = await buildAgent(sub, {
        signal,
        noApproval: true,
        policy: new Policy(effectiveRoot, subMode),
        maxSteps: Math.max(1, Math.min(maxSteps ?? 12, opts.maxSteps)),
        insertQueue,
      })
      const task = label ? `[${label}]\n${prompt}` : prompt
      const res = await subAgent.runTurn(task)
      const ok = res.reason === 'done'
      const error =
        res.reason === 'cancelled'
          ? '子代理已被取消'
          : res.reason === 'max-steps'
            ? `子代理达到最大步数上限（${res.steps} 步）`
            : res.reason === 'error'
              ? res.error || '子代理执行出错'
              : undefined
      return { ok, text: (res.text ?? '').trim(), steps: res.steps, ms: Date.now() - t0, ...(error ? { error } : {}) }
    } catch (e) {
      return { ok: false, text: '', error: (e as Error).message, ms: Date.now() - t0 }
    } finally {
      if (sub) {
        try {
          await jobManager.killSession(sub.id)
        } catch {
          /* ignore */
        }
        try {
          await Session.remove(opts.dataDir, sub.id)
        } catch {
          /* ignore */
        }
      }
    }
  }

  const startTurn = (targetSession: Session, text: string, paths: string[]): void => {
    const sid = targetSession.id
    if (activeRuns.has(sid)) {
      send({
        type: 'error',
        session: sid,
        message: '当前会话上一轮还没结束：可以直接发消息插话，或点停止',
        runningSession: sid,
      })
      return
    }
    if (!opts.apiKey && getProviderList().length === 0) {
      send({
        type: 'error',
        message: '还没配置模型：点右上角的设置，填端点地址（端点不校验鉴权时 API Key 可以留空）',
        needsSetup: true,
      })
      return
    }

    const t0 = Date.now()
    const sessRoot = rootOf(targetSession)
    const turnMemory = sessRoot === opts.root ? getMemory() : new MemoryStore(opts.dataDir, sessRoot)
    const turnTools = createToolsForRoot(sessRoot, turnMemory)
    const runController = new AbortController()
    const run: ActiveRun = {
      sessionId: sid,
      session: targetSession,
      root: sessRoot,
      agent: undefined as unknown as Agent,
      memory: turnMemory,
      controller: runController,
      timeline: new TurnTimeline(t0),
      reasonT0: 0,
      turnPerf: null,
      step: 0,
      liveTurn: null,
      insertQueue: [],
    }
    activeRuns.set(sid, run)
    lagState.busy = true

    const execPromise = (async (): Promise<void> => {
      let turnAgent: Agent | null = null
      try {
        const turnRenderer = createRunRenderer(run)
        const eff = sessionLlmConfig(targetSession)
        // 首轮发送消息时永久锁定当前会话的模型与供应商，避免之后在设置里修改全局默认模型时把本会话覆盖
        if (!targetSession.meta.model || !targetSession.meta.providerId) {
          targetSession.meta = {
            ...targetSession.meta,
            providerId: eff.providerId,
            model: eff.model,
          }
          void Session.setMeta(opts.dataDir, targetSession.id, {
            providerId: eff.providerId,
            model: eff.model,
          }).catch(() => {})
        }
        const apiStyle = resolveApiStyle(eff.baseURL, eff.provider?.api)
        const externalRunner = findTurnRunner(apiStyle)
        turnAgent = externalRunner
          ? null
          : await buildAgent(targetSession, {
              memory: turnMemory,
              tools: turnTools,
              renderer: turnRenderer,
              signal: runController.signal,
              insertQueue: run.insertQueue,
            })
        if (turnAgent) run.agent = turnAgent
        const prepared = await prepare(text, paths, targetSession)
        const r = externalRunner
          ? await (async () => {
              const memoryContext = formatMemoryContext(await turnMemory.all(), await globalMemory.all())
              return externalRunner.runTurn(
                {
                  dataDir: opts.dataDir,
                  cwd: sessRoot,
                  session: targetSession,
                  audit,
                  checkpoints,
                  mode: policyOf(targetSession).mode,
                  model: eff.model,
                  baseURL: eff.baseURL,
                  apiKey: eff.apiKey,
                  reasoning: eff.reasoning,
                  vision: opts.vision,
                  customPath: getAgyPath() || undefined,
                  addDirs: getAgyAddDirs(),
                  memoryContext: memoryContext || undefined,
                  verify: opts.noVerify ? null : opts.verify === '' ? undefined : { label: opts.verify },
                  requestSecs: Math.round((llm.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs) / 1000),
                  idleSecs: Math.round((llm.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs) / 1000),
                  renderer: turnRenderer,
                  approver: approver.forSession(sid),
                  insertQueue: run.insertQueue,
                  signal: runController.signal,
                },
                prepared.text,
                prepared.files,
              )
            })()
          : await turnAgent!.runTurn(prepared.text, prepared.files)

        try {
          const [projAll, globAll] = await Promise.all([turnMemory.all(), globalMemory.all()])
          const fresh = [...projAll, ...globAll].filter((m) => m.at >= t0 - 1)
          if (fresh.length) {
            const items = fresh.map((m) => ({ id: m.id, text: m.text, at: m.at }))
            await targetSession.append({ kind: 'memory/saved', items })
            if (run.liveTurn) run.liveTurn.memories.push(...items.map((m) => ({ id: m.id, text: m.text })))
            send({ type: 'memory-saved', session: sid, items })
          }
        } catch (e) {
          send({ type: 'error', session: sid, message: `记忆收尾失败：${(e as Error).message}` })
        }
        if (run.turnPerf) {
          perf.span('turn', Date.now() - run.turnPerf.t0, {
            reason: r.reason,
            first_ms: run.turnPerf.firstMs,
            deltas: run.turnPerf.deltas,
            texts: run.turnPerf.texts,
            steps: run.step,
          })
          run.turnPerf = null
        }
        if (activeRuns.get(sid) === run) {
          const turnErr =
            ('error' in r && typeof r.error === 'string' && r.error.trim() ? r.error.trim() : '') ||
            (r.reason === 'error' && r.text ? r.text.trim() : '')
          send({
            type: 'turn-end',
            session: sid,
            reason: r.reason,
            ...(turnErr ? { error: turnErr } : {}),
            ms: Date.now() - t0,
            text: r.text,
            stats: run.timeline.stats(),
          })
        }
      } catch (e) {
        const errMsg = (e as Error).message || String(e)
        const isCancelled =
          run.controller.signal.aborted ||
          (e as Error).name === 'AbortError' ||
          /LLM 请求已取消|请求已取消|已中止|aborted|cancelled/i.test(errMsg)
        const finalReason = isCancelled ? 'cancelled' : 'error'
        if (run.turnPerf) {
          perf.span('turn', Date.now() - run.turnPerf.t0, {
            reason: finalReason,
            first_ms: run.turnPerf.firstMs,
            deltas: run.turnPerf.deltas,
            ...(isCancelled ? {} : { error: errMsg.slice(0, 200) }),
          })
          run.turnPerf = null
        }
        if (activeRuns.get(sid) === run) {
          if (!isCancelled) {
            send({ type: 'error', session: sid, message: errMsg })
          }
          send({
            type: 'turn-end',
            session: sid,
            reason: finalReason,
            ...(isCancelled ? {} : { error: errMsg }),
            ms: Date.now() - t0,
            text: '',
            stats: run.timeline.stats(),
          })
        }
      } finally {
        if (activeRuns.get(sid) === run) {
          if (run.stopWatchdog) {
            clearTimeout(run.stopWatchdog)
            run.stopWatchdog = undefined
          }
          if (turnAgent) turnAgent.signal = undefined
          const usage = sessionUsage(targetSession)
          send({ type: 'usage', session: sid, ...usage, contextWindow: contextWindowFor(usage.latestModel) })
          activeRuns.delete(sid)
          lagState.busy = activeRuns.size > 0
        }
      }
    })()

    run.promise = execPromise
  }

  const stopSessionTurn = async (sid: string): Promise<boolean> => {
    const run = activeRuns.get(sid)
    if (!run) return true
    run.controller.abort()
    approver.rejectSession(sid)
    asker.rejectSession(sid)
    const c = run.promise
    if (c) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cap = new Promise<void>((ok) => {
        timer = setTimeout(ok, 5000)
      })
      try {
        await Promise.race([c.catch(() => {}), cap])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return !activeRuns.has(sid)
  }

  const handleCommand = async (cmd: Record<string, unknown>): Promise<boolean> => {
    const session = getSession()
    switch (cmd.cmd) {
      case 'task': {
        const text = String(cmd.text ?? '').trim()
        const paths = Array.isArray(cmd.files) ? (cmd.files as unknown[]).filter((x): x is string => typeof x === 'string') : []
        const wantSid = typeof cmd.session === 'string' ? cmd.session.trim() : ''
        if (text || paths.length) {
          let target = session
          if (wantSid && wantSid !== session.id) {
            const existing = activeRuns.get(wantSid)
            if (existing) {
              target = existing.session
            } else {
              try {
                target = await Session.open(opts.dataDir, wantSid)
                attachReadModel(target)
              } catch {
                send({ type: 'error', session: wantSid, message: `找不到目标会话：${wantSid}` })
                return true
              }
            }
          }
          let effectiveText = text
          if (text.startsWith('/')) {
            const cmds = await discoverCustomCommands({ root: rootOf(target), dataDir: opts.dataDir }).catch(() => [])
            const hit = expandCustomCommand(text, cmds)
            if (hit) {
              effectiveText = hit.expanded
              send({ type: 'notice', session: target.id, text: `已展开自定义命令 /${hit.command.name}` })
            }
          }
          startTurn(target, effectiveText, paths)
        }
        return true
      }
      case 'insert': {
        const text = String(cmd.text ?? '').trim()
        const paths = Array.isArray(cmd.files) ? (cmd.files as unknown[]).filter((x): x is string => typeof x === 'string') : []
        if (!text && !paths.length) return true
        const wantSid = typeof cmd.session === 'string' ? cmd.session.trim() : ''
        const targetId = wantSid || session.id
        const active = activeRuns.get(targetId)
        if (active) {
          const target = active.session
          const p = await prepare(text, paths, target)
          const display = text || p.text
          active.insertQueue.push({
            text: p.text,
            displayText: display,
            ...(p.files?.length ? { files: p.files } : {}),
            at: Date.now(),
          })
          const n = p.files?.length ?? 0
          send({
            type: 'notice',
            session: target.id,
            text: n ? `已插话（带 ${n} 个附件）：当前步骤完成后模型立即看到` : '已插话：当前步骤完成后模型立即看到',
          })
        } else {
          let target = session
          if (wantSid && wantSid !== session.id) {
            try {
              target = await Session.open(opts.dataDir, wantSid)
              attachReadModel(target)
            } catch {
              send({ type: 'error', session: wantSid, message: `找不到目标会话：${wantSid}` })
              return true
            }
          }
          let effectiveText = text
          if (text.startsWith('/')) {
            const cmds = await discoverCustomCommands({ root: rootOf(target), dataDir: opts.dataDir }).catch(() => [])
            const hit = expandCustomCommand(text, cmds)
            if (hit) {
              effectiveText = hit.expanded
              send({ type: 'notice', session: target.id, text: `已展开自定义命令 /${hit.command.name}` })
            }
          }
          startTurn(target, effectiveText, paths)
        }
        return true
      }
      case 'approve': {
        const dec: Decision =
          cmd.decision === 'allowed-once' || cmd.allowed === true
            ? 'allowed-once'
            : cmd.decision === 'allowed-session'
              ? 'allowed-session'
              : 'denied'
        approver.decide(String(cmd.reqId ?? ''), dec)
        return true
      }
      case 'abort': {
        const want = String(cmd.session ?? '').trim()
        const targetId = want || session.id
        const active = activeRuns.get(targetId) ?? (!want && activeRuns.size === 1 ? [...activeRuns.values()][0] : undefined)
        if (!active) {
          if (activeRuns.size > 0) {
            send({ type: 'error', message: '当前会话没有在跑的轮次（另一个会话在跑，切回去再停）' })
          }
          return true
        }
        active.controller.abort()
        approver.rejectSession(active.sessionId)
        asker.rejectSession(active.sessionId)
        if (active.stopWatchdog) {
          send({ type: 'notice', text: '正在中断中，等这一轮退出' })
          return true
        }
        send({ type: 'notice', text: '已中断当前轮' })
        const sid = active.sessionId
        active.stopWatchdog = setTimeout(() => {
          active.stopWatchdog = undefined
          if (activeRuns.get(sid) !== active) return
          activeRuns.delete(sid)
          lagState.busy = activeRuns.size > 0
          send({ type: 'notice', text: '这一轮 20 秒还没有退出（有工具不响应中断），已强制结束并解锁界面' })
          send({ type: 'turn-end', session: sid, reason: 'cancelled', ms: 0, text: '', stats: active.timeline.stats() })
        }, 20_000)
        active.stopWatchdog.unref?.()
        return true
      }
      case 'job-kill': {
        const id = String(cmd.job ?? cmd.id ?? '').trim()
        const r = jobManager.kill(id)
        send({ type: 'notice', text: r.message })
        send({ type: 'jobs', jobs: jobManager.summaries(session.id) })
        return true
      }
      case 'job-clear': {
        const ids = Array.isArray(cmd.ids)
          ? (cmd.ids as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
          : undefined
        const n = await jobManager.clear(session.id, ids && ids.length ? ids : undefined)
        send({ type: 'jobs', jobs: jobManager.summaries(session.id) })
        if (n > 0 && ids && ids.length) send({ type: 'notice', text: `已清除 ${n} 个已结束的后台作业` })
        return true
      }
      case 'answer': {
        const value = typeof cmd.value === 'string' && cmd.value ? cmd.value : null
        asker.answer(String(cmd.reqId ?? ''), value)
        return true
      }
      default:
        return false
    }
  }

  return { startTurn, stopSessionTurn, notifyJobDone, runSubagent, handleCommand }
}
