import test from 'node:test'
import assert from 'node:assert/strict'
import { EVAL_CASES } from '../evals/cases.ts'
import { renderEvalMarkdown, runEvalSuite } from '../evals/runner.ts'
import { FAST_CLIENT_COMMANDS, KNOWN_CLIENT_COMMANDS, isKnownClientCommand } from '../src/shared/protocol.ts'

test('eval-harness: 25 个标准化基准任务全量通过且 Markdown/基线对比渲染正常', async () => {
  assert.equal(EVAL_CASES.length, 25)
  const report = await runEvalSuite()
  assert.equal(report.total, 25)
  assert.equal(report.failed, 0, `存在失败用例：${report.results.filter((r) => !r.passed).map((r) => `${r.id}:${r.detail}`).join('; ')}`)
  assert.equal(report.passRate, 100)

  const md = renderEvalMarkdown(report, report)
  assert.match(md, /PackLeader Agent 评测基准报告/)
  assert.match(md, /25\/25 \(100%\)/)
  assert.match(md, /基线 100%/)
})

test('shared-protocol: FAST_CLIENT_COMMANDS 全部属于 KNOWN_CLIENT_COMMANDS', () => {
  assert.ok(KNOWN_CLIENT_COMMANDS.length >= 70)
  for (const cmd of FAST_CLIENT_COMMANDS) {
    assert.equal(isKnownClientCommand(cmd), true, `快速命令 ${cmd} 必须在 KNOWN_CLIENT_COMMANDS 中注册`)
  }
  assert.equal(isKnownClientCommand('not-a-real-cmd'), false)
})
