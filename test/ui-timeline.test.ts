import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ReadModel } from '../src/core/readmodel.ts'
import { Session } from '../src/core/session.ts'
import { buildDetailTimeline, buildLiveTimeline, buildSummaryTimeline } from '../ui-web/src/timeline.ts'
import type { LiveTurn, RawEvent, SessionTurn } from '../ui-web/src/types.ts'

test('ui-timeline: 实时执行中工具开始后，中间结论不会消失且保持因果顺序', () => {
  const live: LiveTurn = {
    turn: 1,
    userText: '排查慢查询',
    files: [],
    text: '正在查索引',
    reasoning: '先看 SQL 再看执行计划',
    tools: [
      { id: 'c1', name: 'read', summary: 'query.sql', status: 'ok', ok: true, ms: 5, step: 1 },
      { id: 'c2', name: 'shell', summary: 'explain', status: 'run', step: 2 },
    ],
    steps: [
      {
        n: 1,
        reasoning: '先读 query.sql',
        reasoningMs: 900,
        text: '第一步发现：WHERE 条件没有命中联合索引。',
        textDone: true,
        tools: [{ id: 'c1', name: 'read', summary: 'query.sql', status: 'ok', ok: true, ms: 5, step: 1 }],
      },
      {
        n: 2,
        reasoning: '再跑一下 EXPLAIN 验证扫描行数',
        reasoningMs: 700,
        text: '接下来运行 EXPLAIN 确认全表扫描范围。',
        textDone: true,
        tools: [{ id: 'c2', name: 'shell', summary: 'explain', status: 'run', step: 2 }],
      },
    ],
    verifies: [],
    memories: [],
    todo: [],
    status: 'running',
    ms: 0,
    step: 2,
    startedAt: Date.now() - 3000,
  }

  const model = buildLiveTimeline(live)
  assert.equal(model.stageCount, 2, '两步的中间结论都必须保留可见')
  assert.deepEqual(
    model.blocks.map((b) => b.kind),
    ['process', 'text', 'process', 'text', 'process'],
  )
  const texts = model.blocks.filter((b) => b.kind === 'text')
  assert.equal(texts[0]!.text, '第一步发现：WHERE 条件没有命中联合索引。')
  assert.equal(texts[0]!.isFinal, false)
  assert.equal(texts[1]!.text, '接下来运行 EXPLAIN 确认全表扫描范围。')
  assert.equal(texts[1]!.isFinal, false)

  // 最后一个正在跑工具的过程组应为 active
  const lastBlock = model.blocks[model.blocks.length - 1]!
  assert.equal(lastBlock.kind, 'process')
  if (lastBlock.kind === 'process') {
    assert.equal(lastBlock.active, true)
    assert.equal(lastBlock.toolRunning, 1)
  }
})

test('ui-timeline: 轮内自动压缩在读模型里落一条 notice 段（回看能看到），摘要与明细同一 id', async () => {
  // 以前自动压缩只是一闪而过的 toast，回看对话看不出这一轮压缩过；
  // 现在轮内 compaction/prune + compaction/summary 会投影成常驻的 notice 段。
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-ui-tl-notice-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'full', version: '0' })
  s.onAppend = (e) => db.onEvent(s, e)

  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '改一堆文件' })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '读文件',
    toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }],
    ms: 100,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/call', turn: 1, step: 1, call: { id: 'c1', name: 'read', args: { path: 'a.ts' } } })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'x', ms: 5 })
  await s.append({ kind: 'step/start', turn: 1, step: 2 })
  // 两条连续的 prune 要合并成一条提示
  await s.append({ kind: 'compaction/prune', targetSeq: 1, callId: 'c1', content: 'p', charsBefore: 100, charsAfter: 20 })
  await s.append({ kind: 'compaction/prune', targetSeq: 2, callId: 'c2', content: 'p', charsBefore: 100, charsAfter: 40 })
  await s.append({
    kind: 'compaction/summary',
    summary: '摘要',
    throughSeq: 5,
    coveredTurns: 3,
    beforeChars: 1000,
    afterChars: 20,
    mode: 'auto',
  })
  await s.append({
    kind: 'assistant/message',
    text: '结论',
    reasoning: '',
    toolCalls: [],
    ms: 50,
    finish: 'stop',
  })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const turnSummary = db.turns(s.id)[0]! as unknown as SessionTurn
  const notices = (turnSummary.segments ?? []).filter((seg) => seg.kind === 'notice')
  assert.equal(notices.length, 2, 'prune 合并成一条 + summary 一条')
  assert.match(notices[0]!.text, /已自动精简 2 条大工具输出（释放约 140 字符）/)
  assert.match(notices[1]!.text, /已自动压缩早期历史（约缩减 98%，覆盖 3 轮）/)

  const rawEvents = db.eventsOfTurn(s.id, 1).map((line) => JSON.parse(line) as RawEvent)
  const summaryModel = buildSummaryTimeline(turnSummary)
  const detailModel = buildDetailTimeline(rawEvents)
  assert.deepEqual(
    summaryModel.blocks.map((b) => `${b.kind}:${b.id}`),
    detailModel.blocks.map((b) => `${b.kind}:${b.id}`),
    'notice 段也要和明细模型同 id 同顺序',
  )
  const detailNotices = detailModel.blocks.filter((b) => b.kind === 'notice')
  assert.equal(detailNotices.length, 2)
  assert.equal(detailNotices[0]!.text, notices[0]!.text)

  db.close()
})

test('ui-timeline: 实时轮的 notices（运行中收到的自动压缩提示）会进时间线', () => {
  const live: LiveTurn = {
    turn: 1,
    userText: '干点活',
    files: [],
    text: '',
    reasoning: '想',
    tools: [],
    steps: [{ n: 1, reasoning: '想', reasoningMs: 10, text: '', tools: [] }],
    verifies: [],
    notices: [{ text: '上下文接近窗口上限，已自动压缩早期历史（约缩减 98%）', at: Date.now() }],
    memories: [],
    todo: [],
    status: 'running',
    ms: 0,
    step: 1,
    startedAt: Date.now() - 1000,
  }
  const model = buildLiveTimeline(live)
  const notice = model.blocks.find((b) => b.kind === 'notice')
  assert.ok(notice)
  assert.match(notice.text, /已自动压缩早期历史/)
})

test('ui-timeline: 手动 /compact 轮（没有 step/start）不额外生成 notice 段', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-ui-tl-manual-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'full', version: '0' })
  s.onAppend = (e) => db.onEvent(s, e)
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({
    kind: 'compaction/summary',
    summary: '摘要',
    throughSeq: 0,
    coveredTurns: 2,
    beforeChars: 1000,
    afterChars: 100,
    mode: 'manual',
  })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })
  const t = db.turns(s.id)[0]!
  assert.equal((t.segments ?? []).filter((seg) => seg.kind === 'notice').length, 0)
  assert.match(t.finalText, /已完成上下文压缩/)
  db.close()
})

test('ui-timeline: ReadModel 摘要分段与 history-turn 明细分段 ID 完全对齐，且组内保持思考/工具原序', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-ui-tl-'))
  const db = ReadModel.open(dataDir)
  assert.ok(db)
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'full', version: '0' })
  s.onAppend = (e) => db.onEvent(s, e)

  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '分析构建流程' })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({
    kind: 'assistant/message',
    text: '阶段发现一：package.json 有 web:build 脚本',
    reasoning: '先读 package.json',
    toolCalls: [{ id: 'c1', name: 'read', args: { path: 'package.json' } }],
    ms: 400,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/call', turn: 1, step: 1, call: { id: 'c1', name: 'read', args: { path: 'package.json' } } })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: '{}', ms: 6 })
  await s.append({ kind: 'step/start', turn: 1, step: 2 })
  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '再读 vite.config.ts',
    toolCalls: [{ id: 'c2', name: 'read', args: { path: 'ui-web/vite.config.ts' } }],
    ms: 350,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/call', turn: 1, step: 2, call: { id: 'c2', name: 'read', args: { path: 'ui-web/vite.config.ts' } } })
  await s.append({ kind: 'tool/result', callId: 'c2', name: 'read', ok: true, content: 'export default {}', ms: 7 })
  await s.append({ kind: 'step/start', turn: 1, step: 3 })
  await s.append({
    kind: 'assistant/message',
    text: '最终结论：构建分两步完成。',
    reasoning: '汇总输出',
    toolCalls: [],
    ms: 300,
    finish: 'stop',
  })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const turnSummary = db.turns(s.id)[0]! as unknown as SessionTurn
  const rawEvents = db.eventsOfTurn(s.id, 1).map((line) => JSON.parse(line) as RawEvent)

  const summaryModel = buildSummaryTimeline(turnSummary)
  const detailModel = buildDetailTimeline(rawEvents)

  assert.deepEqual(
    summaryModel.blocks.map((b) => `${b.kind}:${b.id}`),
    detailModel.blocks.map((b) => `${b.kind}:${b.id}`),
    '摘要模型与详情模型的块顺序和 ID 必须完全一致，点开过程组才不会跳动',
  )
  assert.equal(summaryModel.stageCount, 1)
  assert.equal(detailModel.stageCount, 1)

  // 中间过程组（p-2）内应严格保持：tool(c1) -> thought(step2) -> tool(c2) -> thought(step3)
  const midProc = detailModel.blocks[2]!
  assert.equal(midProc.kind, 'process')
  if (midProc.kind === 'process') {
    assert.deepEqual(
      midProc.entries.map((e) => e.kind),
      ['tool', 'thought', 'tool', 'thought'],
    )
  }

  db.close()
})
