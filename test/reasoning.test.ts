import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { OpenAiClient, isUnsupportedReasoningEffortError } from '../src/llm/openai.ts'
import { startFakeLlm } from './fake-llm.ts'
import {
  DEFAULT_REASONING,
  REASONING_LEVELS,
  loadSettings,
  reasoningExtraBody,
  reasoningFrom,
  saveSettings,
  settingsPath,
} from '../src/core/settings.ts'

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'pl-reasoning-'))

test('思考等级：auto 不往请求体塞字段，其余档传 reasoning_effort', () => {
  // auto = 服务端默认。这不是"少一个值"，而是"整个 key 都不能出现"：
  // 部分 OpenAI 兼容端点（vLLM / 自建网关）遇到不认识的取值会直接 400
  assert.equal(reasoningExtraBody('auto'), undefined)
  assert.deepEqual(reasoningExtraBody('low'), { reasoning_effort: 'low' })
  assert.deepEqual(reasoningExtraBody('medium'), { reasoning_effort: 'medium' })
  assert.deepEqual(reasoningExtraBody('high'), { reasoning_effort: 'high' })
})

test('思考等级：没写过 / 写坏了都按 auto 算', () => {
  assert.equal(DEFAULT_REASONING, 'auto')
  assert.equal(reasoningFrom({}), 'auto')
  assert.equal(reasoningFrom({ reasoningEffort: 'high' }), 'high')
  // 手改错的字段不能让请求带上非法值
  assert.equal(reasoningFrom({ reasoningEffort: 'ultra' as never }), 'auto')
  assert.equal(reasoningFrom({ reasoningEffort: 3 as never }), 'auto')
})

test('思考等级能存进 config.json 并被读回来', async () => {
  const dir = await tmp()
  // 回归点：saveSettings 是显式白名单合并，新字段忘了加进去就会被静默丢掉。
  // 表现是"界面切了也生效，重启又变回 auto"，很容易被当成"这功能不记忆"。
  await saveSettings(dir, { reasoningEffort: 'high' })

  const raw = JSON.parse(await readFile(settingsPath(dir), 'utf8')) as { reasoningEffort?: string }
  assert.equal(raw.reasoningEffort, 'high')

  const back = await loadSettings(dir)
  assert.equal(reasoningFrom(back), 'high')
})

test('思考等级：非法值不落盘（避免把坏配置写死）', async () => {
  const dir = await tmp()
  await writeFile(settingsPath(dir), JSON.stringify({ reasoningEffort: 'high' }), 'utf8')

  await saveSettings(dir, { reasoningEffort: 'ultra' as never })
  const raw = JSON.parse(await readFile(settingsPath(dir), 'utf8')) as { reasoningEffort?: string }
  // 没通过校验就当没写：原值保持不变，不会被写坏
  assert.equal(raw.reasoningEffort, 'high')
})

test('思考等级：四档取值与 UI 一致', () => {
  assert.deepEqual([...REASONING_LEVELS], ['auto', 'low', 'medium', 'high'])
})

test('reasoning: 网关报 unsupported reasoning_effort 400 时自动剥离 reasoning_effort 重试并成功', async () => {
  const errBody = JSON.stringify({
    error: {
      message: "unsupported reasoning_effort value: 'medium', expected one of ('xhigh', 'high', 'low', 'off')",
      type: 'BadRequestError',
      code: 400,
    },
  })
  assert.equal(isUnsupportedReasoningEffortError(400, errBody), true)
  assert.equal(isUnsupportedReasoningEffortError(500, errBody), false)

  const fake = await startFakeLlm([
    { error: { status: 400, body: errBody } },
    { text: '已自动降级重试成功' },
  ])
  try {
    const client = new OpenAiClient({
      baseURL: fake.url,
      apiKey: 'k',
      model: 'test-model',
      extraBody: { reasoning_effort: 'medium' },
    })
    const res = await client.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    assert.equal(res.text, '已自动降级重试成功')
    assert.equal(fake.requests.length, 2)
    assert.equal(fake.requests[0]?.reasoning_effort, 'medium')
    assert.equal(fake.requests[1]?.reasoning_effort, undefined)
  } finally {
    await fake.close()
  }
})
