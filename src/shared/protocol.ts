/**
 * 前后端共享通信协议契约（Host NDJSON ↔ ui-web / CLI Bridge）。
 *
 * 将核心枚举、入站命令（ClientCommand）与出站事件（HostEvent）收敛至单一真源，
 * 供 `src/host/*`、`src/serve.ts` 与 `ui-web/src/types.ts` 共同引用，在编译期防止协议漂移。
 */

export type Mode = 'read-only' | 'plan' | 'guarded' | 'full'

export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high'

export type ProviderApiStyle = '' | 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli' | 'agy-cli'

export type UsageRange = 'today' | '24h' | '7d' | '30d' | 'month' | 'all'

export type UpdateMode = 'auto' | 'notify' | 'manual'

export type Decision = 'allowed-once' | 'allowed-session' | 'denied' | 'cancelled' | 'unavailable'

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

export interface ApprovalPayload {
  reqId: string
  tool: string
  reason: string
  detail?: string
  diff?: DiffPreview | null
}

export interface QuestionPayload {
  reqId: string
  question: string
  options: string[]
}

export interface JobSummaryPayload {
  id: string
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

export interface McpToolBrief {
  name: string
  qualifiedName: string
  description: string
}

export interface McpServerStatusPayload {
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

export interface SubagentSummaryPayload {
  id: string
  parentSessionId?: string
  label: string
  preset?: 'explorer' | 'reviewer' | 'coder' | 'researcher'
  status: 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  endedAt?: number
  steps?: number
  ms?: number
  worktreeBranch?: string
  changedFiles?: string[]
  resultText?: string
  error?: string
}

export interface PlanRecordPayload {
  sessionId: string
  title: string
  goal: string
  files: string[]
  steps: string[]
  risks?: string[]
  verification?: string
  status: 'draft' | 'approved'
  updatedAt: number
}

export interface CustomCommandBrief {
  name: string
  description: string
  path: string
}

export interface GovernanceConfigPayload {
  budget?: {
    perTurnRmb?: number
    dailyRmb?: number
    action?: 'warn' | 'pause'
  }
  permissionRules?: {
    allow?: string[]
    ask?: string[]
    deny?: string[]
  }
  routes?: {
    fastModel?: string
    fallbackProviders?: string[]
  }
}

/** 全部已注册的客户端 → Host 命令名常量 */
export const KNOWN_CLIENT_COMMANDS = [
  'task',
  'insert',
  'list-models',
  'approve',
  'abort',
  'job-kill',
  'job-clear',
  'subagent-cancel',
  'subagent-clear',
  'permission-rule-add',
  'governance-save',
  'answer',
  'set-reasoning',
  'mode',
  'plan-approve',
  'model',
  'use-model',
  'provider-use',
  'codex-status',
  'codex-install',
  'agy-status',
  'agy-usage',
  'agy-models',
  'agy-login',
  'agy-conversations',
  'agy-server',
  'agy-path',
  'agy-add-dirs',
  'agy-compact',
  'agy-resume-conv',
  'web-search-status',
  'web-search-save',
  'schedule-list',
  'schedule-add',
  'schedule-update',
  'schedule-remove',
  'schedule-toggle',
  'schedule-run',
  'proxy-status',
  'proxy-install-core',
  'proxy-start',
  'proxy-stop',
  'proxy-settings',
  'proxy-groups',
  'proxy-select',
  'proxy-delay',
  'proxy-profile-add',
  'proxy-profile-update',
  'proxy-profile-select',
  'proxy-profile-remove',
  'proxy-connections',
  'proxy-connections-close',
  'provider-add',
  'provider-remove',
  'load-config',
  'skills-list',
  'skills-save',
  'kb-import',
  'kb-remove',
  'mcp-list',
  'mcp-save',
  'mcp-reconnect',
  'config-active',
  'config',
  'list-dirs',
  'fs-tree',
  'fs-read',
  'fs-write',
  'query-usage',
  'git-branches',
  'git-refresh',
  'git-switch',
  'git-pull',
  'cwd',
  'novel-status',
  'novel-chapter',
  'novel-next',
  'novel-check',
  'novel-export',
  'tts-status',
  'tts-install',
  'tts-speak',
  'book-list',
  'book-import',
  'book-rename',
  'book-progress',
  'book-search',
  'book-chapter',
  'book-delete',
  'sync-config-get',
  'sync-config-save',
  'sync-test',
  'sync-catalog',
  'sync-book-upload',
  'sync-book-progress',
  'sync-book-download',
  'sync-book-delete',
  'sync-article-upload-path',
  'sync-novel-upload',
  'sync-novel-pull',
  'sync-all',
  'daily-report-list',
  'daily-report-collect',
  'daily-report-generate',
  'daily-report-save',
  'new-session',
  'delete-session',
  'rename-session',
  'group-session',
  'undo-memory',
  'memory-list',
  'memory-add',
  'memory-update',
  'memory-delete',
  'memory-dedupe',
  'list-sessions',
  'search-sessions',
  'fork-session',
  'ui-log',
  'update-check',
  'update-download',
  'update-install',
  'update-config',
  'compact',
  'undo',
  'load-session',
  'history-slice',
  'history-index',
  'history-turn',
  'resync',
  'rebuild-readmodel',
  'ping',
] as const

export type ClientCommandName = (typeof KNOWN_CLIENT_COMMANDS)[number]

const KNOWN_CMD_SET: ReadonlySet<string> = new Set(KNOWN_CLIENT_COMMANDS)

export function isKnownClientCommand(name: string): name is ClientCommandName {
  return KNOWN_CMD_SET.has(name)
}

/** 紧急控制/只读查询命令：绕过串行 opChain 立即执行 */
export const FAST_CLIENT_COMMANDS: ReadonlySet<ClientCommandName> = new Set<ClientCommandName>([
  'abort',
  'approve',
  'answer',
  'job-kill',
  'job-clear',
  'ping',
  'fs-tree',
  'fs-read',
  'tts-speak',
  'tts-status',
  'tts-install',
  'book-list',
  'book-import',
  'book-chapter',
  'book-delete',
  'sync-config-get',
  'sync-config-save',
  'sync-test',
  'sync-catalog',
  'sync-book-upload',
  'sync-book-progress',
  'sync-book-download',
  'sync-book-delete',
  'sync-article-upload-path',
  'sync-novel-upload',
  'sync-novel-pull',
  'sync-all',
  'daily-report-list',
  'daily-report-collect',
  'daily-report-generate',
  'daily-report-save',
  'agy-status',
  'agy-usage',
  'agy-models',
  'agy-login',
  'agy-conversations',
  'agy-server',
  'agy-add-dirs',
  'agy-path',
  'agy-compact',
  'web-search-status',
  'web-search-save',
  'schedule-list',
  'schedule-add',
  'schedule-update',
  'schedule-remove',
  'schedule-toggle',
  'schedule-run',
  'proxy-status',
  'proxy-install-core',
  'proxy-start',
  'proxy-stop',
  'proxy-settings',
  'proxy-groups',
  'proxy-select',
  'proxy-delay',
  'proxy-profile-add',
  'proxy-profile-update',
  'proxy-profile-select',
  'proxy-profile-remove',
  'proxy-connections',
  'proxy-connections-close',
])

/** 客户端发往 Host 的强类型命令联合体（保留扩展属性兼容渐进演进） */
export type ClientCommand =
  | { cmd: 'task'; text?: string; files?: string[]; session?: string }
  | { cmd: 'insert'; text?: string; files?: string[]; session?: string }
  | { cmd: 'approve'; reqId: string; decision?: Decision; allowed?: boolean }
  | { cmd: 'abort'; session?: string }
  | { cmd: 'answer'; reqId: string; value?: string | null }
  | { cmd: 'job-kill'; job?: string; id?: string }
  | { cmd: 'job-clear'; ids?: string[] }
  | { cmd: 'subagent-cancel'; id: string }
  | { cmd: 'subagent-clear'; ids?: string[] }
  | { cmd: 'permission-rule-add'; scope?: 'allow' | 'ask' | 'deny'; expr: string; persist?: 'project' | 'global' }
  | { cmd: 'governance-save'; budget?: GovernanceConfigPayload['budget']; permissionRules?: GovernanceConfigPayload['permissionRules']; routes?: GovernanceConfigPayload['routes'] }
  | { cmd: 'set-reasoning'; reasoning: ReasoningEffort }
  | { cmd: 'mode'; mode: Mode }
  | { cmd: 'plan-approve'; targetMode?: 'guarded' | 'full'; execute?: boolean }
  | { cmd: 'model'; model: string }
  | { cmd: 'use-model'; providerId?: string; model: string }
  | { cmd: 'provider-use'; id: string }
  | { cmd: 'provider-remove'; id: string }
  | { cmd: 'provider-add'; baseURL: string; name?: string; apiKey?: string; model?: string; api?: ProviderApiStyle; models?: string[]; contextWindow?: number; modelContextWindows?: Record<string, number>; verify?: string; vision?: boolean; logsDir?: string; requestId?: number; silent?: boolean }
  | { cmd: 'config-active'; id?: string; name?: string; baseURL?: string; apiKey?: string; clearApiKey?: boolean; model?: string; api?: ProviderApiStyle; models?: string[]; contextWindow?: number; modelContextWindows?: Record<string, number>; verify?: string; vision?: boolean; logsDir?: string; requestId?: number; silent?: boolean }
  | { cmd: 'config'; [k: string]: unknown }
  | { cmd: 'load-config' }
  | { cmd: 'list-models'; [k: string]: unknown }
  | { cmd: 'codex-status' }
  | { cmd: 'codex-install' }
  | { cmd: 'agy-status' | 'agy-usage' | 'agy-models' | 'agy-login' | 'agy-conversations'; path?: string }
  | { cmd: 'agy-server'; action?: 'start' | 'stop' | 'restart'; path?: string }
  | { cmd: 'agy-path'; path?: string }
  | { cmd: 'agy-add-dirs'; dirs?: string[] }
  | { cmd: 'agy-compact'; conversationId?: string; path?: string }
  | { cmd: 'agy-resume-conv'; conversationId: string; title?: string; providerId?: string; model?: string }
  | { cmd: 'web-search-status' }
  | { cmd: 'web-search-save'; tavilyApiKey?: string; exaApiKey?: string; searchUrl?: string; searchApiKey?: string }
  | { cmd: 'schedule-list' }
  | { cmd: 'schedule-add'; name: string; cron: string; prompt: string; cwd?: string; mode?: 'read-only' | 'full' | 'guarded'; group?: string; model?: string; providerId?: string; expiresAt?: number }
  | { cmd: 'schedule-update'; id: string; name?: string; cron?: string; prompt?: string; cwd?: string; mode?: 'read-only' | 'full' | 'guarded'; group?: string; model?: string; providerId?: string; expiresAt?: number | null; enabled?: boolean }
  | { cmd: 'schedule-remove'; id: string }
  | { cmd: 'schedule-toggle'; id: string; enabled?: boolean }
  | { cmd: 'schedule-run'; id: string }
  | { cmd: 'proxy-status'; withTraffic?: boolean }
  | { cmd: 'proxy-install-core' }
  | { cmd: 'proxy-start' }
  | { cmd: 'proxy-stop' }
  | { cmd: 'proxy-settings'; mode?: 'rule' | 'global' | 'direct'; mixedPort?: number; corePath?: string; tunMode?: boolean; chainEnabled?: boolean; chainLandingGroup?: string; proxyPackLeader?: boolean; systemProxy?: boolean; independentTray?: boolean; noProxy?: string; customRules?: string[] }
  | { cmd: 'proxy-groups' }
  | { cmd: 'proxy-select'; group: string; node: string }
  | { cmd: 'proxy-delay'; group: string }
  | { cmd: 'proxy-profile-add'; name: string; url?: string; content?: string }
  | { cmd: 'proxy-profile-update'; id: string }
  | { cmd: 'proxy-profile-select'; id: string }
  | { cmd: 'proxy-profile-remove'; id: string }
  | { cmd: 'proxy-connections' }
  | { cmd: 'proxy-connections-close'; id?: string }
  | { cmd: 'skills-list' }
  | { cmd: 'skills-save'; skills: Record<string, { enabled?: boolean; config?: Record<string, unknown> }> }
  | { cmd: 'kb-import'; paths: string[] }
  | { cmd: 'kb-remove'; name: string }
  | { cmd: 'mcp-list' }
  | { cmd: 'mcp-save'; mcpServers?: Record<string, unknown>; configJson?: string }
  | { cmd: 'mcp-reconnect'; name?: string }
  | { cmd: 'list-dirs'; path?: string; requestId?: unknown }
  | { cmd: 'fs-tree'; path?: string; requestId?: unknown }
  | { cmd: 'fs-read'; path: string; requestId?: unknown }
  | { cmd: 'fs-write'; path: string; content: string; requestId?: unknown }
  | { cmd: 'query-usage'; range?: UsageRange; month?: string; requestId?: unknown }
  | { cmd: 'git-branches' | 'git-refresh' | 'git-pull'; requestId?: unknown }
  | { cmd: 'git-switch'; branch: string; create?: boolean; requestId?: unknown }
  | { cmd: 'cwd'; dir: string }
  | { cmd: 'novel-status' | 'novel-next' | 'novel-check'; novelDir?: string; requestId?: unknown }
  | { cmd: 'novel-chapter'; chapter: number; requestId?: unknown }
  | { cmd: 'novel-export'; format?: 'md' | 'txt'; requestId?: unknown }
  | { cmd: 'tts-status'; requestId?: unknown }
  | { cmd: 'tts-install'; engine?: string; requestId?: unknown }
  | { cmd: 'tts-speak'; text: string; voice?: string; rate?: number; requestId?: unknown }
  | { cmd: 'book-list'; requestId?: unknown }
  | { cmd: 'book-import'; path?: string; paths?: string[]; requestId?: unknown }
  | { cmd: 'book-rename'; bookId: string; title: string; requestId?: unknown }
  | { cmd: 'book-progress'; bookId: string; lastChapter?: number; lastPara?: number; lastReadAt?: number; bookmarks?: unknown[]; requestId?: unknown }
  | { cmd: 'book-search'; bookId: string; query: string; requestId?: unknown }
  | { cmd: 'book-chapter'; bookId: string; chapter: number; requestId?: unknown }
  | { cmd: 'book-delete'; bookId: string; requestId?: unknown }
  | { cmd: 'sync-config-get'; requestId?: unknown }
  | { cmd: 'sync-config-save'; enabled?: boolean; endpoint?: string; bucket?: string; prefix?: string; region?: string; accessKey?: string; secretKey?: string; clearSecretKey?: boolean; pathStyle?: boolean; autoSync?: boolean; defaultNovelRoot?: string; requestId?: unknown }
  | { cmd: 'sync-test'; requestId?: unknown }
  | { cmd: 'sync-catalog'; requestId?: unknown }
  | { cmd: 'sync-book-upload'; bookId: string; requestId?: unknown }
  | { cmd: 'sync-book-progress'; bookId: string; requestId?: unknown }
  | { cmd: 'sync-book-download'; contentHash: string; requestId?: unknown }
  | { cmd: 'sync-book-delete'; contentHash: string; requestId?: unknown }
  | { cmd: 'sync-article-upload-path'; path: string; requestId?: unknown }
  | { cmd: 'sync-novel-upload'; novelDir?: string; requestId?: unknown }
  | { cmd: 'sync-novel-pull'; slug: string; requestId?: unknown }
  | { cmd: 'sync-all'; requestId?: unknown }
  | { cmd: 'daily-report-list'; requestId?: unknown }
  | { cmd: 'daily-report-collect'; date?: string; requestId?: unknown }
  | { cmd: 'daily-report-generate'; date?: string; excludeSessionIds?: string[]; extraPrompt?: string; requestId?: unknown }
  | { cmd: 'daily-report-save'; date?: string; content: string; requestId?: unknown }
  | { cmd: 'new-session'; group?: string }
  | { cmd: 'delete-session'; id: string }
  | { cmd: 'rename-session'; id: string; title: string }
  | { cmd: 'group-session'; id: string; group: string }
  | { cmd: 'load-session'; id: string }
  | { cmd: 'fork-session'; id?: string; turn?: number }
  | { cmd: 'list-sessions' }
  | { cmd: 'search-sessions'; query: string; requestId?: number }
  | { cmd: 'undo-memory'; ids: string[] }
  | { cmd: 'memory-list' | 'memory-add' | 'memory-update' | 'memory-delete' | 'memory-dedupe'; [k: string]: unknown }
  | { cmd: 'ui-log'; level?: string; name?: string; data?: unknown }
  | { cmd: 'update-check' }
  | { cmd: 'update-download'; autoInstall?: boolean }
  | { cmd: 'update-install'; silent?: boolean }
  | { cmd: 'update-config'; feedUrl?: string; mode?: UpdateMode }
  | { cmd: 'compact' }
  | { cmd: 'undo'; turn?: number; force?: boolean }
  | { cmd: 'history-slice'; session?: string; requestId?: number; mode?: string; cursor?: number; target?: number; tailEvents?: number; maxBytes?: number }
  | { cmd: 'history-index'; session?: string; requestId?: number }
  | { cmd: 'history-turn'; session?: string; turn: number; requestId?: number }
  | { cmd: 'resync' }
  | { cmd: 'rebuild-readmodel' }
  | { cmd: 'ping' }

/** Host 发往客户端的标准事件基类 */
export interface HostEventBase {
  type: string
  seq?: number
  at?: number
  session?: string
  [k: string]: unknown
}

/** 归一化 Antigravity 模型系列名（剥离尾部思考等级后缀），用于判断长会话中途切模型是否会触发 Prompt Cache 失效 */
export function getAgyModelFamily(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/-(none|low|medium|high|xhigh|max)$/i, '')
}
