import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TerminalApprover } from '../src/tui/approval.ts'
import { decideInterrupt } from '../src/core/interrupt.ts'
import type { ApprovalRequest } from '../src/core/approval.ts'

/**
 * Ctrl+C 在终端里的两条破坏点：
 *  1. 审批卡正等输入时按 Ctrl+C —— 必须立刻结束这一轮，不能等到用户随便敲个回车
 *  2. 中断后再审批 —— 已经是 aborted 状态，不该再弹卡片
 * 这里只测 TerminalApprover 的这部分（loop 层的 turn/end reason=cancelled 由
 * background-turn / switch-session 的 e2e 覆盖）。
 */

const req: ApprovalRequest = {
  reqId: 'r1',
  tool: 'write',
  reason: 'write 需要写权限',
  detail: 'D:/proj/a.txt',
}

/**
 * 卡片内容走注入的 out，不碰全局 stdout。
 * （早先版本在测试里劫持 process.stdout.write，与并发测试抢同一个流，
 *  把 test runner 的 TAP 输出也吞了，表现为"6 pass 但 exit 1"。）
 */
const quiet = { out: () => {} }

test('中断决策：跑任务时中断，空闲时退出，已中断再按就退出', () => {
  // 跑着且没中断过 → 中断（这是唯一不该退出的情况）
  assert.equal(decideInterrupt({ busy: true, aborted: false }), 'abort')
  // 空闲 → 退出，和普通 CLI 一致
  assert.equal(decideInterrupt({ busy: false, aborted: false }), 'exit')
  // 已经中断过又按一次 → 真想走，退出
  assert.equal(decideInterrupt({ busy: true, aborted: true }), 'exit')
  assert.equal(decideInterrupt({ busy: false, aborted: true }), 'exit')
})

test('审批中按 Ctrl+C：立刻返回 cancelled，不等用户敲回车', async () => {
  const ac = new AbortController()
  // 永不 resolve：模拟用户没敲任何键
  const approver = new TerminalApprover(() => new Promise<string | null>(() => {}), {
    signal: () => ac.signal,
    ...quiet,
  })

  const pending = approver.ask(req)
  setTimeout(() => ac.abort(), 20)
  assert.equal(await pending, 'cancelled')
})

test('已经是 aborted 状态：直接 cancelled，连卡片都不弹', async () => {
  const ac = new AbortController()
  ac.abort()
  let asked = 0
  const approver = new TerminalApprover(
    () => {
      asked++
      return new Promise<string | null>(() => {})
    },
    { signal: () => ac.signal, ...quiet },
  )

  assert.equal(await approver.ask(req), 'cancelled')
  assert.equal(asked, 0, 'aborted 之后不该再去问用户')
})

test('没给 signal 时行为不变（回归）', async () => {
  const approver = new TerminalApprover(async () => 'y', quiet)
  assert.equal(await approver.ask(req), 'allowed-once')
})

test('空回车仍然是拒绝，不会被误当成中断（回归）', async () => {
  const ac = new AbortController()
  const approver = new TerminalApprover(async () => '', { signal: () => ac.signal, ...quiet })
  // denied 与 cancelled 是两种语义：前者"我不同意"，后者"这一轮作废"
  assert.equal(await approver.ask(req), 'denied')
})

test('输入结束（EOF）按拒绝处理（回归）', async () => {
  const ac = new AbortController()
  const approver = new TerminalApprover(async () => null, { signal: () => ac.signal, ...quiet })
  assert.equal(await approver.ask(req), 'denied')
})

test('中断后 controller 随轮次重建：新一轮不再受影响', async () => {
  // 模拟 cli.ts 每轮新建 controller：signal 用函数取，abort 只影响当时那一轮
  let ac = new AbortController()
  const approver = new TerminalApprover(async () => 'y', { signal: () => ac.signal, ...quiet })

  assert.equal(await approver.ask(req), 'allowed-once')

  ac.abort()
  assert.equal(await approver.ask(req), 'cancelled')

  // 下一轮换了新 controller，必须恢复正常
  ac = new AbortController()
  assert.equal(await approver.ask(req), 'allowed-once')
})
