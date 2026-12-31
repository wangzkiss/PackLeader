import type {
  Approval,
  CodexCliStatus,
  CustomCommandBrief,
  GovernanceConfigPayload,
  HostEvent,
  JobItem,
  LiveStep,
  LiveTurn,
  McpServerStatus,
  MemoryItem,
  Mode,
  PlanRecordPayload,
  Provider,
  Question,
  RawEvent,
  ReasoningEffort,
  SearchHit,
  SessionItem,
  SessionTurn,
  SkillItem,
  SubagentSummaryPayload,
  TodoItem,
  ToolImage,
  ToolRow,
  UpdateState,
  Usage,
  VerifyItem,
} from './types'

export interface SettingsForm {
  baseURL: string
  apiKey: string
  model: string
}

export interface Toast {
  id: number
  kind: 'success' | 'info' | 'error'
  text: string
}

export interface PendingFile {
  path: string
  name: string
}

export interface QueuedMessage {
  id: string
  text: string
  files: PendingFile[]
  at: number
}

export interface DialogState {
  kind: 'rename' | 'group' | 'delete'
  session: SessionItem
  value: string
}

export interface ModelsFetchResult {
  requestId: number
  owner: string
  items: string[]
  error?: string
  timedOut?: boolean
  at: number
}

export interface State {
  connected: boolean
  version: string
  nodeVersion: string
  sessionId: string
  title: string
  cwd: string
  mode: Mode
  model: string
  providers: Provider[]
  activeProvider: string
  defaultProvider: string
  hasKey: boolean
  apiKeyMasked: string
  usage: Usage
  contextWindow: number | null
  historyCount: number
  running: boolean
  runningSession: string | null
  runningSessions: string[]
  runningStep: number
  sessions: SessionItem[]
  sessionsLoaded: boolean
  searchQuery: string
  searchHits: SearchHit[] | null
  turns: SessionTurn[]
  live: LiveTurn | null
  approval: Approval | null
  question: Question | null
  /** 展开过的轮 → 该轮事件正文（history-turn 返回后才会有） */
  detail: Record<number, RawEvent[]>
  openTurns: number[]
  toasts: Toast[]
  lastSeq: number
  /** 每次 +1 触发界面重新拉 history-index（切会话、一轮结束、resync） */
  historyNonce: number
  /** 后台会话跑完时 +1，触发刷新会话列表 */
  bgEndedNonce: number
  resyncAt: number
  models: string[]
  /** 最近一次拉取结果属于哪家（'all' = 全部） */
  modelsOwner: string
  /** 每家供应商从上游 /models 拉回来的候选清单（不覆盖已保存的模型表，供设置里点选秒加） */
  upstreamModels: Record<string, string[]>
  /** 最近一次按 requestId 发起的「重新获取」回包（含成功/空列表/超时/错误），供设置面板即时结束 loading */
  modelsResult: ModelsFetchResult | null
  configLoadedNonce: number
  configSavedNonce: number
  lastConfigRequestId: number | null
  codexStatus: CodexCliStatus
  verify: string
  vision: boolean
  /** 思考等级：模型名右侧的档位选择器 */
  reasoning: ReasoningEffort
  logsDir: string
  settingsOpen: boolean
  settings: SettingsForm
  /** 技能插件清单（skills-list / skills-save 回传） */
  skills: SkillItem[]
  /** 外部 MCP 服务状态与配置 JSON（mcp-list / mcp-save / 后台连接回传） */
  mcpServers: McpServerStatus[]
  mcpConfigJson: string
  /** 后台作业快照（shell background / 超时转后台） */
  jobs: JobItem[]
  /** 异步子代理快照（subagents 事件） */
  subagents: SubagentSummaryPayload[]
  /** 待审阅的执行计划（Plan Mode 下 plan_write 生成） */
  pendingPlan: PlanRecordPayload | null
  /** 项目与全局自定义斜杠命令清单（.packleader/commands/*.md） */
  customCommands: CustomCommandBrief[]
  /** 费用预算 / 权限规则 / 模型路由配置 */
  governance: GovernanceConfigPayload
  /** 自动更新状态（ready.update / update 事件） */
  update: UpdateState
  /** 下一条消息要带的附件（路径由壳给，界面只显示文件名） */
  pendingFiles: PendingFile[]
  /** 每个会话的待发送消息队列（运行中按 Enter 入队，轮次结束后自动发送，也可点 → 立即插话） */
  queuedBySession: Record<string, QueuedMessage[]>
  dialog: DialogState | null
}

/** 把事件里的值收敛成合法档位；host 传了别的（旧版本 / 手改配置）就退回 auto */
const reasoningOf = (v: unknown): ReasoningEffort =>
  v === 'low' || v === 'medium' || v === 'high' || v === 'auto' ? v : 'auto'

const emptyUsage: Usage = {
  calls: 0,
  prompt: 0,
  completion: 0,
  cacheRead: 0,
  cacheWrite: 0,
  latestPrompt: 0,
  latestCacheRead: 0,
  latestModel: '',
}

/** Codex CLI 上次检测结果的缓存键（CliManagerPanel 负责写入） */
export const CODEX_CACHE_KEY = 'pl.cli.codex.v1'

const emptyCodexStatus = (): CodexCliStatus => ({
  checked: false,
  installed: false,
  version: '',
  source: '',
  path: '',
  installing: false,
  progress: '',
  error: '',
  updatedAt: 0,
})

/** 从 localStorage 恢复上次 Codex 检测结果，避免每次进设置都要重新检测 */
function loadCodexCache(): CodexCliStatus {
  try {
    const raw = localStorage.getItem(CODEX_CACHE_KEY)
    if (!raw) return emptyCodexStatus()
    const v = JSON.parse(raw) as Partial<CodexCliStatus> | null
    if (!v || typeof v !== 'object') return emptyCodexStatus()
    return {
      checked: true,
      installed: Boolean(v.installed),
      version: String(v.version ?? ''),
      source: v.source === 'system' || v.source === 'managed' ? v.source : '',
      path: String(v.path ?? ''),
      installing: false,
      progress: '',
      error: '',
      updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
    }
  } catch {
    return emptyCodexStatus()
  }
}

export const initialState = (): State => ({
  connected: false,
  version: '',
  nodeVersion: '',
  sessionId: '',
  title: '新对话',
  cwd: '',
  mode: 'guarded',
  model: '',
  providers: [],
  activeProvider: '',
  defaultProvider: '',
  hasKey: false,
  apiKeyMasked: '',
  usage: emptyUsage,
  contextWindow: null,
  historyCount: 0,
  running: false,
  runningSession: null,
  runningSessions: [],
  runningStep: 0,
  sessions: [],
  sessionsLoaded: false,
  searchQuery: '',
  searchHits: null,
  turns: [],
  live: null,
  approval: null,
  question: null,
  detail: {},
  openTurns: [],
  toasts: [],
  lastSeq: 0,
  historyNonce: 0,
  bgEndedNonce: 0,
  resyncAt: 0,
  models: [],
  modelsOwner: '',
  upstreamModels: {},
  modelsResult: null,
  configLoadedNonce: 0,
  configSavedNonce: 0,
  lastConfigRequestId: null,
  codexStatus: loadCodexCache(),
  verify: '',
  vision: true,
  reasoning: 'auto',
  logsDir: '',
  settingsOpen: false,
  settings: { baseURL: '', apiKey: '', model: '' },
  skills: [],
  jobs: [],
  subagents: [],
  pendingPlan: null,
  customCommands: [],
  governance: {},
  update: {
    currentVersion: '',
    feedUrl: 'http://47.119.57.113:9000/packleader/latest.json',
    mode: 'notify',
    status: 'idle',
    latest: null,
    downloadedPath: '',
    progress: null,
    error: '',
    checkedAt: 0,
  },
  mcpServers: [],
  mcpConfigJson: '{\n  "mcpServers": {}\n}',
  pendingFiles: [],
  queuedBySession: {},
  dialog: null,
})

export type Action =
  | { type: 'event'; e: HostEvent }
  | { type: 'reset-for-session' }
  | { type: 'toggle-settings'; open: boolean }
  | { type: 'settings-field'; field: keyof SettingsForm; value: string }
  | { type: 'drop-toast'; id: number }
  | { type: 'toggle-turn'; turn: number }
  | { type: 'clear-approval' }
  | { type: 'clear-question' }
  | { type: 'clear-plan' }
  | { type: 'add-files'; paths: string[] }
  | { type: 'remove-file'; path: string }
  | { type: 'set-files'; files: PendingFile[] }
  | { type: 'clear-files' }
  | { type: 'enqueue-message'; sessionId: string; item: QueuedMessage }
  | { type: 'dequeue-message'; sessionId: string; id: string }
  | { type: 'open-dialog'; kind: DialogState['kind']; session: SessionItem }
  | { type: 'dialog-value'; value: string }
  | { type: 'close-dialog' }
  | { type: 'set-search'; query: string }
  | { type: 'resync-sent' }
  | { type: 'sync-seq'; seq: number }

let toastId = 0
const toast = (s: State, kind: Toast['kind'], text: string): State => ({
  ...s,
  toasts: [{ id: ++toastId, kind, text }],
})

const toolOf = (s: LiveTurn | null): ToolRow[] => s?.tools ?? []

const liveBase = (turn: number): LiveTurn => ({
  turn,
  userText: '',
  files: [],
  text: '',
  reasoning: '',
  tools: [],
  steps: [{ n: 1, reasoning: '', text: '', tools: [] }],
  verifies: [],
  memories: [],
  todo: [],
  status: 'running',
  ms: 0,
  step: 1,
  startedAt: Date.now(),
})

const ensureSteps = (live: LiveTurn): LiveStep[] =>
  live.steps.length ? live.steps : [{ n: Math.max(1, live.step || 1), reasoning: live.reasoning, text: live.text, tools: live.tools }]

const updateLastStep = (live: LiveTurn, fn: (cur: LiveStep) => LiveStep): LiveStep[] => {
  const list = ensureSteps(live)
  const last = list[list.length - 1]!
  return [...list.slice(0, -1), fn(last)]
}

const closeStepThought = (cur: LiveStep, now: number): LiveStep => {
  if (!cur.reasoningStartedAt) return cur
  const elapsed = Math.max(0, now - cur.reasoningStartedAt)
  return {
    ...cur,
    reasoningMs: (cur.reasoningMs ?? 0) + elapsed,
    reasoningStartedAt: undefined,
  }
}

const ensureLive = (s: State): LiveTurn | null => {
  if (s.live) return s.live
  if (!s.running) return null
  const turn = s.turns.length ? s.turns[s.turns.length - 1]!.turn + 1 : 1
  return { ...liveBase(turn), step: Math.max(1, s.runningStep || 1) }
}

const addRunning = (list: string[], id: string): string[] =>
  !id || list.includes(id) ? list : [...list, id]

const dropRunning = (list: string[], id: string): string[] =>
  list.filter((x) => x !== id)

const sessionLabelOf = (s: State, id: string): string => {
  const hit = s.sessions.find((x) => x.id === id)
  const title = (hit?.title ?? '').trim()
  return title ? `「${title.slice(0, 18)}${title.length > 18 ? '…' : ''}」` : '后台会话'
}

const TURN_TYPES = new Set([
  'turn-start', 'step', 'text', 'reasoning', 'assistant-end', 'tool-start', 'tool-end',
  'verify-start', 'verify-end', 'user-insert',
  'approval', 'question', 'usage', 'context-usage', 'turn-end', 'memory-saved', 'memory-undone', 'index',
])

const applyEvent = (s: State, e: HostEvent): State => {
  let next: State = s
  if (typeof e.seq === 'number' && e.seq > 0) {
    if (s.lastSeq > 0 && e.seq !== s.lastSeq + 1) {
      next = { ...next, resyncAt: Date.now() }
    }
    next = { ...next, lastSeq: e.seq }
  }

  // 后台会话（切走了它还在跑）的事件不画进当前聊天区，只在起止/等待确认时同步运行集与提示
  if (e.session && s.sessionId && e.session !== s.sessionId && TURN_TYPES.has(e.type)) {
    const bgId = String(e.session)
    if (e.type === 'turn-end') {
      const runningSessions = dropRunning(next.runningSessions, bgId)
      next = toast(
        {
          ...next,
          runningSessions,
          runningSession: runningSessions[0] ?? null,
          bgEndedNonce: next.bgEndedNonce + 1,
        },
        'info',
        `${sessionLabelOf(next, bgId)}已跑完`,
      )
    } else if (e.type === 'turn-start') {
      const runningSessions = addRunning(next.runningSessions, bgId)
      next = { ...next, runningSessions, runningSession: next.runningSession ?? bgId }
    } else if (e.type === 'approval') {
      next = toast(next, 'info', `${sessionLabelOf(next, bgId)}需要审批确认`)
    } else if (e.type === 'question') {
      next = toast(next, 'info', `${sessionLabelOf(next, bgId)}正在等待你的回答`)
    }
    return next
  }

  switch (e.type) {
    case 'ready': {
      const sessionId = String(e.session ?? '')
      const changed = sessionId !== s.sessionId
      const mode = (String(e.mode ?? s.mode) as Mode) ?? s.mode
      const providers = (Array.isArray(e.providers) ? e.providers : s.providers) as Provider[]
      const baseURL = String(e.baseURL ?? '')
      const runningSessions = Array.isArray(e.runningSessions)
        ? (e.runningSessions as unknown[]).map(String).filter(Boolean)
        : e.runningSession
          ? [String(e.runningSession)]
          : []
      const isRunningHere = runningSessions.includes(sessionId)
      const rt = e.runningTurn as Partial<LiveTurn> | null | undefined
      let live: LiveTurn | null = changed ? null : s.live
      if (isRunningHere && (!live || (rt && ((rt.steps?.length ?? 0) > live.steps.length || (rt.tools?.length ?? 0) > live.tools.length || (rt.reasoning?.length ?? 0) > live.reasoning.length)))) {
        const base = liveBase(typeof rt?.turn === 'number' ? rt.turn : 1)
        base.userText = String(rt?.userText ?? '')
        base.files = Array.isArray(rt?.files) ? rt!.files : []
        base.startedAt = typeof rt?.startedAt === 'number' && rt.startedAt > 0 ? rt.startedAt : Date.now()
        base.step = Math.max(1, Number(rt?.step ?? e.runningStep ?? 1))
        base.reasoning = String(rt?.reasoning ?? '')
        base.text = String(rt?.text ?? '')
        base.tools = Array.isArray(rt?.tools) ? rt!.tools : []
        base.steps =
          Array.isArray(rt?.steps) && rt!.steps.length
            ? rt!.steps
            : [{ n: base.step, reasoning: base.reasoning, text: base.text, tools: base.tools }]
        base.verifies = Array.isArray(rt?.verifies) ? rt!.verifies : []
        base.todo = Array.isArray(rt?.todo) ? rt!.todo : []
        base.memories = Array.isArray(rt?.memories) ? rt!.memories : []
        live = base
      }
      const nextCwd = String(e.cwd ?? '')
      const nextTitle = String(e.title ?? '新对话')
      const syncedSessions = nextCwd
        ? s.sessions.map((it) => (it.id === sessionId ? { ...it, cwd: nextCwd } : it))
        : s.sessions
      const syncedSearchHits =
        nextCwd && s.searchHits
          ? s.searchHits.map((it) => (it.id === sessionId ? { ...it, cwd: nextCwd } : it))
          : s.searchHits
      return {
        ...next,
        connected: true,
        jobs: Array.isArray(e.jobs) ? (e.jobs as JobItem[]) : changed ? [] : s.jobs,
        subagents: Array.isArray(e.subagents) ? (e.subagents as SubagentSummaryPayload[]) : changed ? [] : s.subagents,
        pendingPlan: changed ? null : s.pendingPlan,
        version: typeof e.version === 'string' && e.version ? e.version : s.version,
        nodeVersion: typeof e.nodeVersion === 'string' && e.nodeVersion ? e.nodeVersion : s.nodeVersion,
        sessionId,
        title: nextTitle,
        cwd: nextCwd,
        sessions: syncedSessions,
        searchHits: syncedSearchHits,
        mode,
        model: String(e.model ?? ''),
        providers,
        activeProvider: String(e.activeProvider ?? ''),
        defaultProvider: String(e.defaultProvider ?? e.activeProvider ?? ''),
        hasKey: Boolean(e.hasKey),
        apiKeyMasked: String(e.apiKeyMasked ?? ''),
        usage: (e.usage as Usage) ?? emptyUsage,
        verify: String(e.verify ?? ''),
        vision: e.vision === undefined ? true : Boolean(e.vision),
        reasoning: reasoningOf(e.reasoning),
        logsDir: String(e.logsDir ?? ''),
        contextWindow: e.contextWindow === null || e.contextWindow === undefined ? null : Number(e.contextWindow),
        historyCount: Number(e.historyCount ?? 0),
        running: isRunningHere,
        runningSessions,
        runningSession: isRunningHere ? sessionId : (runningSessions[0] ?? null),
        runningStep: Number(e.runningStep ?? 0),
        approval: (e.pendingApproval as Approval) ?? (changed ? null : s.approval),
        question: (e.pendingQuestion as Question) ?? (changed ? null : s.question),
        turns: changed ? [] : s.turns,
        live,
        detail: changed ? {} : s.detail,
        openTurns: changed ? [] : s.openTurns,
        historyNonce: s.historyNonce + 1,
        settings: { baseURL, apiKey: '', model: String(e.model ?? '') },
        update: e.update ? (e.update as UpdateState) : s.update,
      }
    }
    case 'sessions': {
      const items = (Array.isArray(e.items) ? e.items : []) as SessionItem[]
      const mine = items.find((x) => x.id === s.sessionId)
      return {
        ...next,
        sessions: items,
        sessionsLoaded: true,
        title: mine ? mine.title || '新对话' : s.title,
      }
    }
    case 'search-results': {
      const query = String(e.query ?? '')
      if (query !== s.searchQuery.trim()) return next
      const items = (Array.isArray(e.items) ? e.items : []) as SearchHit[]
      return { ...next, searchHits: items }
    }
    case 'history-index': {
      if (e.session && s.sessionId && e.session !== s.sessionId) return next
      const rawTurns = (Array.isArray(e.turns) ? e.turns : []) as SessionTurn[]
      const live = s.live
      const settled = live && live.status !== 'running' && rawTurns.some((t) => t.turn === live.turn)
      // 正在跑的这一轮由 LiveTurnCard 渲染，避免和读模型里刚写入的 running 轮重复画两张卡
      const turns =
        live && live.status === 'running'
          ? rawTurns.filter((t) => !(t.turn === live.turn && t.status === 'running'))
          : rawTurns
      return {
        ...next,
        turns,
        live: settled ? null : live,
        historyCount: Number(e.historyCount ?? s.historyCount),
      }
    }
    case 'history-turn': {
      if (e.session && s.sessionId && e.session !== s.sessionId) return next
      const turn = Number(e.turn ?? 0)
      const raw = (Array.isArray(e.events) ? e.events : []) as unknown[]
      const events: RawEvent[] = []
      for (const r of raw) {
        try {
          events.push(typeof r === 'string' ? (JSON.parse(r) as RawEvent) : (r as RawEvent))
        } catch {
          /* 半行/坏行跳过 */
        }
      }
      return { ...next, detail: { ...s.detail, [turn]: events } }
    }
    case 'turn-start': {
      const turn = typeof e.turn === 'number' ? e.turn : s.turns.length + 1
      const live = liveBase(turn)
      live.userText = String(e.text ?? '')
      live.files = Array.isArray(e.files) ? (e.files as LiveTurn['files']) : []
      const sid = String(e.session ?? s.sessionId)
      const runningSessions = addRunning(next.runningSessions, sid)
      return {
        ...next,
        live,
        running: true,
        runningSessions,
        runningSession: sid || s.sessionId,
        approval: null,
        question: null,
      }
    }
    case 'step': {
      const live = ensureLive(s)
      if (!live) return next
      const n = Number(e.step ?? live.step)
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      const curList = ensureSteps(live)
      const tail = closeStepThought(curList[curList.length - 1]!, now)
      const hasContent = Boolean(
        tail.reasoning || tail.text || tail.tools.length || tail.verifies?.length || tail.interjections?.length,
      )
      const steps = hasContent
        ? [...curList.slice(0, -1), tail, { n, reasoning: '', text: '', tools: [] }]
        : [...curList.slice(0, -1), { ...tail, n }]
      return { ...next, live: { ...live, step: n, steps }, runningStep: n }
    }
    case 'text': {
      const live = ensureLive(s)
      if (!live) return next
      const delta = String(e.delta ?? '')
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      const steps = updateLastStep(live, (cur) => {
        const closed = closeStepThought(cur, now)
        return { ...closed, text: closed.text + delta }
      })
      const latestText = steps[steps.length - 1]?.text ?? live.text + delta
      return {
        ...next,
        live: {
          ...live,
          text: latestText,
          steps,
        },
      }
    }
    case 'reasoning': {
      const live = ensureLive(s)
      if (!live) return next
      const delta = String(e.delta ?? '')
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      return {
        ...next,
        live: {
          ...live,
          reasoning: live.reasoning + delta,
          steps: updateLastStep(live, (cur) => ({
            ...cur,
            reasoning: cur.reasoning + delta,
            reasoningStartedAt: cur.reasoningStartedAt ?? now,
          })),
        },
      }
    }
    case 'assistant-end': {
      const live = ensureLive(s)
      if (!live) return next
      const text = String(e.text ?? '')
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      const steps = updateLastStep(live, (cur) => {
        const closed = closeStepThought(cur, now)
        return { ...closed, text: text || closed.text, textDone: true }
      })
      const latestText = text || steps[steps.length - 1]?.text || live.text
      return {
        ...next,
        live: {
          ...live,
          text: latestText,
          steps,
        },
      }
    }
    case 'tool-start': {
      const live = ensureLive(s)
      if (!live) return next
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      const row: ToolRow = {
        id: String(e.id ?? ''),
        name: String(e.name ?? ''),
        summary: String(e.summary ?? ''),
        status: 'run',
        args: e.args,
        step: live.step,
      }
      return {
        ...next,
        live: {
          ...live,
          tools: [...toolOf(live), row],
          steps: updateLastStep(live, (cur) => {
            const closed = closeStepThought(cur, now)
            return { ...closed, tools: [...closed.tools, row] }
          }),
        },
      }
    }
    case 'tool-end': {
      const live = ensureLive(s)
      if (!live) return next
      const id = String(e.id ?? '')
      const ok = Boolean(e.ok)
      const images = Array.isArray(e.images) ? (e.images as ToolImage[]) : undefined
      const patchRows = (list: ToolRow[]): ToolRow[] =>
        list.map((t) =>
          t.id === id
            ? {
                ...t,
                status: ok ? ('ok' as const) : ('fail' as const),
                ok,
                ms: Number(e.ms ?? 0),
                preview: String(e.preview ?? ''),
                ...(images?.length ? { images } : {}),
              }
            : t,
        )
      const rows = patchRows(toolOf(live))
      const steps = ensureSteps(live).map((st) => ({ ...st, tools: patchRows(st.tools) }))
      const data = e.data as { items?: TodoItem[] } | undefined
      const todo = String(e.name ?? '') === 'todo_write' && Array.isArray(data?.items) ? data!.items! : live.todo
      return { ...next, live: { ...live, tools: rows, steps, todo } }
    }
    case 'verify-start': {
      const live = ensureLive(s)
      if (!live) return next
      const item: VerifyItem = {
        round: Number(e.round ?? live.verifies.length + 1),
        label: String(e.label ?? ''),
        status: 'running',
      }
      return {
        ...next,
        live: {
          ...live,
          verifies: [...live.verifies, item],
          steps: updateLastStep(live, (cur) => ({ ...cur, verifies: [...(cur.verifies ?? []), item] })),
        },
      }
    }
    case 'verify-end': {
      const live = ensureLive(s)
      if (!live) return next
      const round = Number(e.round ?? 0)
      const label = String(e.label ?? '')
      const ok = Boolean(e.ok)
      const doneItem: VerifyItem = {
        round,
        label,
        status: ok ? 'ok' : 'fail',
        ms: Number(e.ms ?? 0),
        exitCode: typeof e.exitCode === 'number' ? e.exitCode : undefined,
        output: String(e.output ?? ''),
      }
      const patchVerifies = (list: VerifyItem[]): { next: VerifyItem[]; hit: boolean } => {
        let hit = false
        const out = list.map((v) => {
          if (!hit && v.round === round && v.status === 'running') {
            hit = true
            return { ...doneItem, label: label || v.label }
          }
          return v
        })
        return { next: out, hit }
      }
      const topPatch = patchVerifies(live.verifies)
      const verifies: VerifyItem[] = topPatch.hit ? topPatch.next : [...live.verifies, doneItem]
      let stepHit = false
      const baseSteps = ensureSteps(live)
      const patchedSteps = baseSteps.map((st) => {
        if (stepHit || !st.verifies?.length) return st
        const sp = patchVerifies(st.verifies)
        if (!sp.hit) return st
        stepHit = true
        return { ...st, verifies: sp.next }
      })
      const steps = stepHit
        ? patchedSteps
        : [
            ...patchedSteps.slice(0, -1),
            {
              ...patchedSteps[patchedSteps.length - 1]!,
              verifies: [...(patchedSteps[patchedSteps.length - 1]!.verifies ?? []), doneItem],
            },
          ]
      return { ...next, live: { ...live, verifies, steps } }
    }
    case 'user-insert': {
      const live = ensureLive(s)
      if (!live) return next
      const text = String(e.text ?? '')
      const files = Array.isArray(e.files) ? (e.files as LiveTurn['files']) : []
      if (!text.trim() && !files.length) return next
      const item = { text, ...(files.length ? { files } : {}), at: typeof e.at === 'number' ? e.at : Date.now() }
      return {
        ...next,
        live: {
          ...live,
          steps: updateLastStep(live, (cur) => ({ ...cur, interjections: [...(cur.interjections ?? []), item] })),
        },
      }
    }
    case 'turn-end': {
      const sid = String(e.session ?? s.sessionId)
      const runningSessions = dropRunning(next.runningSessions, sid)
      // running 表示「当前正在看的这个会话有没有在跑」：别的会话还在跑时不能因为这条 turn-end 就置 false
      const runningHere = Boolean(s.sessionId) && runningSessions.includes(s.sessionId)
      if (!s.live) {
        return {
          ...next,
          running: runningHere,
          runningSessions,
          runningSession: runningSessions[0] ?? null,
          runningStep: 0,
          historyNonce: s.historyNonce + 1,
        }
      }
      const status = String(e.reason ?? 'done') as LiveTurn['status']
      const now = typeof e.at === 'number' && e.at > 0 ? e.at : Date.now()
      const steps = updateLastStep(s.live, (cur) => closeStepThought(cur, now))
      const errText = typeof e.error === 'string' && e.error.trim() ? e.error.trim() : undefined
      return {
        ...next,
        live: {
          ...s.live,
          status,
          ...(errText ? { error: errText } : {}),
          ms: Number(e.ms ?? 0),
          text: s.live.text || String(e.text ?? ''),
          steps,
        },
        running: runningHere,
        runningSessions,
        runningSession: runningSessions[0] ?? null,
        runningStep: 0,
        historyNonce: s.historyNonce + 1,
      }
    }
    case 'approval':
      return {
        ...next,
        approval: {
          reqId: String(e.reqId ?? ''),
          tool: String(e.tool ?? ''),
          reason: String(e.reason ?? ''),
          detail: String(e.detail ?? ''),
          diff: (e.diff as Approval['diff']) ?? null,
        },
      }
    case 'question':
      return {
        ...next,
        question: { reqId: String(e.reqId ?? ''), question: String(e.question ?? ''), options: (e.options as string[]) ?? [] },
      }
    case 'usage':
      return {
        ...next,
        usage: {
          calls: Number(e.calls ?? s.usage.calls),
          prompt: Number(e.prompt ?? s.usage.prompt),
          completion: Number(e.completion ?? s.usage.completion),
          cacheRead: Number(e.cacheRead ?? s.usage.cacheRead),
          cacheWrite: Number(e.cacheWrite ?? s.usage.cacheWrite),
          latestPrompt: Number(e.latestPrompt ?? s.usage.latestPrompt),
          latestCacheRead: Number(e.latestCacheRead ?? s.usage.latestCacheRead),
          latestModel: String(e.latestModel ?? s.usage.latestModel),
        },
        contextWindow: e.contextWindow === undefined ? s.contextWindow : e.contextWindow === null ? null : Number(e.contextWindow),
      }
    case 'context-usage':
      return {
        ...next,
        usage: {
          ...s.usage,
          // 本会话累计（host 会在 onUsage 里顺带推一份，底栏的命中率用累计口径才不会虚高）
          calls: Number(e.totalCalls ?? s.usage.calls),
          prompt: Number(e.totalPrompt ?? s.usage.prompt),
          completion: Number(e.totalCompletion ?? s.usage.completion),
          cacheRead: Number(e.totalCacheRead ?? s.usage.cacheRead),
          cacheWrite: Number(e.totalCacheWrite ?? s.usage.cacheWrite),
          latestPrompt: Number(e.contextTokens ?? e.prompt ?? s.usage.latestPrompt),
          latestCacheRead: Number(e.cacheRead ?? s.usage.latestCacheRead),
          latestModel: String(e.model ?? s.usage.latestModel),
        },
        contextWindow: e.contextWindow === undefined || e.contextWindow === null ? s.contextWindow : Number(e.contextWindow),
      }
    case 'memory-saved': {
      const live = ensureLive(s)
      if (!live) return next
      const items = (Array.isArray(e.items) ? e.items : []) as MemoryItem[]
      if (!items.length) return next
      return { ...next, live: { ...live, memories: [...live.memories, ...items] } }
    }
    case 'memory-undone': {
      if (!s.live) return next
      const ids = new Set((Array.isArray(e.ids) ? e.ids : []).map(String))
      return { ...next, live: { ...s.live, memories: s.live.memories.filter((m) => !ids.has(m.id)) } }
    }
    case 'index':
      return { ...next, historyCount: Number(e.historyCount ?? s.historyCount) }
    case 'mode':
      return { ...next, mode: String(e.mode ?? s.mode) as Mode }
    case 'reasoning-level': {
      const targetSid = typeof e.session === 'string' ? e.session : ''
      if (targetSid && s.sessionId && targetSid !== s.sessionId) return next
      return { ...next, reasoning: reasoningOf(e.reasoning) }
    }
    case 'model': {
      const targetSid = typeof e.session === 'string' ? e.session : ''
      if (targetSid && s.sessionId && targetSid !== s.sessionId) return next
      return {
        ...next,
        model: String(e.model ?? s.model),
        activeProvider: e.providerId ? String(e.providerId) : s.activeProvider,
        contextWindow: e.contextWindow === undefined ? s.contextWindow : e.contextWindow === null ? null : Number(e.contextWindow),
      }
    }
    case 'models': {
      const baseProviders = (Array.isArray(e.providers) ? e.providers : s.providers) as Provider[]
      const byProvider = e.byProvider as Array<{ id?: string; error?: string; items?: string[] }> | undefined
      const owner = String(e.providerId ?? (Array.isArray(byProvider) ? 'all' : '__new__'))
      const reqId = typeof e.requestId === 'number' ? e.requestId : 0
      const fetchErr = typeof e.error === 'string' && e.error ? e.error : undefined
      const timedOut = Boolean(e.timedOut)
      const items = Array.isArray(e.items) ? (e.items as string[]) : []
      let providers = baseProviders
      const upstreamModels = { ...s.upstreamModels }
      if (Array.isArray(byProvider)) {
        providers = baseProviders.map((p) => {
          const row = byProvider.find((r) => r.id === p.id)
          if (row && !row.error && Array.isArray(row.items) && row.items.length) {
            upstreamModels[p.id] = row.items
            return { ...p, models: p.models?.length ? p.models : row.items }
          }
          return p
        })
      } else if (!fetchErr && owner && owner !== 'all' && Array.isArray(e.items)) {
        // 单家「重新获取」只更新上游候选清单，不覆盖已保存的模型表
        upstreamModels[owner] = items
      }
      return {
        ...next,
        models: !fetchErr && Array.isArray(e.items) ? items : s.models,
        modelsOwner: !fetchErr && owner ? owner : s.modelsOwner,
        upstreamModels,
        modelsResult: reqId
          ? {
              requestId: reqId,
              owner,
              items,
              ...(fetchErr ? { error: fetchErr } : {}),
              ...(timedOut ? { timedOut: true } : {}),
              at: Date.now(),
            }
          : s.modelsResult,
        providers,
        defaultProvider: String(e.activeProvider ?? s.defaultProvider),
      }
    }
    case 'cwd': {
      const nextCwd = String(e.cwd ?? s.cwd)
      const sessions = s.sessions.map((it) => (it.id === s.sessionId ? { ...it, cwd: nextCwd } : it))
      const searchHits = s.searchHits
        ? s.searchHits.map((it) => (it.id === s.sessionId ? { ...it, cwd: nextCwd } : it))
        : null
      return { ...next, cwd: nextCwd, sessions, searchHits }
    }
    case 'config-loaded':
      return {
        ...next,
        model: String(e.model ?? s.model),
        providers: (Array.isArray(e.providers) ? e.providers : s.providers) as Provider[],
        activeProvider: String(e.activeProvider ?? s.activeProvider),
        defaultProvider: String(e.defaultProvider ?? e.activeProvider ?? s.defaultProvider),
        hasKey: e.hasKey === undefined ? s.hasKey : Boolean(e.hasKey),
        apiKeyMasked: e.apiKeyMasked === undefined ? s.apiKeyMasked : String(e.apiKeyMasked),
        contextWindow: e.contextWindow === undefined ? s.contextWindow : e.contextWindow === null ? null : Number(e.contextWindow),
        verify: e.verify === undefined ? s.verify : String(e.verify),
        vision: e.vision === undefined ? s.vision : Boolean(e.vision),
        logsDir: e.logsDir === undefined ? s.logsDir : String(e.logsDir),
        configLoadedNonce: s.configLoadedNonce + 1,
        settings: { baseURL: String(e.baseURL ?? s.settings.baseURL), apiKey: '', model: String(e.model ?? s.model) },
        governance: {
          budget: (e.budget as GovernanceConfigPayload['budget']) ?? undefined,
          permissionRules: (e.permissionRules as GovernanceConfigPayload['permissionRules']) ?? undefined,
          routes: (e.routes as GovernanceConfigPayload['routes']) ?? undefined,
        },
      }
    case 'governance-saved':
      return {
        ...next,
        governance: {
          budget: (e.budget as GovernanceConfigPayload['budget']) ?? undefined,
          permissionRules: (e.permissionRules as GovernanceConfigPayload['permissionRules']) ?? undefined,
          routes: (e.routes as GovernanceConfigPayload['routes']) ?? undefined,
        },
      }
    case 'config': {
      const updated: State = {
        ...next,
        model: String(e.model ?? s.model),
        providers: (e.providers as Provider[]) ?? s.providers,
        activeProvider: String(e.activeProvider ?? s.activeProvider),
        defaultProvider: String(e.defaultProvider ?? e.activeProvider ?? s.defaultProvider),
        hasKey: e.hasKey === undefined ? s.hasKey : Boolean(e.hasKey),
        apiKeyMasked: e.apiKeyMasked === undefined ? s.apiKeyMasked : String(e.apiKeyMasked),
        contextWindow: e.contextWindow === undefined ? s.contextWindow : (e.contextWindow as number | null),
        verify: e.verify === undefined ? s.verify : String(e.verify),
        vision: e.vision === undefined ? s.vision : Boolean(e.vision),
        reasoning: e.reasoning === undefined ? s.reasoning : reasoningOf(e.reasoning),
        logsDir: e.logsDir === undefined ? s.logsDir : String(e.logsDir),
        configSavedNonce: s.configSavedNonce + 1,
        lastConfigRequestId: typeof e.requestId === 'number' ? e.requestId : s.lastConfigRequestId,
      }
      return e.silent === true ? updated : toast(updated, 'success', e.saved ? '设置已保存' : '设置已生效')
    }
    case 'codex-status': {
      const installing = e.installing === undefined ? s.codexStatus.installing : Boolean(e.installing)
      const installed = e.installed === undefined ? s.codexStatus.installed : Boolean(e.installed)
      const version = e.version === undefined ? s.codexStatus.version : String(e.version ?? '')
      const src = e.source === 'system' || e.source === 'managed' || e.source === '' ? e.source : s.codexStatus.source
      const path = e.path === undefined ? s.codexStatus.path : String(e.path ?? '')
      const progress = installing ? String(e.progress ?? s.codexStatus.progress) : ''
      const error = installing ? '' : String(e.error ?? '')
      const updated: State = {
        ...next,
        codexStatus: {
          checked: true,
          installed,
          version,
          source: src,
          path,
          installing,
          progress,
          error,
          updatedAt: installing ? s.codexStatus.updatedAt : Date.now(),
        },
      }
      if (e.justInstalled === true) {
        return toast(updated, 'success', `Codex CLI 安装完成（${version || '已就绪'}）`)
      }
      return updated
    }
    case 'skills': {
      const skills = (Array.isArray(e.skills) ? e.skills : s.skills) as SkillItem[]
      return e.saved ? toast({ ...next, skills }, 'success', '技能配置已保存') : { ...next, skills }
    }
    case 'mcp': {
      const mcpServers = (Array.isArray(e.servers) ? e.servers : s.mcpServers) as McpServerStatus[]
      const mcpConfigJson = typeof e.configJson === 'string' ? e.configJson : s.mcpConfigJson
      const updated = { ...next, mcpServers, mcpConfigJson }
      return e.saved ? toast(updated, 'success', 'MCP 配置已保存并重新连接') : updated
    }
    case 'jobs': {
      const jobs = (Array.isArray(e.jobs) ? e.jobs : s.jobs) as JobItem[]
      return { ...next, jobs }
    }
    case 'subagents': {
      const subagents = (Array.isArray(e.items) ? e.items : s.subagents) as SubagentSummaryPayload[]
      return { ...next, subagents }
    }
    case 'plan': {
      if (e.session && s.sessionId && String(e.session) !== s.sessionId) return next
      const plan = (e.plan ?? null) as PlanRecordPayload | null
      return { ...next, pendingPlan: plan && plan.status === 'draft' ? plan : null }
    }
    case 'plan-approved': {
      if (e.session && s.sessionId && String(e.session) !== s.sessionId) return next
      return { ...next, pendingPlan: null }
    }
    case 'custom-commands': {
      const customCommands = (Array.isArray(e.commands) ? e.commands : s.customCommands) as CustomCommandBrief[]
      return { ...next, customCommands }
    }
    case 'update': {
      const update = (e.update ? (e.update as UpdateState) : s.update)
      return { ...next, update }
    }
    case 'notice': {
      const text = String(e.text ?? '')
      let withLive = next
      // 「已自动压缩早期历史 / 已自动精简 …」这类提示要留在对话流里：toast 会消失，
      // 所以顺手记进当前这一轮（读模型落盘前的这一小段也能看到），事后回看也有 notice 段。
      if (next.live && /自动(?:压缩|精简)|超出模型窗口/.test(text)) {
        const live = next.live
        withLive = { ...next, live: { ...live, notices: [...(live.notices ?? []), { text, at: Date.now() }] } }
      }
      const noticeKind: Toast['kind'] = /已保存|已生效|已添加|已完成|已复制|已开启|已关闭|已重置|已删除|已清空|成功/.test(text)
        ? 'success'
        : 'info'
      return toast(withLive, noticeKind, text)
    }
    case 'error': {
      const prefix =
        e.session && s.sessionId && String(e.session) !== s.sessionId
          ? `${sessionLabelOf(next, String(e.session))}：`
          : ''
      return toast(next, 'error', `${prefix}${String(e.message ?? '出错了')}`)
    }
    default:
      return next
  }
}

export function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'event':
      return applyEvent(s, a.e)
    case 'reset-for-session':
      return { ...s, turns: [], live: null, detail: {}, openTurns: [], approval: null, question: null, running: false }
    case 'toggle-settings':
      return { ...s, settingsOpen: a.open }
    case 'settings-field':
      return { ...s, settings: { ...s.settings, [a.field]: a.value } }
    case 'drop-toast':
      return { ...s, toasts: s.toasts.filter((t) => t.id !== a.id) }
    case 'clear-approval':
      return { ...s, approval: null }
    case 'clear-question':
      return { ...s, question: null }
    case 'clear-plan':
      return { ...s, pendingPlan: null }
    case 'add-files': {
      const seen = new Set(s.pendingFiles.map((f) => f.path))
      const added = a.paths
        .filter((p) => p && !seen.has(p))
        .map((p) => ({ path: p, name: p.split(/[\\/]/).pop() || p }))
      return { ...s, pendingFiles: [...s.pendingFiles, ...added] }
    }
    case 'remove-file':
      return { ...s, pendingFiles: s.pendingFiles.filter((f) => f.path !== a.path) }
    case 'set-files':
      return { ...s, pendingFiles: a.files }
    case 'clear-files':
      return { ...s, pendingFiles: [] }
    case 'enqueue-message': {
      const sid = a.sessionId
      if (!sid) return s
      const cur = s.queuedBySession[sid] ?? []
      return { ...s, queuedBySession: { ...s.queuedBySession, [sid]: [...cur, a.item] } }
    }
    case 'dequeue-message': {
      const sid = a.sessionId
      const cur = s.queuedBySession[sid]
      if (!cur?.length) return s
      const nextList = cur.filter((x) => x.id !== a.id)
      const nextMap = { ...s.queuedBySession }
      if (nextList.length) nextMap[sid] = nextList
      else delete nextMap[sid]
      return { ...s, queuedBySession: nextMap }
    }
    case 'open-dialog':
      return {
        ...s,
        dialog: {
          kind: a.kind,
          session: a.session,
          value: a.kind === 'group' ? a.session.group : a.kind === 'rename' ? a.session.title : '',
        },
      }
    case 'dialog-value':
      return s.dialog ? { ...s, dialog: { ...s.dialog, value: a.value } } : s
    case 'close-dialog':
      return { ...s, dialog: null }
    case 'set-search':
      return { ...s, searchQuery: a.query, searchHits: a.query.trim() ? s.searchHits : null }
    case 'toggle-turn':
      return {
        ...s,
        openTurns: s.openTurns.includes(a.turn) ? s.openTurns.filter((t) => t !== a.turn) : [...s.openTurns, a.turn],
      }
    case 'resync-sent':
      return { ...s, resyncAt: 0 }
    case 'sync-seq':
      return a.seq > s.lastSeq ? { ...s, lastSeq: a.seq } : s
    default:
      return s
  }
}