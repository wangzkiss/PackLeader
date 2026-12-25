import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Audit } from '../src/core/audit.ts'
import type { Approver, ApprovalRequest } from '../src/core/approval.ts'
import type { PendingInsert } from '../src/core/loop.ts'
import { Session } from '../src/core/session.ts'
import {
  buildCodexAppServerArgs,
  codexAppServerSandboxOf,
  codexApprovalPolicyOf,
  mapDecisionToCodexApproval,
  runCodexAppServerTurn,
} from '../src/llm/codex-app-server.ts'
import { runCodexTurn } from '../src/llm/codex-cli.ts'

test('codex-app-server: 参数构造、权限档映射与审批决策映射', () => {
  assert.equal(codexApprovalPolicyOf('full'), 'never')
  assert.equal(codexApprovalPolicyOf('guarded'), 'on-request')
  assert.equal(codexApprovalPolicyOf('read-only'), 'on-request')
  assert.equal(codexApprovalPolicyOf('plan'), 'on-request')

  assert.equal(codexAppServerSandboxOf('full'), 'danger-full-access')
  assert.equal(codexAppServerSandboxOf('guarded'), 'workspace-write')
  assert.equal(codexAppServerSandboxOf('read-only'), 'read-only')
  assert.equal(codexAppServerSandboxOf('plan'), 'read-only')

  assert.equal(mapDecisionToCodexApproval('allowed-once'), 'accept')
  assert.equal(mapDecisionToCodexApproval('allowed-session'), 'acceptForSession')
  assert.equal(mapDecisionToCodexApproval('denied'), 'decline')
  assert.equal(mapDecisionToCodexApproval('cancelled'), 'cancel')

  const built = buildCodexAppServerArgs({
    baseURL: 'https://relay.example.com/v1/',
    apiKey: 'sk-secret-value',
    reasoning: 'high',
  })
  assert.equal(built.args[0], 'app-server')
  assert.equal(built.args[1], '--stdio')
  assert.equal(built.args.join(' ').includes('sk-secret-value'), false, 'API Key 绝不能出现在命令行参数中')
  assert.equal(built.envPatch.PACKLEADER_CODEX_API_KEY, 'sk-secret-value')
  assert.ok(built.args.some((a) => a.includes('model_reasoning_effort="high"')))
})

test('codex-app-server: 双向审批（含 allowed-session 记忆）+ 流式事件 + 用量 + threadId 持久化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-codex-app-'))
  const mockPath = join(dir, 'mock-codex-app.mjs')
  await writeFile(
    mockPath,
    `
import readline from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const pendingServerReqs = new Map();
let nextSrvId = 100;
const askClient = (method, params) => new Promise((resolve) => {
  const id = nextSrvId++;
  pendingServerReqs.set(id, resolve);
  send({ id, method, params });
});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method) {
    const fn = pendingServerReqs.get(msg.id);
    if (fn) { pendingServerReqs.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock-codex', version: '0.174.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_codex_001' } } });
    send({ method: 'thread/started', params: { thread: { id: 'thr_codex_001' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_001', status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_codex_001', turn: { id: 'turn_001' } } });
    send({ method: 'item/reasoning/textDelta', params: { delta: '先检查工作区状态' } });

    // 第 1 次命令审批：应弹出审批卡并返回 acceptForSession
    const d1 = await askClient('item/commandExecution/requestApproval', {
      threadId: 'thr_codex_001', turnId: 'turn_001', itemId: 'cmd_1',
      command: 'git status', cwd: process.cwd(), reason: '查看仓库状态'
    });
    // 第 2 次命令审批：同为 shell，应被客户端本会话记忆直接放行，不再弹窗
    const d2 = await askClient('item/commandExecution/requestApproval', {
      threadId: 'thr_codex_001', turnId: 'turn_001', itemId: 'cmd_2',
      command: 'npm test', cwd: process.cwd(), reason: '运行测试'
    });
    // 文件修改审批：用户拒绝 -> decline
    const d3 = await askClient('item/fileChange/requestApproval', {
      threadId: 'thr_codex_001', turnId: 'turn_001', itemId: 'fc_1',
      startedAtMs: Date.now(), reason: '写入危险文件'
    });

    send({ method: 'item/started', params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'git status' } } });
    send({ method: 'item/completed', params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'git status', exitCode: 0, aggregatedOutput: 'clean' } } });
    send({ method: 'item/agentMessage/delta', params: { delta: '审批结果：' } });
    send({ method: 'item/agentMessage/delta', params: { delta: [d1.decision, d2.decision, d3.decision].join(',') } });
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr_codex_001',
        turnId: 'turn_001',
        tokenUsage: { last: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 80 } }
      }
    });
    send({ method: 'turn/completed', params: { threadId: 'thr_codex_001', turn: { id: 'turn_001', status: 'completed' } } });
  }
});
`,
    'utf8',
  )

  const audit = await Audit.open(join(dir, 'audit.sqlite'))
  try {
    const session = await Session.create(dir, {
      cwd: dir,
      model: 'gpt-5.4',
      baseURL: 'codex://local',
      mode: 'guarded',
      version: 'test',
    })
    const asked: ApprovalRequest[] = []
    const approver: Approver = {
      async ask(req) {
        asked.push(req)
        return req.tool === 'shell' ? 'allowed-session' : 'denied'
      },
    }
    let streamed = ''
    let reasoned = ''
    let usageHit = 0
    const res = await runCodexTurn(
      {
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'guarded',
        model: 'gpt-5.4',
        baseURL: 'codex://local',
        apiKey: '',
        approver,
        commandOverride: { command: process.execPath, prefixArgs: [mockPath] },
        renderer: {
          onText: (d) => { streamed += d },
          onReasoning: (d) => { reasoned += d },
          onUsage: () => { usageHit++ },
        },
      },
      '检查项目并执行测试',
    )

    assert.equal(res.reason, 'done')
    assert.equal(streamed, '审批结果：acceptForSession,acceptForSession,decline')
    assert.equal(reasoned, '先检查工作区状态')
    assert.equal(asked.length, 2, '第 2 次同类 shell 应被本会话记忆自动放行，只弹 2 次审批')
    assert.equal(session.meta.codexThreadId, 'thr_codex_001')
    assert.equal(usageHit, 1)
    assert.ok(session.events.some((e) => e.kind === 'approval/decided' && e.decision === 'allowed-session'))
    assert.ok(session.events.some((e) => e.kind === 'approval/decided' && e.decision === 'denied'))
    assert.ok(session.events.some((e) => e.kind === 'tool/result' && e.name === 'shell' && e.ok === true))
  } finally {
    audit.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('codex-app-server: 运行中实时插话（insertQueue -> turn/steer）与 thread/resume + turn/interrupt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-codex-steer-'))
  const mockPath = join(dir, 'mock-codex-steer.mjs')
  await writeFile(
    mockPath,
    `
import readline from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let resumedId = '';
let steeredText = '';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock-codex', version: '0.174.0' } } });
  } else if (msg.method === 'thread/resume') {
    resumedId = msg.params.threadId;
    send({ id: msg.id, result: { thread: { id: resumedId } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_steer_1', status: 'inProgress' } } });
    send({ method: 'turn/started', params: { threadId: resumedId, turn: { id: 'turn_steer_1' } } });
    send({ method: 'item/agentMessage/delta', params: { delta: '正在处理…' } });
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { delta: ' [已吸收插话:' + steeredText + ']' } });
      send({ method: 'turn/completed', params: { threadId: resumedId, turn: { id: 'turn_steer_1', status: 'completed' } } });
    }, 350);
  } else if (msg.method === 'turn/steer') {
    steeredText = msg.params.input?.[0]?.text ?? '';
    send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } });
  } else if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} });
  }
});
`,
    'utf8',
  )

  const audit = await Audit.open(join(dir, 'audit.sqlite'))
  try {
    const session = await Session.create(dir, {
      cwd: dir,
      model: 'gpt-5.4',
      baseURL: 'codex://local',
      mode: 'full',
      version: 'test',
    })
    session.meta = await Session.setMeta(dir, session.id, { codexThreadId: 'thr_existing_99' })

    const insertQueue: PendingInsert[] = []
    const inserted: string[] = []
    setTimeout(() => {
      insertQueue.push({ text: '别改 README', at: Date.now() })
    }, 80)

    const res = await runCodexAppServerTurn(
      {
        command: process.execPath,
        prefixArgs: [mockPath],
        dataDir: dir,
        cwd: dir,
        session,
        audit,
        mode: 'full',
        model: 'gpt-5.4',
        baseURL: 'codex://local',
        apiKey: '',
        insertQueue,
        renderer: {
          onUserInsert: (txt) => inserted.push(txt),
        },
      },
      '重构一下模块',
    )

    assert.equal(res.reason, 'done')
    assert.deepEqual(inserted, ['别改 README'])
    assert.match(res.text, /\[已吸收插话:别改 README\]/)
    assert.equal(session.meta.codexThreadId, 'thr_existing_99')
  } finally {
    audit.close()
    await rm(dir, { recursive: true, force: true })
  }
})
