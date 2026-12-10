export type Mode = 'read-only' | 'guarded' | 'full'

export interface Provider {
  id: string
  name: string
  baseURL: string
  model: string
  models?: string[]
  apiKeyMasked?: string
  hasKey?: boolean
  contextWindow?: number | null
  modelContextWindows?: Record<string, number> | null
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

export interface LiveStep {
  n: number
  reasoning: string
  text: string
  tools: ToolRow[]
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
  memories: MemoryItem[]
  todo: TodoItem[]
  status: 'running' | 'done' | 'error' | 'cancelled' | 'max-steps'
  ms: number
  step: number
  startedAt: number
}

export interface Approval {
  reqId: string
  tool: string
  reason: string
  detail?: string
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