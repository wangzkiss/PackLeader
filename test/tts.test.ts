import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSettings, saveSettings } from '../src/core/settings.ts'
import {
  DEFAULT_CLOUD_TTS_ENDPOINT,
  listCloudTtsVoices,
  resolveCloudTtsConfig,
  resolveDoubaoTtsUrl,
  synthesizeCloudTts,
} from '../src/core/tts.ts'

test('tts: settings.ts 持久化保存与读取 tts 配置（endpoint/apiKey/model/voices）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-tts-settings-'))
  try {
    await saveSettings(dir, {
      tts: {
        endpoint: 'https://api.deepseek.com/v1/tools/tts',
        apiKey: 'sk-test-tts-123456',
        model: '',
        voices: 'stella, tide',
      },
    })
    const loaded = await loadSettings(dir)
    assert.equal(loaded.tts?.endpoint, 'https://api.deepseek.com/v1/tools/tts')
    assert.equal(loaded.tts?.apiKey, 'sk-test-tts-123456')
    assert.equal(loaded.tts?.voices, 'stella, tide')

    // 单独改 endpoint 不应丢掉已保存的 apiKey
    await saveSettings(dir, { tts: { endpoint: 'https://example.com/v1/audio/speech' } })
    const loaded2 = await loadSettings(dir)
    assert.equal(loaded2.tts?.endpoint, 'https://example.com/v1/audio/speech')
    assert.equal(loaded2.tts?.apiKey, 'sk-test-tts-123456')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('tts: synthesizeCloudTts 支持 DeepSeek /v1/tools/tts 与 OpenAI /v1/audio/speech 协议及本地缓存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-tts-cloud-'))
  let deepseekHits = 0
  let openaiHits = 0
  let lastDeepseekBody: Record<string, unknown> | null = null
  let lastOpenaiBody: Record<string, unknown> | null = null
  let lastAuth = ''

  const srv = createServer((req, res) => {
    lastAuth = String(req.headers.authorization ?? '')
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as Record<string, unknown>
      if (req.url === '/v1/tools/tts') {
        deepseekHits++
        lastDeepseekBody = parsed
        res.writeHead(200, { 'content-type': 'audio/wav' })
        res.end(Buffer.from('RIFF_FAKE_WAV_DATA'))
        return
      }
      if (req.url === '/v1/audio/speech') {
        openaiHits++
        lastOpenaiBody = parsed
        res.writeHead(200, { 'content-type': 'audio/mpeg' })
        res.end(Buffer.from('ID3_FAKE_MP3_DATA'))
        return
      }
      res.writeHead(404).end('not found')
    })
  })

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    // 默认配置为 DeepSeek TTS
    const def = resolveCloudTtsConfig(undefined)
    assert.equal(def.endpoint, DEFAULT_CLOUD_TTS_ENDPOINT)
    assert.equal(def.protocol, 'deepseek')
    assert.deepEqual(
      listCloudTtsVoices(undefined).map((v) => v.voiceId),
      ['stella', 'tide'],
    )

    // 1) 未配置 API Key 给出明确提示
    await assert.rejects(
      () => synthesizeCloudTts({ text: '你好世界', dataDir: dir, tts: { endpoint: `http://127.0.0.1:${port}/v1/tools/tts` } }),
      /未配置在线语音 API Key/,
    )

    // 2) DeepSeek 协议合成 + 磁盘缓存命中
    const dsTts = { endpoint: `http://127.0.0.1:${port}/v1/tools/tts`, apiKey: 'sk-ds-999' }
    const r1 = await synthesizeCloudTts({ text: '你好，这是测试朗读。', voice: 'cloud:tide', rate: 1.2, dataDir: dir, tts: dsTts })
    assert.equal(r1.cached, false)
    assert.equal(r1.mime, 'audio/wav')
    assert.equal(lastAuth, 'Bearer sk-ds-999')
    assert.deepEqual(lastDeepseekBody, {
      text: '你好，这是测试朗读。',
      voice_id: 'tide',
      format: 'wav',
      filter_markdown: true,
    })

    const r2 = await synthesizeCloudTts({ text: '你好，这是测试朗读。', voice: 'cloud:tide', rate: 1.4, dataDir: dir, tts: dsTts })
    assert.equal(r2.cached, true)
    assert.equal(deepseekHits, 1, '相同文本与音色应命中本地缓存，避免重复计费')

    // 3) OpenAI 兼容协议 + 自定义音色
    const oaTts = {
      endpoint: `http://127.0.0.1:${port}/v1/audio/speech`,
      apiKey: 'sk-oa-888',
      model: 'tts-1-hd',
      voices: 'alloy, custom-voice',
    }
    assert.deepEqual(
      listCloudTtsVoices(oaTts).map((v) => v.voiceId),
      ['alloy', 'custom-voice'],
    )
    const r3 = await synthesizeCloudTts({ text: 'Hello OpenAI TTS', voice: 'cloud:custom-voice', rate: 1.25, dataDir: dir, tts: oaTts })
    assert.equal(r3.cached, false)
    assert.equal(r3.mime, 'audio/mpeg')
    assert.equal(openaiHits, 1)
    assert.deepEqual(lastOpenaiBody, {
      model: 'tts-1-hd',
      input: 'Hello OpenAI TTS',
      voice: 'custom-voice',
      speed: 1.25,
      response_format: 'mp3',
    })
  } finally {
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('tts: 多供应商配置切换、保留旧 Key 与豆包 NDJSON 流式协议合成', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-tts-multi-'))
  let doubaoHits = 0
  let lastDoubaoUrl = ''
  let lastDoubaoKey = ''
  let lastDoubaoBody: Record<string, unknown> | null = null

  const srv = createServer((req, res) => {
    lastDoubaoUrl = String(req.url ?? '')
    lastDoubaoKey = String(req.headers['x-api-key'] ?? '')
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      doubaoHits++
      lastDoubaoBody = JSON.parse(raw || '{}') as Record<string, unknown>
      const chunk1 = Buffer.from('ID3_DOUBAO_PART1_').toString('base64')
      const chunk2 = Buffer.from('PART2_END').toString('base64')
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.end(
        [
          JSON.stringify({ event: 'audio', audio: chunk1 }),
          JSON.stringify({ event: 'subtitle', text: 'ignored' }),
          JSON.stringify({ event: 'audio', audio: chunk2 }),
          JSON.stringify({ event: 'done' }),
        ].join('\n') + '\n',
      )
    })
  })

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    // URL 解析兼容基址与完整流式地址
    assert.equal(
      resolveDoubaoTtsUrl('https://voice.cn-beijing.volces.com/api/v3/text-to-speech', 'multi_female_tuanzi_v3_uranus_bigtts'),
      'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming',
    )
    assert.equal(
      resolveDoubaoTtsUrl(
        'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/old_voice/streaming',
        'new_voice',
      ),
      'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/new_voice/streaming',
    )

    // 保存两个供应商并激活豆包
    await saveSettings(dir, {
      tts: {
        activeProvider: 'doubao',
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            protocol: 'deepseek',
            endpoint: 'https://api.deepseek.com/v1/tools/tts',
            apiKey: 'sk-ds-keep',
          },
          {
            id: 'doubao',
            name: '豆包语音',
            protocol: 'doubao',
            endpoint: `http://127.0.0.1:${port}/api/v3/text-to-speech`,
            apiKey: 'db-key-123456',
            model: 'doubao-seed-tts-3.0',
          },
        ],
      },
    })

    // 再次保存但不传 apiKey 时，应保留各自已保存的 apiKey
    const saved2 = await saveSettings(dir, {
      tts: {
        activeProvider: 'doubao',
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            protocol: 'deepseek',
            endpoint: 'https://api.deepseek.com/v1/tools/tts',
          },
          {
            id: 'doubao',
            name: '豆包语音',
            protocol: 'doubao',
            endpoint: `http://127.0.0.1:${port}/api/v3/text-to-speech`,
            model: 'doubao-seed-tts-3.0',
          },
        ],
      },
    })
    assert.equal(saved2.tts?.activeProvider, 'doubao')
    assert.equal(saved2.tts?.apiKey, 'db-key-123456')
    assert.equal(saved2.tts?.protocol, 'doubao')
    assert.equal(saved2.tts?.providers?.find((p) => p.id === 'deepseek')?.apiKey, 'sk-ds-keep')

    const cfg = resolveCloudTtsConfig(saved2.tts)
    assert.equal(cfg.protocol, 'doubao')
    assert.equal(cfg.view.providers.length, 2)
    assert.deepEqual(
      listCloudTtsVoices(saved2.tts).map((v) => v.voiceId),
      ['multi_female_tuanzi_v3_uranus_bigtts'],
    )

    // 合成豆包流式音频并拼接 base64 MP3 块
    const r = await synthesizeCloudTts({
      text: '你好，欢迎使用语音合成。',
      voice: 'cloud:multi_female_tuanzi_v3_uranus_bigtts',
      rate: 1.2,
      dataDir: dir,
      tts: saved2.tts,
    })
    assert.equal(r.cached, false)
    assert.equal(r.mime, 'audio/mpeg')
    assert.equal(r.audio.toString('utf8'), 'ID3_DOUBAO_PART1_PART2_END')
    assert.equal(lastDoubaoUrl, '/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming')
    assert.equal(lastDoubaoKey, 'db-key-123456')
    assert.deepEqual(lastDoubaoBody, {
      text: '你好，欢迎使用语音合成。',
      model_id: 'doubao-seed-tts-3.0',
      enable_subtitle: false,
    })
    assert.equal(doubaoHits, 1)
  } finally {
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})
