import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isContinueUserText, mergeContinuedTurns } from '../ui-web/src/turnMerge.ts'
import type { SessionTurn } from '../ui-web/src/types.ts'

const mkTurn = (overrides: Partial<SessionTurn>): SessionTurn => ({
  turn: 1,
  startSeq: 1,
  endSeq: 10,
  status: 'done',
  userText: '原始任务',
  finalText: '',
  startedAt: 1000,
  endedAt: 2000,
  ms: 1000,
  steps: 1,
  toolCount: 0,
  tools: [],
  ...overrides,
})

describe('中断轮次与续跑轮次合并', () => {
  it('识别常见继续指令，不误判正常新提问', () => {
    assert.equal(isContinueUserText('继续完成刚才未完成的任务'), true)
    assert.equal(isContinueUserText('继续。'), true)
    assert.equal(isContinueUserText('继续执行！'), true)
    assert.equal(isContinueUserText('continue'), true)
    assert.equal(isContinueUserText('顺便把文档也改一下'), false)
  })

  it('将「中断轮 + 继续完成轮」合并为单一已完成轮次，累计耗时/步数/工具并清掉中断态', () => {
    const t1 = mkTurn({
      turn: 1,
      status: 'cancelled',
      userText: '将配置入库，进行下一步',
      ms: 186_000,
      steps: 18,
      toolCount: 29,
      tools: [{ name: 'dbx', ok: true, ms: 500 }],
      error: '用户中断',
      segments: [{ kind: 'text', id: 's1', step: 1, text: '阶段结论A', isFinal: true }],
    })
    const t2 = mkTurn({
      turn: 2,
      status: 'done',
      userText: '继续完成刚才未完成的任务',
      finalText: '已全部入库完成',
      ms: 22_000,
      steps: 2,
      toolCount: 2,
      tools: [{ name: 'read', ok: true, ms: 100 }],
      segments: [{ kind: 'text', id: 's1', step: 2, text: '已全部入库完成', isFinal: true }],
    })

    const merged = mergeContinuedTurns([t1, t2])
    assert.equal(merged.length, 1)
    assert.equal(merged[0]!.userText, '将配置入库，进行下一步')
    assert.equal(merged[0]!.status, 'done')
    assert.equal(merged[0]!.error, undefined)
    assert.equal(merged[0]!.ms, 208_000)
    assert.equal(merged[0]!.steps, 20)
    assert.equal(merged[0]!.toolCount, 31)
    assert.equal(merged[0]!.finalText, '已全部入库完成')
    assert.deepEqual(merged[0]!.mergedTurns, [1, 2])
    // 只有最后一段保留 isFinal
    const finals = (merged[0]!.segments ?? []).filter((s: { kind: string; isFinal?: boolean }) => s.kind === 'text' && s.isFinal)
    assert.equal(finals.length, 1)
    assert.equal(finals[0]!.kind === 'text' && finals[0]!.text, '已全部入库完成')
  })

  it('前序轮已正常完成时，后续「继续」不合并', () => {
    const t1 = mkTurn({ turn: 1, status: 'done', userText: '写第 1 章', finalText: '写完了' })
    const t2 = mkTurn({ turn: 2, status: 'done', userText: '继续', finalText: '第 2 章写完了' })
    const merged = mergeContinuedTurns([t1, t2])
    assert.equal(merged.length, 2)
  })
})
