/**
 * 可扩展外部 TurnRunner 注册表与原生底座融合层：
 *   - 将外部 CLI / ACP 执行器（Codex CLI、Antigravity CLI/ACP）统一抽象为 TurnRunner；
 *   - 在统一外层桥接 PackLeader 原生能力：
 *       1) 记忆上下文注入（首轮自动桥接项目记忆/全局偏好）
 *       2) Shadow Git 树级快照（执行前后记录 git tree，使外部执行器改过的文件同样支持 `pl undo` 撤销）
 *       3) 统一验证闭环（检测到工作区文件改动且开启 verify 时自动跑测试并落盘 verify/start & verify/end）
 */

import type { Approver } from '../core/approval.ts'
import type { Audit } from '../core/audit.ts'
import type { Checkpoints } from '../core/checkpoint.ts'
import type { PendingInsert, Renderer, TurnResult } from '../core/loop.ts'
import type { ReasoningEffort } from '../core/settings.ts'
import type { Session } from '../core/session.ts'
import type { Attachment, Mode } from '../core/types.ts'
import { detectVerifier, looksPassedDespiteExit, runVerifier } from '../core/verify.ts'
import { runAgyTurn } from './agy-cli.ts'
import { runCodexTurn } from './codex-cli.ts'
import type { ApiStyle } from './openai.ts'

export interface ExternalTurnContext {
  dataDir: string
  cwd: string
  session: Session
  audit: Audit
  /** 写前快照管理器（用于为外部执行器提供 Shadow Git 树级撤销支持） */
  checkpoints?: Checkpoints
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
  /** 桥接注入的 PackLeader 项目记忆/全局偏好摘要（仅首轮注入，不污染续聊轮次） */
  memoryContext?: string
  /** 验证闭环配置：undefined 自动探测，null 关闭，{ label } 显式指定 */
  verify?: { label: string } | null
  /** 验证超时（毫秒），默认 180s */
  verifyTimeoutMs?: number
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

/**
 * 为外部执行器统一包裹 PackLeader 原生融合能力（记忆桥接 + Shadow Git 快照 + 统一验证闭环）。
 * 保持外部执行器自身实现纯净，新增任何外部 CLI 适配器均可自动获得同等能力。
 */
export function wrapExternalTurnRunner(raw: ExternalTurnRunner): ExternalTurnRunner {
  return {
    style: raw.style,
    async runTurn(ctx, userText, files) {
      const turn = ctx.session.nextTurn()
      const hasExternalThread = Boolean(
        (ctx.session.meta.codexThreadId ?? '').trim() ||
          (ctx.session.meta.agyConversationId ?? '').trim(),
      )
      const hasExternalHistory = hasExternalThread || ctx.session.turnCount > 0

      // 若刚执行过 /compact 重置了外部线程，取最新一条 compaction/summary 作为新线程的前情摘要
      let compactSummary = ''
      if (!hasExternalThread) {
        for (let i = ctx.session.events.length - 1; i >= 0; i--) {
          const ev = ctx.session.events[i]!
          if (ev.kind === 'compaction/summary' && ev.summary?.trim()) {
            compactSummary = ev.summary.trim()
            break
          }
        }
      }

      // 1) 首轮或重置线程后，自动桥接 PackLeader 长期记忆/项目上下文及前情摘要
      let effectivePrompt = userText
      const memText = (ctx.memoryContext ?? '').trim()
      const prefixBlocks: string[] = []
      if (memText && !hasExternalHistory) {
        prefixBlocks.push(`[PackLeader 长期记忆与项目上下文]\n${memText}`)
      }
      if (compactSummary) {
        prefixBlocks.push(`[前序会话压缩摘要]\n${compactSummary}`)
      }
      if (prefixBlocks.length) {
        effectivePrompt = `${prefixBlocks.join('\n\n')}\n\n[用户请求]\n${userText}`
      }

      // 2) 非只读模式下，执行前记录 Shadow Git 树快照，使外部 CLI 改动同样支持 pl undo
      const gitManifest =
        ctx.checkpoints && ctx.mode !== 'read-only'
          ? await ctx.checkpoints
              .snapshotGitWorkspace(ctx.session.id, {
                turn,
                step: 1,
                callId: `ext-${raw.style}-${Date.now().toString(36)}`,
                cwd: ctx.cwd,
              })
              .catch(() => null)
          : null

      const beforeEventCount = ctx.session.events.length
      const result = await raw.runTurn(ctx, effectivePrompt, files)

      // 2.5) 同步会话元数据与标题到 audit.sqlite，确保用量看板能关联到真实中文标题
      try {
        const evs = ctx.session.events
        const createdAt = Number(evs[0]?.at ?? Date.now())
        const updatedAt = Number(evs[evs.length - 1]?.at ?? Date.now())
        ctx.audit?.upsertSession?.({
          id: ctx.session.id,
          title: ctx.session.title(),
          cwd: ctx.cwd,
          model: ctx.model,
          mode: ctx.mode,
          createdAt,
          updatedAt,
          turns: evs.filter((e) => e.kind === 'turn/start').length,
          events: evs.length,
        })
      } catch {
        /* 审计投影失败不影响主流程 */
      }

      // 3) 收口 Shadow Git 快照并检测改动文件
      let changedFiles: string[] = []
      if (ctx.checkpoints && gitManifest) {
        const fin = await ctx.checkpoints.finalizeGitWorkspace(ctx.session.id, gitManifest).catch(() => ({ changedFiles: [] }))
        changedFiles = fin.changedFiles
      }

      // 4) 若外部执行器正常收尾且确实改动了工作区文件，按配置执行统一验证闭环；
      //    注意：仅自动探测（ctx.verify === undefined）时，若外部执行器本轮已主动执行过命令/测试，则跳过外层重复全量验证，避免每轮白耗 20~30s
      const SHELL_TOOL_RE = /^(run_command|shell|bash|exec_command|terminal|powershell|cmd)$/i
      const ranShellInTurn = ctx.session.events
        .slice(beforeEventCount)
        .some((ev) => ev.kind === 'tool/call' && SHELL_TOOL_RE.test(ev.call.name))

      if (
        result.reason === 'done' &&
        !ctx.signal?.aborted &&
        changedFiles.length > 0 &&
        ctx.verify !== null &&
        (ctx.verify !== undefined || !ranShellInTurn)
      ) {
        const verifier = ctx.verify
          ? { label: ctx.verify.label, reason: 'explicit' }
          : detectVerifier(ctx.cwd)
        if (verifier) {
          ctx.renderer?.onVerifyStart?.(verifier.label, 1)
          await ctx.session.append({ kind: 'verify/start', turn, round: 1, label: verifier.label }).catch(() => {})
          const vr = await runVerifier(verifier, {
            root: ctx.cwd,
            timeoutMs: ctx.verifyTimeoutMs,
            signal: ctx.signal,
          })
          await ctx.session
            .append({
              kind: 'verify/end',
              turn,
              round: 1,
              label: verifier.label,
              ok: vr.ok,
              exitCode: vr.exitCode,
              ms: vr.ms,
              output: vr.output,
              timedOut: vr.timedOut,
            })
            .catch(() => {})
          ctx.renderer?.onVerifyEnd?.(vr, 1)
          if (!vr.ok && !vr.timedOut && !looksPassedDespiteExit(vr.output)) {
            ctx.renderer?.onNotice?.(
              `外部执行器改动了 ${changedFiles.length} 个文件，自动验证 \`${verifier.label}\` 未通过（exit=${vr.exitCode}），请查看验证输出`,
            )
          }
        }
      }

      return result
    },
  }
}

const runners = new Map<ApiStyle, ExternalTurnRunner>()

export function registerTurnRunner(runner: ExternalTurnRunner): void {
  runners.set(runner.style, wrapExternalTurnRunner(runner))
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
