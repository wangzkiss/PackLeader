import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStickController, MAX_STICK_MS, STABLE_FRAMES } from '../ui-web/src/stick.ts'

/**
 * 「打开历史会话后滚到最后」的时序逻辑。
 * 这类"持续若干帧做某事、遇到条件就停"的代码靠点界面验证只能靠运气，
 * 所以把它抽成纯函数直接断言：谁让它停、停在什么时候、会不会跟用户抢。
 */

/** 可控的假时钟 + 假帧队列 */
function harness(opts: { heights?: number[]; items?: () => number } = {}) {
  let clock = 0
  let nextId = 1
  const queue = new Map<number, () => void>()
  let scrolls = 0
  let height = 0
  let frameIdx = 0
  const heights = opts.heights ?? []

  const ctrl = createStickController({
    frame: (cb) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    },
    cancelFrame: (id) => {
      queue.delete(id)
    },
    now: () => clock,
    scrollToBottom: () => {
      scrolls++
    },
    contentHeight: () => {
      // 有预设高度序列就按帧推进，模拟"历史轮次陆续到达、内容不断变高"
      if (heights.length > 0) height = heights[Math.min(frameIdx, heights.length - 1)] ?? height
      return height
    },
    itemCount: opts.items ?? (() => 3),
  })

  /** 跑一帧：每帧默认 16.7ms */
  const step = (dt = 16.7): void => {
    clock += dt
    frameIdx++
    const pending = [...queue.entries()]
    queue.clear()
    for (const [, cb] of pending) cb()
  }

  return {
    ctrl,
    step,
    scrolls: () => scrolls,
    setHeight: (h: number) => {
      height = h
    },
    pending: () => queue.size,
  }
}

test('stick: 开始后每帧都滚到底（历史轮次陆续到达也不会停在半路）', () => {
  // 高度在长：这正是打开历史会话时的情况——只滚一次就会停在老位置
  const h = harness({ heights: [100, 300, 600, 900, 1200] })
  h.ctrl.start()
  for (let i = 0; i < 5; i++) h.step()

  assert.equal(h.scrolls(), 5, '每一帧都要重新滚到底')
  assert.equal(h.ctrl.isSticking(), true, '高度还在变，不能提前停')
})

test('stick: 高度连续若干帧不变后自动停（内容长完了就不要再抢）', () => {
  const h = harness()
  h.setHeight(500)
  h.ctrl.start()

  // 第 1 帧把 lastH 从 -1 设成 500，之后每帧都算出"没变"
  for (let i = 0; i <= STABLE_FRAMES + 1; i++) h.step()

  assert.equal(h.ctrl.isSticking(), false, '高度稳定超过阈值后应当停')
  assert.equal(h.pending(), 0, '停掉后不能再留着帧回调')
})

test('stick: 用户一动手就停，且不再产生新的帧', () => {
  const h = harness({ heights: [100, 200, 300] })
  h.ctrl.start()
  h.step()
  h.step()
  const before = h.scrolls()

  h.ctrl.stop()
  assert.equal(h.ctrl.isSticking(), false)
  assert.equal(h.pending(), 0, '停掉后队列里不该还有回调')

  // 再推进时钟，不会继续滚
  h.step()
  h.step()
  assert.equal(h.scrolls(), before, '用户操作后不能再程序滚动')
})

test('stick: 内容还没到时只是等，不会把空内容判成"长完了"', () => {
  // 新会话 / 历史还没返回：itemCount 为 0
  let count = 0
  const h = harness({ items: () => count })
  h.ctrl.start()

  // 空内容跑满超过 STABLE_FRAMES 帧，仍然要继续等
  for (let i = 0; i < STABLE_FRAMES + 5; i++) h.step()
  assert.equal(h.ctrl.isSticking(), true, '没有内容时不能因为"高度没变"就停')

  // 内容到了：开始滚
  count = 4
  h.setHeight(800)
  const before = h.scrolls()
  h.step()
  assert.ok(h.scrolls() > before, '内容到达后应当立刻滚到底')
})

test('stick: 兜底超时，异常情况下不会一直抢滚动', () => {
  // 高度一直在变（模拟永远加载不完），靠超时收场
  let h2 = 0
  const h = harness({ items: () => 2 })
  h.ctrl.start()
  let frames = 0
  // 手动推进时间：每帧 100ms，直到超过上限
  while (h.ctrl.isSticking() && frames < 1000) {
    h2 += 100
    h.setHeight(h2) // 每帧都变，永远不会"稳定"
    h.step(100)
    frames++
  }
  assert.equal(h.ctrl.isSticking(), false, '超过兜底时长必须停')
  assert.ok(frames * 100 <= MAX_STICK_MS + 200, `应当在 ${MAX_STICK_MS}ms 左右停下，实际 ${frames * 100}ms`)
})

test('stick: 重复 start 会重新计时（换会话时语义要对）', () => {
  const h = harness()
  h.setHeight(100)
  h.ctrl.start()
  for (let i = 0; i < STABLE_FRAMES; i++) h.step()
  // 快到稳定阈值时切会话：应当重新开始，而不是立刻停
  h.ctrl.start()
  h.setHeight(200)
  h.step()
  assert.equal(h.ctrl.isSticking(), true, '重新 start 后应当继续贴底')
  assert.equal(h.pending() <= 1, true, '不该留下重复的帧回调')
})
