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

export interface OpenAiConfig {
  baseURL: string
  apiKey: string
  model: string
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

  async chat(opts: ChatOptions): Promise<ChatResult> {
    const started = Date.now()
    const retries = Math.max(0, this.cfg.retries ?? 2)
    const base = Math.max(1, this.cfg.retryBaseMs ?? 500)
    let lastErr: unknown = new Error('LLM 请求失败')
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await this.wait(backoffMs(base, attempt), opts.signal)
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
  private async once(opts: ChatOptions, started: number): Promise<ChatResult> {
    const url = `${this.cfg.baseURL.replace(/\/+$/, '')}/chat/completions`
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages: this.toWire(opts.messages),
      stream: true,
      stream_options: { include_usage: true },
      temperature: this.cfg.temperature,
      ...(this.cfg.maxTokens ? { max_tokens: this.cfg.maxTokens } : {}),
      ...(this.cfg.extraBody ?? {}),
    }
    if (opts.tools.length) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }))
      body.tool_choice = 'auto'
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
    }
    const cleanup = () => {
      if (firstTimer) clearTimeout(firstTimer)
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
        headers: {
          'content-type': 'application/json',
          // 空 key ＝ 这家端点不校验鉴权（本地 llama.cpp / 中转网关常见），此时干脆不发这个头，
          // 免得带上一个空的 `Bearer ` 反被某些网关当成错误凭证
          ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
          accept: 'text/event-stream',
        },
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
      const retryable = res.status === 429 || res.status >= 500
      const code = isContextOverflowError(res.status, detail) ? 'context-overflow' : undefined
      throw new LlmError(`LLM ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 500)}` : ''}`, retryable, {
        status: res.status,
        code,
      })
    }

    let text = ''
    let reasoning = ''
    let finish: string | null = null
    const usage = { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }
    /** index → 聚合中的调用 */
    const pending = new Map<number, { id: string; name: string; args: string }>()

    const decoder = new TextDecoder()
    let buffer = ''
    const consume = (raw: string): boolean => {
      // 一个 SSE 事件可能有多行 data:
      const data = raw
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
        buffer += decoder.decode(value, { stream: true })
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
      throw new Error(`LLM 返回空响应（finish=${finish ?? 'null'}）`)
    }
    return { text, reasoning, toolCalls, usage, finish, ms: Date.now() - started }
  }
}
