import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSubagentTool, SUBAGENT_MAX_DEPTH } from '../src/tools/subagent.ts'

const ctx = { root: process.cwd(), spillDir: '', maxOutputBytes: 1 << 20, sessionId: 's-parent' } as never

test('subagent: 透传 prompt/label/maxSteps，正文带头部与结论', async () => {
  const seen: { prompt: string; label?: string; maxSteps?: number; sessionId?: string }[] = []
  const tool = createSubagentTool(async (req) => {
    seen.push({ prompt: req.prompt, label: req.label, maxSteps: req.maxSteps, sessionId: req.sessionId })
    return { ok: true, text: '最终结论', steps: 3, ms: 1500 }
  })
  const r = await tool.run(ctx, { prompt: '查一下 X', label: '调研', max_steps: 5 })
  assert.equal(r.exitCode, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.prompt, '查一下 X')
  assert.equal(seen[0]!.label, '调研')
  assert.equal(seen[0]!.maxSteps, 5)
  // 子会话要沿用父会话的供应商/模型：多会话并发时得知道是谁发起的
  assert.equal(seen[0]!.sessionId, 's-parent')
  assert.match(r.content, /\[subagent 调研\] 完成 3 步 1\.5s/)
  assert.match(r.content, /最终结论/)
})

test('subagent: 空 prompt 与失败结果都有可读回执', async () => {
  const tool = createSubagentTool(async () => ({ ok: false, text: '', error: '炸了' }))
  const empty = await tool.run(ctx, { prompt: '   ' })
  assert.equal(empty.exitCode, 2)
  const failed = await tool.run(ctx, { prompt: '做点什么' })
  assert.equal(failed.exitCode, 1)
  assert.match(failed.content, /\[subagent 子任务\] 失败/)
  assert.match(failed.content, /\[错误\] 炸了/)
})

test('subagent: 抛异常被兜成失败结果，且不泄漏嵌套计数', async () => {
  const tool = createSubagentTool(async () => {
    throw new Error('runner 崩了')
  })
  const r = await tool.run(ctx, { prompt: '任务' })
  assert.equal(r.exitCode, 1)
  assert.match(r.content, /运行出错：runner 崩了/)
  // 计数用 AsyncLocalStorage：出错后同一层还能正常再调
  const ok = createSubagentTool(async () => ({ ok: true, text: 'ok' }))
  assert.equal((await ok.run(ctx, { prompt: 'x' })).exitCode, 0)
})

test('subagent: 自递归到上限后被拒（嵌套层数受控）', async () => {
  let tool!: ReturnType<typeof createSubagentTool>
  const runner = async (req: { prompt: string }) => {
    const inner = await tool.run(ctx, { prompt: req.prompt })
    return { ok: true, text: inner.content }
  }
  tool = createSubagentTool(runner as never)
  // 第 1 层调用能跑；内部再套到第 SUBAGENT_MAX_DEPTH 层时才被拒
  const r = await tool.run(ctx, { prompt: '递归' })
  assert.equal(r.exitCode, 0)
  assert.match(r.content, new RegExp(`嵌套已达上限（${SUBAGENT_MAX_DEPTH} 层）`))
})
