import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit } from '../src/core/audit.ts'
import { Session } from '../src/core/session.ts'
import { loadSettings, saveSettings } from '../src/core/settings.ts'
import type { PendingInsert } from '../src/core/loop.ts'
import {
  agyAcpModeId,
  buildAgyAcpArgs,
  classifyAgyFatalReply,
  extractAcpToolOutput,
  groupAcpReplayUpdates,
  mapDecisionToAcpOutcome,
  runAgyAcpTurn,
} from '../src/llm/agy-acp.ts'
import { getAgyModelFamily } from '../src/shared/protocol.ts'
import {
  buildAgyArgs,
  modelHasEffortSuffix,
  parseAgyConversationsOutput,
  parseAgyLoginStatus,
  parseAgyModelsOutput,
  parseAgyServerStatus,
  parseAgyUsageOutput,
  replayAgyConversation,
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

test('agy-cli: parseAgyServerStatus 解析完整服务状态与 binary skew 更新提示', () => {
  const raw = [
    'Status: running',
    'PID: 34488',
    'Address: http://127.0.0.1:64647',
    'Version: 1.6.3',
    'Auth: ok',
    'Update: available (updated binary installed on disk; run `agy.exe server restart`)',
    'Active turns: 2',
  ].join('\n')
  const info = parseAgyServerStatus(raw)
  assert.equal(info.running, true)
  assert.equal(info.status, 'running')
  assert.equal(info.version, '1.6.3')
  assert.equal(info.auth, 'ok')
  assert.equal(info.activeTurns, 2)
  assert.equal(info.updateAvailable, true)
  assert.match(info.updateHint ?? '', /server restart/)
})

test('agy-cli: buildAgyArgs 正确映射权限档、思考深度去重、超时、resume 与协议识别', () => {
  assert.equal(resolveApiStyle('agy://local'), 'agy-cli')
  assert.ok(findTurnRunner('agy-cli'), 'agy-cli TurnRunner 应已注册')

  assert.equal(modelHasEffortSuffix('gemini-4-neon-medium'), true)
  assert.equal(modelHasEffortSuffix('gemini-4-neon-xhigh'), true)
  assert.equal(modelHasEffortSuffix('gemini-pro-orchestrator-neon'), false)

  // 模型 ID 已含思考等级后缀时，不再重复传 --effort 避免冲突
  const withSuffix = buildAgyArgs({
    model: 'gemini-4-neon-medium',
    mode: 'read-only',
    reasoning: 'high',
    printTimeoutSecs: 300,
    prompt: 'hi',
  })
  assert.ok(withSuffix.includes('--mode') && withSuffix.includes('plan') && withSuffix.includes('--sandbox'))
  assert.equal(withSuffix.includes('--effort'), false)
  assert.ok(withSuffix.includes('--print-timeout') && withSuffix.includes('300s'))
  assert.ok(withSuffix.includes('--print=hi'))

  // 模型 ID 不含思考等级后缀时，透传 --effort
  const noSuffix = buildAgyArgs({
    model: 'gemini-pro-orchestrator-neon',
    mode: 'guarded',
    reasoning: 'high',
    prompt: 'hi',
  })
  assert.ok(noSuffix.includes('--effort') && noSuffix.includes('high'))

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
  const seenUsages: Array<{ prompt: number; completion: number; cacheRead?: number }> = []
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
          onUsage: (u) => { seenUsages.push(u) },
          onToolStart: (c) => { seenToolStarts.push({ name: c.name, args: c.args }) },
          onToolEnd: (c, r) => { seenToolEnds.push({ name: c.name, content: r.content, ms: r.ms }) },
        },
      },
      '打个招呼',
    )
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '你好世界')
    assert.equal(res.steps, 2)
    assert.equal(res.toolCalls, 1)
    assert.equal(streamedText, '你好世界')
    assert.match(streamedThink, /思考 40 tokens/)
    assert.equal(seenToolStarts.length, 1)
    assert.equal(seenToolStarts[0]?.args.Path, 'E:\\demo\\package.json')
    assert.equal(seenToolEnds[0]?.content, '40 lines, 1599 bytes')
    assert.equal(seenToolEnds[0]?.ms, 250)
    // 多步输出 token 应累计（50 + 15 = 65），输入 token 取最新上下文（1200）
    const lastUsage = seenUsages.at(-1)
    assert.equal(lastUsage?.prompt, 1200)
    assert.equal(lastUsage?.completion, 65)
    assert.equal(lastUsage?.cacheRead, 800)
    assert.equal(session.meta.agyConversationId, 'agy-conv-999')
  } finally {
    audit.close()
  }
})

test('agy-cli: 进程异常退出时自动收尾残留 activeTools，防止工具卡片永久卡住', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-abort-'))
  const fakeScript = join(dir, 'fake-agy-crash.mjs')
  await writeFile(
    fakeScript,
    [
      'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } } } }) + "\\n")',
      'process.exit(1)',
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
  const endedTools: Array<{ name: string; ok: boolean; content: string }> = []
  try {
    await assert.rejects(
      () =>
        runAgyTurn(
          {
            dataDir: dir,
            cwd: dir,
            session,
            audit,
            mode: 'guarded',
            model: 'gemini-4-hydrogen-low',
            commandOverride: { command: process.execPath, prefixArgs: [fakeScript] },
            renderer: {
              onToolEnd: (c, r) => {
                endedTools.push({ name: c.name, ok: r.ok, content: r.content })
              },
            },
          },
          '跑个命令',
        ),
      /退出码 1/,
    )
    assert.equal(endedTools.length, 1)
    assert.equal(endedTools[0]?.name, 'run_command')
    assert.equal(endedTools[0]?.ok, false)
    assert.match(endedTools[0]?.content ?? '', /未完成/)
  } finally {
    audit.close()
  }
})

test('agy-cli: settings 持久化 agyPath 与 agyAddDirs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-settings-'))
  await saveSettings(dir, {
    agyPath: 'C:\\custom\\agy.exe',
    agyAddDirs: ['E:\\repo-a', 'E:\\repo-b'],
  })
  const loaded = await loadSettings(dir)
  assert.equal(loaded.agyPath, 'C:\\custom\\agy.exe')
  assert.deepEqual(loaded.agyAddDirs, ['E:\\repo-a', 'E:\\repo-b'])

  await saveSettings(dir, { agyPath: '', agyAddDirs: [] })
  const cleared = await loadSettings(dir)
  assert.equal(cleared.agyPath, undefined)
  assert.equal(cleared.agyAddDirs, undefined)
})

test('agy-acp: 模式映射、参数构造、审批结果映射与工具输出提取', () => {
  assert.equal(agyAcpModeId('read-only'), 'plan')
  assert.equal(agyAcpModeId('guarded'), 'default')
  assert.equal(agyAcpModeId('full'), 'auto')

  assert.deepEqual(buildAgyAcpArgs({ mode: 'read-only', addDirs: ['E:\\extra'] }), [
    'acp',
    '--stdio',
    '--sandbox',
    '--add-dir',
    'E:\\extra',
  ])
  assert.deepEqual(buildAgyAcpArgs({ mode: 'full' }), ['acp', '--stdio', '--dangerously-skip-permissions'])

  const opts = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'allow_all', name: 'Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  assert.deepEqual(mapDecisionToAcpOutcome('allowed-once', opts), { outcome: 'selected', optionId: 'allow' })
  assert.deepEqual(mapDecisionToAcpOutcome('allowed-session', opts), { outcome: 'selected', optionId: 'allow_all' })
  assert.deepEqual(mapDecisionToAcpOutcome('denied', opts), { outcome: 'selected', optionId: 'deny' })
  assert.deepEqual(mapDecisionToAcpOutcome('cancelled', opts), { outcome: 'cancelled' })

  assert.equal(
    extractAcpToolOutput(
      { content: [{ type: 'content', content: { type: 'text', text: 'hello out' } }] },
      true,
    ),
    'hello out',
  )
  assert.equal(extractAcpToolOutput({ rawOutput: { output: 'raw ok' } }, true), 'raw ok')

  const turns = groupAcpReplayUpdates([
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '第一句' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '补充' } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先思考' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      name: 'run_command',
      args: { CommandLine: 'echo 1' },
      status: 'completed',
      rawOutput: { output: '1' },
    },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '第二轮' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的' } },
  ])
  assert.equal(turns.length, 2)
  assert.equal(turns[0]?.userText, '第一句补充')
  assert.equal(turns[0]?.reasoning, '先思考')
  assert.equal(turns[0]?.tools.length, 1)
  assert.equal(turns[0]?.tools[0]?.content, '1')
  assert.equal(turns[0]?.assistantText, '完成')
  assert.equal(turns[1]?.userText, '第二轮')
  assert.equal(turns[1]?.assistantText, '好的')
})

test('agy-acp: 双向审批（含 allowed-session 记忆）与工具/用量完整回传', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-acp-perm-'))
  const fakeAcp = join(dir, 'fake-acp-perm.mjs')
  await writeFile(
    fakeAcp,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let pendingPromptId = null
let permStep = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-conv-perm-1' } })
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '准备跑命令' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'run_command', args: { CommandLine: 'echo 1' }, status: 'pending' } } })
    permStep = 1
    send({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-conv-perm-1',
        toolCall: { toolCallId: 't1', name: 'run_command', args: { CommandLine: 'echo 1' }, title: 'echo 1' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_all', name: 'Always', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
  } else if (msg.id === 'perm-1') {
    const chosen = msg.result?.outcome?.optionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', name: 'run_command', status: 'completed', rawOutput: { output: 'chosen:' + chosen } } } })
    // 第二次同工具审批应命中 allowed-session 自动放行
    permStep = 2
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'tool_call', toolCallId: 't2', name: 'run_command', args: { CommandLine: 'echo 2' }, status: 'pending' } } })
    send({
      jsonrpc: '2.0',
      id: 'perm-2',
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-conv-perm-1',
        toolCall: { toolCallId: 't2', name: 'run_command', args: { CommandLine: 'echo 2' }, title: 'echo 2' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_all', name: 'Always', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
  } else if (msg.id === 'perm-2') {
    const chosen = msg.result?.outcome?.optionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't2', name: 'run_command', status: 'completed', rawOutput: { output: 'second:' + chosen } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-perm-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '两条命令已完成' }, messageId: 'step-2' } } })
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 40, cachedReadTokens: 100 } } })
  }
})
`,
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
  const asked: Array<{ tool: string; reason: string; detail?: string }> = []
  const toolOutputs: string[] = []
  try {
    const res = await runAgyTurn(
      {
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'guarded',
        model: 'gemini-4-hydrogen-low',
        transport: 'acp',
        commandOverride: { command: process.execPath, prefixArgs: [fakeAcp] },
        approver: {
          ask: async (req) => {
            asked.push({ tool: req.tool, reason: req.reason, detail: req.detail })
            return 'allowed-session'
          },
        },
        renderer: {
          onToolEnd: (_c, r) => {
            toolOutputs.push(r.content)
          },
        },
      },
      '跑两条命令',
    )
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '两条命令已完成')
    assert.equal(res.toolCalls, 2)
    // 第一次返回 allowed-session 后，第二次同工具应自动放行，不再重复弹窗
    assert.equal(asked.length, 1)
    assert.equal(asked[0]?.tool, 'run_command')
    assert.equal(asked[0]?.detail, 'echo 1')
    assert.deepEqual(toolOutputs, ['chosen:allow_all', 'second:allow_all'])
    assert.equal(session.meta.agyConversationId, 'acp-conv-perm-1')
    const reopened = await Session.open(dir, session.id)
    assert.equal(reopened.meta.agyConversationId, 'acp-conv-perm-1')
    assert.ok(session.events.some((e) => e.kind === 'approval/asked'))
    assert.ok(session.events.some((e) => e.kind === 'approval/decided' && e.decision === 'allowed-session'))
  } finally {
    audit.close()
  }
})

test('agy-acp: 运行中实时插话（insertQueue → 并发 session/prompt）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-acp-insert-'))
  const fakeAcp = join(dir, 'fake-acp-insert.mjs')
  await writeFile(
    fakeAcp,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let firstPromptId = null
let firstTimer = null
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-conv-ins-1' } })
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || ''
    if (!firstPromptId) {
      firstPromptId = msg.id
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-ins-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段-' }, messageId: 'm1' } } })
      firstTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } })
      }, 3000)
    } else {
      if (firstTimer) clearTimeout(firstTimer)
      // 模拟真实 agy acp 行为：收到并发插话后，前一个 prompt 立即 end_turn，新 prompt 接管继续输出
      send({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-ins-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到插话:' + text }, messageId: 'm2' } } })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20 } } })
    }
  }
})
`,
    'utf8',
  )

  const session = await Session.create(dir, {
    cwd: dir,
    model: 'gemini-4-hydrogen-low',
    baseURL: 'agy://local',
    mode: 'full',
    version: 'test',
  })
  const audit = await Audit.open(join(dir, 'audit.db'))
  const insertQueue: PendingInsert[] = []
  const insertedTexts: string[] = []
  try {
    const res = await runAgyTurn(
      {
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'full',
        model: 'gemini-4-hydrogen-low',
        transport: 'acp',
        insertQueue,
        commandOverride: { command: process.execPath, prefixArgs: [fakeAcp] },
        renderer: {
          onText: (chunk) => {
            if (chunk.includes('第一段-') && insertQueue.length === 0) {
              insertQueue.push({ text: '改成简短回答', displayText: '改成简短回答', at: Date.now() })
            }
          },
          onUserInsert: (t) => {
            insertedTexts.push(t)
          },
        },
      },
      '写一段长文',
    )
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '第一段-收到插话:改成简短回答')
    assert.deepEqual(insertedTexts, ['改成简短回答'])
    assert.ok(session.events.some((e) => e.kind === 'user/message' && e.interjection === true && e.text === '改成简短回答'))
  } finally {
    audit.close()
  }
})

test('agy-acp: replayAgyConversation 通过 session/load 回放历史消息与工具卡片到 Session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-acp-replay-'))
  const fakeAcp = join(dir, 'fake-acp-replay.mjs')
  await writeFile(
    fakeAcp,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: '历史会话标题' } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '查看版本' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'r-tool-1', name: 'read_file', args: { Path: 'package.json' }, status: 'completed', rawOutput: { output: '{"version":"0.1.7"}' } } } })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '当前版本是 0.1.7' } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
  }
})
`,
    'utf8',
  )

  const session = await Session.create(dir, {
    cwd: dir,
    model: 'gemini-4-hydrogen-low',
    baseURL: 'agy://local',
    mode: 'guarded',
    version: 'test',
  })
  const rep = await replayAgyConversation({
    conversationId: 'conv-hist-1',
    cwd: dir,
    session,
    commandOverride: { command: process.execPath, prefixArgs: [fakeAcp] },
  })
  assert.equal(rep.turns, 1)
  assert.equal(rep.title, '历史会话标题')
  assert.ok(session.events.some((e) => e.kind === 'user/message' && e.text === '查看版本'))
  assert.ok(session.events.some((e) => e.kind === 'tool/call' && e.call.name === 'read_file'))
  assert.ok(session.events.some((e) => e.kind === 'tool/result' && e.content === '{"version":"0.1.7"}'))
  assert.ok(session.events.some((e) => e.kind === 'assistant/message' && e.text === '当前版本是 0.1.7'))
})

test('agy-quota: getAgyModelFamily 正确归一化模型系列以识别跨模型缓存失效', () => {
  assert.equal(getAgyModelFamily('gemini-4-neon-medium'), 'gemini-4-neon')
  assert.equal(getAgyModelFamily('gemini-4-neon-high'), 'gemini-4-neon')
  assert.equal(getAgyModelFamily('gemini-4-hydrogen-low'), 'gemini-4-hydrogen')
  assert.equal(getAgyModelFamily('claude-sonnet-5-5-low'), 'claude-sonnet-5-5')
  assert.notEqual(getAgyModelFamily('gemini-4-neon-medium'), getAgyModelFamily('claude-sonnet-5-5-low'))
})

test('agy-acp: 上下文达到阈值时在会话结束后自动调用 conversations compact --yes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-acp-compact-'))
  const fakeAcp = join(dir, 'fake-acp-compact.mjs')
  const markerFile = join(dir, 'compact-called.json')
  await writeFile(
    fakeAcp,
    `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args[0] === 'conversations' && args[1] === 'compact') {
  writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(args), 'utf8')
  process.stdout.write('Compacted 1 conversation\\n')
  process.exit(0)
}
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'conv-big-120k' } })
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'conv-big-120k', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成长任务' } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 135000, outputTokens: 120, cachedReadTokens: 100000 } } })
  }
})
`,
    'utf8',
  )

  const session = await Session.create(dir, {
    cwd: dir,
    model: 'gemini-4-hydrogen-medium',
    baseURL: 'agy://local',
    mode: 'full',
    version: 'test',
  })
  const audit = await Audit.open(join(dir, 'audit.db'))
  const notices: string[] = []
  try {
    const res = await runAgyAcpTurn(
      {
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'full',
        model: 'gemini-4-hydrogen-medium',
        command: process.execPath,
        prefixArgs: [fakeAcp],
        renderer: {
          onNotice: (msg) => { notices.push(msg) },
        },
      },
      '执行一个长上下文任务',
    )
    assert.equal(res.reason, 'done')
    const calledArgs = JSON.parse(await readFile(markerFile, 'utf8')) as string[]
    assert.deepEqual(calledArgs, ['conversations', 'compact', '--yes', 'conv-big-120k'])
    assert.ok(notices.some((n) => n.includes('自动压缩历史会话') && n.includes('135k')))
  } finally {
    audit.close()
  }
})

test('agy-acp: classifyAgyFatalReply 精确识别执行器初始化失败并区分网络 EOF 与未指定模型', () => {
  assert.equal(classifyAgyFatalReply('正常回复内容'), null)
  assert.equal(classifyAgyFatalReply('⚠ Individual quota reached. Resets in 1h.'), null)

  const netMsg = classifyAgyFatalReply(
    '\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n',
    {
      model: 'gemini-4-neon-medium',
      setModelError: 'failed to get model config: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    },
  )
  assert.ok(netMsg)
  assert.match(netMsg, /瞬时中断/)
  assert.match(netMsg, /gemini-4-neon-medium/)
  assert.match(netMsg, /EOF/)

  const emptyModelMsg = classifyAgyFatalReply(
    '⚠ failed to construct executor: plan model not specified; you must specify a valid model',
    { model: '' },
  )
  assert.ok(emptyModelMsg)
  assert.match(emptyModelMsg, /未指定有效模型/)
})

test('agy-acp: session/set_model 遭遇瞬时 EOF 时自动重试恢复，且持续失败不会误标为绿点完成', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-agy-acp-model-retry-'))

  // 场景 A：第 1 次 set_model 因瞬时 EOF 报错，第 2 次重试成功 -> 本轮无感恢复正常完成
  const fakeRecover = join(dir, 'fake-acp-recover.mjs')
  await writeFile(
    fakeRecover,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let setModelCalls = 0
let boundModel = ''
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-recover-1' } })
  } else if (msg.method === 'session/set_model') {
    setModelCalls++
    if (setModelCalls === 1) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'failed to get model config: loadCodeAssist: EOF' } })
    } else {
      boundModel = msg.params.modelId
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
    }
  } else if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-recover-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '重试绑定成功:' + boundModel + ' (calls=' + setModelCalls + ')' } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )

  const s1 = await Session.create(dir, {
    cwd: dir,
    model: 'gemini-4-carbon-medium',
    baseURL: 'agy://local',
    mode: 'full',
    version: 'test',
  })
  const audit = await Audit.open(join(dir, 'audit.db'))
  try {
    const r1 = await runAgyTurn(
      {
        dataDir: dir,
        cwd: dir,
        session: s1,
        audit,
        mode: 'full',
        model: 'gemini-4-carbon-medium',
        transport: 'acp',
        setModelRetryDelayMs: 15,
        commandOverride: { command: process.execPath, prefixArgs: [fakeRecover] },
      },
      '测试瞬时抖动恢复',
    )
    assert.equal(r1.reason, 'done')
    assert.equal(r1.text, '重试绑定成功:gemini-4-carbon-medium (calls=2)')

    // 场景 B：持续 EOF 导致 set_model 始终失败且 prompt 吐出 `⚠ failed to construct executor: plan model not specified`
    // -> 绝不能当普通文本绿点完成，必须抛可读中文错误并落 turn/end reason='error'
    const fakeFail = join(dir, 'fake-acp-plan-err.mjs')
    await writeFile(
      fakeFail,
      `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-fail-1' } })
  } else if (msg.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'failed to get model config: Post loadCodeAssist: EOF' } })
  } else if (msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-fail-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n' } } } })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf8',
    )

    const s2 = await Session.create(dir, {
      cwd: dir,
      model: 'gemini-4-neon-medium',
      baseURL: 'agy://local',
      mode: 'full',
      version: 'test',
    })
    const streamedChunks: string[] = []
    await assert.rejects(
      () =>
        runAgyTurn(
          {
            dataDir: dir,
            cwd: dir,
            session: s2,
            audit,
            mode: 'full',
            model: 'gemini-4-neon-medium',
            transport: 'acp',
            setModelRetryDelayMs: 15,
            commandOverride: { command: process.execPath, prefixArgs: [fakeFail] },
            renderer: {
              onText: (d) => streamedChunks.push(d),
            },
          },
          '测试持续断连报错',
        ),
      /瞬时中断.*gemini-4-neon-medium/,
    )
    // 伪装成正文文本的英文报错不应刷进流式正文，且 turn/end 必须明确记录 reason='error'
    assert.deepEqual(streamedChunks, [])
    const endEv = [...s2.events].reverse().find((e) => e.kind === 'turn/end')
    assert.equal(endEv?.kind, 'turn/end')
    if (endEv?.kind === 'turn/end') {
      assert.equal(endEv.reason, 'error')
      assert.match(endEv.error ?? '', /瞬时中断/)
    }
  } finally {
    audit.close()
  }
})
