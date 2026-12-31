#!/usr/bin/env node
/**
 * PackLeader 主机：给 GUI / Web 服务用的 NDJSON 双向通道（薄编排入口）。
 *
 *   stdin  ← 命令（每行一个 JSON，契约定义见 src/shared/protocol.ts）
 *   stdout → 事件（每行一个 JSON）
 *
 * 各领域命令已拆分至 `src/host/handlers/` 与 `src/host/`，本文件仅负责生命周期装配与命令路由。
 */

import { createInterface } from 'node:readline'
import { basename, dirname, join } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { ApprovalBroker } from './core/approval.ts'
import { Checkpoints } from './core/checkpoint.ts'
import { Agent, type PendingInsert, type Renderer } from './core/loop.ts'
import { estimateMessagesTokens, estimateTextTokens } from './core/compact.ts'
import { Policy, cleanPermissionRules, loadProjectPermissionRules, mergePermissionRules } from './core/policy.ts'
import { HookRunner, loadHooksConfig } from './core/hooks.ts'
import { CloudSyncManager } from './core/cloud-sync.ts'
import { ProxyManager } from './core/proxy-manager.ts'
import { TaskScheduler } from './core/scheduler.ts'
import { setCustomModelPrices } from './core/usage.ts'
import { Session } from './core/session.ts'
import {
  PERF_MODES,
  contextWindowOf,
  llmTimeoutsOf,
  loadSettings,
  maskKey,
  modelsOf,
  providersOf,
  reasoningFrom,
  reasoningExtraBody,
  saveSettings,
  visionFrom,
} from './core/settings.ts'
import type { PerfMode, Provider, ReasoningEffort } from './core/settings.ts'
import { PerfLog, resolveLogsDir, shouldEmitResSample, type ResThrottleState } from './core/perf.ts'
import { registerSecret } from './core/redact.ts'
import { formatSkillsContext, formatUserSkillsContext, materializeEnabledSkills, registerSkillSecrets, type SkillState } from './core/skills.ts'
import { SubagentManager } from './core/subagent-manager.ts'
import { McpManager, formatMcpConfigJson, registerMcpSecrets, type McpServersMap } from './core/mcp.ts'
import { MemoryStore } from './core/memory.ts'
import { discoverCustomCommands, formatProjectRulesContext } from './core/project-rules.ts'
import { loadPlan } from './core/plan.ts'
import { ReadModel } from './core/readmodel.ts'
import type { Mode } from './core/types.ts'
import { OpenAiClient } from './llm/openai.ts'
import { buildRoutedClients } from './llm/router.ts'
import { createDefaultTools } from './tools/index.ts'
import { JobManager } from './tools/jobs.ts'
import type { Audit } from './core/audit.ts'
import { APP_VERSION } from './core/version.ts'
import { closeTtsWorker } from './core/tts.ts'
import { FAST_CLIENT_COMMANDS } from './shared/protocol.ts'
import {
  HostApprover,
  HostAsker,
  createHostEmitter,
  parseHostArgs,
  summarizeCall,
} from './host/protocol.ts'
import { handleGitCommand } from './host/git.ts'
import { handleListModels } from './host/models.ts'
import { handleListDirs } from './host/dirs.ts'
import { handleFsRead, handleFsTree, handleFsWrite } from './host/files.ts'
import { handleMemoryCommand } from './host/memory.ts'
import { handleAgyCommand } from './host/cli-agents.ts'
import { createUpdateController } from './host/handlers/update.ts'
import { handleBookTtsCommand } from './host/handlers/books.ts'
import { handleSyncCommand } from './host/handlers/sync.ts'
import { handleDailyReportCommand } from './host/handlers/daily-report.ts'
import { handleDataRepairCommand } from './host/handlers/data-repair.ts'
import { discoverAllLocalNovelProjects, handleNovelCommand, rememberNovelDir } from './host/handlers/novel.ts'
import { handlePluginsCommand } from './host/handlers/plugins.ts'
import { handleProxyCommand } from './host/handlers/proxy.ts'
import { createConfigCommandHandler } from './host/handlers/config.ts'
import {
  collectSessionFileContext,
  handleSessionCommand,
  type SessionUsageSnapshot,
} from './host/handlers/sessions.ts'
import { createTurnController, type ActiveRun } from './host/handlers/turn.ts'

export { summarizeCall }

const { send, flushDeltas } = createHostEmitter()

const MEMORY_RULE_PROMPT =
  '记忆规则：每轮结束前，把值得长期记住的事实写进记忆（remember 工具，自动去重），默认就记，不要问用户要不要记。' +
  '项目约定/踩坑/决策记到默认 project；跨项目的个人通用偏好/回答风格/长期禁忌传 scope="global" 记到全局偏好。一条只写一件事，写成陈述句。'

function formatMemoryContext(
  projectItems: Array<{ text: string }>,
  globalItems: Array<{ text: string }> = [],
): string {
  const blocks: string[] = []
  if (globalItems.length) {
    const shown = globalItems.slice(-30)
    const body = shown.map((i) => `- ${i.text}`).join('\n')
    const more = globalItems.length > shown.length ? `\n（更早的 ${globalItems.length - shown.length} 条省略）` : ''
    blocks.push(`全局个人偏好记忆（跨所有工作目录生效，共 ${globalItems.length} 条）：\n${body}${more}`)
  }
  if (projectItems.length) {
    const shown = projectItems.slice(-40)
    const body = shown.map((i) => `- ${i.text}`).join('\n')
    const more = projectItems.length > shown.length ? `\n（更早的 ${projectItems.length - shown.length} 条省略）` : ''
    blocks.push(`当前工作目录已有的记忆（${projectItems.length} 条）：\n${body}${more}`)
  }
  return blocks.join('\n\n')
}

async function main(): Promise<void> {
  const opts = parseHostArgs(process.argv.slice(2))
  const saved = await loadSettings(opts.dataDir)
  const perfMode = ((): PerfMode => {
    const raw = process.env.PL_PERF ?? saved.perf ?? 'basic'
    return (PERF_MODES as readonly string[]).includes(raw) ? (raw as PerfMode) : 'basic'
  })()
  const logsRoot =
    opts.logsDir?.trim() ||
    (opts.dataDirSet
      ? join(opts.dataDir, 'logs')
      : process.env.PL_LOGS?.trim() || saved.logsDir?.trim() || resolveLogsDir(saved))
  const perf = new PerfLog('host', { mode: perfMode, dir: logsRoot })
  const bootT0 = Date.now()
  perf.point('start', { mode: perfMode, pid: process.pid, node: process.version })

  const writeHostCrash = (name: string, err: unknown): void => {
    try {
      const d = new Date()
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
      const message = err instanceof Error ? err.message : String(err ?? 'unknown')
      const stack = err instanceof Error && err.stack ? err.stack.slice(0, 2000) : ''
      const rec = { v: 1, src: 'host', ts: Date.now(), type: 'crash', name, pid: process.pid, message, ...(stack ? { stack } : {}) }
      mkdirSync(logsRoot, { recursive: true })
      appendFileSync(join(logsRoot, `crash-${ymd}.jsonl`), `${JSON.stringify(rec)}\n`, 'utf8')
      perf.point(name, { message: message.slice(0, 300) })
    } catch {
      /* ignore */
    }
  }
  process.on('uncaughtException', (err) => writeHostCrash('host-uncaught-exception', err))
  process.on('unhandledRejection', (reason) => writeHostCrash('host-unhandled-rejection', reason))

  const { list: savedProviders, active: savedActive } = providersOf(saved)
  const curProvider = savedProviders.find((p) => p.id === savedActive)
  const cfgKey = curProvider?.apiKey || saved.apiKey || ''
  const cfgBase = curProvider?.baseURL || saved.baseURL || ''
  const cfgModel = curProvider?.model || saved.model || ''
  if (!opts.apiKey) opts.apiKey = cfgKey || opts.apiKeyEnv
  if (!opts.baseURL) opts.baseURL = cfgBase || 'https://api.deepseek.com/v1'
  if (!opts.model) opts.model = cfgModel || 'deepseek-chat'
  if (saved.verify && !opts.noVerify && !opts.verify) opts.verify = saved.verify
  if (!opts.modeSet && saved.mode) opts.mode = saved.mode
  if (!opts.visionSet) opts.vision = visionFrom(saved)
  opts.llmTimeouts = llmTimeoutsOf(saved)

  const { Audit: AuditClass } = await import('./core/audit.ts')
  const audit: Audit = await AuditClass.open(join(opts.dataDir, 'audit.sqlite'), { logsDir: logsRoot })
  setCustomModelPrices(saved.customPrices)
  let globalPermRules = saved.permissionRules
  let budgetCfg = saved.budget
  let routesCfg = saved.routes
  let webSearchCfg = saved.webSearch
  const registerWebSearchSecrets = (ws?: typeof webSearchCfg): void => {
    if (!ws) return
    if (ws.tavilyApiKey) registerSecret(ws.tavilyApiKey)
    if (ws.exaApiKey) registerSecret(ws.exaApiKey)
    if (ws.searchApiKey) registerSecret(ws.searchApiKey)
  }
  registerWebSearchSecrets(webSearchCfg)
  registerSecret(opts.apiKey)
  let skillStates: Record<string, SkillState> | undefined = saved.skills
  registerSkillSecrets(skillStates)
  void materializeEnabledSkills(opts.dataDir, skillStates)
  let mcpServers: McpServersMap | undefined = saved.mcpServers
  registerMcpSecrets(mcpServers)
  let hostReady = false

  const updateCtrl = createUpdateController({
    dataDir: opts.dataDir,
    saved,
    send,
    isReady: () => hostReady,
  })

  const checkpoints = new Checkpoints(join(opts.dataDir, 'ckpt'))
  let memory = new MemoryStore(opts.dataDir, opts.root)
  const globalMemory = MemoryStore.forGlobal(opts.dataDir)
  const activeRuns = new Map<string, ActiveRun>()
  let agyPath: string = typeof saved.agyPath === 'string' ? saved.agyPath.trim() : ''
  let agyAddDirs: string[] = Array.isArray(saved.agyAddDirs)
    ? saved.agyAddDirs.map((d) => String(d ?? '').trim()).filter(Boolean)
    : []

  const jobManager = new JobManager(opts.dataDir, () => {
    if (hostReady) send({ type: 'jobs', jobs: jobManager.summaries(session?.id) })
  })

  let reasoning = reasoningFrom(saved)
  const llm = new OpenAiClient({
    baseURL: opts.baseURL,
    apiKey: opts.apiKey,
    model: opts.model,
    api: curProvider?.api,
    extraBody: reasoningExtraBody(reasoning),
    ...opts.llmTimeouts,
  })
  const policy = new Policy(opts.root, opts.mode, mergePermissionRules(globalPermRules, loadProjectPermissionRules(opts.root)))
  let session!: Session
  let agent!: Agent
  let tools!: ReturnType<typeof createDefaultTools>

  // ---------- 性能采样：event loop lag 与资源占用 ----------
  const lagState = { busy: false, lastCmd: '' }
  let lagPrev = Date.now()
  const lagTimer = setInterval(() => {
    const now = Date.now()
    const lag = now - lagPrev - 100
    lagPrev = now
    if (lag >= 10_000) {
      perf.point('suspend', { gap_ms: Math.round(lag) })
      return
    }
    if (lag >= 100) {
      perf.point('loop-lag', {
        lag_ms: Math.round(lag),
        busy: lagState.busy,
        ...(lagState.lastCmd ? { cmd: lagState.lastCmd } : {}),
      })
    }
  }, 100)
  lagTimer.unref?.()

  let cpuPrev = process.cpuUsage()
  let cpuPrevAt = Date.now()
  const resThrottle: ResThrottleState = { lastWriteAt: 0, lastRss: -1, lastBusy: null }
  const resTimer = setInterval(() => {
    const now = Date.now()
    const du = process.cpuUsage(cpuPrev)
    const gap = now - cpuPrevAt
    cpuPrev = process.cpuUsage()
    cpuPrevAt = now
    const m = process.memoryUsage()
    const cpu = gap > 0 ? Math.round(((du.user + du.system) / 1000 / gap) * 100) / 10 : 0
    const rssMb = Math.round(m.rss / 1048576)
    const heapMb = Math.round(m.heapUsed / 1048576)
    if (!shouldEmitResSample(resThrottle, { cpu, rssMb, busy: lagState.busy }, now)) return
    perf.point('res', { cpu, rss_mb: rssMb, heap_mb: heapMb, busy: lagState.busy })
  }, 5000)
  resTimer.unref?.()

  const defaultRoot = opts.root
  const sessionPolicies = new Map<string, Policy>()
  const rootOf = (s: Session): string => {
    const want = (s.meta.cwd ?? '').trim()
    return want && existsSync(want) ? want : defaultRoot
  }
  const policyOf = (s: Session): Policy => {
    let p = sessionPolicies.get(s.id)
    if (!p) {
      const r = rootOf(s)
      p = new Policy(r, policy.mode, mergePermissionRules(globalPermRules, loadProjectPermissionRules(r)))
      sessionPolicies.set(s.id, p)
    }
    return p
  }
  const setModeAll = (m: Mode): void => {
    policy.setMode(m)
    for (const p of sessionPolicies.values()) p.setMode(m)
  }

  const approver = new HostApprover(send)
  const asker = new HostAsker(send)

  let providerList: Provider[] = savedProviders
  let activeId = savedActive

  const contextWindowFor = (model: string): number | null => {
    const active = providerList.find((p) => p.id === activeId)
    let provider = active
    if (model && !(active && (active.model === model || active.models?.includes(model)))) {
      provider = providerList.find((p) => p.model === model || p.models?.includes(model)) ?? active
    }
    return contextWindowOf(provider, model) ?? null
  }

  const sessionLlmConfig = (forSession: Session = session) => {
    const sm = forSession?.meta ?? {}
    const wantPid = (sm.providerId ?? '').trim()
    const wantModel = (sm.model ?? '').trim()
    let provider = wantPid ? providerList.find((p) => p.id === wantPid) : undefined
    if (!provider && wantModel) {
      const globalActive = providerList.find((p) => p.id === activeId)
      if (globalActive && (globalActive.model === wantModel || globalActive.models?.includes(wantModel))) {
        provider = globalActive
      } else {
        provider = providerList.find((p) => p.model === wantModel || p.models?.includes(wantModel)) ?? globalActive
      }
    }
    if (!provider) provider = providerList.find((p) => p.id === activeId)
    const providerId = provider?.id ?? activeId
    const model = wantModel || provider?.model || opts.model
    const baseURL = provider?.baseURL ?? opts.baseURL
    const apiKey = provider?.apiKey ?? opts.apiKey
    const effReasoning: ReasoningEffort =
      sm.reasoning === 'auto' || sm.reasoning === 'low' || sm.reasoning === 'medium' || sm.reasoning === 'high'
        ? sm.reasoning
        : reasoning
    return {
      provider,
      providerId,
      model,
      baseURL,
      apiKey,
      reasoning: effReasoning,
      contextWindow: contextWindowOf(provider, model) ?? null,
    }
  }

  const createSessionLlm = (forSession: Session): OpenAiClient => {
    const eff = sessionLlmConfig(forSession)
    registerSecret(eff.apiKey)
    return new OpenAiClient({
      baseURL: eff.baseURL,
      apiKey: eff.apiKey,
      model: eff.model,
      api: eff.provider?.api,
      extraBody: reasoningExtraBody(eff.reasoning),
      ...opts.llmTimeouts,
    })
  }

  const meta = () => ({
    cwd: opts.root,
    mode: policy.mode,
    model: llm.cfg.model,
    baseURL: opts.baseURL,
    version: APP_VERSION,
  })

  const readModel = ReadModel.open(opts.dataDir)
  const attachReadModel = (s: Session): void => {
    s.onAppend = undefined
    if (!readModel) return
    s.onAppend = (e) => readModel.onEvent(s, e)
    readModel.syncSession(s)
  }

  const answerAfter = (forSession: Session, start: number): string => {
    for (let i = start + 1; i < forSession.events.length; i++) {
      const event = forSession.events[i]!
      if (event.kind === 'user/message') return ''
      if (event.kind === 'assistant/message') {
        const text = event.text.replace(/\s+/g, ' ').trim()
        if (text) return text.slice(0, 160)
      }
    }
    return ''
  }

  const questionPositions = (
    forSession: Session = session,
  ): Array<{ eventIndex: number; seq: number; text: string; answer: string; at: number }> =>
    forSession.events.flatMap((event, eventIndex) =>
      event.kind === 'user/message' && !event.text.startsWith('[自动验证]')
        ? [
            {
              eventIndex,
              seq: event.seq,
              text: event.text.replace(/\s+/g, ' ').trim().slice(0, 100),
              answer: answerAfter(forSession, eventIndex),
              at: event.at,
            },
          ]
        : [],
    )

  const sessionUsage = (forSession: Session = session): SessionUsageSnapshot => {
    let calls = 0
    let prompt = 0
    let completion = 0
    let cacheRead = 0
    let cacheWrite = 0
    let latestPrompt = 0
    let latestCacheRead = 0
    let latestModel = ''
    let lastUsageSeq = 0
    let lastCompactionSeq = 0
    for (const e of forSession.events) {
      if (e.kind === 'compaction/summary' || e.kind === 'compaction/prune') {
        lastCompactionSeq = Math.max(lastCompactionSeq, e.seq)
        if (e.kind === 'compaction/summary' && e.usage) {
          calls++
          prompt += e.usage.prompt
          completion += e.usage.completion
          cacheRead += e.usage.cacheRead
          cacheWrite += e.usage.cacheWrite ?? 0
        }
        continue
      }
      if (e.kind !== 'llm/usage') continue
      calls++
      prompt += e.prompt
      completion += e.completion
      cacheRead += e.cacheRead
      cacheWrite += e.cacheWrite ?? 0
      latestPrompt =
        typeof e.contextTokens === 'number' && e.contextTokens > 0 ? e.contextTokens : e.prompt
      latestCacheRead = e.cacheRead
      latestModel = e.model
      lastUsageSeq = e.seq
    }
    if (lastCompactionSeq > lastUsageSeq) {
      if (forSession === session && agent) {
        latestPrompt = agent.estimateCurrentContextTokens()
      } else {
        latestPrompt =
          estimateMessagesTokens(forSession.deriveMessages({ vision: opts.vision })) +
          estimateTextTokens(JSON.stringify(tools.schemas())) +
          600
      }
      latestCacheRead = 0
    }
    return { calls, prompt, completion, cacheRead, cacheWrite, latestPrompt, latestCacheRead, latestModel }
  }

  let mcpManager!: McpManager
  let turnCtrl!: ReturnType<typeof createTurnController>
  let subagentManager!: SubagentManager
  let taskScheduler!: TaskScheduler
  const proxyManager = new ProxyManager(opts.dataDir)
  await proxyManager.load()
  const cloudSync = new CloudSyncManager(opts.dataDir)
  await cloudSync.load()
  let activeNovelDir: string | null = null

  const createToolsForRoot = (rootDir: string, mem: MemoryStore) =>
    rootDir === opts.root && tools
      ? tools
      : createDefaultTools({
          root: rootDir,
          dataDir: opts.dataDir,
          memory: mem,
          globalMemory,
          skills: () => skillStates,
          mcp: mcpManager,
          jobs: jobManager,
          onJobDone: (job) => turnCtrl.notifyJobDone(job),
          subagent: (req) => turnCtrl.runSubagent(req),
          subagentManager,
          scheduler: taskScheduler,
          proxyManager,
          webSearch: () => webSearchCfg,
        })

  const buildAgent = async (
    forSession: Session = session,
    overrides?: {
      memory?: MemoryStore
      tools?: ReturnType<typeof createDefaultTools>
      renderer?: Renderer
      signal?: AbortSignal
      insertQueue?: PendingInsert[]
      noApproval?: boolean
      policy?: Policy
      maxSteps?: number
    },
  ): Promise<Agent> => {
    const sid = forSession.id
    const sessRoot = rootOf(forSession)
    const curMemory = overrides?.memory ?? (sessRoot === opts.root ? memory : new MemoryStore(opts.dataDir, sessRoot))
    const curTools = overrides?.tools ?? createToolsForRoot(sessRoot, curMemory)
    const sessBroker = overrides?.noApproval ? new ApprovalBroker('allow') : new ApprovalBroker('ask', approver.forSession(sid))
    const sessLlm = createSessionLlm(forSession)
    const effCfg = sessionLlmConfig(forSession)
    const routed = buildRoutedClients({
      providers: providerList,
      primaryProviderId: effCfg.providerId,
      routes: routesCfg,
      reasoning: effCfg.reasoning,
      timeouts: opts.llmTimeouts,
    })
    return new Agent({
      session: forSession,
      llm: sessLlm,
      fastLlm: routed.fastLlm,
      fallbackLlms: routed.fallbackLlms,
      tools: curTools,
      policy: overrides?.policy ?? policyOf(forSession),
      broker: sessBroker,
      checkpoints,
      audit,
      dataDir: opts.dataDir,
      renderer: overrides?.renderer,
      maxSteps: overrides?.maxSteps ?? opts.maxSteps,
      verify: opts.noVerify ? null : opts.verify === '' ? undefined : { label: opts.verify },
      systemPrompt: MEMORY_RULE_PROMPT,
      runtimeContext: async () =>
        [
          await formatProjectRulesContext({ root: sessRoot, dataDir: opts.dataDir }),
          formatMemoryContext(await curMemory.all(), await globalMemory.all()),
          formatSkillsContext(skillStates, { root: sessRoot, dataDir: opts.dataDir }),
          await formatUserSkillsContext({ root: sessRoot, dataDir: opts.dataDir }),
          mcpManager.describeForContext(),
        ]
          .filter(Boolean)
          .join('\n\n'),
      ask: (req) => asker.ask(req, sid),
      signal: overrides?.signal,
      vision: opts.vision,
      insertQueue: overrides?.insertQueue,
      contextWindow: () => contextWindowFor(sessLlm.cfg.model),
      hooks: new HookRunner(loadHooksConfig({ root: sessRoot, dataDir: opts.dataDir }), sessRoot),
      ...(budgetCfg
        ? {
            budget: {
              ...budgetCfg,
              dailySpentRmb: () => audit.queryUsageReport({ range: 'today', recentLimit: 1 }).summary.costRmb,
            },
          }
        : {}),
    })
  }

  turnCtrl = createTurnController({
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
    getSession: () => session,
    getMemory: () => memory,
    getProviderList: () => providerList,
    getAgyPath: () => agyPath,
    getAgyAddDirs: () => agyAddDirs,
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
  })

  subagentManager = new SubagentManager({
    runner: (req) => turnCtrl.runSubagent(req),
    onDone: (summary) => {
      const target = summary.parentSessionId ? activeRuns.get(summary.parentSessionId) : undefined
      const line = `[异步子代理完成] ${summary.id}（${summary.label}）状态=${summary.status}${summary.worktreeBranch ? ` 分支=${summary.worktreeBranch}` : ''}，用 subagent_status(agent_id="${summary.id}") 查看完整结论。`
      if (target) target.insertQueue.push({ text: line, at: Date.now() })
      else send({ type: 'notice', text: line })
    },
    onChange: (items) => {
      if (hostReady) send({ type: 'subagents', items })
    },
  })

  taskScheduler = new TaskScheduler(opts.dataDir, async (task) => {
    const schMode: Mode =
      task.mode === 'full' || task.mode === 'guarded' || task.mode === 'read-only' ? task.mode : 'read-only'
    send({ type: 'notice', text: `[定时任务触发] ${task.name}（${task.cron}，模式=${schMode}）` })
    if (!hostReady) return
    try {
      const wantModel = (task.model ?? '').trim()
      // 指定了模型就锁定到具体供应商：优先任务里存的 providerId（同名模型跨供应商时不歧义），
      // 其次全局 active 若提供该模型，最后按模型名在全部供应商里找。
      // 找不到就报错跳过——不能静默落到全局 active 去跑别的模型（曾出现选 deepseek 实际跑成 gemini）
      let schProvider: Provider | undefined
      if (wantModel) {
        const wantPid = (task.providerId ?? '').trim()
        const act = providerList.find((p) => p.id === activeId)
        schProvider =
          (wantPid ? providerList.find((p) => p.id === wantPid) : undefined) ??
          (act && (act.model === wantModel || act.models?.includes(wantModel)) ? act : undefined) ??
          providerList.find((p) => p.model === wantModel || p.models?.includes(wantModel))
        if (!schProvider) {
          send({
            type: 'error',
            message: `定时任务「${task.name}」指定的模型 ${wantModel} 不在任何已配置的供应商里，已跳过本次执行（请编辑该任务重新选择模型）`,
          })
          return
        }
      }
      const schCwd = task.cwd && existsSync(task.cwd) ? task.cwd : opts.root
      // 同一个定时任务复用同一条对话：优先复用当前已打开的内存会话或按 task.sessionId 加载历史会话；
      // 若原会话已被用户删除则自动重建并回写新 sessionId
      let schSess: Session | null = null
      const boundId = (task.sessionId ?? '').trim()
      if (boundId) {
        if (session && session.id === boundId) {
          schSess = session
        } else {
          try {
            schSess = await Session.open(opts.dataDir, boundId)
          } catch {
            schSess = null
          }
        }
      }
      if (schSess && activeRuns.has(schSess.id)) {
        send({ type: 'notice', text: `[定时任务跳过] ${task.name} 上一次执行尚未结束，跳过本次触发` })
        return
      }
      if (!schSess) {
        schSess = await Session.create(opts.dataDir, {
          ...meta(),
          cwd: schCwd,
          mode: schMode,
          ...(wantModel ? { model: wantModel } : {}),
          ...(schProvider ? { baseURL: schProvider.baseURL } : {}),
        })
        await taskScheduler.setSessionId(task.id, schSess.id).catch(() => {})
        send({ type: 'schedules', items: taskScheduler.list() })
      }
      // 关键：Session.setMeta 只写盘，必须把返回值赋回 schSess.meta。
      // 否则内存里的会话 meta 没有 model/providerId，sessionLlmConfig 只能回落全局 active（会跑错模型）
      schSess.meta = await Session.setMeta(opts.dataDir, schSess.id, {
        title: `[定时] ${task.name}`,
        cwd: schCwd,
        ...(task.group ? { group: task.group } : {}),
        ...(wantModel ? { model: wantModel } : {}),
        ...(schProvider ? { providerId: schProvider.id } : {}),
      }).catch(() => ({
        ...schSess!.meta,
        cwd: schCwd,
        ...(wantModel ? { model: wantModel } : {}),
        ...(schProvider ? { providerId: schProvider.id } : {}),
      }))
      attachReadModel(schSess)
      // 为定时会话绑定独立策略（默认 read-only 不卡审批，信任任务可设 full），避免沿用宿主 guarded 在后台静默挂起
      sessionPolicies.set(
        schSess.id,
        new Policy(schCwd, schMode, mergePermissionRules(globalPermRules, loadProjectPermissionRules(schCwd))),
      )
      // 推送最新会话列表，确保新创建的定时会话立即出现在侧栏中可供查看（guarded 模式下亦可点开审批）
      void Session.list(opts.dataDir)
        .then((items) => send({ type: 'sessions', items }))
        .catch(() => {})
      turnCtrl.startTurn(schSess, task.prompt, [])
    } catch (e) {
      send({ type: 'error', message: `定时任务 ${task.name} 启动失败：${(e as Error).message}` })
    }
  })

  const rebuildDefaultTools = () => {
    tools = createDefaultTools({
      root: opts.root,
      dataDir: opts.dataDir,
      memory,
      globalMemory,
      skills: () => skillStates,
      mcp: mcpManager,
      jobs: jobManager,
      onJobDone: (job) => turnCtrl.notifyJobDone(job),
      subagent: (req) => turnCtrl.runSubagent(req),
      subagentManager,
      scheduler: taskScheduler,
      proxyManager,
      webSearch: () => webSearchCfg,
    })
  }

  mcpManager = new McpManager({
    onChange: () => {
      if (!hostReady) return
      rebuildDefaultTools()
      void buildAgent().then((a) => { agent = a }).catch(() => {})
      send({
        type: 'mcp',
        servers: mcpManager.statuses(),
        configJson: formatMcpConfigJson(mcpServers),
      })
    },
  })
  rebuildDefaultTools()

  const pushCustomCommands = (rootDir: string): void => {
    void discoverCustomCommands({ root: rootDir, dataDir: opts.dataDir })
      .then((list) => {
        send({
          type: 'custom-commands',
          commands: list.map((c) => ({ name: c.name, description: c.description, path: c.path })),
        })
      })
      .catch(() => {})
  }

  const applyRoot = (dir: string): void => {
    opts.root = dir
    policy.setRoot(dir)
    policyOf(session).setRoot(dir)
    memory = new MemoryStore(opts.dataDir, dir)
    rebuildDefaultTools()
    if (hostReady) pushCustomCommands(dir)
  }

  const adoptSessionRoot = async (s: Session): Promise<void> => {
    const want = rootOf(s)
    if (want !== opts.root) applyRoot(want)
    if ((s.meta.cwd ?? '').trim() !== want) {
      await Session.setMeta(opts.dataDir, s.id, { cwd: want })
      s.meta.cwd = want
    }
  }

  if (opts.session) session = await Session.open(opts.dataDir, opts.session)
  else if (opts.cont) session = (await Session.latest(opts.dataDir)) ?? (await Session.create(opts.dataDir, meta()))
  else session = await Session.create(opts.dataDir, meta())

  attachReadModel(session)
  await adoptSessionRoot(session)
  agent = await buildAgent()

  const unfinishedTurn = (): boolean => {
    let open = false
    for (const ev of session.events) {
      if (ev.kind === 'turn/start') open = true
      else if (ev.kind === 'turn/end') open = false
    }
    return open
  }

  const applyProvider = (p: Provider | undefined): void => {
    if (!p) return
    activeId = p.id
    opts.baseURL = p.baseURL
    opts.apiKey = p.apiKey
    opts.model = p.model
    llm.cfg.baseURL = p.baseURL
    llm.cfg.apiKey = p.apiKey
    llm.cfg.model = p.model
    llm.cfg.api = p.api
    registerSecret(p.apiKey)
  }

  const publicProvider = (p: Provider): Record<string, unknown> => ({
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    model: p.model,
    api: p.api ?? '',
    contextWindow: p.contextWindow ?? null,
    modelContextWindows: p.modelContextWindows ?? null,
    models: modelsOf(p),
    apiKeyMasked: maskKey(p.apiKey),
    hasKey: Boolean(p.apiKey),
  })

  const state = (): Record<string, unknown> => {
    const curRun = activeRuns.get(session.id)
    const runningSessions = [...activeRuns.keys()]
    const primaryRunning = curRun ? session.id : (runningSessions[0] ?? null)
    const primaryStep = curRun ? curRun.step : (primaryRunning ? (activeRuns.get(primaryRunning)?.step ?? 0) : 0)
    const eff = sessionLlmConfig(session)
    return {
      type: 'ready',
      version: APP_VERSION,
      nodeVersion: process.version,
      session: session.id,
      title: session.title(),
      cwd: opts.root,
      mode: policy.mode,
      model: eff.model,
      baseURL: eff.baseURL,
      apiKeyMasked: maskKey(eff.apiKey),
      hasKey: Boolean(eff.apiKey),
      maxSteps: opts.maxSteps,
      verify: opts.verify,
      vision: opts.vision,
      reasoning: eff.reasoning,
      providers: providerList.map(publicProvider),
      activeProvider: eff.providerId,
      defaultProvider: activeId,
      usage: sessionUsage(),
      contextWindow: eff.contextWindow ?? contextWindowFor(sessionUsage().latestModel),
      historyCount: session.events.length,
      questions: questionPositions(),
      outline: session.outline(),
      logsDir: audit.logsDir,
      runningSessions,
      runningSession: primaryRunning,
      runningStep: primaryStep,
      runningTurn: curRun ? curRun.liveTurn : null,
      unfinished: curRun ? false : unfinishedTurn(),
      pendingApproval: approver.lastFor(session.id) ?? null,
      pendingQuestion: asker.lastFor(session.id) ?? null,
      jobs: jobManager.summaries(session.id),
      subagents: subagentManager.list(session.id),
      update: { ...updateCtrl.state },
    }
  }

  // 先把定时任务读进来再发 ready：界面收到 ready 就会发 schedule-list / schedule-run，
  // 晚一步加载会让列表先闪空、甚至手动触发的 runNow 找不到任务
  await taskScheduler.load().catch(() => {})
  if (!process.env.PL_NO_SCHEDULER) taskScheduler.start()
  send(state())
  hostReady = true
  pushCustomCommands(opts.root)
  void loadPlan(opts.dataDir, session.id)
    .then((plan) => {
      if (plan && plan.status === 'draft') send({ type: 'plan', session: session.id, plan })
    })
    .catch(() => {})
  if (updateCtrl.state.mode !== 'manual' && !process.env.PL_NO_AUTO_UPDATE) {
    const t = setTimeout(() => { void updateCtrl.check(false) }, 4000)
    t.unref()
  }
  perf.point('ready', { ms: Date.now() - bootT0, events: session.events.length, tools: tools.all().length })
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    void mcpManager.sync(mcpServers).catch(() => {})
  }

  // ---------- 领域命令处理器装配 ----------
  const handleConfigCmd = createConfigCommandHandler({
    opts,
    llm,
    audit,
    readModel,
    send,
    getSession: () => session,
    setSession: (s) => { session = s },
    getProviderList: () => providerList,
    setProviderList: (list) => { providerList = list },
    getActiveId: () => activeId,
    getReasoning: () => reasoning,
    getAgyPath: () => agyPath,
    setAgyPath: (p) => { agyPath = p },
    getAgyAddDirs: () => agyAddDirs,
    setAgyAddDirs: (dirs) => { agyAddDirs = dirs },
    setSkillStates: (s) => { skillStates = s },
    setModeAll,
    applyProvider,
    publicProvider,
    sessionLlmConfig,
    contextWindowFor,
    attachReadModel,
    meta,
    state,
    rebuildAgent: async (s) => { agent = await buildAgent(s) },
  })

  const handleCommand = async (cmd: Record<string, unknown>): Promise<void> => {
    if (cmd.cmd === 'ping') { send({ type: 'pong' }); return }
    if (cmd.cmd === 'list-models') {
      handleListModels(cmd, {
        dataDir: opts.dataDir,
        defaultBaseURL: opts.baseURL,
        defaultApiKey: opts.apiKey,
        providerList,
        activeId,
        publicProvider,
        send,
      })
      return
    }
    if (cmd.cmd === 'list-dirs') { await handleListDirs(cmd, opts.root, send); return }
    if (cmd.cmd === 'fs-tree') {
      const fctx = await collectSessionFileContext(session, checkpoints)
      await handleFsTree(cmd, opts.root, send, fctx)
      return
    }
    if (cmd.cmd === 'fs-write') { await handleFsWrite(cmd, opts.root, send); return }
    if (cmd.cmd === 'fs-read') {
      const fctx = await collectSessionFileContext(session, checkpoints)
      await handleFsRead(cmd, opts.root, send, fctx)
      return
    }
    if (cmd.cmd === 'git-branches' || cmd.cmd === 'git-refresh' || cmd.cmd === 'git-switch' || cmd.cmd === 'git-pull') {
      handleGitCommand(cmd, {
        root: opts.root,
        mode: policy.mode,
        activeRunRoots: [...activeRuns.values()].map((r) => r.root),
        send,
      })
      return
    }
    if (cmd.cmd === 'subagent-cancel') {
      const id = String(cmd.id ?? '').trim()
      if (id) {
        const r = subagentManager.cancel(id)
        send({ type: 'notice', text: r.message })
        send({ type: 'subagents', items: subagentManager.list(session.id) })
      }
      return
    }
    if (cmd.cmd === 'subagent-clear') {
      const ids = Array.isArray(cmd.ids)
        ? (cmd.ids as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
        : undefined
      subagentManager.clear(session.id, ids && ids.length ? ids : undefined)
      send({ type: 'subagents', items: subagentManager.list(session.id) })
      return
    }
    if (cmd.cmd === 'permission-rule-add') {
      const scope = cmd.scope === 'deny' || cmd.scope === 'ask' ? cmd.scope : 'allow'
      const expr = String(cmd.expr ?? '').trim()
      const persist = cmd.persist === 'global' ? 'global' : 'project'
      if (!expr) return
      if (persist === 'global') {
        const cur = globalPermRules ?? {}
        const list = [...new Set([...(cur[scope] ?? []), expr])]
        const nextRules = cleanPermissionRules({ ...cur, [scope]: list })
        globalPermRules = nextRules
        await saveSettings(opts.dataDir, { permissionRules: nextRules })
      } else {
        const dir = join(opts.root, '.packleader')
        const file = join(dir, 'permissions.json')
        let cur: Record<string, unknown> = {}
        try {
          if (existsSync(file)) cur = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
        } catch {
          cur = {}
        }
        const existing = Array.isArray(cur[scope]) ? (cur[scope] as unknown[]).map((x) => String(x)) : []
        cur[scope] = [...new Set([...existing, expr])]
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, `${JSON.stringify(cur, null, 2)}\n`, 'utf8')
      }
      const merged = mergePermissionRules(globalPermRules, loadProjectPermissionRules(opts.root))
      policy.setRules(merged)
      for (const p of sessionPolicies.values()) p.setRules(merged)
      send({ type: 'notice', text: `已添加权限规则（${persist === 'global' ? '全局' : '当前项目'} ${scope}）：${expr}` })
      return
    }
    if (cmd.cmd === 'governance-save') {
      const nextRules = cleanPermissionRules(cmd.permissionRules)
      const rawBudget = cmd.budget && typeof cmd.budget === 'object' ? (cmd.budget as Record<string, unknown>) : undefined
      const perTurnRmb = rawBudget && Number(rawBudget.perTurnRmb) > 0 ? Number(rawBudget.perTurnRmb) : undefined
      const dailyRmb = rawBudget && Number(rawBudget.dailyRmb) > 0 ? Number(rawBudget.dailyRmb) : undefined
      const action = rawBudget?.action === 'pause' ? ('pause' as const) : ('warn' as const)
      const nextBudget = perTurnRmb || dailyRmb ? { ...(perTurnRmb ? { perTurnRmb } : {}), ...(dailyRmb ? { dailyRmb } : {}), action } : undefined
      const rawRoutes = cmd.routes && typeof cmd.routes === 'object' ? (cmd.routes as Record<string, unknown>) : undefined
      const fastModel = typeof rawRoutes?.fastModel === 'string' && rawRoutes.fastModel.trim() ? rawRoutes.fastModel.trim() : undefined
      const fallbackProviders = Array.isArray(rawRoutes?.fallbackProviders)
        ? (rawRoutes.fallbackProviders as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
        : undefined
      const nextRoutes = fastModel || fallbackProviders?.length
        ? { ...(fastModel ? { fastModel } : {}), ...(fallbackProviders?.length ? { fallbackProviders } : {}) }
        : undefined
      globalPermRules = nextRules
      budgetCfg = nextBudget
      routesCfg = nextRoutes
      await saveSettings(opts.dataDir, {
        permissionRules: nextRules,
        budget: nextBudget,
        routes: nextRoutes,
      })
      const merged = mergePermissionRules(globalPermRules, loadProjectPermissionRules(opts.root))
      policy.setRules(merged)
      for (const p of sessionPolicies.values()) p.setRules(merged)
      agent = await buildAgent()
      send({
        type: 'governance-saved',
        budget: nextBudget ?? null,
        permissionRules: nextRules ?? null,
        routes: nextRoutes ?? null,
      })
      send({ type: 'notice', text: '治理与路由配置已保存并立即生效' })
      return
    }
    if (cmd.cmd === 'web-search-status') {
      send({
        type: 'web-search-status',
        tavilyMasked: maskKey(webSearchCfg?.tavilyApiKey ?? ''),
        exaMasked: maskKey(webSearchCfg?.exaApiKey ?? ''),
        searchUrl: webSearchCfg?.searchUrl ?? '',
        searchApiKeyMasked: maskKey(webSearchCfg?.searchApiKey ?? ''),
        envConfigured: Boolean(
          process.env.PL_SEARCH_URL?.trim() ||
            process.env.TAVILY_API_KEY?.trim() ||
            process.env.EXA_API_KEY?.trim(),
        ),
      })
      return
    }
    if (cmd.cmd === 'web-search-save') {
      const patchWs: Record<string, string | undefined> = {}
      for (const k of ['tavilyApiKey', 'exaApiKey', 'searchUrl', 'searchApiKey'] as const) {
        if (typeof cmd[k] === 'string') patchWs[k] = cmd[k] as string
      }
      const savedNext = await saveSettings(opts.dataDir, { webSearch: patchWs })
      webSearchCfg = savedNext.webSearch
      registerWebSearchSecrets(webSearchCfg)
      send({
        type: 'web-search-status',
        tavilyMasked: maskKey(webSearchCfg?.tavilyApiKey ?? ''),
        exaMasked: maskKey(webSearchCfg?.exaApiKey ?? ''),
        searchUrl: webSearchCfg?.searchUrl ?? '',
        searchApiKeyMasked: maskKey(webSearchCfg?.searchApiKey ?? ''),
        envConfigured: Boolean(
          process.env.PL_SEARCH_URL?.trim() ||
            process.env.TAVILY_API_KEY?.trim() ||
            process.env.EXA_API_KEY?.trim(),
        ),
      })
      send({ type: 'notice', text: '联网搜索配置已保存并立即生效' })
      return
    }
    if (cmd.cmd === 'schedule-list') {
      send({ type: 'schedules', items: taskScheduler.list() })
      return
    }
    if (cmd.cmd === 'schedule-add') {
      try {
        const name = String(cmd.name ?? '').trim()
        const cron = String(cmd.cron ?? '').trim()
        const prompt = String(cmd.prompt ?? '').trim()
        const cwd = typeof cmd.cwd === 'string' && cmd.cwd.trim() ? cmd.cwd.trim() : opts.root
        const rawMode = String(cmd.mode ?? '')
        const mode = rawMode === 'full' || rawMode === 'guarded' || rawMode === 'read-only' ? rawMode : 'read-only'
        const group = typeof cmd.group === 'string' && cmd.group.trim() ? cmd.group.trim() : undefined
        const model = typeof cmd.model === 'string' && cmd.model.trim() ? cmd.model.trim() : undefined
        const providerId =
          typeof cmd.providerId === 'string' && cmd.providerId.trim() ? cmd.providerId.trim() : undefined
        const expiresAt = typeof cmd.expiresAt === 'number' && Number.isFinite(cmd.expiresAt) && cmd.expiresAt > 0
          ? Math.round(cmd.expiresAt)
          : undefined
        if (!cron || !prompt) {
          send({ type: 'error', message: '请填写完整的 Cron 表达式和执行指令' })
          return
        }
        await taskScheduler.add({ name: name || '定时任务', cron, prompt, cwd, mode, group, model, providerId, expiresAt })
        send({ type: 'schedules', items: taskScheduler.list() })
        send({ type: 'notice', text: `已添加定时任务「${name || '定时任务'}」（${cron}）` })
      } catch (e) {
        send({ type: 'error', message: `添加定时任务失败：${(e as Error).message}` })
      }
      return
    }
    if (cmd.cmd === 'schedule-update') {
      try {
        const id = String(cmd.id ?? '').trim()
        if (!id) return
        const rawMode = String(cmd.mode ?? '')
        const mode = rawMode === 'full' || rawMode === 'guarded' || rawMode === 'read-only' ? rawMode : undefined
        const updated = await taskScheduler.update(id, {
          ...(typeof cmd.name === 'string' ? { name: cmd.name } : {}),
          ...(typeof cmd.cron === 'string' ? { cron: cmd.cron } : {}),
          ...(typeof cmd.prompt === 'string' ? { prompt: cmd.prompt } : {}),
          ...(typeof cmd.cwd === 'string' ? { cwd: cmd.cwd } : {}),
          ...(mode ? { mode } : {}),
          ...(typeof cmd.group === 'string' ? { group: cmd.group } : {}),
          ...(typeof cmd.model === 'string' ? { model: cmd.model } : {}),
          ...(typeof cmd.providerId === 'string' ? { providerId: cmd.providerId } : {}),
          ...(cmd.expiresAt === null || typeof cmd.expiresAt === 'number'
            ? { expiresAt: cmd.expiresAt as number | null }
            : {}),
          ...(typeof cmd.enabled === 'boolean' ? { enabled: cmd.enabled } : {}),
        })
        send({ type: 'schedules', items: taskScheduler.list() })
        if (updated) send({ type: 'notice', text: `已更新定时任务「${updated.name}」` })
      } catch (e) {
        send({ type: 'error', message: `更新定时任务失败：${(e as Error).message}` })
      }
      return
    }
    if (cmd.cmd === 'schedule-run') {
      const id = String(cmd.id ?? '').trim()
      if (id) {
        void taskScheduler.runNow(id).catch((e) => {
          send({ type: 'error', message: `手动触发定时任务失败：${(e as Error).message}` })
        })
        send({ type: 'schedules', items: taskScheduler.list() })
      }
      return
    }
    if (cmd.cmd === 'schedule-remove') {
      const id = String(cmd.id ?? '').trim()
      if (id) await taskScheduler.remove(id)
      send({ type: 'schedules', items: taskScheduler.list() })
      return
    }
    if (cmd.cmd === 'schedule-toggle') {
      const id = String(cmd.id ?? '').trim()
      const enabled = typeof cmd.enabled === 'boolean' ? cmd.enabled : undefined
      if (id) await taskScheduler.toggle(id, enabled)
      send({ type: 'schedules', items: taskScheduler.list() })
      return
    }
    if (await turnCtrl.handleCommand(cmd)) return
    if (await handleConfigCmd(cmd)) return
    if (await handleAgyCommand(cmd, send, { addDirs: agyAddDirs, agyPath })) return
    if (await handleProxyCommand(cmd, { proxyManager, getFeedUrl: () => saved.update?.feedUrl, send })) return
    if (
      await handlePluginsCommand(cmd, {
        dataDir: opts.dataDir,
        mcpManager,
        getSkillStates: () => skillStates,
        setSkillStates: (s) => { skillStates = s },
        getMcpServers: () => mcpServers,
        setMcpServers: (m) => { mcpServers = m },
        rebuildToolsAndAgent: async () => {
          rebuildDefaultTools()
          agent = await buildAgent()
        },
        send,
      })
    ) return
    if (
      await handleNovelCommand(cmd, {
        root: opts.root,
        dataDir: opts.dataDir,
        skillStates,
        session,
        isSessionRunning: (sid) => activeRuns.has(sid),
        startTurn: turnCtrl.startTurn,
        getActiveNovelDir: () => activeNovelDir,
        setActiveNovelDir: (dir) => { activeNovelDir = dir },
        getDefaultNovelRoot: () => cloudSync.getDefaultNovelRoot(),
        send,
      })
    ) return
    if (await handleBookTtsCommand(cmd, { dataDir: opts.dataDir, cloudSync, send })) return
    if (
      await handleSyncCommand(cmd, {
        cloudSync,
        dataDir: opts.dataDir,
        getRootDir: () => opts.root,
        getNovelSubDir: () => {
          const cfg = skillStates?.novel?.config as { dir?: string } | undefined
          return cfg?.dir?.trim() || 'novel'
        },
        getAllNovelDirs: async () => {
          const cfg = skillStates?.novel?.config as { dir?: string } | undefined
          const sub = cfg?.dir?.trim() || 'novel'
          const list = await discoverAllLocalNovelProjects(
            opts.root,
            opts.dataDir,
            sub,
            activeNovelDir,
            cloudSync.getDefaultNovelRoot(),
          )
          return list.map((p) => p.novelDir)
        },
        onNovelPulled: async (novelDir) => {
          activeNovelDir = novelDir
          await rememberNovelDir(opts.dataDir, novelDir)
        },
        onProvidersPulled: async (merged, nextActive) => {
          providerList = merged
          for (const p of merged) {
            if (p.apiKey) registerSecret(p.apiKey)
          }
          const target = merged.find((p) => p.id === nextActive) ?? merged[0]
          applyProvider(target)
          agent = await buildAgent()
          send({ type: 'state', ...state() })
          send({
            type: 'config',
            providers: providerList.map(publicProvider),
            activeProvider: activeId,
            defaultProvider: activeId,
          })
        },
        send,
      })
    ) return
    if (
      await handleDailyReportCommand(cmd, {
        dataDir: opts.dataDir,
        getSkillState: () => skillStates?.['daily-report'],
        createLlm: () => createSessionLlm(session),
        getModelName: () => sessionLlmConfig(session).model,
        send,
      })
    ) return
    if (
      await handleDataRepairCommand(cmd, {
        dataDir: opts.dataDir,
        getSkillState: (id) => skillStates?.[id],
        send,
      })
    ) return
    if (await handleMemoryCommand(cmd, { dataDir: opts.dataDir, root: opts.root, memory, globalMemory, send })) return
    if (await updateCtrl.handleCommand(cmd)) return
    if (
      await handleSessionCommand(cmd, {
        opts,
        logsRoot,
        audit,
        checkpoints,
        readModel,
        jobManager,
        sessionPolicies,
        send,
        getSession: () => session,
        setSession: (s) => { session = s },
        getAgent: () => agent,
        getMemory: () => memory,
        globalMemory,
        hasActiveRun: (sid) => activeRuns.has(sid),
        getActiveSession: (sid) => activeRuns.get(sid)?.session,
        stopSessionTurn: turnCtrl.stopSessionTurn,
        attachReadModel,
        adoptSessionRoot,
        applyRoot,
        rebuildAgent: async (s) => { agent = await buildAgent(s) },
        meta,
        state,
        sessionUsage,
        contextWindowFor,
        questionPositions: () =>
          questionPositions().map((q, idx) => ({
            turn: idx + 1,
            eventIndex: q.eventIndex,
            text: q.text,
            at: q.at,
            answer: q.answer,
          })),
      })
    ) return

    send({ type: 'error', message: `未知命令：${String(cmd.cmd)}` })
  }

  let opChain: Promise<void> = Promise.resolve()
  const runSafely = (cmd: Record<string, unknown>): Promise<void> => {
    lagState.lastCmd = String(cmd.cmd ?? '')
    return handleCommand(cmd).catch((e) => {
      send({ type: 'error', message: `命令 ${String(cmd.cmd ?? '')} 执行失败：${(e as Error).message}` })
    })
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const raw of rl) {
    const line = raw.trim()
    if (!line) continue
    let cmd: Record<string, unknown>
    try {
      cmd = JSON.parse(line) as Record<string, unknown>
    } catch {
      send({ type: 'error', message: `无法解析命令：${line.slice(0, 80)}` })
      continue
    }

    const name = String(cmd.cmd ?? '')
    const isUrgentInsert =
      name === 'insert' && activeRuns.has((typeof cmd.session === 'string' && cmd.session.trim()) || session.id)
    if ((FAST_CLIENT_COMMANDS as ReadonlySet<string>).has(name) || isUrgentInsert) {
      void runSafely(cmd)
    } else {
      opChain = opChain.then(() => runSafely(cmd))
    }
  }

  for (const r of activeRuns.values()) r.controller.abort()
  approver.rejectAll()
  asker.rejectAll()
  jobManager.killAll()
  const drain = Promise.allSettled([
    opChain.catch(() => {}),
    ...[...activeRuns.values()].map((r) => r.promise).filter(Boolean),
  ])
  let exitTimer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    drain,
    new Promise<void>((ok) => {
      exitTimer = setTimeout(ok, 3_000)
      exitTimer.unref?.()
    }),
  ])
  if (exitTimer) clearTimeout(exitTimer)
  jobManager.killAll()
  closeTtsWorker()
  flushDeltas()
  await session.flushIndex().catch(() => {})
  perf.summary({ uptime_ms: Date.now() - bootT0 })
  await perf.close()
  clearInterval(lagTimer)
  clearInterval(resTimer)
  taskScheduler.stop()
  await proxyManager.shutdownOnHostExit().catch(() => {})
  await mcpManager.closeAll().catch(() => {})
  audit.close()
  readModel?.close()
}

main().catch((e) => {
  send({ type: 'error', message: (e as Error).message, fatal: true })
  process.exitCode = 1
})
