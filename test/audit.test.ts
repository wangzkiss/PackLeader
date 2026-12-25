import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit } from '../src/core/audit.ts'
import { Session } from '../src/core/session.ts'

test('audit: 删库后能从 jsonl 重建出参数、审批结论与 auto 标记', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-audit-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '写个文件' })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({ kind: 'tool/call', turn: 1, step: 1, call: { id: 'c1', name: 'write', args: { path: 'a.txt' } } })
  await s.append({ kind: 'approval/asked', reqId: 'r1', tool: 'write', reason: '需要写权限' })
  await s.append({ kind: 'approval/decided', reqId: 'r1', decision: 'allowed-once', auto: true })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'write', ok: true, content: 'ok', ms: 2 })
  await s.append({ kind: 'step/end', turn: 1, step: 1, toolCalls: 1 })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const dbPath = join(dataDir, 'audit.sqlite')
  const audit = await Audit.open(dbPath)
  try {
    const r = await audit.rebuild(join(dataDir, 'sessions'))
    assert.equal(r.sessions, 1)
    assert.equal(r.toolCalls, 1)
    assert.equal(r.approvals, 1)

    const row = audit.queryToolCalls({ limit: 5 })[0]!
    assert.equal(row.tool, 'write')
    assert.match(String(row.args_json), /a\.txt/)
    assert.equal(row.decision, 'allowed-once')
    assert.equal(Number(row.auto), 1)
    assert.equal(row.turn, 1)
    assert.equal(row.step, 1)
    assert.equal(Number(row.ok), 1)
  } finally {
    audit.close()
  }
})

test('audit: 写库失败不抛错，tool-calls 日志照写（投影不能反客为主）', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-audit-bad-'))
  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    assert.equal(audit.health().failures, 0)
    // 把表删掉，模拟库损坏 / 磁盘满 / 被别的进程锁住
    ;(audit as unknown as { db: { exec: (sql: string) => void } }).db.exec('DROP TABLE tool_calls')

    assert.doesNotThrow(() =>
      audit.recordToolCall({
        sessionId: 's1',
        turn: 1,
        step: 1,
        callId: 'c1',
        tool: 'read',
        argsJson: '{}',
        status: 'done',
        ok: true,
        ms: 1,
        outBytes: 2,
        startedAt: 1,
        finishedAt: 1,
      }),
    )
    assert.equal(audit.health().failures, 1)
    assert.ok(audit.health().lastError, '要留下最后一次错误，doctor 才能显示')

    // sqlite 挂了，人类可读的日志不能跟着挂
    const logs = await readdir(join(dataDir, 'logs'))
    assert.equal(logs.length, 1)
    const text = await readFile(join(dataDir, 'logs', logs[0]!), 'utf8')
    assert.match(text, /"tool":"read"/)
  } finally {
    audit.close()
  }
})

test('audit: rebuild 不会往 tool-calls 日志里追加副本', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-audit-re-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'm', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'step/start', turn: 1, step: 1 })
  await s.append({ kind: 'tool/call', turn: 1, step: 1, call: { id: 'c1', name: 'read', args: { path: 'a.txt' } } })
  await s.append({ kind: 'tool/result', callId: 'c1', name: 'read', ok: true, content: 'ok', ms: 1 })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    const logsDir = join(dataDir, 'logs')
    assert.deepEqual(await readdir(logsDir), [], '重建前不该有工具日志')

    await audit.rebuild(join(dataDir, 'sessions'))
    await audit.rebuild(join(dataDir, 'sessions'))
    assert.equal(audit.queryToolCalls({ limit: 10 }).length, 1, '重建两次不该变成两行')
    assert.deepEqual(await readdir(logsDir), [], '重建是投影进库，不该回写日志文件')
  } finally {
    audit.close()
  }
})

test('audit: queryUsageReport 按自然月/模型/时段聚合 token 与费用，并关联会话标题', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-usage-'))
  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    const now = new Date(2026, 11, 14, 15, 30, 0).getTime()
    const prevMonth = new Date(2026, 10, 20, 10, 0, 0).getTime()

    audit.upsertSession({
      id: 'sess-a',
      title: '需求排查会话',
      cwd: dataDir,
      model: 'deepseek-chat',
      mode: 'guarded',
      createdAt: now - 10_000,
      updatedAt: now,
      turns: 2,
      events: 8,
    })

    // 本月 DeepSeek 调用：prompt=10000 含 cacheRead=6000，所以未缓存输入=4000，输出=1000，合计=11000
    audit.recordLlmCall({
      sessionId: 'sess-a',
      turn: 1,
      step: 1,
      model: 'deepseek-chat',
      msgs: 4,
      toolsN: 6,
      prompt: 10_000,
      completion: 1_000,
      cacheRead: 6_000,
      cacheWrite: 0,
      ms: 820,
      finish: 'stop',
      at: now - 3600_000,
    })
    // 本月一次未上报 usage 的失败请求
    audit.recordLlmCall({
      sessionId: 'sess-a',
      turn: 1,
      step: 2,
      model: 'deepseek-flash',
      msgs: 5,
      toolsN: 6,
      prompt: 0,
      completion: 0,
      cacheRead: 0,
      cacheWrite: 0,
      ms: 120,
      finish: null,
      error: '401 unauthorized',
      at: now - 1000,
    })
    // 上月 Claude 调用（含 cacheWrite）
    audit.recordLlmCall({
      sessionId: 'sess-a',
      turn: 1,
      step: 1,
      model: 'claude-sonnet-4',
      msgs: 3,
      toolsN: 4,
      prompt: 5_000,
      completion: 500,
      cacheRead: 1_000,
      cacheWrite: 1_000,
      ms: 600,
      finish: 'stop',
      at: prevMonth,
    })

    const dec = audit.queryUsageReport({ range: 'month', month: '2026-12', nowMs: now })
    assert.equal(dec.month, '2026-12')
    assert.equal(dec.summary.requests, 2)
    assert.equal(dec.summary.unreportedUsage, 1)
    assert.equal(dec.summary.inputUncached, 4_000)
    assert.equal(dec.summary.cacheRead, 6_000)
    assert.equal(dec.summary.cacheWrite, 0)
    assert.equal(dec.summary.completion, 1_000)
    assert.equal(dec.summary.totalTokens, 11_000)
    assert.ok(dec.summary.costRmb > 0)
    assert.equal(dec.byModel.length, 2)
    assert.equal(dec.byModel[0]!.model, 'deepseek-chat')
    assert.equal(Math.round(dec.byModel[0]!.sharePct), 100)
    assert.equal(dec.recent[0]!.sessionTitle, '需求排查会话')
    assert.equal(dec.recent[0]!.finish, 'error')
    assert.equal(dec.months.length, 2)
    assert.equal(dec.months[0]!.month, '2026-12')
    assert.equal(dec.months[1]!.month, '2026-11')

    const nov = audit.queryUsageReport({ range: 'month', month: '2026-11', nowMs: now })
    assert.equal(nov.summary.requests, 1)
    assert.equal(nov.summary.inputUncached, 3_000)
    assert.equal(nov.summary.cacheRead, 1_000)
    assert.equal(nov.summary.cacheWrite, 1_000)
    assert.equal(nov.summary.totalTokens, 5_500)

    const today = audit.queryUsageReport({ range: 'today', nowMs: now })
    assert.equal(today.bucketKind, 'hour')
    assert.equal(today.buckets.length, 24)
    assert.equal(today.summary.requests, 2)
  } finally {
    audit.close()
  }
})

test('audit: rebuild 会把 session.jsonl 的 llm/usage 投影回 llm_calls', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-usage-rebuild-'))
  const s = await Session.create(dataDir, { cwd: dataDir, model: 'deepseek-chat', baseURL: 'u', mode: 'guarded', version: '0' })
  await s.append({ kind: 'turn/start', turn: 1 })
  await s.append({ kind: 'user/message', text: '测试用量重建' })
  await s.append({
    kind: 'llm/usage',
    turn: 1,
    step: 1,
    prompt: 2000,
    completion: 300,
    cacheRead: 500,
    cacheWrite: 100,
    ms: 450,
    model: 'deepseek-chat',
  })
  // 压缩摘要那次调用也要能重建出来（它的用量存在 compaction/summary 的 usage 上）
  await s.append({
    kind: 'compaction/summary',
    summary: '摘要',
    throughSeq: 2,
    coveredTurns: 0,
    beforeChars: 100,
    afterChars: 2,
    mode: 'auto',
    usage: { prompt: 8000, completion: 200, cacheRead: 6000, cacheWrite: 0, ms: 900, model: 'deepseek-chat' },
  })
  await s.append({ kind: 'turn/end', turn: 1, reason: 'done' })

  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    const r = await audit.rebuild(join(dataDir, 'sessions'))
    assert.equal(r.llmCalls, 2, 'llm/usage + 压缩摘要各一条')
    const rep = audit.queryUsageReport({ range: 'all' })
    assert.equal(rep.summary.requests, 2)
    assert.equal(rep.summary.inputUncached, 1400 + 2000)
    assert.equal(rep.summary.cacheRead, 500 + 6000)
    assert.equal(rep.summary.cacheWrite, 100)
    assert.equal(rep.summary.completion, 300 + 200)
    assert.equal(rep.summary.totalTokens, 2300 + 8200)
    assert.equal(rep.recent[0]!.sessionTitle, '测试用量重建')
  } finally {
    audit.close()
  }
})

test('audit: 兼容 ACP 未缓存 prompt < cacheRead 口径（输入不再为 0）并优先回填实时中文会话标题', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-usage-acp-'))
  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    const now = Date.now()
    // 模拟外部执行器未 upsertSession，且 prompt=4283 < cacheRead=545434
    audit.recordLlmCall({
      sessionId: 's-my1eau3t-48hr',
      turn: 1,
      step: 1,
      model: 'gemini-4-neon-medium',
      msgs: 1,
      toolsN: 2,
      prompt: 4283,
      completion: 362,
      cacheRead: 545434,
      cacheWrite: 0,
      ms: 27700,
      finish: 'stop',
      at: now,
    })

    const rep = audit.queryUsageReport({
      range: 'all',
      sessionTitles: new Map([['s-my1eau3t-48hr', '反重力对话']]),
    })
    assert.equal(rep.summary.inputUncached, 4283)
    assert.equal(rep.summary.cacheRead, 545434)
    assert.equal(rep.summary.completion, 362)
    assert.equal(rep.summary.totalTokens, 4283 + 545434 + 362)
    assert.equal(rep.recent[0]!.inputUncached, 4283)
    assert.equal(rep.recent[0]!.sessionTitle, '反重力对话')
  } finally {
    audit.close()
  }
})
