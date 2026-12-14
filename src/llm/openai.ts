/**
 * OpenAI 兼容适配器（`POST {baseURL}/chat/completions`，SSE 流式）。
 *
 * 为什么自己写：DSH 只随附 DeepSeek 的 Messages wire，而现场网关
 * （one-api / vLLM / LM Studio / Ollama / LiteLLM）绝大多数是 OpenAI 形态。
 *
 * 两个容易写错的点，这里显式处理：
 *  1. `delta.tool_calls[].function.arguments` 是**按 index 分片**到达的，必须聚合再 JSON.parse
 *  2. `usage` 只在带 `stream_options.include_usage` 时出现，且常与空 choices 同帧
 */

import type { LlmMessage, ToolCall, ToolSchema } from '../core/types.ts'

export type ApiStyle = 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli'

/** 根据显式配置或端点地址推断接口协议（支持 OpenAI、OpenAI Responses、Anthropic 及本机 Codex CLI） */
export function resolveApiStyle(baseURL: string, explicit?: ApiStyle): ApiStyle {
  if (explicit === 'anthropic' || explicit === 'openai' || explicit === 'openai-responses' || explicit === 'codex-cli') {
    return explicit
  }
  const u = (baseURL ?? '').trim().replace(/\/+$/, '')
  if (/^codex:\/\//i.test(u) || /\/codex(?:\/v\d+)?$/i.test(u)) {
    return 'codex-cli'
  }
  if (/\/responses$/i.test(u)) {
    return 'openai-responses'
  }
  if (/\/anthropic(?:\/v\d+)?$/i.test(u) || /:\/\/[^/]*anthropic\.com(?:\/|$)/i.test(u) || /\/messages$/i.test(u)) {
    return 'anthropic'
  }
  return 'openai'
}

/** 构造 OpenAI Responses API 的请求地址 */
export function openaiResponsesUrl(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, '')
  if (/\/responses$/i.test(clean)) return clean
  return `${clean}/responses`
}

/** 识别 /chat/completions 拒绝「工具 + reasoning_effort」并提示改用 /v1/responses 的 400 报错 */
export function isResponsesRequiredError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /use\s+\/?v1\/responses|only\s+supported\s+in\s+\/?v1\/responses|function\s+tools\s+with\s+reasoning_effort|not\s+supported.*\/chat\/completions/i.test(
    detail,
  )
}

/** 构造 Anthropic Messages API 的请求地址 */
export function anthropicMessagesUrl(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, '')
  if (/\/messages$/i.test(clean)) return clean
  if (/\/v\d+$/i.test(clean)) return `${clean}/messages`
  return `${clean}/v1/messages`
}

export interface OpenAiConfig {
  baseURL: string
  apiKey: string
  model: string
  /** 接口协议：留空则按 baseURL 自动识别（OpenAI /chat/completions 或 Anthropic /v1/messages） */
  api?: ApiStyle
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  /** 透传给厂商的额外字段，如 { thinking: { type: 'enabled' } } */
  extraBody?: Record<string, unknown>
  /** 可重试失败的次数（429 / 5xx / 网络错误），默认 2 */
  retries?: number
  /** 退避基数：第 n 次重试等 base × 3^(n-1)，默认 500ms */
  retryBaseMs?: number
  /** 首字节超时：请求发出去多久还没等到第一个字节就算失败，默认 120s（见 LLM_DEFAULT_TIMEOUTS） */
  firstByteMs?: number
  /** 流空闲超时：两个数据块之间最多等多久，默认 180s */
  idleMs?: number
}

/**
 * 内置超时。为什么不是原来的 30s / 90s / 300s：
 * 一轮跑了几十次工具之后，上下文能有十几万 token，服务端光 prefill 就要一两分钟才派第一个 token，
 * 30 秒就判死会把「慢但正常」的请求当成故障，重试三次也只是把失败推后一分半。
 */
export const LLM_DEFAULT_TIMEOUTS = { firstByteMs: 120_000, idleMs: 180_000, timeoutMs: 900_000 }

/** 请求层错误：retryable 决定外层要不要退避重试，code 标识上下文溢出等可恢复类别 */
export class LlmError extends Error {
  readonly retryable: boolean
  readonly status?: number
  readonly code?: 'context-overflow'

  constructor(message: string, retryable: boolean, opts?: { status?: number; code?: 'context-overflow' }) {
    super(message)
    this.name = 'LlmError'
    this.retryable = retryable
    this.status = opts?.status
    this.code = opts?.code
  }
}

/** 识别主流 OpenAI 兼容端点（OpenAI / DeepSeek / Anthropic 网关 / vLLM / Ollama）的上下文超长报错 */
export function isContextOverflowError(status: number, detail: string): boolean {
  if (status === 413) return true
  if (status !== 400 && status !== 422) return false
  return /context[_\s-]?length|maximum context|max(?:imum)?\s+tokens?|too\s+many\s+tokens|prompt\s+is\s+too\s+long|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:context|token|maximum)|input\s+is\s+too\s+long|reduce\s+the\s+length\s+of\s+the\s+messages|上下文.*超|长度.*超限/i.test(
    detail,
  )
}

/** 退避：1 → base，2 → 3×base，3 → 9×base……封顶 30s */
function backoffMs(base: number, attempt: number): number {
  return Math.min(30_000, base * 3 ** (attempt - 1))
}

/** 超时文案：整秒就说「120 秒」，不是整秒保留毫秒（测试里用的是几百毫秒的小值） */
function fmtSecs(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} 秒` : `${ms}ms`
}

/**
 * 端点没回 usage 时的兜底估算：约 4 个英文字符 / 1 个 token，CJK 按 1 字 → 1 token。
 * 只用来说明「大致用了多少上下文」，宁可保守（偏大）一点，别让人以为还有一整窗余量。
 */
function estimatePromptTokens(messages: LlmMessage[]): number {
  let tokens = 0
  for (const m of messages) {
    // 每条消息的 role / 分隔符也要占几个 token（OpenAI 官方给的 ~4）
    tokens += 4
    const text = typeof m.content === 'string' ? m.content : ''
    let ascii = 0
    let wide = 0
    for (const ch of text) {
      if (ch.codePointAt(0)! > 0x2e80) wide++
      else ascii++
    }
    tokens += wide + Math.ceil(ascii / 4)
    for (const img of m.images ?? []) tokens += Math.ceil((img.dataBase64.length * 3) / 4 / 750)
    for (const tc of m.toolCalls ?? []) tokens += Math.ceil((tc.rawArguments ?? '').length / 4) + 8
  }
  return tokens
}

export interface ChatOptions {
  messages: LlmMessage[]
  tools: ToolSchema[]
  signal?: AbortSignal
  onText?: (chunk: string) => void
  onReasoning?: (chunk: string) => void
  /** 可重试错误发生、准备退避重试前回调（供 UI 展示重试状态，避免长时间静默） */
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; reason: string }) => void
  /** 首字节等待超过阈值（15s）仍未收到响应头时回调一次，供 UI 提示正在等待而非卡死 */
  onSlowFirstByte?: (elapsedMs: number) => void
}

export interface ChatResult {
  text: string
  reasoning: string
  toolCalls: ToolCall[]
  /** prompt / completion 是本次请求的 token；cacheRead 命中缓存的输入，cacheWrite 写进缓存的输入 */
  usage: { prompt: number; completion: number; cacheRead: number; cacheWrite: number }
  finish: string | null
  ms: number
}

interface WireMessage {
  role: string
  content: string | null | Array<Record<string, unknown>>
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export class OpenAiClient {
  readonly cfg: OpenAiConfig
  /** 同一个客户端实例在 /chat/completions 命中「请改用 /v1/responses」后自动切到 Responses API，避免每步多试一次 */
  private preferResponses = false
  /** 网关既不支持工具+reasoning_effort、又未实现 /responses 时，自动降级为不带 reasoning_effort */
  private dropReasoningEffort = false

  constructor(cfg: OpenAiConfig) {
    // 逐个字段兜底（而不是 `{ ...默认, ...cfg }`）：调用方显式传 undefined 时不会把默认值打穿
    this.cfg = {
      ...cfg,
      timeoutMs: cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs,
      firstByteMs: cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs,
      idleMs: cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs,
      temperature: cfg.temperature ?? 0.2,
    }
  }

  /**
   * 换掉透传给厂商的额外字段（思考等级走这条：换成 low/medium/high）。
   *
   * 做成方法而不是每次重建客户端：GUI 里换档要立刻生效，而重建客户端会把
   * 正在跑的流、重试计数、超时计时器全丢掉。传 undefined = 清空额外字段。
   */
  setExtraBody(extra: Record<string, unknown> | undefined): void {
    this.cfg.extraBody = extra
  }

  private toWire(messages: LlmMessage[]): WireMessage[] {
    return messages.map((m) => {
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id,
            type: 'function' as const,
            function: { name: c.name, arguments: c.rawArguments ?? JSON.stringify(c.args ?? {}) },
          })),
        }
      }
      if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '' }
      // 带图片时 content 变成 parts 数组（OpenAI 多模态格式）；没有图片就还是纯字符串，
      // 这样老网关/老模型的行为完全不变
      if (m.role === 'user' && m.images?.length) {
        return {
          role: 'user',
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((img) => ({
              type: 'image_url',
              image_url: { url: `data:${img.mime};base64,${img.dataBase64}` },
            })),
          ],
        }
      }
      return { role: m.role, content: m.content }
    })
  }

  /** 将内部 LlmMessage[] 转为 Anthropic Messages API 格式（提取 system，合并连续同 role） */
  private toAnthropicWire(messages: LlmMessage[]): {
    system?: string
    messages: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }>
  } {
    const sysParts: string[] = []
    const raw: Array<{ role: 'user' | 'assistant'; blocks: Array<Record<string, unknown>> }> = []

    for (const m of messages) {
      if (m.role === 'system') {
        if (m.content?.trim()) sysParts.push(m.content)
        continue
      }
      if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = []
        if (m.content) blocks.push({ type: 'text', text: m.content })
        for (const c of m.toolCalls ?? []) {
          let input: Record<string, unknown> = c.args ?? {}
          if ((!input || !Object.keys(input).length) && c.rawArguments) {
            try {
              const parsed = JSON.parse(c.rawArguments)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed
            } catch {
              /* 保持 {} */
            }
          }
          blocks.push({ type: 'tool_use', id: c.id, name: c.name, input })
        }
        if (blocks.length) raw.push({ role: 'assistant', blocks })
        continue
      }
      if (m.role === 'tool') {
        raw.push({
          role: 'user',
          blocks: [
            {
              type: 'tool_result',
              tool_use_id: m.toolCallId ?? '',
              content: m.content || '(空返回)',
            },
          ],
        })
        continue
      }
      // user 消息
      const blocks: Array<Record<string, unknown>> = []
      if (m.images?.length) {
        for (const img of m.images) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: img.mime, data: img.dataBase64 },
          })
        }
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      if (!blocks.length) blocks.push({ type: 'text', text: ' ' })
      raw.push({ role: 'user', blocks })
    }

    // Anthropic 要求 user / assistant 严格交替：相邻同 role 合并进同一条消息
    const merged: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = []
    for (const item of raw) {
      const prev = merged[merged.length - 1]
      if (prev && prev.role === item.role) {
        const prevBlocks = Array.isArray(prev.content)
          ? prev.content
          : [{ type: 'text', text: prev.content }]
        prev.content = [...prevBlocks, ...item.blocks]
      } else if (item.blocks.length === 1 && item.blocks[0]!.type === 'text') {
        merged.push({ role: item.role, content: String(item.blocks[0]!.text ?? '') })
      } else {
        merged.push({ role: item.role, content: item.blocks })
      }
    }

    return {
      ...(sysParts.length ? { system: sysParts.join('\n\n') } : {}),
      messages: merged,
    }
  }

  /** 将内部 LlmMessage[] 转为 OpenAI Responses API 格式（system → instructions，toolCalls/tool → function_call / function_call_output） */
  private toResponsesWire(messages: LlmMessage[]): {
    instructions?: string
    input: Array<Record<string, unknown>>
  } {
    const sysParts: string[] = []
    const input: Array<Record<string, unknown>> = []

    for (const m of messages) {
      if (m.role === 'system') {
        if (m.content?.trim()) sysParts.push(m.content)
        continue
      }
      if (m.role === 'assistant') {
        if (m.content) {
          input.push({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: m.content }],
          })
        }
        for (const c of m.toolCalls ?? []) {
          input.push({
            type: 'function_call',
            call_id: c.id,
            name: c.name,
            arguments: c.rawArguments ?? JSON.stringify(c.args ?? {}),
          })
        }
        continue
      }
      if (m.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: m.toolCallId ?? '',
          output: m.content || '(空返回)',
        })
        continue
      }
      // user 消息
      const parts: Array<Record<string, unknown>> = []
      if (m.content) parts.push({ type: 'input_text', text: m.content })
      for (const img of m.images ?? []) {
        parts.push({
          type: 'input_image',
          image_url: `data:${img.mime};base64,${img.dataBase64}`,
        })
      }
      if (!parts.length) parts.push({ type: 'input_text', text: ' ' })
      input.push({ role: 'user', content: parts })
    }

    return {
      ...(sysParts.length ? { instructions: sysParts.join('\n\n') } : {}),
      input,
    }
  }

  async chat(opts: ChatOptions): Promise<ChatResult> {
    const started = Date.now()
    const retries = Math.max(0, this.cfg.retries ?? 2)
    const base = Math.max(1, this.cfg.retryBaseMs ?? 500)
    let lastErr: unknown = new Error('LLM 请求失败')
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const delayMs = backoffMs(base, attempt)
        const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
        opts.onRetry?.({ attempt, maxRetries: retries, delayMs, reason })
        await this.wait(delayMs, opts.signal)
      }
      try {
        return await this.once(opts, started)
      } catch (e) {
        lastErr = e
        // 只有标了 retryable 的（429 / 5xx / 连不上 / 首字节超时）才重来；
        // 401 这类配置错误重试多少次都一样，用户取消更不能重试
        if (!(e instanceof LlmError) || !e.retryable || attempt >= retries) throw e
        if (opts.signal?.aborted) throw e
      }
    }
    throw lastErr
  }

  /** 退避等待；中途被取消就立刻结束，不白等 */
  private wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((ok, fail) => {
      if (signal?.aborted) {
        fail(new LlmError('LLM 请求已取消', false))
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        fail(new LlmError('LLM 请求已取消', false))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        ok()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 单次请求：首字节超时、块间空闲超时都在这一层看着 */
  private async once(
    opts: ChatOptions,
    started: number,
    override?: { style?: 'openai' | 'openai-responses' | 'anthropic'; dropReasoning?: boolean },
  ): Promise<ChatResult> {
    const resolved = resolveApiStyle(this.cfg.baseURL, this.cfg.api)
    const apiStyle: 'openai' | 'openai-responses' | 'anthropic' =
      override?.style ?? (resolved === 'openai' && this.preferResponses ? 'openai-responses' : resolved === 'codex-cli' ? 'openai' : resolved)
    const isAnthropic = apiStyle === 'anthropic'
    const isResponses = apiStyle === 'openai-responses'
    const shouldDropReasoning = Boolean(override?.dropReasoning || this.dropReasoningEffort)
    let url: string
    let headers: Record<string, string>
    let body: Record<string, unknown>

    if (isAnthropic) {
      url = anthropicMessagesUrl(this.cfg.baseURL)
      const wire = this.toAnthropicWire(opts.messages)
      const extra: Record<string, unknown> = { ...(this.cfg.extraBody ?? {}) }
      // Anthropic Messages API 不认 OpenAI 的 reasoning_effort 字段，直接透传容易触发 400
      delete extra.reasoning_effort
      body = {
        model: this.cfg.model,
        max_tokens: this.cfg.maxTokens ?? 8192,
        ...(wire.system ? { system: wire.system } : {}),
        messages: wire.messages,
        stream: true,
        ...(extra.thinking ? {} : { temperature: this.cfg.temperature }),
        ...extra,
      }
      if (opts.tools.length) {
        body.tools = opts.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        }))
      }
      headers = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(this.cfg.apiKey ? { 'x-api-key': this.cfg.apiKey } : {}),
        accept: 'text/event-stream',
      }
    } else if (isResponses) {
      url = openaiResponsesUrl(this.cfg.baseURL)
      const wire = this.toResponsesWire(opts.messages)
      const extra: Record<string, unknown> = { ...(this.cfg.extraBody ?? {}) }
      const effort = typeof extra.reasoning_effort === 'string' ? extra.reasoning_effort : undefined
      delete extra.reasoning_effort
      const reasoningObj =
        extra.reasoning && typeof extra.reasoning === 'object'
          ? extra.reasoning
          : effort && effort !== 'auto'
            ? { effort, summary: 'auto' }
            : undefined
      delete extra.reasoning
      // GPT-5/6 与 o 系列推理模型在 Responses API 下传非 1.0 temperature 容易触发 400，有 reasoning 或推理模型时省略
      const isReasoningModel = /^(?:o\d|gpt-[56])/i.test(this.cfg.model.trim())
      body = {
        model: this.cfg.model,
        ...(wire.instructions ? { instructions: wire.instructions } : {}),
        input: wire.input,
        stream: true,
        ...(reasoningObj ? { reasoning: reasoningObj } : {}),
        ...(!reasoningObj && !isReasoningModel ? { temperature: this.cfg.temperature } : {}),
        ...(this.cfg.maxTokens ? { max_output_tokens: this.cfg.maxTokens } : {}),
        ...extra,
      }
      if (opts.tools.length) {
        // 显式 strict: false，避免 OpenAI Responses API 默认 strict: true 拒绝带可选参数的工具 schema
        body.tools = opts.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          strict: false,
        }))
        body.tool_choice = 'auto'
      }
      headers = {
        'content-type': 'application/json',
        ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        accept: 'text/event-stream',
      }
    } else {
      url = `${this.cfg.baseURL.replace(/\/+$/, '')}/chat/completions`
      const extra: Record<string, unknown> = { ...(this.cfg.extraBody ?? {}) }
      if (shouldDropReasoning) delete extra.reasoning_effort
      body = {
        model: this.cfg.model,
        messages: this.toWire(opts.messages),
        stream: true,
        stream_options: { include_usage: true },
        temperature: this.cfg.temperature,
        ...(this.cfg.maxTokens ? { max_tokens: this.cfg.maxTokens } : {}),
        ...extra,
      }
      if (opts.tools.length) {
        body.tools = opts.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }))
        body.tool_choice = 'auto'
      }
      headers = {
        'content-type': 'application/json',
        // 空 key ＝ 这家端点不校验鉴权（本地 llama.cpp / 中转网关常见），此时干脆不发这个头，
        // 免得带上一个空的 `Bearer ` 反被某些网关当成错误凭证
        ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        accept: 'text/event-stream',
      }
    }

    const firstByteMs = this.cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs
    const idleMs = this.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs
    const hardMs = this.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs

    // 三层计时：首字节（连不上/不回包）、块间空闲、整体兜底；任一层到期都 abort
    const ctrl = new AbortController()
    let why: '' | 'user' | 'first-byte' | 'idle' | 'hard' = ''
    const abortWith = (kind: typeof why) => {
      if (ctrl.signal.aborted) return
      why = kind
      ctrl.abort()
    }
    const onUserAbort = () => abortWith('user')
    if (opts.signal) {
      if (opts.signal.aborted) throw new LlmError('LLM 请求已取消', false)
      opts.signal.addEventListener('abort', onUserAbort, { once: true })
    }
    let firstTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => abortWith('first-byte'), firstByteMs)
    const slowThresholdMs = 15_000
    let slowTimer: ReturnType<typeof setTimeout> | null =
      opts.onSlowFirstByte && firstByteMs > slowThresholdMs
        ? setTimeout(() => {
            slowTimer = null
            opts.onSlowFirstByte?.(slowThresholdMs)
          }, slowThresholdMs)
        : null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const hardTimer = setTimeout(() => abortWith('hard'), hardMs)
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => abortWith('idle'), idleMs)
    }
    const clearFirst = () => {
      if (firstTimer) {
        clearTimeout(firstTimer)
        firstTimer = null
      }
      if (slowTimer) {
        clearTimeout(slowTimer)
        slowTimer = null
      }
    }
    const cleanup = () => {
      if (firstTimer) clearTimeout(firstTimer)
      if (slowTimer) clearTimeout(slowTimer)
      if (idleTimer) clearTimeout(idleTimer)
      clearTimeout(hardTimer)
      opts.signal?.removeEventListener('abort', onUserAbort)
    }
    /** 把底层中断 / 网络错误翻成人话；retryable 交给外层决定要不要再试 */
    const translate = (e: unknown): LlmError => {
      if (e instanceof LlmError) return e
      if (why === 'user') return new LlmError('LLM 请求已取消', false)
      if (why === 'first-byte')
        return new LlmError(
          `LLM 首字节超时（${fmtSecs(firstByteMs)}内没收到任何数据；上下文很长时服务端 prefill 会变慢，可在 config.json 里调大 firstByteSecs 或换更快的模型）`,
          true,
        )
      if (why === 'idle') return new LlmError(`LLM 流空闲超时（${fmtSecs(idleMs)}没收到新数据，连接已中断）`, false)
      if (why === 'hard') return new LlmError(`LLM 请求超时（${fmtSecs(hardMs)}）`, true)
      const msg = e instanceof Error ? e.message : String(e)
      return new LlmError(`LLM 请求失败：${msg}`, true)
    }

    let res: Awaited<ReturnType<typeof fetch>>
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
    } catch (e) {
      cleanup()
      throw translate(e)
    }
    // 响应头到了就算首字节到了，之后盯「块与块之间」的间隔
    clearFirst()

    if (!res.ok || !res.body) {
      resetIdle()
      const detail = await res.text().catch(() => '')
      cleanup()
      // OpenAI GPT-5/6 推理模型在 /chat/completions 下不支持「function tools + reasoning_effort」，
      // 自动切到 /v1/responses（保留思考与全部工具）；若网关未实现 /responses，则兜底去掉 reasoning_effort 重试。
      if (apiStyle === 'openai' && !override?.style && isResponsesRequiredError(res.status, detail)) {
        try {
          const fallbackRes = await this.once(opts, started, { style: 'openai-responses' })
          this.preferResponses = true
          return fallbackRes
        } catch (respErr) {
          if (
            respErr instanceof LlmError &&
            (respErr.status === 404 || respErr.status === 405 || respErr.status === 501) &&
            !shouldDropReasoning &&
            this.cfg.extraBody?.reasoning_effort !== undefined
          ) {
            this.dropReasoningEffort = true
            return await this.once(opts, started, { style: 'openai', dropReasoning: true })
          }
          throw respErr
        }
      }
      const retryable = res.status === 429 || res.status >= 500
      const code = isContextOverflowError(res.status, detail) ? 'context-overflow' : undefined
      throw new LlmError(`LLM ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 500)}` : ''}`, retryable, {
        status: res.status,
        code,
      })
    }

    // 部分中转网关在报错时仍返回 HTTP 200 + application/json（而非 SSE），
    // 直接按 SSE 读只会丢掉全部内容并报「返回空响应」；这里先识别普通 JSON 错误体。
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('application/json')) {
      resetIdle()
      const rawJson = await res.text().catch(() => '')
      cleanup()
      let parsed: Record<string, unknown> | null = null
      try {
        const v = JSON.parse(rawJson)
        if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>
      } catch {
        /* 非合法 JSON，落入下方通用提示 */
      }
      const errObj = parsed?.error as Record<string, unknown> | string | undefined
      const errMsg =
        (typeof errObj === 'string' ? errObj : typeof errObj?.message === 'string' ? errObj.message : '') ||
        (typeof parsed?.msg === 'string' ? parsed.msg : '') ||
        (typeof parsed?.message === 'string' ? parsed.message : '')
      if (errMsg) {
        const code = isContextOverflowError(400, errMsg) ? 'context-overflow' : undefined
        throw new LlmError(`LLM 错误：${errMsg.slice(0, 500)}`, false, { code })
      }
      throw new LlmError(`LLM 返回非流式 JSON 响应：${rawJson.slice(0, 300) || '(空)'}`, false)
    }

    let text = ''
    let reasoning = ''
    let finish: string | null = null
    const usage = { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }
    /** index → 聚合中的调用 */
    const pending = new Map<number, { id: string; name: string; args: string }>()
    /** Responses API 中 item_id → output_index 映射（部分事件只带 item_id） */
    const itemIdToIndex = new Map<string, number>()

    const decoder = new TextDecoder()
    let buffer = ''
    let streamErr: LlmError | null = null
    const consumeResponses = (raw: string): boolean => {
      const lines = raw.replace(/\r\n/g, '\n').split('\n')
      let eventName = ''
      const dataLines: string[] = []
      for (const l of lines) {
        if (l.startsWith('event:')) eventName = l.slice(6).trim()
        else if (l.startsWith('data:')) dataLines.push(l.slice(5).trim())
      }
      const data = dataLines.join('')
      if (!data) return true
      if (data === '[DONE]') return false
      let chunk: any
      try {
        chunk = JSON.parse(data)
      } catch {
        return true
      }
      const evType = String(chunk.type || eventName)
      if (evType === 'error' || evType === 'response.failed') {
        const msg = chunk.response?.error?.message ?? chunk.error?.message ?? chunk.message ?? data
        const detail = typeof msg === 'string' ? msg : JSON.stringify(msg)
        const code = isContextOverflowError(400, detail) ? 'context-overflow' : undefined
        streamErr = new LlmError(`LLM 错误：${detail.slice(0, 500)}`, false, { code })
        return false
      }
      if (evType === 'response.output_text.delta') {
        const delta = chunk.delta
        if (typeof delta === 'string' && delta) {
          text += delta
          opts.onText?.(delta)
        }
        return true
      }
      if (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') {
        const delta = chunk.delta
        if (typeof delta === 'string' && delta) {
          reasoning += delta
          opts.onReasoning?.(delta)
        }
        return true
      }
      if (evType === 'response.output_item.added') {
        const idx = typeof chunk.output_index === 'number' ? chunk.output_index : pending.size
        const item = chunk.item
        if (item?.type === 'function_call') {
          if (typeof item.id === 'string' && item.id) itemIdToIndex.set(item.id, idx)
          pending.set(idx, {
            id: String(item.call_id ?? item.id ?? ''),
            name: String(item.name ?? ''),
            args: typeof item.arguments === 'string' ? item.arguments : '',
          })
        }
        return true
      }
      if (evType === 'response.function_call_arguments.delta') {
        const idx =
          typeof chunk.output_index === 'number'
            ? chunk.output_index
            : (typeof chunk.item_id === 'string' ? itemIdToIndex.get(chunk.item_id) : undefined) ?? 0
        const cur = pending.get(idx) ?? { id: '', name: '', args: '' }
        if (typeof chunk.delta === 'string') cur.args += chunk.delta
        pending.set(idx, cur)
        return true
      }
      if (evType === 'response.function_call_arguments.done') {
        const idx =
          typeof chunk.output_index === 'number'
            ? chunk.output_index
            : (typeof chunk.item_id === 'string' ? itemIdToIndex.get(chunk.item_id) : undefined) ?? 0
        const cur = pending.get(idx) ?? { id: '', name: '', args: '' }
        if (typeof chunk.arguments === 'string' && chunk.arguments) cur.args = chunk.arguments
        if (typeof chunk.name === 'string' && chunk.name && !cur.name) cur.name = chunk.name
        pending.set(idx, cur)
        return true
      }
      if (evType === 'response.output_item.done') {
        const idx = typeof chunk.output_index === 'number' ? chunk.output_index : pending.size
        const item = chunk.item
        if (item?.type === 'function_call') {
          const prev = pending.get(idx) ?? { id: '', name: '', args: '' }
          pending.set(idx, {
            id: String(item.call_id ?? prev.id ?? item.id ?? ''),
            name: String(item.name ?? prev.name ?? ''),
            args: typeof item.arguments === 'string' && item.arguments ? item.arguments : prev.args,
          })
        } else if (item?.type === 'message' && !text && Array.isArray(item.content)) {
          const joined = item.content
            .filter((p: any) => p?.type === 'output_text' && typeof p.text === 'string')
            .map((p: any) => p.text)
            .join('')
          if (joined) {
            text += joined
            opts.onText?.(joined)
          }
        } else if (item?.type === 'reasoning' && !reasoning && Array.isArray(item.summary)) {
          const joined = item.summary
            .filter((p: any) => typeof p?.text === 'string')
            .map((p: any) => p.text)
            .join('\n')
          if (joined) {
            reasoning += joined
            opts.onReasoning?.(joined)
          }
        }
        return true
      }
      if (evType === 'response.completed' || evType === 'response.incomplete') {
        const resp = chunk.response
        const u = resp?.usage
        if (u) {
          usage.prompt = u.input_tokens ?? usage.prompt
          usage.completion = u.output_tokens ?? usage.completion
          usage.cacheRead = u.input_tokens_details?.cached_tokens ?? usage.cacheRead
        }
        finish = evType === 'response.incomplete' ? 'length' : pending.size > 0 ? 'tool_calls' : 'stop'
        return false
      }
      return true
    }

    const consumeAnthropic = (raw: string): boolean => {
      const lines = raw.replace(/\r\n/g, '\n').split('\n')
      let eventName = ''
      const dataLines: string[] = []
      for (const l of lines) {
        if (l.startsWith('event:')) eventName = l.slice(6).trim()
        else if (l.startsWith('data:')) dataLines.push(l.slice(5).trim())
      }
      const data = dataLines.join('')
      if (!data) return true
      let chunk: any
      try {
        chunk = JSON.parse(data)
      } catch {
        return true
      }
      const evType = chunk.type || eventName
      if (evType === 'error') {
        const msg = chunk.error?.message ?? chunk.message ?? data
        const detail = typeof msg === 'string' ? msg : JSON.stringify(msg)
        const code = isContextOverflowError(400, detail) ? 'context-overflow' : undefined
        streamErr = new LlmError(`LLM 错误：${detail.slice(0, 500)}`, false, { code })
        return false
      }
      if (evType === 'message_start' && chunk.message?.usage) {
        const u = chunk.message.usage
        usage.prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
        usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead
        usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite
        if (typeof u.output_tokens === 'number' && u.output_tokens > 0) usage.completion = u.output_tokens
        return true
      }
      if (evType === 'content_block_start') {
        const idx = typeof chunk.index === 'number' ? chunk.index : 0
        const blk = chunk.content_block
        if (blk?.type === 'tool_use') {
          const initialArgs =
            blk.input && typeof blk.input === 'object' && Object.keys(blk.input).length > 0
              ? JSON.stringify(blk.input)
              : ''
          pending.set(idx, { id: String(blk.id ?? ''), name: String(blk.name ?? ''), args: initialArgs })
        }
        return true
      }
      if (evType === 'content_block_delta') {
        const idx = typeof chunk.index === 'number' ? chunk.index : 0
        const delta = chunk.delta ?? {}
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          text += delta.text
          opts.onText?.(delta.text)
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          reasoning += delta.thinking
          opts.onReasoning?.(delta.thinking)
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const cur = pending.get(idx) ?? { id: '', name: '', args: '' }
          cur.args += delta.partial_json
          pending.set(idx, cur)
        }
        return true
      }
      if (evType === 'message_delta') {
        const stop = chunk.delta?.stop_reason
        if (stop) finish = stop === 'tool_use' ? 'tool_calls' : stop === 'end_turn' ? 'stop' : String(stop)
        if (chunk.usage) {
          if (typeof chunk.usage.output_tokens === 'number') usage.completion = chunk.usage.output_tokens
          if (typeof chunk.usage.input_tokens === 'number' && usage.prompt <= 0) usage.prompt = chunk.usage.input_tokens
        }
        return true
      }
      if (evType === 'message_stop') return false
      return true
    }

    const consume = (raw: string): boolean => {
      if (isAnthropic) return consumeAnthropic(raw)
      if (isResponses) return consumeResponses(raw)
      // 一个 SSE 事件可能有多行 data:
      const data = raw
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('')
      if (!data) return true
      if (data === '[DONE]') return false
      let chunk: any
      try {
        chunk = JSON.parse(data)
      } catch {
        return true
      }
      if (chunk.usage) {
        usage.prompt = chunk.usage.prompt_tokens ?? usage.prompt
        usage.completion = chunk.usage.completion_tokens ?? usage.completion
        const d = chunk.usage.prompt_tokens_details
        usage.cacheRead = d?.cached_tokens ?? chunk.usage.cache_read_input_tokens ?? usage.cacheRead
        // 「写进缓存」各家叫法不一样：OpenAI 兼容的 cache_creation_tokens / cache_write_tokens，
        // Anthropic 形态的 cache_creation_input_tokens；都没有就当 0（多数端点本来就不收这项费）
        usage.cacheWrite = d?.cache_creation_tokens ?? d?.cache_write_tokens ?? chunk.usage.cache_creation_input_tokens ?? usage.cacheWrite
      }
      const choice = chunk.choices?.[0]
      if (!choice) return true
      if (choice.finish_reason) finish = choice.finish_reason
      const delta = choice.delta ?? {}
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content
        opts.onText?.(delta.content)
      }
      const r = delta.reasoning_content ?? delta.reasoning
      if (typeof r === 'string' && r) {
        reasoning += r
        opts.onReasoning?.(r)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0
          const cur = pending.get(idx) ?? { id: '', name: '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name += tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          pending.set(idx, cur)
        }
      }
      return true
    }

    const reader = res.body.getReader()
    resetIdle()
    let done = false
    try {
      while (!done) {
        const { value, done: eof } = await reader.read()
        if (eof) break
        resetIdle()
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let sep = buffer.indexOf('\n\n')
        while (sep !== -1) {
          const raw = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          if (!consume(raw)) {
            done = true
            break
          }
          sep = buffer.indexOf('\n\n')
        }
      }
    } catch (e) {
      throw translate(e)
    } finally {
      cleanup()
    }
    if (!done && buffer.trim()) consume(buffer)
    if (streamErr) throw streamErr

    // 有的网关（vLLM / LM Studio / 部分代理）不认 stream_options，流里一条 usage 都不带。
    // 这时别报 0：0 会被界面算成「上下文利用率 0%」，看着像这一轮什么都没发出去。
    if (usage.prompt <= 0) usage.prompt = estimatePromptTokens(opts.messages)

    const toolCalls: ToolCall[] = [...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c], i) => {
        const id = c.id || `call_${i}`
        let args: Record<string, unknown> = {}
        try {
          args = c.args ? (JSON.parse(c.args) as Record<string, unknown>) : {}
        } catch {
          args = {}
        }
        return { id, name: c.name, args, rawArguments: c.args || '{}' }
      })
      .filter((c) => c.name)

    if (finish === null && toolCalls.length) finish = 'tool_calls'
    if (!text && !toolCalls.length && !reasoning) {
      throw new LlmError(`LLM 返回空响应（finish=${finish ?? 'null'}）`, true)
    }
    return { text, reasoning, toolCalls, usage, finish, ms: Date.now() - started }
  }
}
