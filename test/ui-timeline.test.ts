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
