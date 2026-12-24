import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPACTION_INSTRUCTION,
  SUMMARY_OPEN_TAG,
  compactMessages,
  findPrunableToolResults,
  historyChars,
  pruneToolResultText,
  selectCompactionBoundary,
} from '../src/core/compact.ts'
import { Agent } from '../src/core/loop.ts'
import { Policy } from '../src/core/policy.ts'
import { ApprovalBroker } from '../src/core/approval.ts'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { Audit } from '../src/core/audit.ts'
import { ReadModel } from '../src/core/readmodel.ts'
import { ToolRegistry } from '../src/core/tools.ts'
import { Session } from '../src/core/session.ts'
import type { SessionEvent } from '../src/core/events.ts'
import type { LlmMessage } from '../src/core/types.ts'
import type { OpenAiClient } from '../src/llm/openai.ts'

const tool = (text: string): LlmMessage => ({ role: 'tool', content: text })
const user = (text: string): LlmMessage => ({ role: 'user', content: text })

test('没超阈值时原样返回', () => {
  const history = [user('你好'), tool('短结果')]
  const r = compactMessages(history, 10_000)
  assert.equal(r.compacted, 0)
  assert.equal(r.messages.length, 2)
  assert.equal(r.messages[1]!.content, '短结果')
})

test('超阈值时工具结果被压成摘要，成本降下来，并保留 spill 指针', () => {
  const big = '第一行摘要\n' + 'x'.repeat(5000) + '\n[输出已截断，完整内容见 /tmp/spill/abc.log]'
  const history = [tool(big), user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  const before = historyChars(history)
  const r = compactMessages(history, 1000)
  assert.ok(r.compacted > 0)
  assert.ok(r.after < before)
  assert.ok(r.messages[0]!.content.includes('第一行摘要'))
  assert.ok(r.messages[0]!.content.includes('已压缩'))
  assert.ok(r.messages[0]!.content.includes('/tmp/spill/abc.log'), '压缩后仍应保留 spill 路径指针')
  assert.ok(r.messages[0]!.content.length < big.length)
})

test('超阈值时优先卸载早期消息的 base64 图片', () => {
  const imgMsg: LlmMessage = {
    role: 'user',
    content: '[截图] /tmp/shot.png',
    images: [{ mime: 'image/png', dataBase64: 'AAAA' }],
  }
  const history = [imgMsg, user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  const r = compactMessages(history, 1000)
  assert.equal(r.imagesOffloaded, 1)
  assert.equal(r.messages[0]!.images, undefined)
  assert.match(r.messages[0]!.content, /历史图片已卸载/)
})

test('最近 keepRecent 条一律不动', () => {
  const big = 'z'.repeat(3000)
  const history = [tool('旧'), tool(big), tool('最近1'), tool('最近2')]
  const r = compactMessages(history, 500, 2)
  const n = r.messages.length
  assert.equal(r.messages[n - 1]!.content, '最近2')
  assert.equal(r.messages[n - 2]!.content, '最近1')
})

test('原始数组不被改动', () => {
  const big = 'y'.repeat(4000)
  const history = [tool(big), user('a'), user('b'), user('c'), user('d'), user('e'), user('f'), user('g')]
  compactMessages(history, 500)
  assert.equal(history[0]!.content.length, 4000)
})

test('compaction/summary 持久检查点：selectCompactionBoundary 与 deriveMessages 投影保持工具配对并保留最新运行时上下文', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-sum-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'context/snapshot', text: '[运行时上下文]\n工作目录：/ws', hash: 'h1' })
  for (let t = 1; t <= 3; t++) {
    await s.append({ kind: 'turn/start', turn: t })
    await s.append({ kind: 'user/message', text: `问题 ${t}` })
    await s.append({
      kind: 'assistant/message',
      text: `回答 ${t}`,
      reasoning: '',
      toolCalls: [],
      ms: 5,
      finish: 'stop',
    })
    await s.append({ kind: 'turn/end', turn: t, reason: 'done' })
  }
  const sel = selectCompactionBoundary(s.events, { keepRecentTurns: 1 })
  assert.ok(sel)
  assert.equal(sel.coveredTurns, 2)

  await s.append({
    kind: 'compaction/summary',
    summary: '前两轮完成了调研。',
    throughSeq: sel.throughSeq,
    coveredTurns: sel.coveredTurns,
    beforeChars: sel.beforeChars,
    afterChars: 9,
    mode: 'manual',
  })

  const msgs = s.deriveMessages()
  assert.ok(msgs.some((m) => m.content.includes('[运行时上下文]')), '压缩后仍应保留最新的运行时上下文')
  assert.ok(msgs.some((m) => m.content.includes('前两轮完成了调研')), '摘要消息应进入模型历史')
  assert.ok(!msgs.some((m) => m.content === '问题 1'), '被覆盖的早期轮次不应再发给模型')
  assert.ok(msgs.some((m) => m.content === '问题 3'), '保留的最近一轮应原样在历史里')
})

test('压缩时优先压缩 tool 结果，保护 assistant 的 Markdown 结论不被压成「[已压缩]」污染模型输出', () => {
  const answer = '## 排查结论\n\n' + '详细分析正文内容。'.repeat(180)
  const history: LlmMessage[] = [
    user('排查一下原因'),
    tool('SQL 结果\n' + 'row\n'.repeat(1200)),
    { role: 'assistant', content: answer },
    user('继续查 1'),
    user('继续查 2'),
    user('继续查 3'),
    user('继续查 4'),
    user('继续查 5'),
    user('继续查 6'),
  ]
  const r = compactMessages(history, 4000)
  // tool 结果被压掉了，assistant 结论完整保留
  assert.ok(r.messages[1]!.content.includes('工具输出已压缩'))
  assert.equal(r.messages[2]!.content, answer)

  // 极端情况需要裁剪 assistant 时，也保留多行正文且绝不注入「[已压缩」字样
  const extreme = compactMessages(history, 800)
  assert.ok(extreme.messages[2]!.content.includes('详细分析正文内容'), '不能只剩首行短标题')
  assert.ok(!extreme.messages[2]!.content.includes('已压缩'), 'assistant 消息绝不能含 [已压缩] 占位符')
})

test('摘要转写里不能出现「已压缩 N 字符」占位符（模型会模仿它把结论写成占位符）', async () => {
  const { renderTranscriptForSummary } = await import('../src/core/compact.ts')
  const events: SessionEvent[] = [
    { seq: 1, at: 0, kind: 'user/message', text: '查一下' } as SessionEvent,
    { seq: 2, at: 0, kind: 'tool/result', name: 'shell', ok: true, content: 'x'.repeat(5000), ms: 1 } as SessionEvent,
    { seq: 3, at: 0, kind: 'assistant/message', text: '结论', reasoning: '', toolCalls: [], ms: 1, finish: 'stop' } as SessionEvent,
  ]
  const text = renderTranscriptForSummary(events)
  assert.ok(!/已压缩\s*\d+\s*字符/.test(text), '转写里混进了压缩占位符')
  assert.ok(text.includes('[工具:shell OK]'))
  assert.ok(text.includes('x'.repeat(240)))
})

test('pruneToolResultText：头尾保留、不出现「已压缩 N 字符」占位符，并保留 spill 路径指针', () => {
  const head = 'HEAD_START\n' + 'a'.repeat(5000)
  const middle = '\n[输出已截断，完整内容见 /tmp/spill/full.log]\n' + 'm'.repeat(6000)
  const tail = 'b'.repeat(1500) + '\nTAIL_END'
  const pruned = pruneToolResultText(head + middle + tail)
  assert.ok(pruned)
  assert.ok(pruned.startsWith('HEAD_START'))
  assert.ok(pruned.endsWith('TAIL_END'))
  assert.ok(pruned.includes('/tmp/spill/full.log'), '应保留中间被省略处的 spill 路径')
  assert.ok(!/已压缩\s*\d+\s*字符/.test(pruned), '不应含易被模型模仿的占位符')
  assert.ok(pruned.length < (head + middle + tail).length)
})

test('单轮多步（仅有 1 轮）按 retainTokens 仍可安全压缩早期步骤且保持工具调用配对', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-single-turn-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '把整个仓库查一遍' })
  for (let step = 1; step <= 5; step++) {
    await s.append({ kind: 'step/start', turn: 1, step })
    await s.append({
      kind: 'assistant/message',
      text: `第 ${step} 步排查`,
      reasoning: '',
      toolCalls: [{ id: `c${step}`, name: 'read', args: { path: `f${step}.ts` } }],
      ms: 5,
      finish: 'tool_calls',
    })
    await s.append({
      kind: 'tool/result',
      callId: `c${step}`,
      name: 'read',
      ok: true,
      content: `file-${step}: ` + 'x'.repeat(1200),
      ms: 5,
    })
    await s.append({ kind: 'step/end', turn: 1, step, toolCalls: 1 })
  }
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  // 即使只有 1 轮，按 token 预算保留尾部依然能选出安全切点
  const sel = selectCompactionBoundary(s.events, { retainTokens: 500 })
  assert.ok(sel, '单轮多步不应返回 null')
  assert.ok(sel.throughSeq > 0)
  // 校验切点前后工具配对平衡：切点后投影不能出现孤立 tool 消息
  await s.append({
    kind: 'compaction/summary',
    summary: '已完成前几步文件排查。',
    throughSeq: sel.throughSeq,
    coveredTurns: sel.coveredTurns,
    beforeChars: sel.beforeChars,
    afterChars: 11,
    mode: 'manual',
  })
  const msgs = s.deriveMessages()
  assert.ok(msgs.some((m) => m.content.includes(SUMMARY_OPEN_TAG)), '摘要应包裹在 <compacted-summary> 中')
  // 第一条非 user 摘要后的消息不应该是孤立 tool
  const firstToolIdx = msgs.findIndex((m) => m.role === 'tool')
  if (firstToolIdx >= 0) {
    const prev = msgs[firstToolIdx - 1]
    assert.equal(prev?.role, 'assistant')
    assert.ok((prev?.toolCalls?.length ?? 0) > 0, 'tool 消息前必须紧跟带 toolCalls 的 assistant')
  }
})

test('Agent.compactNow：两阶段（先剪枝再摘要）且摘要调用复用原对话 system + tools + prefix 命中 Prompt Cache', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-agent-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'test-model', baseURL: 'u', mode: 'full', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '分析一下架构问题' })
  for (let step = 1; step <= 4; step++) {
    await s.append({ kind: 'step/start', turn: 1, step })
    await s.append({
      kind: 'assistant/message',
      text: `读取模块 ${step}`,
      reasoning: '',
      toolCalls: [{ id: `call-${step}`, name: 'read', args: { path: `m${step}.ts` } }],
      ms: 5,
      finish: 'tool_calls',
    })
    await s.append({
      kind: 'tool/result',
      callId: `call-${step}`,
      name: 'read',
      ok: true,
      // 第一条超 8192 字符，触发阶段 1 持久化剪枝
      content: step === 1 ? 'TOP\n' + 'k'.repeat(12_000) + '\nEND' : `content-${step}: ` + 'z'.repeat(1000),
      ms: 5,
    })
    await s.append({ kind: 'step/end', turn: 1, step, toolCalls: 1 })
  }
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const capturedCalls: Array<{ messages: LlmMessage[]; tools: unknown[] }> = []
  const fakeLlm = {
    cfg: { model: 'test-model' },
    async chat(req: { messages: LlmMessage[]; tools?: unknown[] }) {
      capturedCalls.push({ messages: req.messages, tools: req.tools ?? [] })
      return {
        text: '## 原始目标与约束\n- 分析架构问题\n## 相关文件与代码\n- m1.ts, m2.ts',
        reasoning: '',
        toolCalls: [],
        usage: { prompt: 100, completion: 30, cacheRead: 90, cacheWrite: 0 },
        ms: 10,
        finish: 'stop',
      }
    },
  } as unknown as OpenAiClient

  const tools = new ToolRegistry()
  tools.register({
    name: 'read',
    description: 'read file',
    permission: 'read',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run() {
      return { content: '' }
    },
  })

  const audit = await Audit.open(join(dataDir, 'audit.db'))
  try {
    const agent = new Agent({
      session: s,
      llm: fakeLlm,
      tools,
      policy: new Policy(dataDir, 'full'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(dataDir),
      audit,
      dataDir,
      systemPrompt: 'STATIC_SYS_PROMPT_MARKER',
      contextWindow: 5_000,
    })

    const r = await agent.compactNow('manual')
    assert.ok(r)
    assert.equal(r.prunedTools, 1, '阶段 1 应持久化剪枝超长工具输出')
    assert.ok(r.prunedChars > 5000)
    assert.ok(r.summary.includes('原始目标与约束'))

    // 校验 KV-Cache 前缀复用：必须使用原 system + 原 tools + 原对话前缀 + 末尾 COMPACTION_INSTRUCTION
    assert.equal(capturedCalls.length, 1)
    const call = capturedCalls[0]!
    assert.ok(call.messages[0]!.role === 'system' && call.messages[0]!.content.includes('STATIC_SYS_PROMPT_MARKER'))
    assert.equal(call.tools.length, 1, '摘要调用应保留原 tools schema 以命中上游 Prompt Cache')
    assert.equal(call.messages[call.messages.length - 1]!.role, 'user')
    assert.equal(call.messages[call.messages.length - 1]!.content, COMPACTION_INSTRUCTION)
    assert.ok(call.messages.some((m) => m.role === 'user' && m.content === '分析一下架构问题'))

    // 摘要调用本身也要计量：挂在 compaction/summary 事件的 usage 上，账本同步多一行
    const sumEvent = s.events.find((e) => e.kind === 'compaction/summary')
    assert.ok(sumEvent && sumEvent.kind === 'compaction/summary')
    assert.deepEqual(sumEvent.usage, {
      prompt: 100,
      completion: 30,
      cacheRead: 90,
      cacheWrite: 0,
      ms: 10,
      model: 'test-model',
    })
    const cost = audit.cost()
    assert.equal(cost.calls, 1, '摘要调用应记进账本')
    assert.equal(cost.prompt, 100)
    assert.equal(cost.cacheRead, 90)
  } finally {
    audit.close()
  }
})

test('Agent.compactIfNeeded：自动压力模式下若剪枝工具输出已解除压力，直接跳过 LLM 摘要调用', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-prune-only-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'test-model', baseURL: 'u', mode: 'full', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '跑一下构建' })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({
    kind: 'assistant/message',
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'shell', args: {} }],
    ms: 5,
    finish: 'tool_calls',
  })
  await s.append({
    kind: 'tool/result',
    callId: 'c1',
    name: 'shell',
    ok: true,
    content: 'LOG_HEAD\n' + 'x'.repeat(28_000) + '\nLOG_TAIL',
    ms: 5,
  })
  await s.append({ kind: 'step/end', turn: 1, step: 1, toolCalls: 1 })

  // 先确认确实存在可剪枝工具结果
  assert.equal(findPrunableToolResults(s.events).length, 1)

  let llmCalls = 0
  const fakeLlm = {
    cfg: { model: 'test-model' },
    async chat() {
      llmCalls++
      return { text: 'should not be called', reasoning: '', toolCalls: [], usage: { prompt: 0, completion: 0, cacheRead: 0, cacheWrite: 0 }, ms: 1, finish: 'stop' }
    },
  } as unknown as OpenAiClient

  const audit = await Audit.open(join(dataDir, 'audit.db'))
  try {
    const agent = new Agent({
      session: s,
      llm: fakeLlm,
      tools: new ToolRegistry(),
      policy: new Policy(dataDir, 'full'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(dataDir),
      audit,
      dataDir,
      // 窗口 10_000 → 80% 阈值 8_000；28k 字符约 8_000+ tokens 会触发压力，剪到 ~5k 字符后约 1_500 tokens，远低于阈值
      contextWindow: 10_000,
    })

    const r = await agent.compactIfNeeded()
    assert.ok(r)
    assert.equal(r.prunedTools, 1)
    assert.equal(r.summary, '', '剪枝后压力已解除，不应再生成摘要')
    assert.equal(llmCalls, 0, '不应发起任何 LLM 摘要调用')

    // deriveMessages 应自动投影剪枝后的内容
    const msgs = s.deriveMessages()
    const toolMsg = msgs.find((m) => m.role === 'tool')
    assert.ok(toolMsg)
    assert.ok(toolMsg.content.includes('工具输出中间部分已省略'))
    assert.ok(toolMsg.content.length < 6000)
  } finally {
    audit.close()
  }
})

test('历史上因中断/崩溃残留孤立 tool_call（永远没有 tool/result）时，不应永久锁死后续压缩', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-orphan-tc-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  // 第 1 轮中途崩溃，留下一个永远不会有 tool/result 的孤立 toolCall
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '旧任务' })
  await s.append({
    kind: 'assistant/message',
    text: '准备调工具',
    reasoning: '',
    toolCalls: [{ id: 'orphan_call_1', name: 'shell', args: { cmd: 'ls' } }],
    ms: 5,
    finish: 'tool_calls',
  })
  // 后续第 2~4 轮正常完成
  for (let t = 2; t <= 4; t++) {
    await s.append({ kind: 'turn/start', turn: t })
    await s.append({ kind: 'user/message', text: `第 ${t} 轮提问 ` + 'x'.repeat(800) })
    await s.append({
      kind: 'assistant/message',
      text: `第 ${t} 轮回答 ` + 'y'.repeat(800),
      reasoning: '',
      toolCalls: [],
      ms: 5,
      finish: 'stop',
    })
    await s.append({ kind: 'turn/end', turn: t, reason: 'done' })
  }

  const sel = selectCompactionBoundary(s.events, { retainTokens: 500 })
  assert.ok(sel, '孤立 tool_call 不应导致 selectCompactionBoundary 返回 null')
  assert.ok(sel.coveredTurns >= 1)
})

test('ReadModel：手动 /compact 轮在对话流中投影为可见任务卡，且不污染 deriveMessages()', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-rm-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '旧问题' })
  await s.append({ kind: 'assistant/message', text: '旧回答', reasoning: '', toolCalls: [], ms: 5, finish: 'stop' })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  await s.append({ kind: 'turn/start', turn: 2 })
  await s.append({
    kind: 'compaction/summary',
    summary: '## 原始目标与约束\n- 已完成旧问题',
    throughSeq: 4,
    coveredTurns: 1,
    beforeChars: 50000,
    afterChars: 20,
    mode: 'manual',
  })
  await s.append({ kind: 'turn/end', turn: 2, reason: 'done' })

  const rm = ReadModel.open(dataDir)!
  try {
    rm.syncSession(s)
    const turns = rm.turns(s.id)
    assert.equal(turns.length, 2)
    const compactTurn = turns[1]!
    assert.equal(compactTurn.userText, '/compact（手动压缩上下文）')
    assert.ok(compactTurn.finalText.includes('已完成上下文压缩'))
    assert.ok(compactTurn.finalText.includes('已完成旧问题'))
    assert.equal(compactTurn.status, 'done')

    // deriveMessages 不应混入 /compact 提问，只包含摘要检查点
    const msgs = s.deriveMessages()
    assert.ok(!msgs.some((m) => m.content.includes('/compact（手动压缩上下文）')))
    assert.ok(msgs.some((m) => m.content.includes('已完成旧问题')))
  } finally {
    rm.close()
  }
})

test('Agent.compactIfNeeded：剪枝仅小幅泄压（未低于迟滞目标线 68%）时直接继续摘要，不拆成连续两次压缩', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-compact-hyst-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'test-model', baseURL: 'u', mode: 'full', version: '0' })

  // 制造 3 轮历史，第 1 轮带一条 12KB 大工具输出（剪枝大约只省 ~7KB ≈ 1750 token）
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '第 1 轮分析' })
  await s.append({
    kind: 'assistant/message',
    text: '先读文件',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'read', args: { path: 'big.txt' } }],
    ms: 10,
    finish: 'tool_calls',
  })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'A'.repeat(12_000), ms: 5 })
  await s.append({ kind: 'assistant/message', text: '第 1 轮结论', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  for (let t = 2; t <= 3; t++) {
    await s.append({ kind: 'turn/start', turn: t })
    await s.append({ kind: 'user/message', text: `第 ${t} 轮提问 ` + 'Q'.repeat(3000) })
    await s.append({ kind: 'assistant/message', text: `第 ${t} 轮回答 ` + 'R'.repeat(3000), reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
    await s.append({ kind: 'turn/end', turn: t, reason: 'done' })
  }

  // 窗口 12k → 触发线 9.6k，迟滞目标线 8.16k，retainTokens = 1.92k；当前真实 usage.prompt = 10.2k
  // 剪枝 12KB 仅省 ~1.7k token，剩余 ~8.5k 仍在 8.16k 迟滞线以上，必须当次直接进入阶段 2 摘要
  await s.append({ kind: 'llm/usage', turn: 3, step: 1, prompt: 10_200, completion: 200, cacheRead: 0, ms: 10, model: 'test-model' })

  const notices: string[] = []
  let llmCalls = 0
  const fakeLlm = {
    cfg: { model: 'test-model' },
    async chat() {
      llmCalls++
      return {
        text: '## 原始目标与约束\n- 压缩摘要',
        reasoning: '',
        toolCalls: [],
        usage: { prompt: 2000, completion: 50, cacheRead: 0, cacheWrite: 0 },
        ms: 5,
        finish: 'stop',
      }
    },
  } as unknown as OpenAiClient

  const audit = await Audit.open(join(dataDir, 'audit.db'))
  try {
    const agent = new Agent({
      session: s,
      llm: fakeLlm,
      tools: new ToolRegistry(),
      policy: new Policy(dataDir, 'full'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(dataDir),
      audit,
      dataDir,
      contextWindow: 12_000,
      renderer: { onNotice: (msg) => notices.push(msg) },
    })

    const r = await agent.compactIfNeeded(10)
    assert.ok(r)
    assert.ok(r.prunedTools >= 1, '阶段 1 应执行剪枝')
    assert.ok(r.summary.length > 0, '剪枝后仍在 68% 迟滞线以上，应同一次直接完成阶段 2 摘要')
    assert.equal(llmCalls, 1)
    assert.equal(notices.length, 1, '只发一条合并后的压缩通知')
    assert.match(notices[0]!, /精简.*并压缩早期历史/)
  } finally {
    audit.close()
  }
})
