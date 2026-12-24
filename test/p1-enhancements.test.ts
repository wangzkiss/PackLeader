import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ApprovalBroker } from '../src/core/approval.ts'
import { Audit } from '../src/core/audit.ts'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { Agent } from '../src/core/loop.ts'
import { LspManager } from '../src/core/lsp.ts'
import { MemoryStore, searchMemories } from '../src/core/memory.ts'
import { loadPlan } from '../src/core/plan.ts'
import { Policy } from '../src/core/policy.ts'
import { Session } from '../src/core/session.ts'
import { loadSettings, saveSettings } from '../src/core/settings.ts'
import { OpenAiClient } from '../src/llm/openai.ts'
import { buildRoutedClients } from '../src/llm/router.ts'
import { createGitTools } from '../src/tools/git.ts'
import { createDefaultTools } from '../src/tools/index.ts'
import { createLspTools } from '../src/tools/lsp.ts'
import { createMemoryTools } from '../src/tools/memory.ts'
import { startFakeLlm } from './fake-llm.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout
}

async function makeGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p1-git-'))
  await git(dir, ['init'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await writeFile(join(dir, 'app.ts'), 'export const answer = 42\n', 'utf8')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'initial commit'])
  return dir
}

test('P1-plan: Plan Mode 拒绝源码写入，放行 plan_write 并持久化结构化计划', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p1-plan-'))
  const fake = await startFakeLlm([
    {
      toolCalls: [
        { name: 'write', args: { path: 'evil.ts', content: 'x' } },
        {
          name: 'plan_write',
          args: {
            title: '重构登录模块',
            goal: '拆分鉴权逻辑并补单测',
            files: ['src/auth.ts', 'test/auth.test.ts'],
            steps: ['抽离 token 校验函数', '补充单测'],
            verification: 'npm test',
          },
        },
      ],
    },
    { text: '计划已生成，请审阅' },
  ])
  const audit = await Audit.open(join(dir, 'audit.sqlite'))
  try {
    const session = await Session.create(dir, { cwd: dir, model: 'm', baseURL: fake.url, mode: 'plan', version: 'test' })
    const agent = new Agent({
      session,
      llm: new OpenAiClient({ baseURL: fake.url, apiKey: 'k', model: 'm' }),
      tools: createDefaultTools({ root: dir, dataDir: dir }),
      policy: new Policy(dir, 'plan'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(join(dir, 'ckpt')),
      audit,
      dataDir: dir,
      verify: null,
    })
    const res = await agent.runTurn('帮我规划重构登录模块')
    assert.equal(res.reason, 'done')

    // write 被 plan 模式拦截
    const writeRes = session.events.find((e) => e.kind === 'tool/result' && e.name === 'write')
    assert.ok(writeRes && writeRes.kind === 'tool/result' && !writeRes.ok && writeRes.content.includes('plan 模式'))
    await assert.rejects(() => readFile(join(dir, 'evil.ts'), 'utf8'))

    // plan_write 成功落盘
    const plan = await loadPlan(dir, session.id)
    assert.ok(plan)
    assert.equal(plan.title, '重构登录模块')
    assert.equal(plan.steps.length, 2)
    assert.equal(plan.status, 'draft')
  } finally {
    audit.close()
    await fake.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-memory: 结构化记忆 + SQLite FTS5 中文混合检索 + 路径加权 + 过期过滤', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p1-mem-'))
  try {
    const store = new MemoryStore(dir, dir)
    const glob = MemoryStore.forGlobal(dir)
    await store.add('Windows 上 PowerShell 5.1 不支持 &&，必须用分号分隔', {
      category: 'gotcha',
      tags: ['windows', 'powershell'],
      relatedPaths: ['src/tools/shell.ts'],
    })
    await store.add('前端构建命令是 npm run web:build', {
      category: 'workflow',
      tags: ['frontend', 'build'],
      relatedPaths: ['ui-web/'],
    })
    await store.add('临时发版冻结窗口（已过期）', {
      category: 'fact',
      expiresAt: Date.now() - 60_000,
    })
    await glob.add('回答尽量简明扼要，优先给出代码链接', { category: 'preference' })

    const all = [...(await store.all()), ...(await glob.all())]
    const hits = await searchMemories(all, 'PowerShell 分号', { path: 'src/tools/shell.ts' })
    assert.ok(hits.length >= 1)
    assert.match(hits[0]!.item.text, /PowerShell 5\.1/)
    assert.equal(hits.some((h) => h.item.text.includes('已过期')), false, '过期记忆必须被过滤')

    // memory_search 工具端到端调用
    const tools = createMemoryTools(store, glob)
    const searchTool = tools.find((t) => t.name === 'memory_search')!
    const out = await searchTool.run(
      { root: dir, spillDir: dir, maxOutputBytes: 16384 },
      { query: '前端构建', path: 'ui-web/src/App.tsx' },
    )
    assert.match(out.content, /web:build/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-git: 原生只读 Git 工具集返回准确状态/差异/日志/归属', async () => {
  const repo = await makeGitRepo()
  try {
    await writeFile(join(repo, 'app.ts'), 'export const answer = 99\n', 'utf8')
    const tools = createGitTools(repo)
    const ctx = { root: repo, spillDir: repo, maxOutputBytes: 16384 }

    const st = await tools.find((t) => t.name === 'git_status')!.run(ctx, {})
    assert.equal(st.exitCode, 0)
    assert.match(st.content, /app\.ts/)

    const diff = await tools.find((t) => t.name === 'git_diff')!.run(ctx, { path: 'app.ts' })
    assert.equal(diff.exitCode, 0)
    assert.match(diff.content, /\+export const answer = 99/)

    const log = await tools.find((t) => t.name === 'git_log')!.run(ctx, { limit: 5 })
    assert.equal(log.exitCode, 0)
    assert.match(log.content, /initial commit/)

    const blame = await tools.find((t) => t.name === 'git_blame')!.run(ctx, { path: 'app.ts', start_line: 1, end_line: 1 })
    assert.equal(blame.exitCode, 0)
    assert.match(blame.content, /export const answer = 99/)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('P1-lsp: 轻量 LSP 桥接正确解析 diagnostics / definition / references / hover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p1-lsp-'))
  const sampleFile = join(dir, 'demo.ts')
  const mockServer = join(dir, 'mock-lsp.mjs')
  await writeFile(sampleFile, 'export const x: number = "bad"\n', 'utf8')
  await writeFile(
    mockServer,
    `
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...obj }), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n');
    if (i < 0) return;
    const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii'));
    const len = Number(m[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === 'textDocument/didOpen') {
      send({
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: msg.params.textDocument.uri,
          diagnostics: [{ range: { start: { line: 0, character: 13 } }, severity: 1, message: 'Type string is not assignable to number' }],
        },
      });
    } else if (msg.method === 'textDocument/definition') {
      send({ id: msg.id, result: { uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 13 } } } });
    } else if (msg.method === 'textDocument/references') {
      send({ id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 13 } } }] });
    } else if (msg.method === 'textDocument/hover') {
      send({ id: msg.id, result: { contents: { kind: 'markdown', value: 'const x: number' } } });
    } else if (msg.method === 'shutdown') {
      send({ id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    'utf8',
  )

  const manager = new LspManager(dir, [
    { id: 'mock-ts', languageIds: { '.ts': 'typescript' }, command: process.execPath, args: [mockServer] },
  ])
  try {
    assert.equal(manager.hasAnyServer(), true)
    const tools = createLspTools(dir, { manager })
    const ctx = { root: dir, spillDir: dir, maxOutputBytes: 16384 }

    const diag = await tools.find((t) => t.name === 'lsp_diagnostics')!.run(ctx, { path: 'demo.ts' })
    assert.match(diag.content, /\[ERROR\] demo\.ts:1:14 Type string is not assignable to number/)

    const def = await tools.find((t) => t.name === 'lsp_definition')!.run(ctx, { path: 'demo.ts', line: 1, col: 14 })
    assert.match(def.content, /demo\.ts:1:14/)

    const refs = await tools.find((t) => t.name === 'lsp_references')!.run(ctx, { path: 'demo.ts', line: 1, col: 14 })
    assert.match(refs.content, /demo\.ts:1:14/)

    const hov = await tools.find((t) => t.name === 'lsp_hover')!.run(ctx, { path: 'demo.ts', line: 1, col: 14 })
    assert.match(hov.content, /const x: number/)
  } finally {
    await manager.closeAll()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-shell-undo: 原生 shell 工具修改的文件通过 Shadow Git 快照支持 pl undo 恢复', async () => {
  const repo = await makeGitRepo()
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-p1-shell-undo-'))
  const fake = await startFakeLlm([
    {
      toolCalls: [
        { name: 'shell', args: { command: 'node -e "require(\'fs\').writeFileSync(\'app.ts\', \'export const answer = 0\\n\')"' } },
      ],
    },
    { text: '已通过 shell 修改 app.ts' },
  ])
  const audit = await Audit.open(join(dataDir, 'audit.sqlite'))
  try {
    const ckpt = new Checkpoints(join(dataDir, 'ckpt'))
    const session = await Session.create(dataDir, { cwd: repo, model: 'm', baseURL: fake.url, mode: 'full', version: 'test' })
    const agent = new Agent({
      session,
      llm: new OpenAiClient({ baseURL: fake.url, apiKey: 'k', model: 'm' }),
      tools: createDefaultTools({ root: repo, dataDir }),
      policy: new Policy(repo, 'full'),
      broker: new ApprovalBroker('allow'),
      checkpoints: ckpt,
      audit,
      dataDir,
      verify: null,
    })
    await agent.runTurn('用 shell 改一下 app.ts')
    assert.equal(await readFile(join(repo, 'app.ts'), 'utf8'), 'export const answer = 0\n')

    const undone = await ckpt.undo(session.id, 1)
    assert.equal(undone.restored.length, 1)
    assert.equal(await readFile(join(repo, 'app.ts'), 'utf8'), 'export const answer = 42\n')
  } finally {
    audit.close()
    await fake.close()
    await rm(repo, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('P1-router: 主供应商 503 自动 Fallback 备用供应商，且 settings.routes 正确持久化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p1-router-'))
  const primary = await startFakeLlm([{ error: { status: 503, body: '{"error":{"message":"upstream down"}}' } }])
  const backup = await startFakeLlm([{ text: '来自备用供应商的成功回复' }])
  const audit = await Audit.open(join(dir, 'audit.sqlite'))
  const notices: string[] = []
  try {
    await saveSettings(dir, {
      providers: [
        { id: 'p-main', name: '主节点', baseURL: primary.url, apiKey: 'k1', model: 'main-m' },
        { id: 'p-bak', name: '备用节点', baseURL: backup.url, apiKey: 'k2', model: 'bak-m' },
      ],
      activeProvider: 'p-main',
      routes: { fastModel: 'fast-m', fastProviderId: 'p-bak', fallbackProviderIds: ['p-bak'] },
    })
    const loaded = await loadSettings(dir)
    assert.equal(loaded.routes?.fastModel, 'fast-m')
    assert.deepEqual(loaded.routes?.fallbackProviderIds, ['p-bak'])

    const routed = buildRoutedClients({
      providers: loaded.providers ?? [],
      primaryProviderId: 'p-main',
      routes: loaded.routes,
    })
    assert.equal(routed.fastLlm?.cfg.model, 'fast-m')
    assert.equal(routed.fallbackLlms.length, 1)

    const session = await Session.create(dir, { cwd: dir, model: 'main-m', baseURL: primary.url, mode: 'read-only', version: 'test' })
    const agent = new Agent({
      session,
      llm: new OpenAiClient({ baseURL: primary.url, apiKey: 'k1', model: 'main-m', retries: 0 }),
      fastLlm: routed.fastLlm,
      fallbackLlms: routed.fallbackLlms,
      tools: createDefaultTools({ root: dir, dataDir: dir }),
      policy: new Policy(dir, 'read-only'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(join(dir, 'ckpt')),
      audit,
      dataDir: dir,
      verify: null,
      renderer: { onNotice: (t) => notices.push(t) },
    })
    const res = await agent.runTurn('测试自动降级')
    assert.equal(res.reason, 'done')
    assert.equal(res.text, '来自备用供应商的成功回复')
    assert.ok(notices.some((n) => n.includes('自动切换至备用供应商')))
  } finally {
    audit.close()
    await primary.close()
    await backup.close()
    await rm(dir, { recursive: true, force: true })
  }
})
