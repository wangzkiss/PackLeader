/**
 * 统一 HTTP LLM 传输层客户端：
 *   - 负责三层超时（首字节 / 流空闲 / 总时长）、可重试错误退避、HTTP 200 非 SSE 错包识别、
 *     以及 OpenAI Chat → OpenAI Responses 自动无感回退。
 *   - 具体协议的请求拼装与 SSE 帧解析委托给 `src/llm/adapters.ts` 中的可插拔适配器。
 */

import type { LlmMessage, ToolCall, ToolSchema } from '../core/types.ts'
import {
  HTTP_ADAPTERS,
  anthropicMessagesUrl,
  openaiResponsesUrl,
  toOpenAiChatWire,
  type HttpApiStyle,
  type StreamAccumulator,
} from './adapters.ts'

export { anthropicMessagesUrl, openaiResponsesUrl }

export type ApiStyle = 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli' | 'agy-cli'

/** 根据显式配置或端点地址推断接口协议（支持 OpenAI、OpenAI Responses、Anthropic、本机 Codex CLI 及 Antigravity CLI） */
export function resolveApiStyle(baseURL: string, explicit?: ApiStyle): ApiStyle {
  if (
    explicit === 'anthropic' ||
    explicit === 'openai' ||
    explicit === 'openai-responses' ||
    explicit === 'codex-cli' ||
    explicit === 'agy-cli'
  ) {
    return explicit
  }
  const u = (baseURL ?? '').trim().replace(/\/+$/, '')
  if (/^agy:\/\//i.test(u)) {
    return 'agy-cli'
  }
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

/** 识别 /chat/completions 拒绝「工具 + reasoning_effort」并提示改用 /v1/responses 的 400 报错 */
export function isResponsesRequiredError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /use\s+\/?v1\/responses|only\s+supported\s+in\s+\/?v1\/responses|function\s+tools\s+with\s+reasoning_effort|not\s+supported.*\/chat\/completions/i.test(
    detail,
  )
}

/** 识别模型网关不支持当前 reasoning_effort 取值（如拒绝 'medium' 仅认 off/low/high/xhigh）的 400/422 报错 */
export function isUnsupportedReasoningEffortError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  // 「Function tools with reasoning_effort are not supported ... use /v1/responses」这类报错同时长得像
  // 「不支持该 reasoning_effort 取值」，但根因是协议路径：正确做法是先切 /v1/responses（见调用点的
  // isResponsesRequiredError 分支），只有 responses 端点也不通时才退回去掉 reasoning_effort。
  // 这里显式让两判定互斥，否则会先白白重试一次 /chat/completions。
  if (isResponsesRequiredError(status, detail)) return false
  return /unsupported\s+reasoning_effort|invalid[^\n]*reasoning_effort|reasoning_effort[^\n]*(not\s+supported|expected\s+one\s+of)/i.test(
    detail,
  )
}

export interface OpenAiConfig {
  baseURL: string
  apiKey: string
  model: string
  /** 接口协议：留空则按 baseURL 自动识别 */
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
  /** 首字节超时：请求发出去多久还没等到第一个字节就算失败，默认 120s */
  firstByteMs?: number
  /** 流空闲超时：两个数据块之间最多等多久，默认 180s */
  idleMs?: number
}

export const LLM_DEFAULT_TIMEOUTS = { firstByteMs: 120_000, idleMs: 180_000, timeoutMs: 900_000 }

export type LlmErrorCode = 'context-overflow' | 'param-incompat' | 'content-filter' | 'invalid-image'

/** 请求层错误：retryable 决定外层要不要退避重试，code 标识上下文溢出等可恢复类别 */
export class LlmError extends Error {
  readonly retryable: boolean
  readonly status?: number
  readonly code?: LlmErrorCode

  constructor(message: string, retryable: boolean, opts?: { status?: number; code?: LlmErrorCode }) {
    super(message)
    this.name = 'LlmError'
    this.retryable = retryable
    this.status = opts?.status
    this.code = opts?.code
  }
}

/** 识别主流 OpenAI / Anthropic 兼容端点的上下文超长报错 */
export function isContextOverflowError(status: number, detail: string): boolean {
  if (status === 413) return true
  if (status !== 400 && status !== 422) return false
  return /context[_\s-]?length|maximum context|max(?:imum)?\s+tokens?|too\s+many\s+tokens|prompt\s+is\s+too\s+long|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:context|token|maximum)|input\s+is\s+too\s+long|reduce\s+the\s+length\s+of\s+the\s+messages|上下文.*超|长度.*超限/i.test(
    detail,
  )
}

/** 识别主流模型接口的内容安全审核拒收报错（如 DashScope data_inspection_failed） */
export function isContentFilterError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /data_inspection_failed|content[_\s-]?filter|inappropriate\s+content|safety\s+(?:filter|check|policy)|sensitive\s+content|内容.*(?:审核|违规|敏感|不合规)/i.test(
    detail,
  )
}

/** 识别主流模型接口的图片格式不受支持/损坏报错（便于外层剥离图片后自动降级重试） */
export function isInvalidImageError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /unsupported\s+image|invalid\s+image|could\s+not\s+process\s+image|image\s+(?:format|data|url|file)\s+(?:is\s+)?(?:invalid|unsupported|corrupt)|failed\s+to\s+(?:decode|parse|load)\s+image|valid\s+and\s+in\s+a\s+supported\s+image\s+format|图片.*(?:不支持|无效|损坏|解析失败)/i.test(
    detail,
  )
}

function backoffMs(base: number, attempt: number): number {
  return Math.min(30_000, base * 3 ** (attempt - 1))
}

function fmtSecs(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} 秒` : `${ms}ms`
}

/** 端点没回 usage 时的兜底估算 */
function estimatePromptTokens(messages: LlmMessage[]): number {
  let tokens = 0
  for (const m of messages) {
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
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; reason: string }) => void
  onSlowFirstByte?: (elapsedMs: number) => void
}

export interface ChatResult {
  text: string
  reasoning: string
  toolCalls: ToolCall[]
  usage: { prompt: number; completion: number; cacheRead: number; cacheWrite: number }
  finish: string | null
  ms: number
}

export class OpenAiClient {
  readonly cfg: OpenAiConfig
  private preferResponses = false
  private dropReasoningEffort = false

  constructor(cfg: OpenAiConfig) {
    this.cfg = {
      ...cfg,
      timeoutMs: cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs,
      firstByteMs: cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs,
      idleMs: cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs,
      temperature: cfg.temperature ?? 0.2,
    }
  }

  setExtraBody(extra: Record<string, unknown> | undefined): void {
    this.cfg.extraBody = extra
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
        if (!(e instanceof LlmError) || !e.retryable || attempt >= retries) throw e
        if (opts.signal?.aborted) throw e
      }
    }
    throw lastErr
  }

  /** 兼容测试与内部工具直接调用 OpenAI Chat 消息序列化 */
  private toWire(messages: LlmMessage[]) {
    return toOpenAiChatWire(messages)
  }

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

  /** 单次请求：委托协议适配器拼装请求和消费 SSE，统一处理三层超时与自动回退 */
  private async once(
    opts: ChatOptions,
    started: number,
    override?: { style?: HttpApiStyle; dropReasoning?: boolean },
  ): Promise<ChatResult> {
    const resolved = resolveApiStyle(this.cfg.baseURL, this.cfg.api)
    const apiStyle: HttpApiStyle =
      override?.style ??
      (resolved === 'openai' && this.preferResponses
        ? 'openai-responses'
        : resolved === 'codex-cli' || resolved === 'agy-cli'
          ? 'openai'
          : resolved)
    const shouldDropReasoning = Boolean(override?.dropReasoning || this.dropReasoningEffort)
    const adapter = HTTP_ADAPTERS[apiStyle]
    const { url, headers, body } = adapter.buildRequest({
      baseURL: this.cfg.baseURL,
      apiKey: this.cfg.apiKey,
      model: this.cfg.model,
      temperature: this.cfg.temperature,
      maxTokens: this.cfg.maxTokens,
      extraBody: this.cfg.extraBody,
      messages: opts.messages,
      tools: opts.tools,
      dropReasoning: shouldDropReasoning,
    })

    const firstByteMs = this.cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs
    const idleMs = this.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs
    const hardMs = this.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs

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
    clearFirst()

    if (!res.ok || !res.body) {
      resetIdle()
      const detail = await res.text().catch(() => '')
      cleanup()
      if (!shouldDropReasoning && isUnsupportedReasoningEffortError(res.status, detail)) {
        this.dropReasoningEffort = true
        return await this.once(opts, started, { ...override, dropReasoning: true })
      }
      if (apiStyle === 'openai' && !override?.style && isResponsesRequiredError(res.status, detail)) {
        try {
          const fallbackRes = await this.once(opts, started, { style: 'openai-responses' })
          this.preferResponses = true
          return fallbackRes
        } catch (respErr) {
          if (
            respErr instanceof LlmError &&
            !shouldDropReasoning
          ) {
            // 某些模型（如 gpt-6.2-astra）默认开启了 reasoning_effort，用户不一定显式设过；
            // 只要 responses 端点也不通（无论返回 400/404/405/501），就试着去掉 reasoning 用普通 chat。
            // 不需要检查 this.cfg.extraBody?.reasoning_effort !== undefined——模型默认值也算。
            this.dropReasoningEffort = true
            return await this.once(opts, started, { style: 'openai', dropReasoning: true })
          }
          // 所有降级路径都走完了（responses 不通、reasoning 也试过去掉），这
          // 个模型就是不能用 chat 端点跑 function tools，别再重试了。
          if (respErr instanceof LlmError) {
            throw new LlmError(respErr.message, false, { status: respErr.status, code: 'param-incompat' })
          }
          throw respErr
        }
      }
      const retryable = res.status === 429 || res.status >= 500
      const code = isContextOverflowError(res.status, detail)
        ? 'context-overflow'
        : isContentFilterError(res.status, detail)
          ? 'content-filter'
          : isInvalidImageError(res.status, detail)
            ? 'invalid-image'
            : undefined
      throw new LlmError(`LLM ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 500)}` : ''}`, retryable, {
        status: res.status,
        code,
      })
    }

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
        /* 非合法 JSON */
      }
      const errObj = parsed?.error as Record<string, unknown> | string | undefined
      const errMsg =
        (typeof errObj === 'string' ? errObj : typeof errObj?.message === 'string' ? errObj.message : '') ||
        (typeof parsed?.msg === 'string' ? parsed.msg : '') ||
        (typeof parsed?.message === 'string' ? parsed.message : '')
      if (errMsg) {
        const code = isContextOverflowError(400, errMsg)
          ? 'context-overflow'
          : isContentFilterError(400, errMsg)
            ? 'content-filter'
            : isInvalidImageError(400, errMsg)
              ? 'invalid-image'
              : undefined
        throw new LlmError(`LLM 错误：${errMsg.slice(0, 500)}`, false, { code })
      }
      throw new LlmError(`LLM 返回非流式 JSON 响应：${rawJson.slice(0, 300) || '(空)'}`, false)
    }

    const acc: StreamAccumulator = {
      text: '',
      reasoning: '',
      finish: null,
      usage: { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 },
      pending: new Map(),
      itemIdToIndex: new Map(),
      streamErrorMessage: null,
      onText: opts.onText,
      onReasoning: opts.onReasoning,
    }

    const decoder = new TextDecoder()
    let buffer = ''
    const reader = res.body.getReader()
    resetIdle()
    let done = false
    try {
      while (!done) {
        const { value, done: eof } = await reader.read()
        if (eof) break
        resetIdle()
        buffer += decoder.decode(value, { stream: true })
        // CRLF 归一化必须在拼接后的 buffer 上做：按 chunk 替换的话，\r 和 \n 被 TCP
        // 分包切到两个 chunk 时永远拼不回换行，indexOf('\n\n') 整个流都找不到分隔符，
        // 事件全堆到 EOF 才被消费（界面看起来卡住、结束瞬间全部冒出）
        buffer = buffer.replace(/\r\n/g, '\n')
        let sep = buffer.indexOf('\n\n')
        while (sep !== -1) {
          const raw = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          if (!adapter.consumeSse(raw, acc)) {
            done = true
            break
          }
          sep = buffer.indexOf('\n\n')
        }
      }
    } catch (e) {
      const err = translate(e)
      // 已向界面推送过流式正文或思考内容后发生网络中断/超时，绝不再从头重试（否则界面出现重复文本）
      if (err.retryable && (acc.text.length > 0 || acc.reasoning.length > 0)) {
        throw new LlmError(err.message, false, { status: err.status, code: err.code })
      }
      throw err
    } finally {
      cleanup()
    }
    if (!done && buffer.trim()) adapter.consumeSse(buffer, acc)
    if (acc.streamErrorMessage) {
      const code = isContextOverflowError(400, acc.streamErrorMessage)
        ? 'context-overflow'
        : isInvalidImageError(400, acc.streamErrorMessage)
          ? 'invalid-image'
          : undefined
      throw new LlmError(`LLM 错误：${acc.streamErrorMessage.slice(0, 500)}`, false, { code })
    }

    if (acc.usage.prompt <= 0) acc.usage.prompt = estimatePromptTokens(opts.messages)

    const toolCalls: ToolCall[] = [...acc.pending.entries()]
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

    if (acc.finish === null && toolCalls.length) acc.finish = 'tool_calls'
    if (!acc.text && !toolCalls.length && !acc.reasoning) {
      const isFiltered = acc.finish === 'content_filter'
      throw new LlmError(
        isFiltered
          ? '模型因内容安全策略拒绝回答（finish=content_filter），建议换一个模型或重新措辞后再试'
          : `LLM 返回空响应（finish=${acc.finish ?? 'null'}）`,
        !isFiltered,
        { code: isFiltered ? 'content-filter' : undefined },
      )
    }
    return { text: acc.text, reasoning: acc.reasoning, toolCalls, usage: acc.usage, finish: acc.finish, ms: Date.now() - started }
  }
}
