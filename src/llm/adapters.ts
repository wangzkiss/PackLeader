/**
 * HTTP LLM 协议适配器集合：
 *   - openai（OpenAI Chat Completions `/chat/completions`）
 *   - openai-responses（OpenAI Responses API `/responses`）
 *   - anthropic（Anthropic Messages API `/v1/messages`）
 *
 * 每个适配器只负责「请求构造（buildRequest）」与「单帧 SSE 解析（consumeSse）」，
 * 传输层（三层超时、退避重试、SSE 分帧、HTTP 200 JSON 错包检测）由 OpenAiClient 统一复用。
 */

import type { LlmMessage, ToolSchema } from '../core/types.ts'

export type HttpApiStyle = 'openai' | 'openai-responses' | 'anthropic'

export interface AdapterRequestInput {
  baseURL: string
  apiKey: string
  model: string
  temperature?: number
  maxTokens?: number
  extraBody?: Record<string, unknown>
  messages: LlmMessage[]
  tools: ToolSchema[]
  dropReasoning?: boolean
}

export interface AdapterRequestSpec {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

export interface StreamAccumulator {
  text: string
  reasoning: string
  finish: string | null
  usage: { prompt: number; completion: number; cacheRead: number; cacheWrite: number }
  pending: Map<number, { id: string; name: string; args: string }>
  itemIdToIndex: Map<string, number>
  streamErrorMessage: string | null
  onText?: (chunk: string) => void
  onReasoning?: (chunk: string) => void
}

export interface HttpProtocolAdapter {
  readonly style: HttpApiStyle
  buildRequest(input: AdapterRequestInput): AdapterRequestSpec
  /** 解析单条 SSE 帧；返回 false 表示流已正常结束或遇到错误应立即停止 */
  consumeSse(raw: string, acc: StreamAccumulator): boolean
}

/** 构造 Anthropic Messages API 的请求地址 */
export function anthropicMessagesUrl(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, '')
  if (/\/messages$/i.test(clean)) return clean
  if (/\/v\d+$/i.test(clean)) return `${clean}/messages`
  return `${clean}/v1/messages`
}

/** 构造 OpenAI Responses API 的请求地址 */
export function openaiResponsesUrl(baseURL: string): string {
  const clean = baseURL.trim().replace(/\/+$/, '')
  if (/\/responses$/i.test(clean)) return clean
  return `${clean}/responses`
}

interface WireMessage {
  role: string
  content: string | null | Array<Record<string, unknown>>
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export function toOpenAiChatWire(messages: LlmMessage[]): WireMessage[] {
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

function toAnthropicWire(messages: LlmMessage[]): {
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
      const prevBlocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }]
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

function toResponsesWire(messages: LlmMessage[]): {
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

function parseSseFrame(raw: string): { eventName: string; data: string } {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let eventName = ''
  const dataLines: string[] = []
  for (const l of lines) {
    if (l.startsWith('event:')) eventName = l.slice(6).trim()
    else if (l.startsWith('data:')) dataLines.push(l.slice(5).trim())
  }
  return { eventName, data: dataLines.join('') }
}

const openAiChatAdapter: HttpProtocolAdapter = {
  style: 'openai',
  buildRequest(input) {
    const url = `${input.baseURL.replace(/\/+$/, '')}/chat/completions`
    const extra: Record<string, unknown> = { ...(input.extraBody ?? {}) }
    if (input.dropReasoning) delete extra.reasoning_effort
    const body: Record<string, unknown> = {
      model: input.model,
      messages: toOpenAiChatWire(input.messages),
      stream: true,
      stream_options: { include_usage: true },
      temperature: input.temperature,
      ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
      ...extra,
    }
    if (input.tools.length) {
      body.tools = input.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }))
      body.tool_choice = 'auto'
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      accept: 'text/event-stream',
    }
    return { url, headers, body }
  },
  consumeSse(raw, acc) {
    const { data } = parseSseFrame(raw)
    if (!data) return true
    if (data === '[DONE]') return false
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch {
      return true
    }
    if (chunk.usage) {
      acc.usage.prompt = chunk.usage.prompt_tokens ?? acc.usage.prompt
      acc.usage.completion = chunk.usage.completion_tokens ?? acc.usage.completion
      const d = chunk.usage.prompt_tokens_details
      acc.usage.cacheRead = d?.cached_tokens ?? chunk.usage.cache_read_input_tokens ?? acc.usage.cacheRead
      acc.usage.cacheWrite =
        d?.cache_creation_tokens ?? d?.cache_write_tokens ?? chunk.usage.cache_creation_input_tokens ?? acc.usage.cacheWrite
    }
    const choice = chunk.choices?.[0]
    if (!choice) return true
    if (choice.finish_reason) acc.finish = choice.finish_reason
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content) {
      acc.text += delta.content
      acc.onText?.(delta.content)
    }
    const r = delta.reasoning_content ?? delta.reasoning
    if (typeof r === 'string' && r) {
      acc.reasoning += r
      acc.onReasoning?.(r)
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0
        const cur = acc.pending.get(idx) ?? { id: '', name: '', args: '' }
        if (tc.id) cur.id = tc.id
        // 正常的 stream 会把 name 分片传来（要拼）；有的 OpenAI 兼容网关每个 delta 都重复带完整 name
        // （直接累加会拼成 readread）——内容与已累积的完全一样才去重，其余照常拼接
        if (tc.function?.name) {
          if (!cur.name) cur.name = tc.function.name
          else if (cur.name !== tc.function.name) cur.name += tc.function.name
        }
        if (tc.function?.arguments) cur.args += tc.function.arguments
        acc.pending.set(idx, cur)
      }
    }
    return true
  },
}

const openAiResponsesAdapter: HttpProtocolAdapter = {
  style: 'openai-responses',
  buildRequest(input) {
    const url = openaiResponsesUrl(input.baseURL)
    const wire = toResponsesWire(input.messages)
    const extra: Record<string, unknown> = { ...(input.extraBody ?? {}) }
    const effort = typeof extra.reasoning_effort === 'string' ? extra.reasoning_effort : undefined
    delete extra.reasoning_effort
    const reasoningObj =
      extra.reasoning && typeof extra.reasoning === 'object'
        ? extra.reasoning
        : effort && effort !== 'auto'
          ? { effort, summary: 'auto' }
          : undefined
    delete extra.reasoning
    const isReasoningModel = /^(?:o\d|gpt-[56])/i.test(input.model.trim())
    const body: Record<string, unknown> = {
      model: input.model,
      ...(wire.instructions ? { instructions: wire.instructions } : {}),
      input: wire.input,
      stream: true,
      ...(reasoningObj ? { reasoning: reasoningObj } : {}),
      ...(!reasoningObj && !isReasoningModel ? { temperature: input.temperature } : {}),
      ...(input.maxTokens ? { max_output_tokens: input.maxTokens } : {}),
      ...extra,
    }
    if (input.tools.length) {
      body.tools = input.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false,
      }))
      body.tool_choice = 'auto'
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      accept: 'text/event-stream',
    }
    return { url, headers, body }
  },
  consumeSse(raw, acc) {
    const { eventName, data } = parseSseFrame(raw)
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
      acc.streamErrorMessage = typeof msg === 'string' ? msg : JSON.stringify(msg)
      return false
    }
    if (evType === 'response.output_text.delta') {
      const delta = chunk.delta
      if (typeof delta === 'string' && delta) {
        acc.text += delta
        acc.onText?.(delta)
      }
      return true
    }
    if (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') {
      const delta = chunk.delta
      if (typeof delta === 'string' && delta) {
        acc.reasoning += delta
        acc.onReasoning?.(delta)
      }
      return true
    }
    if (evType === 'response.output_item.added') {
      const idx = typeof chunk.output_index === 'number' ? chunk.output_index : acc.pending.size
      const item = chunk.item
      if (item?.type === 'function_call') {
        if (typeof item.id === 'string' && item.id) acc.itemIdToIndex.set(item.id, idx)
        acc.pending.set(idx, {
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
          : (typeof chunk.item_id === 'string' ? acc.itemIdToIndex.get(chunk.item_id) : undefined) ?? 0
      const cur = acc.pending.get(idx) ?? { id: '', name: '', args: '' }
      if (typeof chunk.delta === 'string') cur.args += chunk.delta
      acc.pending.set(idx, cur)
      return true
    }
    if (evType === 'response.function_call_arguments.done') {
      const idx =
        typeof chunk.output_index === 'number'
          ? chunk.output_index
          : (typeof chunk.item_id === 'string' ? acc.itemIdToIndex.get(chunk.item_id) : undefined) ?? 0
      const cur = acc.pending.get(idx) ?? { id: '', name: '', args: '' }
      if (typeof chunk.arguments === 'string' && chunk.arguments) cur.args = chunk.arguments
      if (typeof chunk.name === 'string' && chunk.name && !cur.name) cur.name = chunk.name
      acc.pending.set(idx, cur)
      return true
    }
    if (evType === 'response.output_item.done') {
      const idx = typeof chunk.output_index === 'number' ? chunk.output_index : acc.pending.size
      const item = chunk.item
      if (item?.type === 'function_call') {
        const prev = acc.pending.get(idx) ?? { id: '', name: '', args: '' }
        acc.pending.set(idx, {
          id: String(item.call_id ?? prev.id ?? item.id ?? ''),
          name: String(item.name ?? prev.name ?? ''),
          args: typeof item.arguments === 'string' && item.arguments ? item.arguments : prev.args,
        })
      } else if (item?.type === 'message' && !acc.text && Array.isArray(item.content)) {
        const joined = item.content
          .filter((p: any) => p?.type === 'output_text' && typeof p.text === 'string')
          .map((p: any) => p.text)
          .join('')
        if (joined) {
          acc.text += joined
          acc.onText?.(joined)
        }
      } else if (item?.type === 'reasoning' && !acc.reasoning && Array.isArray(item.summary)) {
        const joined = item.summary
          .filter((p: any) => typeof p?.text === 'string')
          .map((p: any) => p.text)
          .join('\n')
        if (joined) {
          acc.reasoning += joined
          acc.onReasoning?.(joined)
        }
      }
      return true
    }
    if (evType === 'response.completed' || evType === 'response.incomplete') {
      const u = chunk.response?.usage
      if (u) {
        acc.usage.prompt = u.input_tokens ?? acc.usage.prompt
        acc.usage.completion = u.output_tokens ?? acc.usage.completion
        acc.usage.cacheRead = u.input_tokens_details?.cached_tokens ?? acc.usage.cacheRead
      }
      acc.finish = evType === 'response.incomplete' ? 'length' : acc.pending.size > 0 ? 'tool_calls' : 'stop'
      return false
    }
    return true
  },
}

/** 为 Anthropic 消息列表的指定下标附加 ephemeral Prompt Caching 断点（最多使用 3 个断点，低于官方 4 断点上限） */
function markAnthropicCacheBreakpoint(
  messages: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }>,
  index: number,
): Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> {
  if (index < 0 || index >= messages.length) return messages
  return messages.map((msg, i) => {
    if (i !== index) return msg
    if (typeof msg.content === 'string') {
      return {
        role: msg.role,
        content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }],
      }
    }
    if (!msg.content.length) return msg
    const blocks = msg.content.map((b, bi) =>
      bi === msg.content.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b,
    )
    return { role: msg.role, content: blocks }
  })
}

const anthropicAdapter: HttpProtocolAdapter = {
  style: 'anthropic',
  buildRequest(input) {
    const url = anthropicMessagesUrl(input.baseURL)
    const wire = toAnthropicWire(input.messages)
    const extra: Record<string, unknown> = { ...(input.extraBody ?? {}) }
    delete extra.reasoning_effort
    const disableCache = extra.disablePromptCaching === true
    delete extra.disablePromptCaching

    const systemPayload = wire.system
      ? disableCache
        ? wire.system
        : [{ type: 'text', text: wire.system, cache_control: { type: 'ephemeral' } }]
      : undefined
    const cachedMessages =
      !disableCache && wire.messages.length >= 2
        ? markAnthropicCacheBreakpoint(wire.messages, wire.messages.length - 2)
        : wire.messages

    const body: Record<string, unknown> = {
      model: input.model,
      // 推理模型思考与正文共用 max_tokens，8192 容易被长思考打满导致零正文，默认给到 16384
      max_tokens: input.maxTokens ?? 16384,
      ...(systemPayload !== undefined ? { system: systemPayload } : {}),
      messages: cachedMessages,
      stream: true,
      ...(extra.thinking ? {} : { temperature: input.temperature }),
      ...extra,
    }
    if (input.tools.length) {
      body.tools = input.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(!disableCache && idx === input.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }))
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(!disableCache ? { 'anthropic-beta': 'prompt-caching-2024-07-31' } : {}),
      ...(input.apiKey ? { 'x-api-key': input.apiKey } : {}),
      accept: 'text/event-stream',
    }
    return { url, headers, body }
  },
  consumeSse(raw, acc) {
    const { eventName, data } = parseSseFrame(raw)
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
      acc.streamErrorMessage = typeof msg === 'string' ? msg : JSON.stringify(msg)
      return false
    }
    if (evType === 'message_start' && chunk.message?.usage) {
      const u = chunk.message.usage
      acc.usage.prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      acc.usage.cacheRead = u.cache_read_input_tokens ?? acc.usage.cacheRead
      acc.usage.cacheWrite = u.cache_creation_input_tokens ?? acc.usage.cacheWrite
      if (typeof u.output_tokens === 'number' && u.output_tokens > 0) acc.usage.completion = u.output_tokens
      return true
    }
    if (evType === 'content_block_start') {
      const idx = typeof chunk.index === 'number' ? chunk.index : 0
      const blk = chunk.content_block
      if (blk?.type === 'tool_use') {
        const initialArgs =
          blk.input && typeof blk.input === 'object' && Object.keys(blk.input).length > 0 ? JSON.stringify(blk.input) : ''
        acc.pending.set(idx, { id: String(blk.id ?? ''), name: String(blk.name ?? ''), args: initialArgs })
      }
      return true
    }
    if (evType === 'content_block_delta') {
      const idx = typeof chunk.index === 'number' ? chunk.index : 0
      const delta = chunk.delta ?? {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        acc.text += delta.text
        acc.onText?.(delta.text)
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        acc.reasoning += delta.thinking
        acc.onReasoning?.(delta.thinking)
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const cur = acc.pending.get(idx) ?? { id: '', name: '', args: '' }
        cur.args += delta.partial_json
        acc.pending.set(idx, cur)
      }
      return true
    }
    if (evType === 'message_delta') {
      const stop = chunk.delta?.stop_reason
      if (stop) acc.finish = stop === 'tool_use' ? 'tool_calls' : stop === 'end_turn' ? 'stop' : String(stop)
      if (chunk.usage) {
        if (typeof chunk.usage.output_tokens === 'number') acc.usage.completion = chunk.usage.output_tokens
        if (typeof chunk.usage.input_tokens === 'number' && acc.usage.prompt <= 0) acc.usage.prompt = chunk.usage.input_tokens
      }
      return true
    }
    if (evType === 'message_stop') return false
    return true
  },
}

export const HTTP_ADAPTERS: Record<HttpApiStyle, HttpProtocolAdapter> = {
  openai: openAiChatAdapter,
  'openai-responses': openAiResponsesAdapter,
  anthropic: anthropicAdapter,
}
