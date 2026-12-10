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

test('readmodel: FTS5 全文搜索与 Session.fork 分叉', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-readmodel-fts-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s1 = await Session.create(dataDir, meta(dataDir))
  s1.onAppend = (e) => db.onEvent(s1, e)
  await s1.append({ kind: 'turn/start', turn: 1 })
  await s1.append({ kind: 'user/message', text: '排查 WebView2 登录超时故障' })
  await s1.append({ kind: 'assistant/message', text: '已定位到重定向循环', reasoning: '', toolCalls: [], ms: 2, finish: 'stop' })
  await s1.append({ kind: 'turn/end', turn: 1, reason: 'done' })
  await s1.append({ kind: 'turn/start', turn: 2 })
  await s1.append({ kind: 'user/message', text: '再改一下按钮样式' })
  await s1.append({ kind: 'assistant/message', text: '样式已调好', reasoning: '', toolCalls: [], ms: 2, finish: 'stop' })
  await s1.append({ kind: 'turn/end', turn: 2, reason: 'done' })

  // 中文 ≥3 字走 FTS5 trigram
  const hitZh = db.searchSessions('重定向循环')
  assert.equal(hitZh.length, 1)
  assert.equal(hitZh[0]!.id, s1.id)
  assert.equal(hitZh[0]!.matchedTurn, 1)
  assert.match(hitZh[0]!.snippet, /重定向循环/)

  // 短词（2 字）退回 LIKE 也能命中
  const hitShort = db.searchSessions('超时')
  assert.equal(hitShort.length, 1)
  assert.equal(hitShort[0]!.id, s1.id)

  // 从第 1 轮分叉：新会话只含第 1 轮，原会话不受影响
  const forked = await Session.fork(dataDir, s1.id, 1)
  assert.notEqual(forked.id, s1.id)
  assert.equal(forked.meta.parentSession, s1.id)
  assert.equal(forked.meta.forkedFromTurn, 1)
  db.syncSession(forked)
  assert.equal(db.turns(forked.id).length, 1)
  assert.equal(db.turns(s1.id).length, 2, '原会话仍完整保留 2 轮')
  db.close()
})

test('readmodel: 分段交错投影保留中间结论、插话与过程组，并支持全文搜索中间结论', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-readmodel-seg-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, meta(dataDir))
  s.onAppend = (e) => db.onEvent(s, e)

  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '排查登录 502' })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({
    kind: 'assistant/message',
    text: '第一阶段结论：auth.ts 缺少并发锁',
    reasoning: '先读一下 auth.ts',
    toolCalls: [{ id: 'c1', name: 'read', args: { path: 'src/auth.ts' } }],
    ms: 1200,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/call', turn: 1, step: 1, call: { id: 'c1', name: 'read', args: { path: 'src/auth.ts' } } })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'code', ms: 15 })
  await s.append({ kind: 'step/start', turn: 1, step: 2 })
  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '继续 grep 调用方',
    toolCalls: [{ id: 'c2', name: 'grep', args: { pattern: 'refreshToken' } }],
    ms: 800,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/call', turn: 1, step: 2, call: { id: 'c2', name: 'grep', args: { pattern: 'refreshToken' } } })
  await s.append({ kind: 'tool/result', callId: 'c2', name: 'grep', ok: true, content: 'hit', ms: 20 })
  await s.append({ kind: 'user/message', text: '顺便看下网关重试配置' })
  await s.append({ kind: 'step/start', turn: 1, step: 3 })
  await s.append({
    kind: 'assistant/message',
    text: '最终修复完成：已加锁并验证通过',
    reasoning: '整理最终结论',
    toolCalls: [],
    ms: 500,
    finish: 'stop',
  })
  await s.append({ kind: 'verify/end', turn: 1, round: 1, label: 'npm test', ok: true, exitCode: 0, ms: 900, output: 'ok', timedOut: false })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const turns = db.turns(s.id)
  assert.equal(turns.length, 1)
  const segs = turns[0]!.segments ?? []
  // 预期顺序：process(思考1) -> text(第一阶段结论) -> process(c1 + 思考2 + c2) -> interjection(插话) -> process(思考3) -> text(最终结论, isFinal) -> process(verify)
  assert.deepEqual(
    segs.map((x) => x.kind),
    ['process', 'text', 'process', 'interjection', 'process', 'text', 'process'],
  )
  const stage = segs[1]!
  assert.equal(stage.kind, 'text')
  assert.equal(stage.text, '第一阶段结论：auth.ts 缺少并发锁')
  assert.ok(!stage.isFinal, '中间阶段结论不应标为 isFinal')

  const midProc = segs[2]!
  assert.equal(midProc.kind, 'process')
  assert.equal(midProc.toolCount, 2, '相邻两步工具应聚合到同一个过程组且不重复计数')
  assert.equal(midProc.thoughtCount, 1)

  const inj = segs[3]!
  assert.equal(inj.kind, 'interjection')
  assert.equal(inj.text, '顺便看下网关重试配置')

  const finalSeg = segs[5]!
  assert.equal(finalSeg.kind, 'text')
  assert.equal(finalSeg.isFinal, true)

  // 搜索中间结论关键词（而非 finalText）也要命中
  const hits = db.searchSessions('缺少并发锁')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.id, s.id)
  assert.match(hits[0]!.snippet, /缺少并发锁/)

  db.close()
})