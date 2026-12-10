/**
 * Ctrl+C 该做什么——把这条判断单独拎出来，因为它是"误退出代价最大"的一处。
 *
 * 终端里的 Ctrl+C 有两种完全不同的期望：
 *  - 正在跑任务时：打断当前轮，回到提示符（模型跑几十秒是常态，误按一次不该丢掉会话）
 *  - 空闲时：退出（和所有 CLI 一样）
 *
 * 被打断之后立刻又按一次：说明用户是真的想走，那就退。
 * 抽成纯函数是为了能直接断言，不用起进程、不用模拟终端信号。
 */

export type InterruptAction = 'abort' | 'exit'

export interface InterruptState {
  /** 当前是否有轮次在跑 */
  busy: boolean
  /** 当前轮的中断信号是否已经 abort 过（＝已经按过一次了） */
  aborted: boolean
}

export function decideInterrupt(state: InterruptState): InterruptAction {
  // 只有在"正在跑且还没中断过"时才中断；其余一律退出：
  // 空闲时按要能退出，已经中断过再按说明是真想退出。
  return state.busy && !state.aborted ? 'abort' : 'exit'
}
