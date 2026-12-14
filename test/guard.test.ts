import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RepeatToolGuard, callSignature, canonicalJson } from '../src/core/guard.ts'

test('guard: canonicalJson 对键序不同的对象产出一致签名', () => {
  assert.equal(canonicalJson({ b: 2, a: { y: 1, x: 0 } }), canonicalJson({ a: { x: 0, y: 1 }, b: 2 }))
  assert.equal(callSignature('read', { path: 'a.ts', offset: 1 }), callSignature('read', { offset: 1, path: 'a.ts' }))
})

test('guard: 连续相同调用在 3 / 5 次触发建议性提醒，换参数或 reset 后清零', () => {
  const g = new RepeatToolGuard({ thresholds: [3, 5], exclude: ['todo_write'] })
  assert.equal(g.observe('read', { path: 'a.ts', offset: 1 }).reminder, undefined)
  assert.equal(g.observe('read', { offset: 1, path: 'a.ts' }).reminder, undefined)
  // todo_write 豁免：既不计数也不打断已有重复链
  assert.equal(g.observe('todo_write', { items: [] }).count, 0)

  const third = g.observe('read', { path: 'a.ts', offset: 1 })
  assert.equal(third.count, 3)
  assert.match(third.reminder ?? '', /连续 3 次/)

  assert.equal(g.observe('read', { path: 'a.ts', offset: 1 }).reminder, undefined)
  const fifth = g.observe('read', { path: 'a.ts', offset: 1 })
  assert.equal(fifth.count, 5)
  assert.match(fifth.reminder ?? '', /连续 5 次/)
  assert.match(fifth.reminder ?? '', /a\.ts/)

  // 换参数或新用户消息 reset 后计数归零
  g.reset()
  const afterReset = g.observe('read', { path: 'a.ts', offset: 1 })
  assert.equal(afterReset.count, 1)
  assert.equal(afterReset.reminder, undefined)
})

test('guard: 周期性循环打转（A→B→C→A→B→C）也能在窗口内触发护栏提醒', () => {
  const g = new RepeatToolGuard({ thresholds: [3, 5], windowSize: 20 })
  for (let round = 1; round <= 2; round++) {
    assert.equal(g.observe('archery', { sql: 'SELECT 1' }).reminder, undefined)
    assert.equal(g.observe('archery', { sql: 'SELECT 2' }).reminder, undefined)
    assert.equal(g.observe('archery', { sql: 'SELECT 3' }).reminder, undefined)
  }
  const r3 = g.observe('archery', { sql: 'SELECT 1' })
  assert.equal(r3.count, 3)
  assert.match(r3.reminder ?? '', /第 3 次/)
  assert.match(r3.reminder ?? '', /循环重复/)

  // 继续打转到第 5 次，带参数预览和强提醒
  g.observe('archery', { sql: 'SELECT 2' })
  g.observe('archery', { sql: 'SELECT 1' }) // 第 4 次
  g.observe('archery', { sql: 'SELECT 2' })
  const r5 = g.observe('archery', { sql: 'SELECT 1' }) // 第 5 次
  assert.equal(r5.count, 5)
  assert.match(r5.reminder ?? '', /第 5 次/)
  assert.match(r5.reminder ?? '', /SELECT 1/)
})
