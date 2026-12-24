export type Mode = 'read-only' | 'guarded' | 'full'

/**
 * 思考等级。`auto` 表示不发 `reasoning_effort` 字段，由服务端按自己默认走。
 * 之所以要有 auto 这一档：部分 OpenAI 兼容端点收到不认识的取值会直接 400。
 */
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high'

export interface Provider {
  id: string
  name: string
  baseURL: string
  model: string
  api?: '' | 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli' | 'agy-cli'
  models?: string[]
  apiKeyMasked?: string
  hasKey?: boolean
  contextWindow?: number | null
  modelContextWindows?: Record<string, number> | null
}

export interface CodexCliStatus {
  checked: boolean
  installed: boolean
  version: string
  source: 'system' | 'managed' | ''
  path: string
  installing: boolean
  progress: string
  error: string
}

export interface Usage {
  calls: number
  prompt: number
  completion: number
  cacheRead: number
  cacheWrite: number
  latestPrompt: number
  latestCacheRead: number
  latestModel: string
}

export interface SessionItem {
  id: string
  title: string
  group: string
  cwd?: string
  updatedAt: number
  turns: number
}

export interface SearchHit extends SessionItem {
  snippet: string
  matchedTurn?: number
}

export interface TodoItem {
  text: string
  done: boolean
}

export type TurnSegment =
  | {
      kind: 'process'
      id: string
      startStep: number
      endStep: number
      thoughtCount: number
      thoughtChars: number
      thoughtMs: number
      thoughtPreview: string
      toolCount: number
      toolMs: number
      toolFailed: number
      toolNames: Array<{ name: string; count: number }>
      verifies?: Array<{ round: number; label: string; ok: boolean; ms?: number }>
    }
  | {
      kind: 'text'
      id: string
      step: number
      text: string
      isFinal?: boolean
    }
  | {
      kind: 'interjection'
      id: string
      step: number
      text: string
      files?: LiveFile[]
    }
  /** 轮内系统提示（自动压缩上下文等）：常驻显示在对话流里，回看也能看出发生过 */
  | {
      kind: 'notice'
      id: string
      step: number
      text: string
    }

export interface SessionTurn {
  turn: number
  startSeq: number
  endSeq: number
  status: string
  userText: string
  files?: LiveFile[]
  finalText: string
  startedAt: number
  endedAt: number
  ms: number
  steps: number
  toolCount: number
  tools: Array<{ id?: string; name: string; ok?: boolean; ms?: number }>
  todo?: TodoItem[]
  segments?: TurnSegment[]
  error?: string
}

export interface ToolImage {
  path: string
  mime?: string
}

export interface ToolRow {
  id: string
  name: string
  summary?: string
  ok?: boolean
  ms?: number
  status: 'run' | 'ok' | 'fail'
  preview?: string
  args?: unknown
  step?: number
  images?: ToolImage[]
}

export interface VerifyItem {
  round: number
  label: string
  status: 'running' | 'ok' | 'fail'
  ms?: number
  exitCode?: number
  output?: string
}

export interface MemoryItem {
  id: string
  text: string
}

export interface LiveFile {
  name: string
  path: string
  bytes?: number
}

export interface LiveInterjection {
  text: string
  files?: LiveFile[]
  at?: number
}

export interface LiveStep {
  n: number
  reasoning: string
  reasoningMs?: number
  reasoningStartedAt?: number
  text: string
  textDone?: boolean
  tools: ToolRow[]
  verifies?: VerifyItem[]
  interjections?: LiveInterjection[]
}

export interface LiveTurn {
  turn: number
  userText: string
  files: LiveFile[]
  text: string
  reasoning: string
  tools: ToolRow[]
  steps: LiveStep[]
  verifies: VerifyItem[]
  /** 运行中收到的系统提示（如自动压缩上下文），落进这一轮里显示 */
  notices?: Array<{ text: string; at: number }>
  memories: MemoryItem[]
  todo: TodoItem[]
  status: 'running' | 'done' | 'error' | 'cancelled' | 'max-steps'
  error?: string
  ms: number
  step: number
  startedAt: number
}

/** 后台作业快照（host 的 jobs 事件 / ready.jobs）：界面用它画作业条 */
export interface JobItem {
  id: string
  /** 发起这个作业的会话（界面只收当前会话的作业） */
  sessionId?: string
  command: string
  description?: string
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  status: 'running' | 'exited' | 'killed' | 'error'
  bytes: number
  last: string
}

/** 技能插件（设置面板「技能插件」区）：凭据只给掩码，明文永不回传 */
export interface SkillField {
  key: string
  label: string
  type?: 'text' | 'number' | 'toggle' | 'select'
  options?: Array<{ value: string; label: string }>
  secret?: boolean
  placeholder?: string
  defaultValue?: string
}

/** 知识库里的一份 md 文档（knowledge 技能的 kbDocs） */
export interface KbDoc {
  name: string
  bytes: number
  mtime: number
}

export interface SkillItem {
  id: string
  title: string
  summary: string
  tool: string
  enabled: boolean
  fields: SkillField[]
  values: Record<string, string>
  secrets: Record<string, { set: boolean; masked: string }>
  doc: string
  dir: string
  /** 仅 knowledge 技能：已导入的文档清单 */
  kbDocs?: KbDoc[]
}

export interface McpToolBrief {
  name: string
  qualifiedName: string
  description: string
}

export interface McpServerStatus {
  name: string
  enabled: boolean
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  status: 'disabled' | 'connecting' | 'connected' | 'error'
  tools: McpToolBrief[]
  error?: string
  updatedAt: number
}

export interface Approval {
  reqId: string
  tool: string
  reason: string
  detail?: string
  /** 改动预览：写类工具才有。host 已把它裁好，这里只负责画 */
  diff?: DiffPreview | null
}

export interface DiffPreview {
  /** 已排好的 unified diff 文本（含 ---/+++ 头） */
  text: string
  added: number
  removed: number
  truncated: boolean
  note?: string
  /** 相对 workspace 的路径 */
  path: string
  /** true = 目标文件原本不存在（新建） */
  created: boolean
}

export interface Question {
  reqId: string
  question: string
  options: string[]
}

/** session.jsonl 里的一条事件（只声明界面用得到的字段） */
export interface RawEvent {
  seq: number
  at: number
  kind: string
  [k: string]: unknown
}

export interface HostEvent {
  type: string
  seq?: number
  at?: number
  session?: string
  [k: string]: unknown
}

export type UsageRange = 'today' | '24h' | '7d' | '30d' | 'month' | 'all'

export interface UsageMonthOption {
  month: string
  totalTokens: number
  costRmb: number
  requests: number
}

export interface UsageBucket {
  key: string
  label: string
  tokens: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  requests: number
  costRmb: number
}

export interface UsageModelRow {
  model: string
  requests: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  totalTokens: number
  costRmb: number
  sharePct: number
  avgMs: number
  priced: boolean
}

export interface UsageRecentRow {
  id: number
  at: number
  sessionId: string
  sessionTitle: string
  model: string
  finish: string
  error: string | null
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  totalTokens: number
  costRmb: number
  ms: number
}

export interface UsageSummary {
  totalTokens: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  completion: number
  costRmb: number
  pricedRequests: number
  requests: number
  unreportedUsage: number
  avgTokensPerRequest: number
  avgMs: number
}

export interface UsageReport {
  range: UsageRange
  month: string
  rangeLabel: string
  bucketKind: 'hour' | 'day' | 'month'
  bucketRangeLabel: string
  months: UsageMonthOption[]
  summary: UsageSummary
  buckets: UsageBucket[]
  byModel: UsageModelRow[]
  recent: UsageRecentRow[]
  generatedAt: number
}

export interface NovelChapterBrief {
  id: string
  num: number
  volume: string
  title: string
  status: 'draft' | 'reviewed' | 'committed'
  words: number
  storyTime: string
  relPath: string
}

export interface NovelThreadItem {
  id: string
  title: string
  kind: string
  openedAt: string
  plannedCloseAt?: string
  status: 'open' | 'advanced' | 'closed'
  closedAt?: string
  notes: string[]
}

export interface NovelCharacterItem {
  id: string
  name: string
  aliases: string[]
  faction?: string
  importance?: 'main' | 'supporting' | 'minor'
  state: {
    status?: string
    realm?: string
    publicRealm?: string
    location?: string
    items?: string[]
    lastChapter?: string
  }
}

export interface NovelStatusReport {
  exists: boolean
  novelDir: string
  meta: {
    title: string
    genre: string[]
    genreStyle?: string
    pov: string
    targetWords: number
    chapterWords: { min: number; target: number; max: number }
    currentVolume: string
    currentChapter: number
    taboo: string[]
    audience: string
    updatedAt: number
  } | null
  totalWords: number
  chapterCount: number
  committedCount: number
  chapters: NovelChapterBrief[]
  threads: NovelThreadItem[]
  openThreads: number
  overdueThreads: NovelThreadItem[]
  characters: NovelCharacterItem[]
  quality?: {
    count: number
    avg: number
    trend: 'up' | 'down' | 'flat'
    latest?: { chapter: string; score: number; maxScore: number; passed: boolean; highIssues: number; summary?: string }
  }
}

export type UpdateMode = 'auto' | 'notify' | 'manual'

export interface UpdateManifest {
  version: string
  buildHash?: string
  commit?: string
  publishedAt?: string
  notes?: string
  url: string
  fileName?: string
  size?: number
  sha256?: string
  portableUrl?: string
}

export interface UpdateState {
  currentVersion: string
  currentBuildHash?: string
  currentCommit?: string
  updateReason?: 'version' | 'content'
  feedUrl: string
  mode: UpdateMode
  status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'ready' | 'installing' | 'error'
  latest: UpdateManifest | null
  downloadedPath: string
  progress: { downloaded: number; total: number; percent: number } | null
  error: string
  checkedAt: number
}
