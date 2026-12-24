import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit } from '../src/core/audit.ts'
import { Session } from '../src/core/session.ts'
import {
  buildAgyArgs,
  parseAgyConversationsOutput,
  parseAgyLoginStatus,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  runAgyTurn,
} from '../src/llm/agy-cli.ts'
import { resolveApiStyle } from '../src/llm/openai.ts'
import { findTurnRunner } from '../src/llm/runner.ts'

test('agy-cli: parseAgyLoginStatus 解析官方登录账号与认证方式', () => {
  assert.deepEqual(parseAgyLoginStatus('Signed in as wangzwkiss@gmail.com (Google OAuth).\n'), {
    signedIn: true,
    account: 'wangzwkiss@gmail.com',
    authMethod: 'Google OAuth',
  })
  assert.deepEqual(parseAgyLoginStatus('Not signed in'), {
    signedIn: false,
    account: '',
    authMethod: '',
  })
})

test('agy-cli: parseAgyModelsOutput 正确解析 TAB 分隔的模型列表', () => {
  const raw = [
    'Fetching available models...',
    'gemini-4-neon-medium\tGemini Neon (Medium)',
    'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  ].join('\n')
  const list = parseAgyModelsOutput(raw)
  assert.equal(list.length, 3)
  assert.deepEqual(list[0], { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' })
  assert.deepEqual(list[2], { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' })
})

test('agy-cli: parseAgyUsageOutput 正确按分组聚合 5 小时与每周额度', () => {
  const raw = [
    'Gemini Models\tWeekly Limit Remaining\t54%\t2026-12-29T06:28:28Z',
    'Gemini Models\tFive Hour Limit Remaining\t58%\t2026-12-24T11:40:19Z',
    'Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-26T09:09:11Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
  ].join('\n')
  const groups = parseAgyUsageOutput(raw)
  assert.equal(groups.length, 2)
  assert.equal(groups[0]?.group, 'Gemini Models')
  assert.deepEqual(groups[0]?.fiveHour, { remainingPct: 58, resetAt: '2026-12-24T11:40:19Z' })
  assert.deepEqual(groups[0]?.weekly, { remainingPct: 54, resetAt: '2026-12-29T06:28:28Z' })
  assert.equal(groups[1]?.fiveHour?.remainingPct, 100)
})

test('agy-cli: parseAgyConversationsOutput 解析历史会话列表', () => {
  const raw = [
    'Saved conversations: 2 (total 3.6 MB)',
    'ID                                    SIZE      MODIFIED          STATUS  TITLE',
    '576ec542-0054-4eb5-b190-2f32441edd8d  2.5 MB    2026-12-23 19:22  idle    实现播放速度可选择功能',
  ].join('\n')
  const list = parseAgyConversationsOutput(raw)
  assert.equal(list.length, 1)
  assert.equal(list[0]?.id, '576ec542-0054-4eb5-b190-2f32441edd8d')
  assert.equal(list[0]?.title, '实现播放速度可选择功能')
})

test('agy-cli: buildAgyArgs 正确映射权限档、思考深度、resume 与协议识别', () => {
  assert.equal(resolveApiStyle('agy://local'), 'agy-cli')
  assert.ok(findTurnRunner('agy-cli'), 'agy-cli TurnRunner 应已注册')

  const ro = buildAgyArgs({ model: 'gemini-4-neon-medium', mode: 'read-only', reasoning: 'high', prompt: 'hi' })
  assert.ok(ro.includes('--mode') && ro.includes('plan') && ro.includes('--sandbox'))
  assert.ok(ro.includes('--effort') && ro.includes('high'))
  assert.ok(ro.includes('--print=hi'))

  const full = buildAgyArgs({
    model: 'gemini-4-neon-medium',
    mode: 'full',
    conversationId: 'conv-123',
    prompt: 'next',
  })
  assert.ok(full.includes('--dangerously-skip-permissions'))
  assert.ok(full.includes('--resume') && full.includes('conv-123'))
})

test('agy-cli: runAgyTurn 完整解析 stream-json 事件流（含 tool_info 参数/输出与多步推进）并持久化 agyConversationId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-test-'))
  const fakeScript = join(dir, 'fake-agy.mjs')
  await writeFile(
    fakeScript,
    [
      'const events = [',
      '  { event: "init", conversation_id: "agy-conv-999", init: { model: "gemini-4-hydrogen-low" } },',
      '  { event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", duration_seconds: 1.2, usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 40, cache_read_tokens: 0 } } },',
      '  { event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "E:\\\\demo\\\\package.json", StartLine: 1, EndLine: 3 } } } },',
      '  { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", duration_seconds: 0.25, tool_info: { name: "read_file", parameters: { Path: "E:\\\\demo\\\\package.json", StartLine: 1, EndLine: 3 }, output: "40 lines, 1599 bytes" } } },',
      '  { event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "你好" } },',
      '  { event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "世界", usage: { input_tokens: 1200, output_tokens: 15, cache_read_tokens: 800 } } },',
      '  { event: "result", result: { conversation_id: "agy-conv-999", status: "SUCCESS", response: "你好世界" } },',
      ']',
      'for (const e of events) process.stdout.write(JSON.stringify(e) + "\\n")',
    ].join('\n'),
    'utf8',
  )

  const session = await Session.create(dir, {
    cwd: dir,
    model: 'gemini-4-hydrogen-low',
    baseURL: 'agy://local',
    mode: 'guarded',
    version: 'test',
  })
  const audit = await Audit.open(join(dir, 'audit.db'))
  let streamedText = ''
  let streamedThink = ''
  const seenToolStarts: Array<{ name: string; args: Record<string, unknown> }> = []
  const seenToolEnds: Array<{ name: string; content: string; ms: number }> = []
  try {
    const res = await runAgyTurn(
      {
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'guarded',
        model: 'gemini-4-hydrogen-low',
        commandOverride: { command: process.execPath, prefixArgs: [fakeScript] },
        renderer: {
          onText: (c) => { streamedText += c },
          onReasoning: (c) => { streamedThink += c },
          onToolStart: (c) => { seenToolStarts.push({ name: c.name, args: c.args }) },
          onToolEnd: (c, r) => { seenToolEnds.push({ name: c.name, content: r.content, ms: r.ms }) },
        },
      },
      '打个招呼',
    )
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '你好世界')
    assert.equal(streamedText, '你好世界')
    assert.match(streamedThink, /思考 40 tokens/)
    assert.equal(seenToolStarts.length, 1)
    assert.equal(seenToolStarts[0]?.args.Path, 'E:\\demo\\package.json')
    assert.equal(seenToolEnds[0]?.content, '40 lines, 1599 bytes')
    assert.equal(seenToolEnds[0]?.ms, 250)
    assert.equal(session.meta.agyConversationId, 'agy-conv-999')
  } finally {
    audit.close()
  }
})
