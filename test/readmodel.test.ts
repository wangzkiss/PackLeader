import assert from 'node:assert/strict'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ReadModel } from '../src/core/readmodel.ts'
import { Session } from '../src/core/session.ts'

const meta = (cwd: string) => ({ cwd, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })

test('readmodel: 轮摘要、事件区间、增量追加', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-readmodel-'))
  const s = await Session.create(dataDir, meta(dataDir))
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '第一问' })
  await s.append({
    kind: 'assistant/message',
    text: '先看文件',
    reasoning: '想一下',
    toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }],
    ms: 10,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'x', ms: 4 })
  await s.append({ kind: 'turn/start', turn: 2 })
  await s.append({ kind: 'user/message', text: '第二问' })
  await s.append({ kind: 'assistant/message', text: '结论二', reasoning: '', toolCalls: [], ms: 5, finish: 'stop' })
  await s.append({ kind: 'turn/end', turn: 2, reason: 'done' })

  const db = ReadModel.open(dataDir)
  assert.ok(db)
  db.syncSession(s)

  const turns = db.turns(s.id)
  assert.equal(turns.length, 2)
  assert.equal(turns[0]!.turn, 1)
  assert.equal(turns[0]!.userText, '第一问')
  assert.equal(turns[0]!.finalText, '先看文件')
  assert.equal(turns[0]!.toolCount, 1)
  assert.equal(turns[0]!.tools[0]!.name, 'read')
  assert.equal(turns[0]!.status, 'running', '第 1 轮没有 turn/end，状态就是未收尾')
  assert.equal(turns[1]!.status, 'done')
  assert.equal(turns[1]!.finalText, '结论二')

  const events = db.eventsOfTurn(s.id, 2)
  assert.equal(events.length, 4, 'turn/start + user + assistant + turn/end')
  assert.equal(JSON.parse(events[0]!).kind, 'turn/start')
  assert.equal(JSON.parse(events[events.length - 1]!).kind, 'turn/end')

  // 增量：新事件追加后只多这一轮，已有的轮不重复
  await s.append({ kind: 'turn/start', turn: 3 })
  await s.append({ kind: 'user/message', text: '第三问' })
  await s.append({ kind: 'turn/end', turn: 3, reason: 'cancelled' })
  db.syncSession(s)
  const after = db.turns(s.id)
  assert.equal(after.length, 3)
  assert.equal(after[2]!.status, 'cancelled')
  assert.equal(db.eventsOfTurn(s.id, 3).length, 3)

  // 列表投影：有用户消息的会话可见，空会话不可见
  const empty = await Session.create(dataDir, meta(dataDir))
  db.syncMeta([{ id: s.id, title: s.title(), group: '', updatedAt: 1, turns: 3 }])
  const rows = db.listSessions()
  assert.ok(rows.some((r) => r.id === s.id))
  assert.ok(!rows.some((r) => r.id === empty.id))

  db.close()
  // 投影是旁路文件，不应影响唯一真相
  const files = await readdir(join(dataDir, 'sessions', s.id))
  assert.ok(files.includes('session.jsonl'))
})

test('readmodel: onAppend 增量维护（跑一轮时实时投影）', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-readmodel2-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, meta(dataDir))
  s.onAppend = (e) => db.onEvent(s, e)

  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '你好看一下' })
  await s.append({ kind: 'assistant/message', text: '看完了', reasoning: '', toolCalls: [], ms: 1, finish: 'stop' })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const turns = db.turns(s.id)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.status, 'done')
  assert.equal(turns[0]!.finalText, '看完了')
  assert.equal(turns[0]!.ms, Math.max(0, turns[0]!.endedAt - turns[0]!.startedAt))

  db.removeSession(s.id)
  assert.equal(db.turns(s.id).length, 0)
  assert.equal(db.listSessions().length, 0)
  db.close()
})

test('readmodel: 自动验证与中途插话不覆盖原提问，且保留附件与未收尾轮次', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-readmodel3-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, meta(dataDir))
  s.onAppend = (e) => db.onEvent(s, e)

  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({
    kind: 'user/message',
    text: '原始提问',
    files: [{ name: 'spec.png', path: '/tmp/spec.png', mime: 'image/png', bytes: 123, kind: 'image' }],
  })
  // 中途插话 + 自动验证回灌，都不应该覆盖 userText
  await s.append({ kind: 'user/message', text: '顺便补一句' })
  await s.append({ kind: 'user/message', text: '[自动验证] 测试失败，请修复' })
  await s.append({ kind: 'assistant/message', text: '正在处理', reasoning: '', toolCalls: [], ms: 3, finish: 'stop' })

  // 没有 turn/end（模拟崩溃或运行中切回），syncSession 也必须把这轮补进 turns
  db.syncSession(s)
  const turns = db.turns(s.id)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.userText, '原始提问')
  assert.equal(turns[0]!.files?.length, 1)
  assert.equal(turns[0]!.files?.[0]?.name, 'spec.png')
  assert.equal(turns[0]!.status, 'running')
  assert.equal(turns[0]!.finalText, '正在处理')
  db.close()
})