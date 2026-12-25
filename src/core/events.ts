/**
 * 会话事件词汇（append-only 日志的唯一真相）。
 *
 * 设计约束（与 DSH 的 session 语义一致）：
 *  - 模型可见即已记录：每个模型请求都能从日志重建（deriveMessages）
 *  - 工具结果只有一条持久事实（tool/result），不会出现「半条」
 *  - 审批是审计事件（approval/asked → approval/decided），模型看不到过程
 */

import type { Attachment, Decision, ImageRef, ToolCall } from './types.ts'

export type EventPayload =
  | { kind: 'session/start'; id: string; cwd: string; model: string; baseURL: string; mode: string; version: string }
  | { kind: 'turn/start'; turn: number }
  | { kind: 'user/message'; text: string; files?: Attachment[]; interjection?: boolean }
  | { kind: 'step/start'; turn: number; step: number }
  | { kind: 'assistant/message'; text: string; reasoning: string; toolCalls: ToolCall[]; ms: number; finish: string | null }
  | { kind: 'tool/call'; turn: number; step: number; call: ToolCall }
  | { kind: 'approval/asked'; reqId: string; tool: string; reason: string }
  | { kind: 'approval/decided'; reqId: string; decision: Decision; auto?: boolean }
  | {
      kind: 'tool/result'
      callId: string
      name: string
      ok: boolean
      content: string
      exitCode?: number
      truncated?: boolean
      spill?: string
      ms: number
      /** 工具产出的图片（截图）：只记路径，请求前才读成 base64 */
      images?: ImageRef[]
    }
  | { kind: 'step/end'; turn: number; step: number; toolCalls: number }
  | { kind: 'verify/start'; turn: number; round: number; label: string }
  | {
      kind: 'verify/end'
      turn: number
      round: number
      label: string
      ok: boolean
      exitCode: number
      ms: number
      output: string
      timedOut: boolean
    }
  | { kind: 'turn/end'; turn: number; reason: 'done' | 'max-steps' | 'error' | 'cancelled'; error?: string }
  | { kind: 'memory/saved'; items: Array<{ id: string; text: string; at: number }> }
  | { kind: 'memory/undone'; ids: string[] }
  /** 缓存安全的运行时上下文快照：仅在工作目录/权限档/记忆变化时追加，不破坏 system 提示词前缀缓存 */
  | { kind: 'context/snapshot'; text: string; hash: string }
  /** 持久化工具结果剪枝：把超大 tool/result 压成「头 + 尾 + spill 指针」，不改动原始日志，供 deriveMessages 投影替换 */
  | {
      kind: 'compaction/prune'
      targetSeq: number
      callId: string
      content: string
      charsBefore: number
      charsAfter: number
    }
  /** 持久化上下文压缩检查点：用结构化摘要覆盖 seq <= throughSeq 的早期历史，保证工具调用/结果配对完整 */
  | {
      kind: 'compaction/summary'
      summary: string
      throughSeq: number
      coveredTurns: number
      beforeChars: number
      afterChars: number
      mode: 'auto' | 'overflow' | 'manual'
      /**
       * 生成摘要那次模型调用的用量。摘要请求走的是同一套端点、同样计费，
       * 早先没记进来，导致「缓存命中率」少算一次未命中（偏高 1~2 个百分点）、
       * 账本/报表也少一条调用。放在这个事件里而不是再加一条 llm/usage，
       * 是为了不把它的 prompt 当成「当前上下文占用」的锚点（压缩后占用应该变小）。
       */
      usage?: { prompt: number; completion: number; cacheRead: number; cacheWrite?: number; ms: number; model: string }
    }
  | { kind: 'llm/usage'; turn: number; step: number; prompt: number; completion: number; cacheRead: number; cacheWrite?: number; contextTokens?: number; ms: number; model: string }

export interface EventBase {
  seq: number
  at: number
}

export type SessionEvent = EventBase & EventPayload

export type EventInput = EventPayload
