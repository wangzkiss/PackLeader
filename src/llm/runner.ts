/**
 * 可扩展外部 TurnRunner 注册表：
 * 将外部 CLI / ACP 执行器（如 Codex CLI，以及未来可能的 Claude Code / Gemini CLI）
 * 统一抽象为 TurnRunner，host 只需按 ApiStyle 查找分发，无需在主流程硬编码 if/else。
 */

import type { Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import type { ReasoningEffort } from '../core/settings.ts'
import type { Session } from '../core/session.ts'
import type { Attachment, Mode } from '../core/types.ts'
import { runAgyTurn } from './agy-cli.ts'
import { runCodexTurn } from './codex-cli.ts'
import type { ApiStyle } from './openai.ts'

export interface ExternalTurnContext {
  dataDir: string
  cwd: string
  session: Session
  audit: Audit
  mode: Mode
  model: string
  baseURL: string
  apiKey: string
  reasoning?: ReasoningEffort
  vision?: boolean
  /** 自定义 CLI 可执行文件路径（如 Antigravity CLI 的 agyPath） */
  customPath?: string
  /** 跨目录工作区（如 Antigravity CLI --add-dir） */
  addDirs?: string[]
  /** 单次请求整体超时（秒） */
  requestSecs?: number
  /** 流空闲超时（秒） */
  idleSecs?: number
  renderer?: Renderer
  /** 双向审批通道（ACP 等支持实时权限确认的执行器使用） */
  approver?: Approver
  /** 轮内待注入的插话队列（支持运行中实时插话的执行器使用） */
  insertQueue?: PendingInsert[]
  signal?: AbortSignal
}

export interface ExternalTurnRunner {
  readonly style: ApiStyle
  runTurn(ctx: ExternalTurnContext, userText: string, files?: Attachment[]): Promise<TurnResult>
}

const runners = new Map<ApiStyle, ExternalTurnRunner>()

export function registerTurnRunner(runner: ExternalTurnRunner): void {
  runners.set(runner.style, runner)
}

export function findTurnRunner(style: ApiStyle): ExternalTurnRunner | undefined {
  return runners.get(style)
}

// 内置注册：本机 Codex CLI 执行器
registerTurnRunner({
  style: 'codex-cli',
  runTurn: (ctx, userText, files) => runCodexTurn(ctx, userText, files),
})

// 内置注册：本机 Antigravity CLI (agy) 执行器
registerTurnRunner({
  style: 'agy-cli',
  runTurn: (ctx, userText, files) => runAgyTurn(ctx, userText, files),
})
