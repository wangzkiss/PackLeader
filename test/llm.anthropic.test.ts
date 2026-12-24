import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenAiClient, anthropicMessagesUrl, resolveApiStyle } from '../src/llm/openai.ts'
import { loadSettings, saveSettings } from '../src/core/settings.ts'

describe('Anthropic 协议识别与地址拼装', () => {
  it('按 baseURL 自动识别 Anthropic 兼容端点并支持显式覆盖', () => {
    assert.equal(resolveApiStyle('https://llm-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic'), 'anthropic')
    assert.equal(resolveApiStyle('https://api.anthropic.com'), 'anthropic')
    assert.equal(resolveApiStyle('https://api.anthropic.com/v1'), 'anthropic')
    assert.equal(resolveApiStyle('https://api.deepseek.com/v1'), 'openai')
    assert.equal(resolveApiStyle('https://custom.gateway.local/v1', 'anthropic'), 'anthropic')
    assert.equal(resolveApiStyle('https://llm-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic', 'openai'), 'openai')
  })

  it('anthropicMessagesUrl 正确补全 /v1/messages', () => {
    assert.equal(
      anthropicMessagesUrl('https://llm-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic'),
      'https://llm-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages',
    )
    assert.equal(anthropicMessagesUrl('https://api.anthropic.com/v1'), 'https://api.anthropic.com/v1/messages')
    assert.equal(anthropicMessagesUrl('https://api.anthropic.com/v1/messages'), 'https://api.anthropic.com/v1/messages')
  })

  it('Provider.api 正确落盘持久化', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-anth-cfg-'))
    try {
      await saveSettings(dir, {
        providers: [
          {
            id: 'p-anth',
            name: '阿里云 Anthropic',
            baseURL: 'https://llm-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic',
            apiKey: 'sk-test-anthropic',
            model: 'qwen3.5-plus',
            api: 'anthropic',
          },
        ],
        activeProvider: 'p-anth',
      })
      const loaded = await loadSettings(dir)
      assert.equal(loaded.providers?.[0]?.api, 'anthropic')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Anthropic Messages API 流式请求与解析', () => {
  it('正确发送 x-api-key、system、合并连续 tool_result，并流式解析 thinking / text / tool_use / usage', async () => {
    let seenUrl = ''
    let seenHeaders: Record<string, string | string[] | undefined> = {}
    let seenBody: any = null

    const server = createServer((req, res) => {
      seenUrl = req.url ?? ''
      seenHeaders = req.headers
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seenBody = JSON.parse(raw)
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const events = [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":100,"cache_read_input_tokens":40,"cache_creation_input_tokens":10}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先查一下"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"好的，我来读取"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"README.md\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":28}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]
        for (const ev of events) res.write(ev)
        res.end()
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port

    try {
      const client = new OpenAiClient({
        baseURL: `http://127.0.0.1:${port}/apps/anthropic`,
        apiKey: 'sk-test-anthropic',
        model: 'claude-test',
        extraBody: { reasoning_effort: 'high' },
      })
      const texts: string[] = []
      const thoughts: string[] = []
      const res = await client.chat({
        messages: [
          { role: 'system', content: '你是助手' },
          { role: 'user', content: '看下文件' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'c1', name: 'read', args: { path: 'a.txt' } },
              { id: 'c2', name: 'read', args: { path: 'b.txt' } },
            ],
          },
          { role: 'tool', toolCallId: 'c1', content: 'A' },
          { role: 'tool', toolCallId: 'c2', content: 'B' },
        ],
        tools: [
          {
            name: 'read',
            description: '读文件',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        ],
        onText: (c) => texts.push(c),
        onReasoning: (c) => thoughts.push(c),
      })

      assert.equal(seenUrl, '/apps/anthropic/v1/messages')
      assert.equal(seenHeaders['x-api-key'], 'sk-test-anthropic')
      assert.equal(seenHeaders['anthropic-version'], '2023-06-01')
      assert.equal(seenHeaders['anthropic-beta'], 'prompt-caching-2024-07-31')
      // system / 最后一个 tool / 倒数第 2 条消息均自动注入 ephemeral Prompt Caching 断点
      assert.deepEqual(seenBody.system, [{ type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } }])
      assert.equal(seenBody.reasoning_effort, undefined, '不应向 Anthropic 协议透传 reasoning_effort')
      assert.equal(seenBody.tools[0].input_schema.type, 'object')
      assert.deepEqual(seenBody.tools[0].cache_control, { type: 'ephemeral' })
      // 两条连续 tool_result 应被合并进同一条 user 消息；倒数第 2 条消息末尾块应带 cache_control
      assert.equal(seenBody.messages.length, 3)
      const prevBlocks = seenBody.messages[1].content
      assert.deepEqual(prevBlocks[prevBlocks.length - 1].cache_control, { type: 'ephemeral' })
      assert.equal(seenBody.messages[2].role, 'user')
      assert.equal(seenBody.messages[2].content.length, 2)
      assert.equal(seenBody.messages[2].content[0].type, 'tool_result')
      assert.equal(seenBody.messages[2].content[1].type, 'tool_result')

      assert.equal(res.text, '好的，我来读取')
      assert.equal(res.reasoning, '先查一下')
      assert.deepEqual(texts, ['好的，我来读取'])
      assert.deepEqual(thoughts, ['先查一下'])
      assert.equal(res.finish, 'tool_calls')
      assert.equal(res.toolCalls.length, 1)
      assert.equal(res.toolCalls[0]!.id, 'toolu_1')
      assert.deepEqual(res.toolCalls[0]!.args, { path: 'README.md' })
      assert.equal(res.usage.prompt, 150)
      assert.equal(res.usage.cacheRead, 40)
      assert.equal(res.usage.cacheWrite, 10)
      assert.equal(res.usage.completion, 28)
    } finally {
      server.closeAllConnections?.()
      server.close()
    }
  })

  it('正确解析 SSE 流内的 event:error（如模型不存在）', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('event:error\ndata:{"code":"InvalidParameter","message":"Model not exist."}\n\n')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port

    try {
      const client = new OpenAiClient({
        baseURL: `http://127.0.0.1:${port}/apps/anthropic`,
        apiKey: 'sk-test-anthropic',
        model: 'bad-model',
        retries: 0,
      })
      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
        /Model not exist/,
      )
    } finally {
      server.closeAllConnections?.()
      server.close()
    }
  })
})
