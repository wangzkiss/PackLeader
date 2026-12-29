/**
 * 本机 Antigravity CLI (`agy`) 适配器：
 *   1. 检测本机已安装的官方 `agy` CLI（优先配置路径 > %LOCALAPPDATA%\agy\bin\agy.exe > PATH）
 *   2. 调用官方子命令 `agy models`、`agy usage`、`agy conversations list`、`agy server status`、`agy login`
 *   3. 通过官方 `agy --output-format stream-json [--resume <id>] --print=<prompt>` 驱动多轮对话，
 *      将 NDJSON 事件流实时映射为 PackLeader 的 Renderer / Session / Audit 事件。
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import { killProcessTree } from '../core/proc.ts'
import type { ReasoningEffort } from '../core/settings.ts'
import { Session } from '../core/session.ts'
import type { Attachment, Mode, ToolCall, ToolResult } from '../core/types.ts'
import { importAgyReplayIntoSession, loadAgyConversationHistory, runAgyAcpTurn } from './agy-acp.ts'

const execFileAsync = promisify(execFile)

export const AGY_LOCAL_URL = 'agy://local'

export interface AgyServerInfo {
  running: boolean
  status: string
  version?: string
  auth?: string
  activeTurns?: number
  updateAvailable?: boolean
  updateHint?: string
}

export interface AgyCliStatus {
  installed: boolean
  path: string
  serverRunning: boolean
  serverStatus: string
  serverVersion?: string
  serverAuth?: string
  activeTurns?: number
  serverUpdateAvailable?: boolean
  serverUpdateHint?: string
  error?: string
}

export interface AgyAccountInfo {
  signedIn: boolean
  account: string
  authMethod: string
}

export interface AgyModelInfo {
  id: string
  name: string
}

export interface AgyQuotaMetric {
  remainingPct: number
  resetAt: string
}

export interface AgyUsageGroup {
  group: string
  fiveHour?: AgyQuotaMetric
  weekly?: AgyQuotaMetric
}

export interface AgyConversationSummary {
  id: string
  size: string
  modified: string
  status: string
  title: string
}

export interface AgyArgsOptions {
  model?: string
  mode: Mode
  reasoning?: ReasoningEffort
  conversationId?: string
  addDirs?: string[]
  printTimeoutSecs?: number
  prompt?: string
  useStdinStream?: boolean
}

export interface AgyRunOptions {
  dataDir: string
  cwd: string
  session: Session
  audit: Audit
  mode: Mode
  model: string
  reasoning?: ReasoningEffort
  customPath?: string
  addDirs?: string[]
  requestSecs?: number
  idleSecs?: number
  /** ACP `session/set_model` 瞬时失败后的重试等待毫秒数（默认 1000ms） */
  setModelRetryDelayMs?: number
  renderer?: Renderer
  approver?: Approver
  insertQueue?: PendingInsert[]
  signal?: AbortSignal
  /** 仅用于展示和落盘的原始用户输入（与拼入记忆上下文后的 prompt 分离） */
  displayText?: string
  /** 通信协议：默认使用 `acp`（支持双向审批与实时插话），可显式回退 `stream-json` */
  transport?: 'acp' | 'stream-json'
  /** 仅测试注入用：跳过真实 detectAgyCli，直接运行指定命令 */
  commandOverride?: { command: string; prefixArgs?: string[] }
}

/** 探测本机 agy 可执行文件路径 */
export function resolveAgyBinary(customPath?: string): string | null {
  const custom = (customPath ?? '').trim()
  if (custom && existsSync(custom)) return custom

  const candidates: string[] = []
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA ?? ''
    if (localApp) candidates.push(join(localApp, 'agy', 'bin', 'agy.exe'))
    const pathDirs = (process.env.PATH ?? '').split(';').filter(Boolean)
    for (const d of pathDirs) {
      candidates.push(join(d, 'agy.exe'))
      candidates.push(join(d, 'agy.cmd'))
    }
  } else {
    const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean)
    for (const d of pathDirs) candidates.push(join(d, 'agy'))
  }

  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

/** 解析 `agy server status` 的多行输出（含 Version / Auth / Active turns / Update 漂移提示） */
export function parseAgyServerStatus(stdout: string): AgyServerInfo {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let status = 'unknown'
  let version: string | undefined
  let auth: string | undefined
  let activeTurns: number | undefined
  let updateAvailable = false
  let updateHint: string | undefined

  for (const line of lines) {
    const m = /^([^:]+):\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1]!.trim().toLowerCase()
    const val = m[2]!.trim()
    if (key === 'status' && val) {
      status = val
    } else if (key === 'version' && val) {
      version = val
    } else if (key === 'auth' && val) {
      auth = val
    } else if (key === 'active turns') {
      const n = Number.parseInt(val, 10)
      if (Number.isFinite(n) && n >= 0) activeTurns = n
    } else if (key === 'update' && val) {
      if (/^available\b/i.test(val)) {
        updateAvailable = true
        updateHint = val
      }
    }
  }
  if (status === 'unknown' && lines.length > 0 && !lines[0]!.includes(':')) {
    status = lines[0]!
  }
  const running = /\b(active|running|listening|online)\b/i.test(status)
  return {
    running,
    status,
    ...(version ? { version } : {}),
    ...(auth ? { auth } : {}),
    ...(activeTurns !== undefined ? { activeTurns } : {}),
    ...(updateAvailable ? { updateAvailable, updateHint } : {}),
  }
}

/** 检测本机 Antigravity CLI 状态及共享服务运行情况 */
export async function detectAgyCli(customPath?: string): Promise<AgyCliStatus> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) {
    return { installed: false, path: '', serverRunning: false, serverStatus: 'not-installed' }
  }
  let info: AgyServerInfo = { running: false, status: 'unknown' }
  try {
    const { stdout } = await execFileAsync(bin, ['server', 'status'], {
      timeout: 5000,
      windowsHide: true,
    })
    info = parseAgyServerStatus(stdout)
  } catch (e) {
    info = { running: false, status: 'inactive' }
    const msg = (e as Error).message || ''
    if (/ENOENT/i.test(msg)) {
      return { installed: false, path: '', serverRunning: false, serverStatus: 'not-installed' }
    }
  }
  return {
    installed: true,
    path: bin,
    serverRunning: info.running,
    serverStatus: info.status,
    ...(info.version ? { serverVersion: info.version } : {}),
    ...(info.auth ? { serverAuth: info.auth } : {}),
    ...(info.activeTurns !== undefined ? { activeTurns: info.activeTurns } : {}),
    ...(info.updateAvailable
      ? { serverUpdateAvailable: true, serverUpdateHint: info.updateHint }
      : {}),
  }
}

/** 解析 `agy models` 的 TAB 分隔输出 */
export function parseAgyModelsOutput(stdout: string): AgyModelInfo[] {
  const out: AgyModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || !line.includes('\t')) continue
    const [id, ...rest] = line.split('\t')
    const cleanId = (id ?? '').trim()
    const name = rest.join(' ').trim() || cleanId
    if (!cleanId || seen.has(cleanId)) continue
    seen.add(cleanId)
    out.push({ id: cleanId, name })
  }
  return out
}

/** 解析 `agy usage` 的 TAB 分隔输出为按分组聚合的 5 小时/每周额度 */
export function parseAgyUsageOutput(stdout: string): AgyUsageGroup[] {
  const map = new Map<string, AgyUsageGroup>()
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || !line.includes('\t')) continue
    const cols = line.split('\t').map((c) => c.trim())
    const group = cols[0] ?? ''
    const metric = cols[1] ?? ''
    const pctStr = cols[2] ?? ''
    const resetAt = cols[3] ?? ''
    if (!group || !metric) continue
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(pctStr)
    const remainingPct = pctMatch ? Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))) : 0
    let entry = map.get(group)
    if (!entry) {
      entry = { group }
      map.set(group, entry)
    }
    if (/five\s*hour|5\s*h/i.test(metric)) {
      entry.fiveHour = { remainingPct, resetAt }
    } else if (/weekly|week/i.test(metric)) {
      entry.weekly = { remainingPct, resetAt }
    }
  }
  return [...map.values()]
}

/** 解析 `agy conversations list` 输出 */
export function parseAgyConversationsOutput(stdout: string): AgyConversationSummary[] {
  const out: AgyConversationSummary[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = /^([0-9a-f-]{8,})\s+(\S+\s+[KMGB]+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.*)$/i.exec(line)
    if (!m) continue
    out.push({
      id: m[1]!,
      size: m[2]!,
      modified: m[3]!,
      status: m[4]!,
      title: (m[5] ?? '').trim() || '(untitled)',
    })
  }
  return out
}

/** 解析 `agy login --status` 输出（例如 "Signed in as user@gmail.com (Google OAuth)."） */
export function parseAgyLoginStatus(stdout: string): AgyAccountInfo {
  const text = stdout.trim()
  if (!text || /\bnot\s+(?:signed|logged)\s+in\b/i.test(text)) {
    return { signedIn: false, account: '', authMethod: '' }
  }
  const m = /(?:Signed|Logged)\s+in\s+as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i.exec(text)
  if (m) {
    const account = m[1]!.replace(/[.,;:]+$/, '').trim()
    return {
      signedIn: Boolean(account),
      account,
      authMethod: (m[2] ?? '').trim(),
    }
  }
  return { signedIn: false, account: '', authMethod: '' }
}

export async function fetchAgyAccount(customPath?: string): Promise<AgyAccountInfo> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) return { signedIn: false, account: '', authMethod: '' }
  try {
    const { stdout } = await execFileAsync(bin, ['login', '--status'], { timeout: 8000, windowsHide: true })
    return parseAgyLoginStatus(stdout)
  } catch {
    return { signedIn: false, account: '', authMethod: '' }
  }
}

export async function fetchAgyModels(customPath?: string): Promise<AgyModelInfo[]> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) throw new Error('本机未检测到 Antigravity CLI (agy)')
  const { stdout } = await execFileAsync(bin, ['models'], { timeout: 15_000, windowsHide: true })
  return parseAgyModelsOutput(stdout)
}

export async function fetchAgyUsage(customPath?: string): Promise<AgyUsageGroup[]> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) throw new Error('本机未检测到 Antigravity CLI (agy)')
  const { stdout } = await execFileAsync(bin, ['usage'], { timeout: 15_000, windowsHide: true })
  return parseAgyUsageOutput(stdout)
}

export async function listAgyConversations(customPath?: string): Promise<AgyConversationSummary[]> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) throw new Error('本机未检测到 Antigravity CLI (agy)')
  const { stdout } = await execFileAsync(bin, ['conversations', 'list'], { timeout: 15_000, windowsHide: true })
  return parseAgyConversationsOutput(stdout)
}

/**
 * 调用官方 `agy conversations compact --yes [id]` 压缩空闲会话，降低后续多步工具调用的上下文体积与额度消耗。
 * 注意：需在会话处于 idle（ACP 连接关闭后）调用。
 */
export async function compactAgyConversation(
  conversationId?: string,
  customPath?: string,
): Promise<{ ok: boolean; message: string }> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) return { ok: false, message: '本机未检测到 Antigravity CLI (agy)' }
  const args = ['conversations', 'compact', '--yes']
  if (conversationId && conversationId.trim()) args.push(conversationId.trim())
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 30_000, windowsHide: true })
    const out = (stdout || stderr || '').trim()
    return { ok: true, message: out || 'Antigravity 会话压缩完成' }
  } catch (e) {
    return { ok: false, message: `压缩会话失败：${(e as Error).message}` }
  }
}

/** 拉起官方 `agy login`（在独立控制台窗口中完成官方 OAuth 登录） */
export async function launchAgyLogin(customPath?: string): Promise<{ ok: boolean; message: string }> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) return { ok: false, message: '本机未检测到 Antigravity CLI (agy)' }
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '""', bin, 'login'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      }).unref()
    } else {
      spawn(bin, ['login'], { detached: true, stdio: 'ignore' }).unref()
    }
    return { ok: true, message: '已打开 Antigravity 官方登录窗口，完成后点击「刷新」即可同步账号与额度' }
  } catch (e) {
    return { ok: false, message: `启动 agy login 失败：${(e as Error).message}` }
  }
}

/** 控制本机 Antigravity 共享常驻服务（start / stop / restart），减少每轮冷启动延迟 */
export async function controlAgyServer(
  action: 'start' | 'stop' | 'restart',
  customPath?: string,
): Promise<{
  ok: boolean
  serverRunning: boolean
  serverStatus: string
  serverVersion?: string
  serverAuth?: string
  activeTurns?: number
  serverUpdateAvailable?: boolean
  serverUpdateHint?: string
  message?: string
}> {
  const bin = resolveAgyBinary(customPath)
  if (!bin) {
    return { ok: false, serverRunning: false, serverStatus: 'not-installed', message: '本机未检测到 Antigravity CLI (agy)' }
  }
  try {
    await execFileAsync(bin, ['server', action], { timeout: 15_000, windowsHide: true })
    const st = await detectAgyCli(bin)
    return {
      ok: true,
      serverRunning: st.serverRunning,
      serverStatus: st.serverStatus,
      serverVersion: st.serverVersion,
      serverAuth: st.serverAuth,
      activeTurns: st.activeTurns,
      serverUpdateAvailable: Boolean(st.serverUpdateAvailable),
      serverUpdateHint: st.serverUpdateHint,
      message:
        action === 'start'
          ? 'Antigravity 共享服务已启动'
          : action === 'restart'
            ? 'Antigravity 共享服务已重启'
            : 'Antigravity 共享服务已停止',
    }
  } catch (e) {
    const st = await detectAgyCli(bin).catch(() => ({
      serverRunning: false,
      serverStatus: 'error',
      serverVersion: undefined,
      serverAuth: undefined,
      activeTurns: undefined,
      serverUpdateAvailable: false,
      serverUpdateHint: undefined,
    }))
    return {
      ok: false,
      serverRunning: st.serverRunning,
      serverStatus: st.serverStatus,
      serverVersion: st.serverVersion,
      serverAuth: st.serverAuth,
      activeTurns: st.activeTurns,
      serverUpdateAvailable: Boolean(st.serverUpdateAvailable),
      serverUpdateHint: st.serverUpdateHint,
      message: `执行 agy server ${action} 失败：${(e as Error).message}`,
    }
  }
}

const AGY_SERVER_ENSURE_COOLDOWN_MS = 60_000
let agyServerLastEnsureAt = 0

/** 尝试静默拉起共享服务加速后续调用（带 60s 冷却时间，服务中途退出后可自动自愈） */
async function ensureAgyServerQuietly(bin: string): Promise<void> {
  const now = Date.now()
  if (now - agyServerLastEnsureAt < AGY_SERVER_ENSURE_COOLDOWN_MS) return
  agyServerLastEnsureAt = now
  try {
    const st = await detectAgyCli(bin)
    if (!st.serverRunning) {
      await execFileAsync(bin, ['server', 'start'], { timeout: 6000, windowsHide: true }).catch(() => undefined)
    }
  } catch {
    /* 静默回退默认模式 */
  }
}

/** 判断 agy 模型 ID 是否已自带思考等级后缀（如 gemini-4-neon-medium / claude-opus-5-5-high） */
export function modelHasEffortSuffix(model?: string): boolean {
  const m = (model ?? '').trim()
  if (!m) return false
  return /-(none|low|medium|high|xhigh|max)$/i.test(m)
}

/** 将 PackLeader 的权限档映射为 agy CLI 模式参数 */
export function agyModeFlags(mode: Mode): string[] {
  if (mode === 'read-only') return ['--mode', 'plan', '--sandbox']
  if (mode === 'full') return ['--mode', 'auto', '--dangerously-skip-permissions']
  return ['--mode', 'accept-edits']
}

/** 构造 `agy` 非交互流式对话参数 */
export function buildAgyArgs(opts: AgyArgsOptions): string[] {
  const args: string[] = ['--output-format', 'stream-json']
  if (opts.useStdinStream) {
    args.push('--input-format', 'stream-json')
  }
  if (opts.model && opts.model.trim()) {
    args.push('--model', opts.model.trim())
  }
  args.push(...agyModeFlags(opts.mode))
  // 模型 ID 已自带思考等级后缀（如 -low/-medium/-high/-xhigh）时不再重复传 --effort，避免冲突覆盖
  if (opts.reasoning && opts.reasoning !== 'auto' && !modelHasEffortSuffix(opts.model)) {
    args.push('--effort', opts.reasoning)
  }
  if (opts.printTimeoutSecs && Number.isFinite(opts.printTimeoutSecs) && opts.printTimeoutSecs > 0) {
    args.push('--print-timeout', `${Math.round(opts.printTimeoutSecs)}s`)
  }
  if (opts.conversationId && opts.conversationId.trim()) {
    args.push('--resume', opts.conversationId.trim())
  }
  for (const d of opts.addDirs ?? []) {
    if (d && d.trim()) args.push('--add-dir', d.trim())
  }
  if (!opts.useStdinStream && opts.prompt !== undefined) {
    args.push(`--print=${opts.prompt}`)
  }
  return args
}

/** 解析单行 agy stream-json 输出 */
export function parseAgyLine(line: string): Record<string, unknown> | null {
  const s = line.trim()
  if (!s || !s.startsWith('{')) return null
  try {
    const parsed = JSON.parse(s) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return null
  } catch {
    return null
  }
}

function buildPromptWithFiles(userText: string, files?: Attachment[]): string {
  if (!files?.length) return userText
  const refs = files.map((f) => `- ${f.path} (${f.name})`).join('\n')
  return `${userText}\n\n[附带本地文件]\n${refs}`
}

/** 将用户配置的 addDirs 与附件所在目录合并去重（确保 --sandbox 模式下附件可读） */
function mergeAddDirsWithFiles(cwd: string, addDirs?: string[], files?: Attachment[]): string[] {
  const normKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p).replace(/[\\/]+$/, '')
  const cwdKey = normKey(cwd)
  const seen = new Set<string>(cwdKey ? [cwdKey] : [])
  const out: string[] = []
  const push = (dir: string) => {
    const clean = dir.trim()
    if (!clean) return
    const k = normKey(clean)
    if (!k || seen.has(k)) return
    seen.add(k)
    out.push(clean)
  }
  for (const d of addDirs ?? []) push(d)
  for (const f of files ?? []) {
    if (f.path) push(dirname(f.path))
  }
  return out
}

/** 通过 ACP `session/load` 拉取指定 Antigravity 历史会话并回放写入 PackLeader Session */
export async function replayAgyConversation(opts: {
  conversationId: string
  cwd: string
  session: Session
  customPath?: string
  timeoutMs?: number
  commandOverride?: { command: string; prefixArgs?: string[] }
}): Promise<{ turns: number; title?: string }> {
  let command: string
  let prefixArgs: string[] = []
  if (opts.commandOverride) {
    command = opts.commandOverride.command
    prefixArgs = opts.commandOverride.prefixArgs ?? []
  } else {
    const bin = resolveAgyBinary(opts.customPath)
    if (!bin) throw new Error('本机未检测到 Antigravity CLI (agy)')
    command = bin
    await ensureAgyServerQuietly(bin)
  }
  const { turns, title } = await loadAgyConversationHistory({
    command,
    prefixArgs,
    cwd: opts.cwd,
    conversationId: opts.conversationId,
    timeoutMs: opts.timeoutMs,
  })
  const imported = await importAgyReplayIntoSession(opts.session, turns)
  return { turns: imported, ...(title ? { title } : {}) }
}

/** 用本机 Antigravity CLI (`agy`) 执行一整轮对话，并将所有事件实时落入 PackLeader 会话与审计 */
export async function runAgyTurn(
  opts: AgyRunOptions,
  userText: string,
  files?: Attachment[],
): Promise<TurnResult> {
  // 默认走 ACP (`agy acp --stdio`)，支持实时双向审批与运行中插话；
  // 显式指定 stream-json 或旧测试直接注入 stream-json mock 脚本时保留兼容路径。
  const useAcp =
    opts.transport === 'acp' ||
    (opts.transport !== 'stream-json' && !opts.commandOverride)

  if (useAcp) {
    let command: string
    let prefixArgs: string[] = []
    if (opts.commandOverride) {
      command = opts.commandOverride.command
      prefixArgs = opts.commandOverride.prefixArgs ?? []
    } else {
      const bin = resolveAgyBinary(opts.customPath)
      if (!bin) {
        const msg = '本机未检测到 Antigravity CLI (agy)：请先安装并登录 agy，或在「CLI 管理」中指定 agy.exe 路径'
        const turn = opts.session.nextTurn()
        const visibleUserText = opts.displayText ?? userText
        await opts.session.append({ kind: 'turn/start', turn })
        await opts.session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
        await opts.session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
        throw new Error(msg)
      }
      command = bin
      await ensureAgyServerQuietly(bin)
    }
    const effectiveAddDirs = mergeAddDirsWithFiles(opts.cwd, opts.addDirs, files)
    return runAgyAcpTurn(
      {
        dataDir: opts.dataDir,
        cwd: opts.cwd,
        session: opts.session,
        audit: opts.audit,
        mode: opts.mode,
        model: opts.model,
        reasoning: opts.reasoning,
        command,
        prefixArgs,
        addDirs: effectiveAddDirs,
        requestSecs: opts.requestSecs,
        idleSecs: opts.idleSecs,
        setModelRetryDelayMs: opts.setModelRetryDelayMs,
        renderer: opts.renderer,
        approver: opts.approver,
        insertQueue: opts.insertQueue,
        signal: opts.signal,
        displayText: opts.displayText,
      },
      userText,
      files,
    )
  }

  const {
    dataDir,
    cwd,
    session,
    audit,
    mode,
    model,
    reasoning,
    customPath,
    addDirs,
    requestSecs,
    idleSecs,
    renderer,
    signal,
  } = opts
  const turn = session.nextTurn()
  const startedAt = Date.now()
  const visibleUserText = opts.displayText ?? userText

  await session.append({ kind: 'turn/start', turn })
  await session.append({ kind: 'user/message', text: visibleUserText, ...(files?.length ? { files } : {}) })
  renderer?.onTurnStart?.(turn, visibleUserText, files)

  let command: string
  let prefixArgs: string[] = []
  if (opts.commandOverride) {
    command = opts.commandOverride.command
    prefixArgs = opts.commandOverride.prefixArgs ?? []
  } else {
    const bin = resolveAgyBinary(customPath)
    if (!bin) {
      const msg = '本机未检测到 Antigravity CLI (agy)：请先安装并登录 agy，或在「CLI 管理」中指定 agy.exe 路径'
      await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
      throw new Error(msg)
    }
    command = bin
    await ensureAgyServerQuietly(bin)
  }

  const prompt = buildPromptWithFiles(userText, files)
  // 超长 prompt 走 stdin stream-json，避开 Windows CreateProcess 32KB 命令行上限
  const useStdinStream = prompt.length > 16_000
  const effectiveAddDirs = mergeAddDirsWithFiles(cwd, addDirs, files)
  const agyArgs = buildAgyArgs({
    model,
    mode,
    reasoning,
    conversationId: session.meta.agyConversationId,
    addDirs: effectiveAddDirs,
    printTimeoutSecs: requestSecs,
    prompt: useStdinStream ? undefined : prompt,
    useStdinStream,
  })

  let currentStep = 1
  let sawAgentResponseIndex = -1
  await session.append({ kind: 'step/start', turn, step: currentStep })
  renderer?.onStepStart?.(currentStep)

  let finalText = ''
  let reasoningText = ''
  let conversationId = session.meta.agyConversationId ?? ''
  let usage = { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }
  const stepUsage = new Map<number, { prompt: number; completion: number; cacheRead: number; cacheWrite: number }>()
  let totalCalls = 0
  let resultError = ''
  let aborted = false
  let idleTimedOut = false
  const activeTools = new Map<string, { call: ToolCall; startedAt: number; step: number }>()
  const stderrLines: string[] = []

  const recomputeUsage = () => {
    let prompt = 0
    let completion = 0
    let cacheRead = 0
    let cacheWrite = 0
    for (const entry of stepUsage.values()) {
      if (entry.prompt > 0) prompt = entry.prompt
      if (entry.cacheRead > 0) cacheRead = entry.cacheRead
      if (entry.cacheWrite > 0) cacheWrite = entry.cacheWrite
      completion += entry.completion
    }
    usage = {
      prompt: prompt || usage.prompt,
      completion: completion || usage.completion,
      cacheRead: cacheRead || usage.cacheRead,
      cacheWrite: cacheWrite || usage.cacheWrite,
    }
  }

  const flushActiveTools = async (reasonText: string) => {
    if (activeTools.size === 0) return
    const dangling = [...activeTools.values()]
    activeTools.clear()
    for (const entry of dangling) {
      const toolMs = Math.max(0, Date.now() - entry.startedAt)
      const toolRes: ToolResult = { ok: false, content: reasonText, ms: toolMs }
      await session.append({
        kind: 'tool/result',
        callId: entry.call.id,
        name: entry.call.name,
        ok: false,
        content: reasonText,
        ms: toolMs,
      })
      renderer?.onToolEnd?.(entry.call, toolRes)
    }
  }

  const processEvent = async (ev: Record<string, unknown>): Promise<void> => {
    const evType = String(ev.event ?? '')
    if (evType === 'init') {
      const cid = typeof ev.conversation_id === 'string' ? ev.conversation_id.trim() : ''
      if (cid && cid !== conversationId) {
        conversationId = cid
        session.meta.agyConversationId = cid
        await Session.setMeta(dataDir, session.id, { agyConversationId: cid })
      }
      return
    }

    if (evType === 'step_update') {
      const su = (ev.step_update ?? ev) as Record<string, unknown>
      const cid = typeof su.conversation_id === 'string' ? su.conversation_id.trim() : ''
      if (cid && cid !== conversationId) {
        conversationId = cid
        session.meta.agyConversationId = cid
        await Session.setMeta(dataDir, session.id, { agyConversationId: cid })
      }

      const stepType = String(su.step_type ?? '')
      const state = String(su.state ?? '')
      const stepIdx = typeof su.step_index === 'number' ? su.step_index : -1

      // 每进入一轮新的 agent_response，推进 PackLeader 的步骤计数，让用户直观看到多步推进
      if (stepType === 'agent_response' && stepIdx >= 0 && stepIdx !== sawAgentResponseIndex) {
        if (sawAgentResponseIndex >= 0) {
          await session.append({ kind: 'step/end', turn, step: currentStep, toolCalls: 0 })
          currentStep++
          await session.append({ kind: 'step/start', turn, step: currentStep })
          renderer?.onStepStart?.(currentStep)
        }
        sawAgentResponseIndex = stepIdx
      }

      const thinkDelta =
        typeof su.thinking_delta === 'string'
          ? su.thinking_delta
          : typeof su.thought_delta === 'string'
            ? su.thought_delta
            : typeof su.reasoning_delta === 'string'
              ? su.reasoning_delta
              : ''
      if (thinkDelta) {
        reasoningText += thinkDelta
        renderer?.onReasoning?.(thinkDelta)
      }

      const textDelta = typeof su.text_delta === 'string' ? su.text_delta : ''
      if (textDelta) {
        finalText += textDelta
        renderer?.onText?.(textDelta)
      }

      // 工具调用事件映射（真实字段在 su.tool_info.parameters 与 su.tool_info.output）
      const toolInfo =
        su.tool_info && typeof su.tool_info === 'object' && !Array.isArray(su.tool_info)
          ? (su.tool_info as Record<string, unknown>)
          : undefined
      const toolName =
        typeof su.tool_name === 'string' && su.tool_name
          ? su.tool_name
          : typeof toolInfo?.name === 'string' && toolInfo.name
            ? toolInfo.name
            : typeof (su.tool_call as Record<string, unknown> | undefined)?.name === 'string'
              ? String((su.tool_call as Record<string, unknown>).name)
              : ''
      if (toolName || /tool/i.test(stepType)) {
        const callId = String(su.call_id ?? su.tool_call_id ?? `agy-step-${stepIdx >= 0 ? stepIdx : totalCalls}`)
        const rawArgs =
          (toolInfo?.parameters as Record<string, unknown> | undefined) ??
          (su.tool_args as Record<string, unknown> | undefined) ??
          ((su.tool_call as Record<string, unknown> | undefined)?.args as Record<string, unknown> | undefined) ??
          {}
        if (!activeTools.has(callId)) {
          totalCalls++
          const call: ToolCall = {
            id: callId,
            name: toolName || stepType,
            args: rawArgs,
            rawArguments: JSON.stringify(rawArgs),
          }
          activeTools.set(callId, { call, startedAt: Date.now(), step: currentStep })
          await session.append({ kind: 'tool/call', turn, step: currentStep, call })
          renderer?.onToolStart?.(call)
        }
        if (state === 'DONE' || state === 'ERROR' || state === 'FAILED') {
          const entry = activeTools.get(callId)
          if (entry) {
            activeTools.delete(callId)
            const errStr =
              typeof toolInfo?.error === 'string' && toolInfo.error
                ? toolInfo.error
                : typeof su.error === 'string' && su.error
                  ? su.error
                  : ''
            const ok = state === 'DONE' && !errStr
            const rawOut =
              toolInfo?.output !== undefined
                ? toolInfo.output
                : su.tool_output !== undefined
                  ? su.tool_output
                  : undefined
            const outText =
              typeof rawOut === 'string' && rawOut.trim()
                ? rawOut
                : rawOut !== undefined && rawOut !== null
                  ? JSON.stringify(rawOut, null, 2)
                  : errStr || (ok ? '(已完成，无文本输出)' : '(执行失败)')
            const durSec = typeof su.duration_seconds === 'number' ? su.duration_seconds : undefined
            const ms =
              durSec !== undefined && Number.isFinite(durSec)
                ? Math.max(1, Math.round(durSec * 1000))
                : Math.max(0, Date.now() - entry.startedAt)
            const toolRes: ToolResult = { ok, content: outText, ms }
            await session.append({
              kind: 'tool/result',
              callId,
              name: entry.call.name,
              ok,
              content: outText,
              ms,
            })
            renderer?.onToolEnd?.(entry.call, toolRes)
          }
        }
      }

      const u = su.usage as Record<string, unknown> | undefined
      if (u && typeof u === 'object') {
        const promptTok = Number(u.input_tokens ?? 0) || 0
        const compTok = Number(u.output_tokens ?? 0) || 0
        const cacheTok = Number(u.cache_read_tokens ?? 0) || 0
        const cacheWriteTok = Number(u.cache_write_tokens ?? 0) || 0
        const thinkTok = Number(u.thinking_tokens ?? 0) || 0
        if (promptTok > 0 || compTok > 0) {
          const key = stepIdx >= 0 ? stepIdx : currentStep
          const prev = stepUsage.get(key)
          stepUsage.set(key, {
            prompt: promptTok || prev?.prompt || 0,
            completion: compTok || prev?.completion || 0,
            cacheRead: cacheTok || prev?.cacheRead || 0,
            cacheWrite: cacheWriteTok || prev?.cacheWrite || 0,
          })
          recomputeUsage()
          const stepMs =
            typeof su.duration_seconds === 'number' && Number.isFinite(su.duration_seconds)
              ? Math.round(su.duration_seconds * 1000)
              : undefined
          renderer?.onUsage?.({ ...usage, model: model || 'agy', ms: stepMs })
        }
        // 当 agent_response 仅做思考并随后调用工具（无 text_delta / thinking_delta）时，
        // 补发一行简洁进度，让用户明确知道模型已完成一次推理决策、正在正常推进。
        if (stepType === 'agent_response' && state === 'DONE' && !textDelta && !thinkDelta && thinkTok > 0) {
          const sec =
            typeof su.duration_seconds === 'number' && Number.isFinite(su.duration_seconds)
              ? `${su.duration_seconds.toFixed(1)}s`
              : ''
          const note = `已完成第 ${currentStep} 步推理（思考 ${thinkTok} tokens${sec ? ` · ${sec}` : ''}）\n`
          reasoningText += note
          renderer?.onReasoning?.(note)
        }
      }
      return
    }

    if (evType === 'result') {
      const res = (ev.result ?? ev) as Record<string, unknown>
      const cid = typeof res.conversation_id === 'string' ? res.conversation_id.trim() : ''
      if (cid && cid !== conversationId) {
        conversationId = cid
        session.meta.agyConversationId = cid
        await Session.setMeta(dataDir, session.id, { agyConversationId: cid })
      }
      const status = String(res.status ?? '')
      if (status && status !== 'SUCCESS' && status !== 'OK') {
        resultError = String(res.error ?? res.message ?? `Antigravity 返回状态：${status}`)
      }
      if (!finalText && typeof res.response === 'string' && res.response) {
        finalText = res.response
        renderer?.onText?.(res.response)
      }
      const u = res.usage as Record<string, unknown> | undefined
      if (u && typeof u === 'object') {
        const resPrompt = Number(u.input_tokens ?? 0) || 0
        const resComp = Number(u.output_tokens ?? 0) || 0
        const resCacheRead = Number(u.cache_read_tokens ?? 0) || 0
        const resCacheWrite = Number(u.cache_write_tokens ?? 0) || 0
        usage = {
          prompt: resPrompt || usage.prompt,
          completion: Math.max(usage.completion, resComp),
          cacheRead: resCacheRead || usage.cacheRead,
          cacheWrite: resCacheWrite || usage.cacheWrite,
        }
      }
    }
  }

  let exitCode: number | null = null
  const idleMs = idleSecs && Number.isFinite(idleSecs) && idleSecs > 0 ? Math.round(idleSecs * 1000) : 0
  try {
    exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const child: ChildProcess = spawn(command, [...prefixArgs, ...agyArgs], {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let buf = ''
      let chain = Promise.resolve()
      let idleTimer: ReturnType<typeof setTimeout> | null = null

      const clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
      }
      const bumpIdleTimer = () => {
        if (idleMs <= 0) return
        clearIdleTimer()
        idleTimer = setTimeout(() => {
          idleTimedOut = true
          killProcessTree(child)
        }, idleMs)
      }
      bumpIdleTimer()

      const onAbort = () => {
        aborted = true
        clearIdleTimer()
        killProcessTree(child)
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        bumpIdleTimer()
        buf += chunk
        for (;;) {
          const nl = buf.indexOf('\n')
          if (nl < 0) break
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          const parsed = parseAgyLine(line)
          if (parsed) {
            chain = chain.then(() => processEvent(parsed)).catch(() => undefined)
          }
        }
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        bumpIdleTimer()
        for (const l of chunk.split(/\r?\n/)) {
          const t = l.trim()
          if (t) {
            stderrLines.push(t)
            if (stderrLines.length > 20) stderrLines.shift()
          }
        }
      })

      if (useStdinStream && child.stdin) {
        child.stdin.write(`${JSON.stringify({ prompt })}\n`)
        child.stdin.end()
      } else {
        child.stdin?.end()
      }

      child.on('error', (err) => {
        clearIdleTimer()
        signal?.removeEventListener('abort', onAbort)
        rejectExit(err)
      })
      child.on('close', (code) => {
        clearIdleTimer()
        signal?.removeEventListener('abort', onAbort)
        if (buf.trim()) {
          const parsed = parseAgyLine(buf)
          if (parsed) chain = chain.then(() => processEvent(parsed)).catch(() => undefined)
        }
        void chain.then(() => resolveExit(code))
      })
    })
  } catch (e) {
    const msg = `启动 Antigravity CLI 失败：${(e as Error).message}`
    await flushActiveTools(`(${msg})`)
    await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
    throw new Error(msg)
  }

  if (idleTimedOut && !aborted) {
    resultError = `Antigravity CLI 响应空闲超时（超过 ${Math.round(idleMs / 1000)} 秒无输出）`
  }

  // 异常中止、超时或进程意外退出时，收尾残留的运行中工具卡片，避免界面永久卡在「运行中」
  if (activeTools.size > 0) {
    const toolReason = aborted
      ? '(已取消)'
      : idleTimedOut
        ? '(响应空闲超时，工具未完成)'
        : resultError || '(进程异常退出，工具未完成)'
    await flushActiveTools(toolReason)
  }

  const ms = Math.max(1, Date.now() - startedAt)
  const finishStatus: 'cancelled' | 'error' | 'stop' = aborted
    ? 'cancelled'
    : resultError || (exitCode !== null && exitCode !== 0)
      ? 'error'
      : 'stop'
  await session.append({
    kind: 'assistant/message',
    text: finalText,
    reasoning: reasoningText,
    toolCalls: [],
    ms,
    finish: finishStatus,
  })
  if (usage.prompt > 0 || usage.completion > 0) {
    await session.append({
      kind: 'llm/usage',
      turn,
      step: currentStep,
      prompt: usage.prompt,
      completion: usage.completion,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      ms,
      model: model || 'agy',
    })
    renderer?.onUsage?.({ ...usage, model: model || 'agy', ms })
    audit.recordLlmCall({
      sessionId: session.id,
      turn,
      step: currentStep,
      model: model || 'agy',
      msgs: 1,
      toolsN: totalCalls,
      prompt: usage.prompt,
      completion: usage.completion,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      ms,
      finish: finishStatus,
      at: Date.now(),
    })
  }
  renderer?.onAssistantEnd?.(finalText)
  await session.append({ kind: 'step/end', turn, step: currentStep, toolCalls: totalCalls })

  if (aborted) {
    await session.append({ kind: 'turn/end', turn, reason: 'cancelled' })
    return { text: finalText, steps: currentStep, toolCalls: totalCalls, reason: 'cancelled' }
  }

  if (resultError || (exitCode !== null && exitCode !== 0 && !finalText)) {
    const errMsg = resultError || stderrLines.slice(-4).join('\n') || `Antigravity CLI 退出码 ${exitCode}`
    await session.append({ kind: 'turn/end', turn, reason: 'error', error: errMsg })
    throw new Error(errMsg)
  }

  await session.append({ kind: 'turn/end', turn, reason: 'done' })
  return { text: finalText, steps: currentStep, toolCalls: totalCalls, reason: 'done' }
}
