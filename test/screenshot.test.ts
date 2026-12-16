/**
 * 截图 / 看图：脚本生成、工具产出、以及「截图怎么回到模型上下文」。
 *
 * 真截图依赖桌面（要有窗口、要有会话），不进单测；
 * 这里锁住的是不靠桌面的那部分：参数内联和转义、view_image 的产出、
 * tool/result.images 被投影成一条 user 消息（vision 开 / 关两种）。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Session } from '../src/core/session.ts'
import { detectImageMime } from '../src/core/image.ts'
import { isInvalidImageError, LlmError } from '../src/llm/openai.ts'
import { Agent } from '../src/core/loop.ts'
import { Policy } from '../src/core/policy.ts'
import { ApprovalBroker } from '../src/core/approval.ts'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { Audit } from '../src/core/audit.ts'
import { createDefaultTools } from '../src/tools/index.ts'
import { buildShotScript, createScreenshotTools } from '../src/tools/screenshot.ts'

/** 1x1 PNG：够验证尺寸解析和 base64 往返 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('screenshot: 默认工具集里有 screenshot / view_image', () => {
  const names = createDefaultTools({ root: tmpdir() }).all().map((t) => t.name)
  assert.ok(names.includes('screenshot'))
  assert.ok(names.includes('view_image'))
})

test('screenshot: 生成脚本时参数内联，单引号双写转义', () => {
  const s = buildShotScript({
    target: 'window',
    process: 'PackLeader',
    title: '',
    click: '320,96',
    waitMs: 400,
    maxWidth: 1600,
    out: "C:\\tmp\\a'b.png",
  })
  assert.match(s, /PrintWindow/)
  assert.match(s, /SetCursorPos/)
  assert.match(s, /\$procName = 'PackLeader'/)
  assert.match(s, /\$click = '320,96'/)
  // 路径里的单引号在 PowerShell 里要写成两个
  assert.match(s, /\$out = 'C:\\tmp\\a''b\.png'/)
  // 太宽的图要缩放，不然 4K 整屏直接把请求撑爆
  assert.match(s, /InterpolationMode/)
  // 输出编码定成 UTF-8，否则 PS 报错中文按 GBK 出来就是一片乱码
  assert.match(s, /Console\]::OutputEncoding = \[Text\.Encoding\]::UTF8/)
})

// 日志里 3 次截图失败：process 填的是窗口标题（PackLeader），或者机器上根本没有的 pwsh。
test('screenshot: process 按名找不到时退回拿它当标题找，并把候选列给模型', () => {
  const s = buildShotScript({
    target: 'window',
    process: 'PackLeader',
    title: '',
    click: '',
    waitMs: 0,
    maxWidth: 1600,
    out: 'a.png',
  })
  assert.match(s, /\$want = \$procName -replace/) // 容忍带不带 .exe
  assert.match(s, /ProcessName -eq \$want/) // 先按进程名
  assert.match(s, /MainWindowTitle -like "\*\$want\*"/) // 再当标题片段
  assert.match(s, /当前带窗口的/) // 找不到时把候选给出来
})

test('screenshot: view_image 把图片交给模型（带 mime 和尺寸）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-shot-'))
  const p = join(root, 'a.png')
  await writeFile(p, PNG)
  const view = createScreenshotTools({ dataDir: root }).find((t) => t.name === 'view_image')!
  const out = await view.run(
    { root, spillDir: join(root, 'spill'), maxOutputBytes: 4096 },
    { path: 'a.png' },
  )
  assert.equal(out.images?.length, 1)
  assert.equal(out.images?.[0]!.mime, 'image/png')
  assert.match(out.content, /1x1/)
})

test('screenshot: view_image 拒绝非图片，不拿 read 凑', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-shot-'))
  const p = join(root, 'a.txt')
  await writeFile(p, 'x')
  const view = createScreenshotTools({ dataDir: root }).find((t) => t.name === 'view_image')!
  await assert.rejects(
    view.run({ root, spillDir: join(root, 'spill'), maxOutputBytes: 4096 }, { path: 'a.txt' }),
    /不支持的图片格式/,
  )
})

test('session: 工具结果里的截图投影成一条 user 消息，日志里不存二进制', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-shot-s-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'x', mode: 'full', version: 't' })
  const png = join(dataDir, 'shot.png')
  await writeFile(png, PNG)

  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'screenshot', args: {} }],
    ms: 1,
    finish: 'tool_calls',
  })
  await s.append({
    kind: 'tool/result',
    callId: 'c1',
    name: 'screenshot',
    ok: true,
    content: '已截图',
    ms: 5,
    images: [{ path: png, mime: 'image/png' }],
  })

  const msgs = s.deriveMessages()
  // tool 消息后面紧跟一条 user 消息：tool 本身只能放文本
  assert.deepEqual(
    msgs.map((m) => m.role),
    ['assistant', 'tool', 'user'],
  )
  assert.equal(msgs[2]!.images?.length, 1)
  assert.equal(msgs[2]!.images?.[0]!.dataBase64, PNG.toString('base64'))

  const raw = await readFile(s.file, 'utf8')
  assert.ok(!raw.includes(PNG.toString('base64')))

  // 关掉看图：只给路径，不把图塞进去
  const noVision = s.deriveMessages({ vision: false })
  assert.equal(noVision[2]!.images, undefined)
  assert.match(noVision[2]!.content, /图片没有发给模型/)
})

test('session: 同一批多个 tool 结果之后才补截图（不打断 tool_calls 配对）', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-shot-p-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'x', mode: 'full', version: 't' })
  const png = join(dataDir, 'shot.png')
  await writeFile(png, PNG)

  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '',
    toolCalls: [
      { id: 'c1', name: 'screenshot', args: {} },
      { id: 'c2', name: 'read', args: { path: 'a.txt' } },
    ],
    ms: 1,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'screenshot', ok: true, content: '已截图', ms: 5, images: [{ path: png, mime: 'image/png' }] })
  await s.append({ kind: 'tool/result', callId: 'c2', name: 'read', ok: true, content: 'aaa', ms: 2 })

  assert.deepEqual(
    s.deriveMessages().map((m) => m.role),
    ['assistant', 'tool', 'tool', 'user'],
  )
})

test('screenshot: view_image 校验魔数，拒绝损坏或伪装成 .png 的非图片文件，并按真实格式修正 MIME', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-shot-bad-'))
  const broken = join(root, 'broken.png')
  await writeFile(broken, Buffer.from('15a8a579db6875eb1eae26a58b37a96a', 'hex'))

  const view = createScreenshotTools({ dataDir: root }).find((t) => t.name === 'view_image')!
  await assert.rejects(
    view.run({ root, spillDir: join(root, 'spill'), maxOutputBytes: 4096 }, { path: 'broken.png' }),
    /图片文件无效或已损坏/,
  )

  // JPEG 魔数但扩展名写成了 .png：应按真实字节识别为 image/jpeg
  const fakePng = join(root, 'actually-jpg.png')
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
  await writeFile(fakePng, jpgBytes)
  assert.equal(detectImageMime(jpgBytes), 'image/jpeg')
  const out = await view.run({ root, spillDir: join(root, 'spill'), maxOutputBytes: 4096 }, { path: 'actually-jpg.png' })
  assert.equal(out.images?.[0]?.mime, 'image/jpeg')
})

test('session: deriveMessages 自动跳过历史里已损坏的图片（自愈被毒化的会话）', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-shot-heal-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'x', mode: 'full', version: 't' })
  const badPng = join(dataDir, 'corrupt.png')
  await writeFile(badPng, Buffer.from('not-a-png-at-all'))

  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'view_image', args: { path: badPng } }],
    ms: 1,
    finish: 'tool_calls',
  })
  await s.append({
    kind: 'tool/result',
    callId: 'c1',
    name: 'view_image',
    ok: true,
    content: '已查看',
    ms: 5,
    images: [{ path: badPng, mime: 'image/png' }],
  })

  const msgs = s.deriveMessages({ vision: true })
  assert.equal(msgs[2]!.images, undefined)
  assert.match(msgs[2]!.content, /损坏或格式不受支持/)
})

test('loop: 模型返回 400 unsupported image 时自动剥离图片并重试一次', async () => {
  assert.equal(
    isInvalidImageError(
      400,
      '{"error":{"message":".messages[229].content[1]: You have uploaded an unsupported image. Please make sure your image is valid and in a supported image format."}}',
    ),
    true,
  )

  const dataDir = await mkdtemp(join(tmpdir(), 'pl-shot-fallback-'))
  const session = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'x', mode: 'full', version: 't' })
  const png = join(dataDir, 'ok.png')
  await writeFile(png, PNG)

  let calls = 0
  const seenImageCounts: number[] = []
  const fakeLlm = {
    cfg: { baseURL: 'http://x/v1', apiKey: 'k', model: 'm' },
    async chat(opts: { messages: Array<{ images?: unknown[] }> }) {
      calls++
      seenImageCounts.push(opts.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0))
      if (calls === 1) {
        throw new LlmError('LLM 400 Bad Request: You have uploaded an unsupported image.', false, {
          status: 400,
          code: 'invalid-image',
        })
      }
      return {
        text: '已跳过图片并继续完成',
        reasoning: '',
        toolCalls: [],
        usage: { prompt: 10, completion: 5, cacheRead: 0, cacheWrite: 0 },
        finish: 'stop',
        ms: 5,
      }
    },
  }

  const audit = new Audit(join(dataDir, 'audit.db'))
  try {
    const agent = new Agent({
      llm: fakeLlm as never,
      session,
      tools: createDefaultTools({ dataDir, root: dataDir }),
      policy: new Policy(dataDir, 'full'),
      approvals: new ApprovalBroker({ mode: 'full', ask: async () => 'allowed-once' }),
      checkpoints: new Checkpoints(dataDir),
      audit,
      dataDir,
    })
    const res = await agent.runTurn('看看这张图', [{ name: 'ok.png', path: png, bytes: PNG.length, mime: 'image/png' }])
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '已跳过图片并继续完成')
    assert.deepEqual(seenImageCounts, [1, 0])
  } finally {
    audit.close()
  }
})
