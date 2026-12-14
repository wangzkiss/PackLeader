import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { OpenAiClient, isResponsesRequiredError, openaiResponsesUrl, resolveApiStyle } from '../src/llm/openai.ts'

describe('OpenAI Responses API 协议与自动回退', () => {
  it('resolveApiStyle / openaiResponsesUrl / isResponsesRequiredError 识别准确', () => {
    assert.equal(resolveApiStyle('https://api.example.com/v1/responses'), 'openai-responses')
    assert.equal(resolveApiStyle('https://api.example.com/v1', 'openai-responses'), 'openai-responses')
    assert.equal(openaiResponsesUrl('https://api.example.com/v1'), 'https://api.example.com/v1/responses')
    assert.equal(openaiResponsesUrl('https://api.example.com/v1/responses'), 'https://api.example.com/v1/responses')
    assert.equal(
      isResponsesRequiredError(
        400,
        '{"error":{"message":"Function tools with reasoning_effort are not supported for gpt-6.2-astra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to \'none\'."}}',
      ),
      true,
    )
    assert.equal(isResponsesRequiredError(400, '{"error":{"message":"Invalid api key"}}'), false)
  })

  it('/chat/completions 报 reasoning_effort+tools 不支持时自动切换到 /v1/responses，且后续请求直连 /responses', async () => {
    const seenPaths: string[] = []
    const seenBodies: Array<Record<string, any>> = []

    const srv = createServer(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      seenPaths.push(req.url ?? '')
      const body = JSON.parse(raw) as Record<string, any>
      seenBodies.push(body)

      if (req.url === '/v1/chat/completions') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message:
                "Function tools with reasoning_effort are not supported for gpt-6.2-astra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
              type: 'invalid_request_error',
              param: 'reasoning_effort',
            },
          }),
        )
        return
      }

      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (ev: string, obj: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(obj)}\n\n`)
        send('response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })
        send('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', delta: '思考一下' })
        send('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'read', arguments: '' },
        })
        send('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_1',
          output_index: 0,
          delta: '{"path":"a.ts"}',
        })
        send('response.output_text.delta', { type: 'response.output_text.delta', delta: '好的' })
        send('response.completed', {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: { input_tokens: 210, input_tokens_details: { cached_tokens: 40 }, output_tokens: 18 },
          },
        })
        res.end()
        return
      }
      res.writeHead(404).end('not found')
    })

    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()))
    const { port } = srv.address() as AddressInfo

    try {
      const client = new OpenAiClient({
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test',
        model: 'gpt-6.2-astra',
        extraBody: { reasoning_effort: 'medium' },
        retries: 0,
      })

      const tools = [
        {
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ]

      const r1 = await client.chat({
        messages: [
          { role: 'system', content: '你是助手' },
          { role: 'user', content: '读一下 a.ts' },
        ],
        tools,
      })

      assert.deepEqual(seenPaths, ['/v1/chat/completions', '/v1/responses'])
      assert.equal(r1.reasoning, '思考一下')
      assert.equal(r1.text, '好的')
      assert.equal(r1.toolCalls.length, 1)
      assert.equal(r1.toolCalls[0]!.id, 'call_abc')
      assert.equal(r1.toolCalls[0]!.name, 'read')
      assert.deepEqual(r1.toolCalls[0]!.args, { path: 'a.ts' })
      assert.deepEqual(r1.usage, { prompt: 210, completion: 18, cacheRead: 40, cacheWrite: 0 })

      const respBody = seenBodies[1]!
      assert.equal(respBody.instructions, '你是助手')
      assert.deepEqual(respBody.reasoning, { effort: 'medium', summary: 'auto' })
      assert.equal(respBody.reasoning_effort, undefined)
      assert.equal(respBody.temperature, undefined, '推理模型在 Responses API 下不应带非默认 temperature')
      assert.equal(respBody.tools[0].strict, false, '应显式传 strict: false 避免拒绝可选参数 schema')

      // 第二次调用应直接走 /v1/responses，并正确编码 function_call + function_call_output
      await client.chat({
        messages: [
          { role: 'user', content: '读一下 a.ts' },
          { role: 'assistant', content: '好的', toolCalls: r1.toolCalls },
          { role: 'tool', toolCallId: 'call_abc', content: 'console.log(1)' },
        ],
        tools,
      })
      assert.deepEqual(seenPaths, ['/v1/chat/completions', '/v1/responses', '/v1/responses'])
      const input2 = seenBodies[2]!.input as Array<Record<string, unknown>>
      assert.ok(input2.some((x) => x.type === 'function_call' && x.call_id === 'call_abc'))
      assert.ok(input2.some((x) => x.type === 'function_call_output' && x.call_id === 'call_abc' && x.output === 'console.log(1)'))
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()))
    }
  })

  it('当网关既报 400 又未实现 /v1/responses（404）时，兜底去掉 reasoning_effort 重试 /chat/completions', async () => {
    const seenBodies: Array<Record<string, any>> = []
    const srv = createServer(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      const body = JSON.parse(raw) as Record<string, any>
      seenBodies.push(body)

      if (req.url === '/v1/responses') {
        res.writeHead(404).end('not found')
        return
      }
      if (body.reasoning_effort) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message:
                "Function tools with reasoning_effort are not supported for gpt-6.2-astra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '兜底成功' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      )
      res.end()
    })

    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()))
    const { port } = srv.address() as AddressInfo

    try {
      const client = new OpenAiClient({
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test',
        model: 'gpt-6.2-astra',
        extraBody: { reasoning_effort: 'high' },
        retries: 0,
      })
      const r = await client.chat({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
      })
      assert.equal(r.text, '兜底成功')
      assert.equal(seenBodies[seenBodies.length - 1]!.reasoning_effort, undefined)
    } finally {
      await new Promise<void>((ok) => srv.close(() => ok()))
    }
  })
})
