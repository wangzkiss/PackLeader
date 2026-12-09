import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactMessages, historyChars, selectCompactionBoundary } from '../src/core/compact.ts'
import { Session } from '../src/core/session.ts'
import type { LlmMessage } from '../src/core/types.ts'

const tool = (text: string): LlmMessage => ({ role: 'tool', content: text })
const user = (text: string): LlmMessage => ({ role: 'user', content: text })

test('没超阈值时原样返回', () => {
  const history = [user('你好'), tool('短结果')]
  const r = compactMessages(history, 10_000)
  assert.equal(r.compacted, 0)
  assert.equal(r.messages.length, 2)
  assert.equal(r.messages[1]!.content, '短结果')
})

test('超阈值时工具结果被压成摘要，成本降下来，并保留 spill 指针', () => {
  const big = '第一行摘要\n' + 'x'.repeat(5000) + '\n[输出已截断，完整内容见 /tmp/spill/abc.log]'
  const history = [tool(big), user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  const before = historyChars(history)
  const r = compactMessages(history, 1000)
  assert.ok(r.compacted > 0)
  assert.ok(r.after < before)
  assert.ok(r.messages[0]!.content.includes('第一行摘要'))
  assert.ok(r.messages[0]!.content.includes('已压缩'))
  assert.ok(r.messages[0]!.content.includes('/tmp/spill/abc.log'), '压缩后仍应保留 spill 路径指针')
  assert.ok(r.messages[0]!.content.length < big.length)
})

test('超阈值时优先卸载早期消息的 base64 图片', () => {
  const imgMsg: LlmMessage = {
    role: 'user',
    content: '[截图] /tmp/shot.png',
    images: [{ mime: 'image/png', dataBase64: 'AAAA' }],
  }
  const history = [imgMsg, user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  const r = compactMessages(history, 1000)
  assert.equal(r.imagesOffloaded, 1)
  assert.equal(r.messages[0]!.images, undefined)
  assert.match(r.messages[0]!.content, /历史图片已卸载/)
})

test('最近 keepRecent 条一律不动', () => {
  const big = 'z'.repeat(3000)
  const history = [tool('旧'), tool(big), tool('最近1'), tool('最近2')]
  const r = compactMessages(history, 500, 2)
  const n = r.messages.length
  assert.equal(r.messages[n - 1]!.content, '最近2')
  assert.equal(r.messages[n - 2]!.content, '最近1')
})

test('原始数组不被改动', () => {
  const big = 'y'.repeat(4000)
  const history = [tool(big), user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  compactMessages(history, 500)
  assert.equal(history[0]!.content.length, 4000)
})

test('compaction/summary 持久检查点：selectCompactionBoundary 与 deriveMessages 投影保持工具配对并保留最新运行时上下文', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-sum-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'context/snapshot', text: '[运行时上下文]\n工作目录：/ws', hash: 'h1' })
  for (let t = 1; t <= 3; t++) {
    await s.append({ kind: 'turn/start', turn: t })
    await s.append({ kind: 'user/message', text: `问题 ${t}` })
    await s.append({
      kind: 'assistant/message',
      text: `回答 ${t}`,
      reasoning: '',
      toolCalls: [],
      ms: 5,
      finish: 'stop',
    })
    await s.append({ kind: 'turn/end', turn: t, reason: 'done' })
  }
  const sel = selectCompactionBoundary(s.events, { keepRecentTurns: 1 })
  assert.ok(sel)
  assert.equal(sel.coveredTurns, 2)

  await s.append({
    kind: 'compaction/summary',
    summary: '前两轮完成了调研。',
    throughSeq: sel.throughSeq,
    coveredTurns: sel.coveredTurns,
    beforeChars: sel.beforeChars,
    afterChars: 9,
    mode: 'manual',
  })

  const msgs = s.deriveMessages()
  assert.ok(msgs.some((m) => m.content.includes('[运行时上下文]')), '压缩后仍应保留最新的运行时上下文')
  assert.ok(msgs.some((m) => m.content.includes('前两轮完成了调研')), '摘要消息应进入模型历史')
  assert.ok(!msgs.some((m) => m.content === '问题 1'), '被覆盖的早期轮次不应再发给模型')
  assert.ok(msgs.some((m) => m.content === '问题 3'), '保留的最近一轮应原样在历史里')
})
