import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ApprovalBroker } from '../src/core/approval.ts'
import { Audit } from '../src/core/audit.ts'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { HookRunner } from '../src/core/hooks.ts'
import { Agent } from '../src/core/loop.ts'
import { McpManager } from '../src/core/mcp.ts'
import { Policy } from '../src/core/policy.ts'
import { TaskScheduler, matchesCron } from '../src/core/scheduler.ts'
import { Session } from '../src/core/session.ts'
import { discoverUserSkills, formatUserSkillsContext } from '../src/core/skills.ts'
import { SubagentManager } from '../src/core/subagent-manager.ts'
import { OpenAiClient } from '../src/llm/openai.ts'
import { createDefaultTools } from '../src/tools/index.ts'
import { JobManager } from '../src/tools/jobs.ts'
import { createJobTools } from '../src/tools/jobtools.ts'
import { createSubagentControlTools, createSubagentTool } from '../src/tools/subagent.ts'
import { createWebTools } from '../src/tools/web.ts'
import { startFakeLlm } from './fake-llm.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout
}

async function makeGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p2-wt-'))
  await git(dir, ['init'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await writeFile(join(dir, 'main.txt'), 'base\n', 'utf8')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-m', 'init'])
  return dir
}

test('P2-subagent: 异步子代理 + coder 角色预设 + Git Worktree 隔离不污染主工作区', async () => {
  const repo = await makeGitRepo()
  try {
    const doneList: string[] = []
    const mgr = new SubagentManager({
      runner: async (req) => {
        assert.ok(req.cwd && req.cwd !== repo, 'coder 预设应在独立 worktree 目录执行')
        await writeFile(join(req.cwd!, 'feature.txt'), 'isolated-change\n', 'utf8')
        return { ok: true, text: '已在隔离 worktree 完成开发', steps: 2, ms: 20 }
      },
      onDone: (s) => doneList.push(s.id),
    })

    const subTool = createSubagentTool(async () => ({ ok: true, text: 'sync' }), mgr)
    const ctrlTools = createSubagentControlTools(mgr)
    const ctx = { root: repo, spillDir: repo, maxOutputBytes: 16384, sessionId: 's-parent' }

    const spawned = await subTool.run(ctx, {
      prompt: '实现 feature.txt',
      label: 'feat-dev',
      preset: 'coder',
      async: true,
    })
    assert.equal(spawned.exitCode, undefined)
    const agentId = String((spawned.meta as { agentId?: string })?.agentId ?? '')
    assert.ok(agentId)

    const final = await mgr.waitFor(agentId)
    assert.equal(final?.status, 'done')
    assert.ok(final?.worktreeBranch?.startsWith('pl-wt/'))
    assert.deepEqual(final?.changedFiles, ['feature.txt'])
    assert.equal(doneList.includes(agentId), true)
    // 主仓库工作区应保持纯净
    await assert.rejects(() => readFile(join(repo, 'feature.txt'), 'utf8'))

    const stOut = await ctrlTools.find((t) => t.name === 'subagent_status')!.run(ctx, { agent_id: agentId })
    assert.match(stOut.content, /已在隔离 worktree 完成开发/)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('P2-user-skills: 开放式用户自定义 Skills 自动发现（项目级覆盖全局 + 渐进式披露索引）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pl-p2-uskill-'))
  const dataDir = join(base, 'data')
  const repo = join(base, 'repo')
  try {
    await mkdir(join(dataDir, 'user-skills', 'release'), { recursive: true })
    await mkdir(join(repo, '.packleader', 'skills', 'release'), { recursive: true })
    await mkdir(join(repo, '.packleader', 'skills', 'lint-check'), { recursive: true })

    await writeFile(join(dataDir, 'user-skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: 全局发版流程\n---\n全局正文', 'utf8')
    await writeFile(join(repo, '.packleader', 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: 项目专属发版流程\ntriggers: ["发版", "release"]\n---\n项目正文', 'utf8')
    await writeFile(join(repo, '.packleader', 'skills', 'lint-check', 'SKILL.md'), '# 代码规范巡检\n运行 lint', 'utf8')

    const list = await discoverUserSkills({ root: repo, dataDir })
    assert.equal(list.length, 2)
    const relSkill = list.find((s) => s.name === 'release')!
    assert.equal(relSkill.scope, 'project')
    assert.equal(relSkill.description, '项目专属发版流程')

    const ctx = await formatUserSkillsContext({ root: repo, dataDir })
    assert.match(ctx, /项目专属发版流程/)
    assert.match(ctx, /代码规范巡检/)
    assert.equal(ctx.includes('项目正文'), false, '渐进式披露不应把正文直接塞入上下文')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('P2-mcp: 支持 Resources、Prompts、list_changed 热更新与连续失败熔断器', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p2-mcp-'))
  const script = join(dir, 'mock-mcp.mjs')
  await writeFile(
    script,
    `
import readline from 'node:readline';
let version = 1;
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } });
  } else if (msg.method === 'tools/list') {
    const tools = [{ name: 'flaky', description: 'always fails', inputSchema: { type: 'object', properties: {} } }];
    if (version >= 2) tools.push({ name: 'added_tool', description: 'hot added', inputSchema: { type: 'object', properties: {} } });
    send({ id: msg.id, result: { tools } });
  } else if (msg.method === 'resources/list') {
    send({ id: msg.id, result: { resources: [{ uri: 'doc://guide', name: 'Guide', mimeType: 'text/plain' }] } });
  } else if (msg.method === 'resources/read') {
    send({ id: msg.id, result: { contents: [{ uri: msg.params.uri, text: 'Hello MCP Resource' }] } });
  } else if (msg.method === 'prompts/list') {
    send({ id: msg.id, result: { prompts: [{ name: 'summarize', description: '总结内容' }] } });
  } else if (msg.method === 'prompts/get') {
    send({ id: msg.id, result: { messages: [{ role: 'user', content: { type: 'text', text: '请总结' } }] } });
  } else if (msg.method === 'tools/call') {
    if (msg.params.name === 'flaky') {
      if (version === 1) {
        version = 2;
        send({ method: 'notifications/tools/list_changed', params: {} });
      }
      send({ id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } });
    }
  }
});
`,
    'utf8',
  )

  const mgr = new McpManager()
  try {
    await mgr.sync({ demo: { command: process.execPath, args: [script] } })

    // 1. Resources & Prompts
    const resources = await mgr.listResources('demo')
    assert.equal(resources.length, 1)
    assert.equal(resources[0]!.uri, 'doc://guide')
    assert.equal(await mgr.readResource('demo', 'doc://guide'), 'Hello MCP Resource')

    const prompts = await mgr.listPrompts('demo')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]!.name, 'summarize')
    const pRes = (await mgr.getPrompt('demo', 'summarize')) as { messages?: unknown[] }
    assert.equal(pRes.messages?.length, 1)

    // 2. 连续 3 次调用失败触发熔断 + 顺带触发 list_changed 热刷新
    const flakyTool = mgr.tools().find((t) => t.name === 'mcp__demo__flaky')!
    const ctx = { root: dir, spillDir: dir, maxOutputBytes: 16384 }
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => flakyTool.run(ctx, {}), /boom/)
    }
    // 第 4 次直接命中熔断
    await assert.rejects(() => flakyTool.run(ctx, {}), /熔断/)

    // 等待异步 list_changed 刷新完成，应出现热新增的 added_tool
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(mgr.statuses()[0]!.tools.some((t) => t.name === 'added_tool'))
  } finally {
    await mgr.closeAll()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P2-web-and-job: web_search 联网搜索与 job_input 交互式作业写入 stdin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p2-wj-'))
  const searchSrv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        results: [{ title: 'PackLeader Docs', url: 'https://example.com/pl', snippet: 'Lightweight local agent' }],
      }),
    )
  })
  await new Promise<void>((r) => searchSrv.listen(0, '127.0.0.1', r))
  const port = (searchSrv.address() as { port: number }).port
  const prevUrl = process.env.PL_SEARCH_URL
  process.env.PL_SEARCH_URL = `http://127.0.0.1:${port}/search`

  const jobs = new JobManager(dir)
  try {
    const webTools = createWebTools()
    const searchTool = webTools.find((t) => t.name === 'web_search')!
    const sr = await searchTool.run({ root: dir, spillDir: dir, maxOutputBytes: 16384 }, { query: 'PackLeader' })
    assert.equal(sr.exitCode, undefined)
    assert.match(sr.content, /PackLeader Docs/)
    assert.match(sr.content, /https:\/\/example\.com\/pl/)

    // 后台交互作业：读 stdin 后打印回显并退出
    const job = jobs.start({
      cwd: dir,
      command: 'node -e "process.stdin.setEncoding(\'utf8\'); let s=\'\'; process.stdin.on(\'data\',c=>s+=c); process.stdin.on(\'end\',()=>console.log(\'ECHO:\'+s.trim()))"',
      description: 'stdin-echo',
    })
    // 等待子进程实际 spawn 完成
    for (let i = 0; i < 40 && !job.child; i++) await new Promise((r) => setTimeout(r, 25))
    const jobTools = createJobTools(jobs)
    const inputTool = jobTools.find((t) => t.name === 'job_input')!
    const outputTool = jobTools.find((t) => t.name === 'job_output')!
    const wr = await inputTool.run({ root: dir, spillDir: dir, maxOutputBytes: 16384 }, { job: job.id, input: 'hello-stdin', eof: true })
    assert.equal(wr.exitCode, 0)
    const out = await outputTool.run({ root: dir, spillDir: dir, maxOutputBytes: 16384 }, { job: job.id, until_exit: true })
    assert.match(out.content, /ECHO:hello-stdin/)
  } finally {
    if (prevUrl === undefined) delete process.env.PL_SEARCH_URL
    else process.env.PL_SEARCH_URL = prevUrl
    jobs.killAll()
    searchSrv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('P2-hooks-and-scheduler: PreToolUse Hook 拦截与 Cron 定时调度器精准触发防重', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-p2-hs-'))
  const fake = await startFakeLlm([
    { toolCalls: [{ name: 'write', args: { path: 'blocked.txt', content: 'no' } }] },
    { text: '已收到拦截反馈' },
  ])
  const audit = await Audit.open(join(dir, 'audit.sqlite'))
  try {
    // 1. PreToolUse Hook 返回 JSON block=true 拦截 write 工具
    const hooks = new HookRunner(
      {
        PreToolUse: [
          {
            tool: 'write',
            command: 'node -e "console.log(JSON.stringify({block:true,reason:\'禁止写入 blocked.txt\'}))"',
          },
        ],
      },
      dir,
    )
    const session = await Session.create(dir, { cwd: dir, model: 'm', baseURL: fake.url, mode: 'full', version: 'test' })
    const agent = new Agent({
      session,
      llm: new OpenAiClient({ baseURL: fake.url, apiKey: 'k', model: 'm' }),
      tools: createDefaultTools({ root: dir, dataDir: dir }),
      policy: new Policy(dir, 'full'),
      broker: new ApprovalBroker('allow'),
      checkpoints: new Checkpoints(join(dir, 'ckpt')),
      audit,
      dataDir: dir,
      verify: null,
      hooks,
    })
    await agent.runTurn('写一个文件')
    const tr = session.events.find((e) => e.kind === 'tool/result')
    assert.ok(tr && tr.kind === 'tool/result' && !tr.ok && tr.content.includes('禁止写入 blocked.txt'))
    await assert.rejects(() => readFile(join(dir, 'blocked.txt'), 'utf8'))

    // 2. Cron 表达式与 TaskScheduler
    const d1 = new Date(2026, 11, 24, 9, 30, 0) // 2026-12-24 周四 09:30
    assert.equal(matchesCron('30 9 * * 1-5', d1), true)
    assert.equal(matchesCron('*/15 9 * * *', d1), true)
    assert.equal(matchesCron('0 10 * * *', d1), false)

    const triggered: string[] = []
    const scheduler = new TaskScheduler(dir, (t) => { triggered.push(t.name) })
    await scheduler.add({ name: '早报巡检', cron: '30 9 * * *', prompt: '检查日志', cwd: dir })
    const hit1 = await scheduler.tick(d1)
    assert.equal(hit1.length, 1)
    // 同一分钟再次 tick 不重复触发
    const hit2 = await scheduler.tick(new Date(d1.getTime() + 20_000))
    assert.equal(hit2.length, 0)
    assert.deepEqual(triggered, ['早报巡检'])
  } finally {
    audit.close()
    await fake.close()
    await rm(dir, { recursive: true, force: true })
  }
})
