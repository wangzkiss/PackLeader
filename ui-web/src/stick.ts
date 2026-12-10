/**
 * 「打开会话后贴到底部」的控制器。
 *
 * 为什么不只滚一次：历史轮次的正文是按需拉的（history-turn），每轮到达都会把内容顶高。
 * 滚一次就会停在半路——用户看到的还是老内容，以为"没跳到最新"。
 * 所以在内容长完之前持续贴底，遇到下面任一情况就停：
 *   1. 高度连续若干帧不变（长完了）
 *   2. 用户主动操作（滚轮/拖动/触摸）——不能跟用户抢方向盘
 *   3. 兜底超时，避免异常情况下一直抢
 *
 * 抽成纯函数（自己不带 DOM/React）是为了能直接断言时序行为：
 * 这类"持续一段时间内做某事"的逻辑靠点界面验证只能靠运气。
 */

/** 高度连续这么多帧不变就认为长完了 */
export const STABLE_FRAMES = 18
/** 兜底上限：超过这么久还在等，就不再抢滚动 */
export const MAX_STICK_MS = 4000

export interface StickDeps {
  /** 下一帧（真实实现传 requestAnimationFrame） */
  frame(cb: () => void): number
  cancelFrame(id: number): void
  now(): number
  /** 滚到底 */
  scrollToBottom(): void
  /** 当前内容高度，用来判断"还在长"还是"长完了" */
  contentHeight(): number
  /** 当前有多少条可滚动项；0 表示内容还没到，先别动 */
  itemCount(): number
}

export interface StickController {
  /** 开始贴底；重复调用会重新计时 */
  start(): void
  /** 停止贴底（用户一动手就调它） */
  stop(): void
  isSticking(): boolean
}

export function createStickController(deps: StickDeps): StickController {
  let on = false
  let handle = 0
  let t0 = 0
  let lastH = -1
  let stable = 0

  const stop = (): void => {
    on = false
    if (handle) deps.cancelFrame(handle)
    handle = 0
  }

  const tick = (): void => {
    if (!on) {
      handle = 0
      return
    }
    // 内容还没到（新会话 / 历史还没返回）：继续等，但不能把这段算进"稳定帧"，
    // 否则一个空会话会立刻被判成长完了
    if (deps.itemCount() > 0) {
      deps.scrollToBottom()
      const h = deps.contentHeight()
      if (h === lastH) {
        stable++
      } else {
        stable = 0
        lastH = h
      }
      if (stable > STABLE_FRAMES) {
        stop()
        return
      }
    }
    if (deps.now() - t0 > MAX_STICK_MS) {
      stop()
      return
    }
    handle = deps.frame(tick)
  }

  const start = (): void => {
    if (handle) deps.cancelFrame(handle)
    on = true
    handle = 0
    t0 = deps.now()
    lastH = -1
    stable = 0
    handle = deps.frame(tick)
  }

  return { start, stop, isSticking: () => on }
}
