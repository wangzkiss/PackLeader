/**
 * 主机协议 e2e：真的起一个子进程，用 NDJSON 说话。
 * 这层是 GUI 的唯一接口，坏了窗口就全瞎，所以必须被测试覆盖。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { startFakeLlm } from './fake-llm.ts'
import { Session } from '../src/core/session.ts'

const HOST = join(import.meta.dirname, '..', 'src', 'host.ts')

interface Line {
  type: string
  [k: string]: unknown
}

class HostProc {
  readonly child: ChildProcessWithoutNullStreams
  private buf = ''
  private queue: Line[] = []
  readonly seen: Line[] = []
  stderr = ''

  constructor(args: string[], extraEnv: Record<string, string> = {}) {
    this.child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', HOST, ...args], {
      // PL_PERF=off：测试起的 host 不要往用户真实的 perf 目录里写日志
      // extraEnv 用来把跑测试那台机器上的 PL_API_KEY / OPENAI_API_KEY 之类清成空串，
      // 否则「不传 --api-key」的测试会悄悄吃到开发机的环境变量
      env: { ...process.env, NO_COLOR: '1', PL_PERF: 'off', PL_LOGS: join(tmpdir(), 'pl-test-logs-' + process.pid), ...extraEnv },
      windowsHide: true,
    })
    this.child.stdout.on('data', (b: Buffer) => {
      this.buf += b.toString('utf8')
      let i: number
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 1)
        if (!line.trim()) continue
        const evt = JSON.parse(line) as Line
        this.seen.push(evt)
        this.queue.push(evt)
      }
    })
    this.child.stderr.on('data', (b: Buffer) => {
      this.stderr += b.toString('utf8')
    })
  }

  send(cmd: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`)
  }

  /** 从缓冲区里取第一个该类型的事件；没有就轮询等（协议顺序确定，够用且不脆） */
  async next(type: string, timeoutMs = 20_000): Promise<Line> {
    const t0 = Date.now()
    for (;;) {
      const i = this.queue.findIndex((e) => e.type === type)
      if (i !== -1) return this.queue.splice(i, 1)[0]!
      if (this.stderr) throw new Error(`host 写了 stderr：${this.stderr}`)
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`等 ${type} 超时；已收到：${this.seen.map((e) => e.type).join(',')}`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  /** 断言某类型事件没出现过（用于「read-only 不该弹审批」这类检查） */
  has(type: string): boolean {
    return this.seen.some((e) => e.type === type)
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    // 等 exit 而不是 close：close 要等 stdout/stderr 管道全部关闭，后台作业（如 ping -n 60）
    // 若在 host 退出时还握着继承的管道，host 早已退出这里却会卡到子进程自然结束
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    await new Promise((r) => this.child.on('exit', r))
  }
}

async function setup(): Promise<{ host: HostProc; root: string; dataDir: string; llm: Awaited<ReturnType<typeof startFakeLlm>>; close: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'pl-host-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-host-data-'))
  const llm = await startFakeLlm([
    { toolCalls: [{ id: 'c1', name: 'write', args: { path: 'a.txt', content: 'hello host\n' } }] },
    { text: '写好了' },
  ])
  const host = new HostProc([
    '--cwd',
    root,
    '--data-dir',
    dataDir,
    '--base-url',
    llm.url,
    '--api-key',
    'sk-x',
    '--model',
    'demo-model',
  ])
  return { host, root, dataDir, llm, close: async () => { await host.close(); await llm.close() } }
}

/** 只回 /models 的假端点：验证「一次拉所有供应商」时的正常那一家 */
async function startModelServer(ids: string[]): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }))
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('假 /models 启动失败')
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok()))),
  }
}

test('host: 后台作业在 ready 里带 jobs 快照，起停推 jobs 事件，job-kill 能终止', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-jobs-host-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-jobs-host-data-'))
  // 假模型：先开一个后台长作业，再结束本轮
  const longCmd = process.platform === 'win32' ? 'ping -n 60 127.0.0.1' : 'sleep 60'
  const llm = await startFakeLlm([
    { toolCalls: [{ id: 'c1', name: 'shell', args: { command: longCmd, background: true, description: '长作业' } }] },
    { text: '已经在后台跑了' },
  ])
  const host = new HostProc([
    '--cwd', root, '--data-dir', dataDir, '--mode', 'full',
    '--base-url', llm.url, '--api-key', 'sk-x', '--model', 'demo-model',
  ])
  try {
    const ready = await host.next('ready')
    assert.deepEqual(ready.jobs, [], '刚启动时没有作业')

    host.send({ cmd: 'task', text: '跑个长任务' })
    const started = await host.next('jobs')
    const list = started.jobs as Array<{ id: string; status: string; description?: string }>
    assert.equal(list.length, 1)
    assert.equal(list[0]!.status, 'running')
    assert.equal(list[0]!.description, '长作业')
    const jobId = list[0]!.id
    await host.next('turn-end')

    // ready 里也要带上当前作业（切会话/刷新界面时不丢）
    host.send({ cmd: 'resync' })
    const again = await host.next('ready')
    assert.ok((again.jobs as Array<{ id: string }>).some((j) => j.id === jobId))

    // 界面点「终止」→ job-kill → 状态变 killed 并推一次 jobs
    host.send({ cmd: 'job-kill', job: jobId })
    const afterKill = await host.next('jobs', 15_000)
    const killed = (afterKill.jobs as Array<{ id: string; status: string }>).find((j) => j.id === jobId)
    assert.equal(killed?.status, 'killed')

    // 新会话不继承上一个对话的作业条：job-clear 能清掉已结束的，之后切新会话列表为空。
    // 进程真正结束（close→finish→notify）会再推一次 jobs，队列里可能还排着旧快照，所以轮询到空为止。
    host.send({ cmd: 'job-clear' })
    let clearedJobs: unknown[] | null = null
    for (let i = 0; i < 6; i++) {
      const ev = await host.next('jobs', 5_000)
      if (Array.isArray(ev.jobs) && ev.jobs.length === 0) {
        clearedJobs = ev.jobs
        break
      }
    }
    assert.deepEqual(clearedJobs, [], '已结束的作业被清除')
    host.send({ cmd: 'new-session' })
    const fresh = await host.next('ready')
    assert.deepEqual(fresh.jobs, [], '新对话里不应出现旧对话的作业条')
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: 后台作业条按会话隔离——旧对话还在跑的作业不出现在新对话里', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-jobs-iso-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-jobs-iso-data-'))
  const longCmd = process.platform === 'win32' ? 'ping -n 60 127.0.0.1' : 'sleep 60'
  const llm = await startFakeLlm([
    { toolCalls: [{ id: 'c1', name: 'shell', args: { command: longCmd, background: true, description: '旧对话的长作业' } }] },
    { text: '在后台跑了' },
  ])
  const host = new HostProc([
    '--cwd', root, '--data-dir', dataDir, '--mode', 'full',
    '--base-url', llm.url, '--api-key', 'sk-x', '--model', 'demo-model',
  ])
  try {
    await host.next('ready')
    host.send({ cmd: 'task', text: '起个长任务' })
    const started = await host.next('jobs')
    const list = started.jobs as Array<{ id: string; status: string; sessionId?: string }>
    assert.equal(list.length, 1)
    assert.equal(list[0]!.status, 'running')
    assert.ok(list[0]!.sessionId, '作业要带上发起它的会话 id')
    const jobId = list[0]!.id
    const firstSession = String(list[0]!.sessionId)
    await host.next('turn-end')

    // 新对话：旧对话那条还在跑的作业不能出现在新会话的作业条里
    host.send({ cmd: 'new-session' })
    const fresh = await host.next('ready')
    assert.notEqual(String(fresh.session), firstSession, '确实换了会话')
    assert.deepEqual(fresh.jobs, [], '新对话不该列出别的对话的作业')

    // 切回旧对话：那条作业还在（没被误删）
    host.send({ cmd: 'load-session', id: firstSession })
    const back = await host.next('ready')
    assert.ok((back.jobs as Array<{ id: string }>).some((j) => j.id === jobId), '切回原会话作业条仍在')

    // 清理：终止它，让 host 退出时不留孤儿进程
    host.send({ cmd: 'job-kill', job: jobId })
    await host.next('jobs', 15_000)
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: load-config reloads hand-edited settings and applies them to the running client', async () => {
  const s = await setup()
  try {
    await s.host.next('ready')
    await writeFile(
      join(s.dataDir, 'config.json'),
      JSON.stringify({ baseURL: 'https://edited.example/v1', apiKey: 'sk-edited-key', model: 'edited-model', verify: 'npm test', vision: false }),
      'utf8',
    )

    s.host.send({ cmd: 'load-config' })
    const loaded = await s.host.next('config-loaded')
    assert.equal(loaded.baseURL, 'https://edited.example/v1')
    assert.equal(loaded.model, 'edited-model')
    assert.equal(loaded.apiKeyMasked, 'sk-e…-key')
    assert.equal(loaded.hasKey, true)
    assert.equal(loaded.verify, 'npm test')
    assert.equal(loaded.vision, false)
    // 没在 config.json 里写超时：回报的是内置默认（首字节 120s / 空闲 180s / 整体 900s）
    assert.equal(loaded.firstByteSecs, 120)
    assert.equal(loaded.idleSecs, 180)
    assert.equal(loaded.requestSecs, 900)

    // 手改超时（长上下文 prefill 慢的网关）→ 不重启就作用到运行中的客户端
    await writeFile(join(s.dataDir, 'config.json'), JSON.stringify({ firstByteSecs: 240, idleSecs: 300 }), 'utf8')
    s.host.send({ cmd: 'load-config' })
    const reloaded = await s.host.next('config-loaded')
    assert.equal(reloaded.firstByteSecs, 240)
    assert.equal(reloaded.idleSecs, 300)
    assert.equal(reloaded.requestSecs, 900, '没写的字段回到默认，不粘着上一次的值')
    assert.equal(reloaded.baseURL, 'https://edited.example/v1', '只改了超时的文件不该把端点冲掉')
  } finally {
    await s.close()
  }
})

test('host: ready sends a question index and history-slice returns only the requested turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-history-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-history-data-'))
  const savedSession = await Session.create(dataDir, {
    cwd: root,
    model: 'demo-model',
    baseURL: 'http://127.0.0.1',
    mode: 'guarded',
    version: '0.1.0',
  })
  await savedSession.append({ kind: 'user/message', text: '定位慢查询' })
  await savedSession.append({ kind: 'assistant/message', text: '先检查索引', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
  await savedSession.append({ kind: 'turn/start', turn: 1 })
  await savedSession.append({ kind: 'user/message', text: '然后检查缓存' })
  await savedSession.append({ kind: 'assistant/message', text: '检查缓存命中率', reasoning: '', toolCalls: [], ms: 10, finish: 'stop' })
  const llm = await startFakeLlm([{ text: '完成' }])
  const host = new HostProc([
    '--cwd', root,
    '--data-dir', dataDir,
    '--resume', savedSession.id,
    '--base-url', llm.url,
    '--api-key', 'sk-x',
    '--model', 'demo-model',
  ])
  try {
    const ready = await host.next('ready')
    assert.equal(ready.historyCount, 6)
    assert.equal(ready.events, undefined, 'ready must not transmit the full conversation')
    const questions = ready.questions as Array<{ eventIndex: number; text: string }>
    assert.deepEqual(questions.map((q) => ({ eventIndex: q.eventIndex, text: q.text })), [
      { eventIndex: 1, text: '定位慢查询' },
      { eventIndex: 4, text: '然后检查缓存' },
    ])

    host.send({ cmd: 'history-slice', session: savedSession.id, requestId: 1, mode: 'tail' })
    const slice = await host.next('history-slice')
    assert.equal(slice.requestId, 1)
    // tail 默认取最后 40 个事件（这里整个会话才 5 个），所以从 0 开始；
    // 起点要落在事件边界上，不能从 tool/result、step/end 这种半截事件起头。
    assert.equal(slice.from, 0)
    assert.deepEqual((slice.events as Array<{ kind: string }>).map((event) => event.kind), [
      'session/start',
      'user/message',
      'assistant/message',
      'turn/start',
      'user/message',
      'assistant/message',
    ])

    // tailEvents 有 8 的下限（再小就退回整段会话）；这里整个会话才 6 个事件，
    // 所以给 2 也是从头开始，不会切在半截事件上。
    host.send({ cmd: 'history-slice', session: savedSession.id, requestId: 11, mode: 'tail', tailEvents: 2 })
    const narrowTail = await host.next('history-slice')
    assert.equal(narrowTail.from, 0)
    assert.equal((narrowTail.events as unknown[]).length, (slice.events as unknown[]).length)

    host.send({ cmd: 'history-slice', session: savedSession.id, requestId: 2, mode: 'around', target: 1 })
    const around = await host.next('history-slice')
    assert.equal(around.from, 1)
    assert.equal(around.jumpTo, 1)
    assert.deepEqual((around.events as Array<{ kind: string }>).map((event) => event.kind), ['user/message', 'assistant/message'])

    host.send({ cmd: 'history-slice', session: savedSession.id, requestId: 21, mode: 'active', target: 4 })
    const active = await host.next('history-slice')
    assert.equal(active.mode, 'active')
    assert.equal(active.from, 3, 'active replay must start at the turn boundary, not an orphan step')
    assert.deepEqual((active.events as Array<{ kind: string }>).map((event) => event.kind), [
      'turn/start',
      'user/message',
      'assistant/message',
    ])

    host.send({ cmd: 'history-slice', session: savedSession.id, requestId: 3, mode: 'before', cursor: 3 })
    const before = await host.next('history-slice')
    // before 也按事件数切段（这里退到会话开头），不再一次给一整轮
    assert.equal(before.from, 0)
    assert.deepEqual((before.events as Array<{ kind: string }>).map((event) => event.kind), [
      'session/start',
      'user/message',
      'assistant/message',
    ])
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: task → 审批 → 放行 → 写入落盘 → turn-end', async () => {
  const s = await setup()
  try {
    const ready = await s.host.next('ready')
    assert.equal(ready.mode, 'guarded')
    assert.ok(String(ready.session).startsWith('s-'))

    s.host.send({ cmd: 'task', text: '创建 a.txt' })
    assert.equal((await s.host.next('turn-start')).text, '创建 a.txt')
    const call = await s.host.next('tool-start')
    assert.equal(call.name, 'write')
    assert.equal(call.summary, 'a.txt')

    const ap = await s.host.next('approval')
    assert.equal(ap.tool, 'write')
    s.host.send({ cmd: 'approve', reqId: ap.reqId, decision: 'allowed-once' })

    const end = await s.host.next('tool-end')
    assert.equal(end.ok, true)
    const turn = await s.host.next('turn-end')
    assert.equal(turn.reason, 'done')
    assert.equal(await readFile(join(s.root, 'a.txt'), 'utf8'), 'hello host\n')

    const usage = await s.host.next('usage')
    assert.ok(Number(usage.calls) >= 2)
    assert.ok(Number(usage.latestPrompt) > 0, '会话 usage 快照包含最近一次请求的上下文 token')
    const liveContext = await s.host.next('context-usage')
    assert.ok(Number(liveContext.prompt) > 0, '模型响应后立即推送当前 prompt token')
    assert.equal(liveContext.model, 'demo-model')
  } finally {
    await s.close()
  }
})

test('host: 拒绝审批 → 不写入；read-only 档连审批都不弹', async () => {
  const s = await setup()
  try {
    await s.host.next('ready')
    s.host.send({ cmd: 'task', text: '创建 a.txt' })
    const ap = await s.host.next('approval')
    s.host.send({ cmd: 'approve', reqId: ap.reqId, decision: 'denied' })
    const end = await s.host.next('tool-end')
    assert.equal(end.ok, false)
    assert.match(String(end.error), /拒绝/)
    assert.equal(await readFile(join(s.root, 'a.txt'), 'utf8').catch(() => null), null)
    await s.host.next('turn-end')

    // 切到 read-only：策略在审批之前，所以不会再弹审批
    s.host.send({ cmd: 'mode', mode: 'read-only' })
    assert.equal((await s.host.next('mode')).mode, 'read-only')
    assert.equal(s.host.has('approval'), true, '之前那次 guarded 审批应该已经出现过')

    // 切的档要落进 config.json：界面显示「完全权限」而 host 还停在 guarded，
    // 就是因为以前这个命令根本没发出去，也不能靠重启把它找回来
    let savedMode = ''
    for (let i = 0; i < 100 && savedMode !== 'read-only'; i++) {
      try {
        savedMode = String((JSON.parse(await readFile(join(s.dataDir, 'config.json'), 'utf8')) as Record<string, unknown>).mode ?? '')
      } catch {
        savedMode = ''
      }
      if (savedMode !== 'read-only') await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(savedMode, 'read-only', '界面切的档要落进 config.json')
  } finally {
    await s.close()
  }
})

test('host: 命令行没指定 --mode 时，按 config.json 里记的档启动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-mode-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-mode-data-'))
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ mode: 'full' }), 'utf8')
  const llm = await startFakeLlm([{ text: 'ok' }])
  const host = new HostProc([
    '--cwd',
    root,
    '--data-dir',
    dataDir,
    '--base-url',
    llm.url,
    '--api-key',
    'sk-x',
    '--model',
    'demo-model',
  ])
  try {
    const ready = await host.next('ready')
    assert.equal(ready.mode, 'full', '上次切的档要接着用，不能让用户每次启动重新点一遍')
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: 删掉当前会话不会在列表里再冒出一个「新对话」', async () => {
  const s = await setup()
  try {
    const ready = await s.host.next('ready')
    const first = String(ready.session)
    // 空壳会话（还没发消息）本身就不该出现在列表里
    s.host.send({ cmd: 'list-sessions' })
    assert.deepEqual((await s.host.next('sessions')).items, [])

    s.host.send({ cmd: 'task', text: '创建 a.txt' })
    const ap = await s.host.next('approval')
    s.host.send({ cmd: 'approve', reqId: ap.reqId, decision: 'allowed-once' })
    await s.host.next('turn-end')
    s.host.send({ cmd: 'list-sessions' })
    const before = (await s.host.next('sessions')).items as Array<{ id: string }>
    assert.deepEqual(before.map((it) => it.id), [first], '发过消息的会话才进列表')

    // 删掉当前会话：host 会换一个新的空会话接着用，但它不该出现在列表里
    s.host.send({ cmd: 'delete-session', id: first })
    assert.notEqual(String((await s.host.next('ready')).session), first)
    const after = await s.host.next('sessions')
    assert.deepEqual(after.items, [], '删掉之后列表应该真的空了，而不是又冒出一个新对话')
  } finally {
    await s.close()
  }
})

test('host: 未知命令回 error，ping 回 pong，sessions 可列', async () => {
  const s = await setup()
  try {
    await s.host.next('ready')
    s.host.send({ cmd: 'ping' })
    await s.host.next('pong')
    s.host.send({ cmd: 'nonsense' })
    assert.match(String((await s.host.next('error')).message), /未知命令/)
    s.host.send({ cmd: 'list-sessions' })
    const list = await s.host.next('sessions')
    assert.ok(Array.isArray(list.items))
  } finally {
    await s.close()
  }
})

test('host: use-model 切到另一家的模型，下一轮真的打到那家，且落盘', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-usemodel-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-usemodel-data-'))
  const a = await startFakeLlm([{ text: '甲家回答' }])
  const b = await startFakeLlm([{ text: '乙家回答' }])
  await writeFile(
    join(dataDir, 'config.json'),
    JSON.stringify({
      providers: [
        { id: 'p-a', name: '甲家', baseURL: a.url, apiKey: 'sk-a', model: 'a-1' },
        { id: 'p-b', name: '乙家', baseURL: b.url, apiKey: 'sk-b', model: 'b-1' },
      ],
      activeProvider: 'p-a',
    }),
    'utf8',
  )
  // 不传 --base-url/--api-key/--model：让 host 完全按 config.json 里的供应商列表走
  // （环境变量也清空，否则开发机上的 OPENAI_API_KEY 会让 host 跳过 config.json 里的那家）
  const host = new HostProc(['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'], {
    PL_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
  })
  try {
    const ready = await host.next('ready')
    assert.equal(ready.model, 'a-1')
    const provs = ready.providers as Array<{ id: string; models: string[] }>
    assert.equal(provs.length, 2)
    assert.deepEqual(provs[0]?.models, ['a-1'], '没缓存过就退化成当前模型一项')

    host.send({ cmd: 'use-model', providerId: 'p-b', model: 'b-2' })
    const switched = await host.next('model')
    assert.equal(switched.model, 'b-2')
    assert.equal(switched.providerId, 'p-b')

    host.send({ cmd: 'task', text: '你好' })
    await host.next('turn-end')
    assert.equal(b.requests.length, 1, '应该打到乙家')
    assert.equal((b.requests[0] as Record<string, unknown>).model, 'b-2', '带的是刚选的那个模型')
    assert.equal(a.requests.length, 0, '不该再打甲家')

    // 切模型只对本对话生效：落盘在当前会话 meta.json，不覆盖全局 config.json 默认值
    const cfg = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as {
      activeProvider: string
      model?: string
    }
    assert.equal(cfg.activeProvider, 'p-a', '切单对话模型不应篡改全局默认供应商')
    const sessMeta = JSON.parse(await readFile(join(dataDir, 'sessions', String(ready.session), 'meta.json'), 'utf8')) as {
      providerId?: string
      model?: string
    }
    assert.equal(sessMeta.providerId, 'p-b')
    assert.equal(sessMeta.model, 'b-2')
  } finally {
    await host.close()
    await a.close()
    await b.close()
  }
})

test('host: 机器上有 OPENAI_API_KEY 时仍用 config.json 里的 Key（别拿别家的 Key 打界面配的端点）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-envkey-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-envkey-data-'))
  const llm = await startFakeLlm([{ text: '好' }])
  await writeFile(
    join(dataDir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'p-cfg', name: '配置里那家', baseURL: llm.url, apiKey: 'sk-cfg-key-1234', model: 'm-cfg' }],
      activeProvider: 'p-cfg',
    }),
    'utf8',
  )
  // 开发机装了别的工具时常有 OPENAI_API_KEY。以前它排在 config.json 前面，
  // 结果拿着别家的 Key 去打界面上配的端点，开局一发 401（界面上点一下设置、重读磁盘才好）。
  const host = new HostProc(['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'], {
    PL_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: 'sk-openai-env-9999',
  })
  try {
    const ready = await host.next('ready')
    assert.equal(ready.baseURL, llm.url, '端点和模型都该来自 config.json')
    assert.equal(ready.model, 'm-cfg')
    assert.equal(ready.apiKeyMasked, 'sk-c…1234', 'Key 用 config.json 里的那把')
    host.send({ cmd: 'task', text: '你好' })
    await host.next('turn-end')
    assert.equal(llm.requests.length, 1)
    assert.equal(llm.headers[0]?.authorization, 'Bearer sk-cfg-key-1234', '请求带的是 config.json 里的 Key')
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: config 一家可以存多个模型；界面没带 models 的那家沿用旧列表（别被保存抹掉）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-modelsave-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-modelsave-data-'))
  const base = 'https://models.example/v1'
  await writeFile(
    join(dataDir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'p-a', name: '甲家', baseURL: base, apiKey: 'sk-a', model: 'a-1', models: ['a-1', 'a-2'] }],
      activeProvider: 'p-a',
    }),
    'utf8',
  )
  const host = new HostProc(['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'], {
    PL_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENAI_API_KEY: '',
  })
  try {
    await host.next('ready')
    // 1) 不带 models 保存（只是改了 Key）：这家的旧列表不能被抹成空
    host.send({
      cmd: 'config',
      providers: [{ id: 'p-a', name: '甲家', baseURL: base, apiKey: 'sk-a', model: 'a-1' }],
      activeProvider: 'p-a',
      baseURL: base,
      model: 'a-1',
    })
    const saved = await host.next('config')
    assert.deepEqual(
      (saved.providers as Array<{ models: string[] }>)[0]?.models,
      ['a-1', 'a-2'],
      '界面没带 models 时沿用旧列表',
    )

    // 2) 带上勾选的两个模型（换掉 a-2、加上 a-3）：整份落盘
    host.send({
      cmd: 'config',
      providers: [{ id: 'p-a', name: '甲家', baseURL: base, model: 'a-3', models: ['a-1', 'a-3'] }],
      activeProvider: 'p-a',
      baseURL: base,
      model: 'a-3',
    })
    const multi = await host.next('config')
    assert.deepEqual((multi.providers as Array<{ models: string[] }>)[0]?.models, ['a-1', 'a-3'])
    const cfg = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as {
      providers: Array<{ models?: string[]; model: string }>
      model: string
    }
    assert.deepEqual(cfg.providers[0]?.models, ['a-1', 'a-3'], '勾选的多个模型要落盘')
    assert.equal(cfg.model, 'a-3')
  } finally {
    await host.close()
  }
})

test('host: list-models all 并发拉所有供应商，一家连不上不影响别家，拉到的会缓存', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-listmodels-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-listmodels-data-'))
  const good = await startModelServer(['g-1', 'g-2'])
  // 坏的一家：拿一个刚关掉的端口，连不上＝真实场景里那家端点挂了
  const dead = await startModelServer([])
  const deadUrl = dead.url
  await dead.close()
  await writeFile(
    join(dataDir, 'config.json'),
    JSON.stringify({
      providers: [
        { id: 'p-good', name: '好的一家', baseURL: good.url, apiKey: 'sk-g', model: 'g-1' },
        { id: 'p-bad', name: '坏的一家', baseURL: deadUrl, apiKey: 'sk-d', model: 'd-1' },
      ],
      activeProvider: 'p-good',
    }),
    'utf8',
  )
  const host = new HostProc(['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'])
  try {
    await host.next('ready')
    host.send({ cmd: 'list-models', all: true })
    const evt = await host.next('models', 30_000)
    const rows = evt.byProvider as Array<{ id: string; name: string; items: string[]; error?: string }>
    const goodRow = rows.find((r) => r.id === 'p-good')
    const badRow = rows.find((r) => r.id === 'p-bad')
    assert.ok(goodRow, '正常那家要在回包里')
    assert.ok(goodRow!.items.includes('g-1') && goodRow!.items.includes('g-2'), '拉到端点上的模型')
    assert.equal(goodRow!.error, undefined)
    assert.ok(badRow, '挂了的那家也要在回包里（只是带 error）')
    assert.ok(badRow!.error, '连不上要报出来')
    assert.deepEqual(badRow!.items, ['d-1'], '拉不到就用它自己的当前模型兜底，菜单不至于空着')

    const cfg = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as {
      providers: Array<{ id: string; models?: string[] }>
    }
    assert.ok(
      cfg.providers.find((p) => p.id === 'p-good')?.models?.includes('g-2'),
      '拉到的列表要缓存进 config.json，下次打开菜单不用再等网络',
    )
  } finally {
    await host.close()
    await good.close()
  }
})

test('host: 免鉴权的端点（不填 API Key）也能保存并用，请求不带 authorization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-nokey-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-nokey-data-'))
  const llm = await startFakeLlm([{ text: '本地服务不需要 Key' }])
  // 开发机上常有 PL_API_KEY / OPENAI_API_KEY：清空才测得到「真没 Key」这条路
  const host = new HostProc(
    ['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'],
    { PL_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  )
  try {
    await host.next('ready')
    // 界面点保存：这家只有端点，没有 apiKey
    host.send({
      cmd: 'config',
      providers: [{ id: 'p-local', name: '本地 llama', baseURL: llm.url, model: 'local-1' }],
      activeProvider: 'p-local',
      baseURL: llm.url,
      model: 'local-1',
      verify: '',
    })
    const saved = await host.next('config')
    assert.equal(saved.saved, true, '没 Key 也要能存下来，不能被校验挡住')
    assert.equal(saved.apiKeyMasked, '', '掩码是空的，界面据此知道这家没 Key')

    host.send({ cmd: 'task', text: '问一句' })
    await host.next('turn-end')
    assert.equal(llm.requests.length, 1)
    assert.equal((llm.requests[0] as Record<string, unknown>).model, 'local-1')
    assert.equal(llm.headers[0]?.authorization, undefined, '没 Key 就不该带一个空的 Bearer')

    const cfg = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as {
      apiKey?: string
      providers: Array<{ id: string; apiKey: string; model: string }>
    }
    assert.equal(cfg.providers[0]?.apiKey, '', '空 Key 原样落盘')
    assert.equal(cfg.apiKey, undefined, '顶层快照没有 Key 就不写这个字段')
    assert.equal(cfg.providers[0]?.model, 'local-1')
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: 读模型 history-index / history-turn / resync 与多供应商增删改切', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-rm-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-rm-data-'))
  const llm = await startFakeLlm([{ text: '收到，已经处理完毕。' }])
  const host = new HostProc(
    ['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'],
    { PL_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  )
  try {
    const ready = await host.next('ready')
    assert.ok(typeof ready.seq === 'number' && ready.seq >= 1, '出站事件带单调 seq')

    // 1. 新增供应商（顺带设置 vision=false 与 verify）
    host.send({
      cmd: 'provider-add',
      name: '测试网关',
      baseURL: llm.url,
      apiKey: '',
      model: 'demo-m1',
      vision: false,
      verify: 'npm test',
    })
    const added = await host.next('config')
    assert.equal(added.saved, true)
    assert.equal(added.vision, false)
    assert.equal(added.verify, 'npm test')
    const p1Id = String(added.activeProvider)
    assert.ok(p1Id)

    // 2. 再加一家供应商，然后切回第一家，再删掉第二家
    host.send({ cmd: 'provider-add', name: '第二家', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-two', model: 'm2' })
    const added2 = await host.next('config')
    const p2Id = String(added2.activeProvider)
    assert.notEqual(p2Id, p1Id)

    host.send({ cmd: 'provider-use', id: p1Id })
    const switched = await host.next('config')
    assert.equal(switched.activeProvider, p1Id)

    host.send({
      cmd: 'config-active',
      id: p1Id,
      name: '改名网关',
      model: 'demo-m2',
      models: ['demo-m2', 'demo-long'],
      modelContextWindows: { 'demo-m2': 262144, 'demo-long': 1000000 },
      contextWindow: null,
      vision: true,
    })
    const edited = await host.next('config')
    assert.equal(edited.model, 'demo-m2')
    assert.equal(edited.vision, true)
    assert.equal(edited.contextWindow, 262144, '按模型表的上下文窗口立即生效')
    const editedProv = (edited.providers as Array<{ id: string; models?: string[]; modelContextWindows?: Record<string, number> | null }>).find(
      (x) => x.id === p1Id,
    )
    assert.deepEqual(editedProv?.models, ['demo-m2', 'demo-long'])
    assert.deepEqual(editedProv?.modelContextWindows, { 'demo-m2': 262144, 'demo-long': 1000000 })

    // 清空 modelContextWindows 时，旧覆盖应被删除并回落默认 200k
    host.send({
      cmd: 'config-active',
      id: p1Id,
      model: 'demo-m2',
      models: ['demo-m2'],
      modelContextWindows: {},
      contextWindow: null,
    })
    const cleared = await host.next('config')
    assert.equal(cleared.contextWindow, 200000)
    const clearedProv = (cleared.providers as Array<{ id: string; modelContextWindows?: Record<string, number> | null }>).find(
      (x) => x.id === p1Id,
    )
    assert.equal(clearedProv?.modelContextWindows, null)

    host.send({ cmd: 'provider-remove', id: p2Id })
    const removed = await host.next('config')
    assert.equal((removed.providers as unknown[]).length, 1)

    // 3. 跑一轮并用 history-index / history-turn 从读模型取摘要与正文
    host.send({ cmd: 'task', text: '测试读模型' })
    const turnStart = await host.next('turn-start')
    assert.equal(turnStart.turn, 1)
    await host.next('turn-end')

    const sid = String(ready.session)
    host.send({ cmd: 'history-index', session: sid, requestId: 1 })
    const idx = await host.next('history-index')
    const turns = idx.turns as Array<{ turn: number; userText: string; finalText: string; status: string }>
    assert.equal(turns.length, 1)
    assert.equal(turns[0]!.userText, '测试读模型')
    assert.equal(turns[0]!.finalText, '收到，已经处理完毕。')
    assert.equal(turns[0]!.status, 'done')

    host.send({ cmd: 'history-turn', session: sid, turn: 1, requestId: 2 })
    const detail = await host.next('history-turn')
    assert.ok(Array.isArray(detail.events) && (detail.events as unknown[]).length >= 3)

    // 4. resync 返回完整 ready + resync ok，且所有已收事件的 seq 严格单调递增
    host.send({ cmd: 'resync' })
    await host.next('ready')
    await host.next('resync')
    const seqs = host.seen.map((e) => Number(e.seq))
    for (let i = 1; i < seqs.length; i++) {
      assert.equal(seqs[i], seqs[i - 1]! + 1, '事件 seq 必须连续递增')
    }

    // 5. search-sessions 全文搜索 + fork-session 轮次分叉 + compact 手动压缩
    host.send({ cmd: 'search-sessions', query: '处理完毕', requestId: 3 })
    const searchRes = await host.next('search-results')
    const hits = searchRes.items as Array<{ id: string; snippet: string }>
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.id, sid)
    assert.match(hits[0]!.snippet, /处理完毕/)

    host.send({ cmd: 'fork-session', id: sid, turn: 1 })
    const forkedReady = await host.next('ready')
    assert.notEqual(forkedReady.session, sid, '分叉后应切换到新会话 id')
    const forkNotice = await host.next('notice')
    assert.match(String(forkNotice.text), /分叉/)

    host.send({ cmd: 'compact' })
    const compactNotice = await host.next('notice')
    assert.match(String(compactNotice.text), /已压缩|无需压缩|没有可压缩的早期历史/)
  } finally {
    await host.close()
    await llm.close()
  }
})

test('host: 显式传入 --data-dir 时，工具日志默认隔离在 <dataDir>/logs，不污染用户真实日志目录', async () => {
  const { host, dataDir, close } = await setup()
  try {
    const ready = await host.next('ready')
    assert.equal(ready.logsDir, join(dataDir, 'logs'), '自定义 --data-dir 应默认把日志隔离到 <dataDir>/logs')

    host.send({ cmd: 'task', text: '写个文件验证日志落盘位置' })
    const ap = await host.next('approval')
    host.send({ cmd: 'approve', reqId: ap.reqId, decision: 'allowed-once' })
    await host.next('turn-end')

    const { readdir } = await import('node:fs/promises')
    const files = await readdir(join(dataDir, 'logs'))
    assert.ok(
      files.some((f) => f.startsWith('tool-calls-') && f.endsWith('.jsonl')),
      `工具日志应落在隔离目录下，实际文件：${files.join(', ')}`,
    )
  } finally {
    await close()
  }
})

test('host: list-dirs 列出子目录与盘符，且 cwd 切换校验目录存在性', async () => {
  const { host, root, close } = await setup()
  try {
    await host.next('ready')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(root, 'alpha'), { recursive: true })
    await mkdir(join(root, '.hidden'), { recursive: true })

    host.send({ cmd: 'list-dirs', dir: root, requestId: 9 })
    const res = await host.next('dirs-listed')
    assert.equal(res.requestId, 9)
    assert.equal(res.path, root)
    const dirs = res.dirs as Array<{ name: string; path: string }>
    assert.deepEqual(
      dirs.map((d) => d.name),
      ['alpha', '.hidden'],
      '常规目录排在隐藏目录前面',
    )
    assert.ok(Array.isArray(res.drives) && (res.drives as string[]).length > 0)

    // 切换到存在的子目录成功
    const alphaDir = join(root, 'alpha')
    host.send({ cmd: 'cwd', dir: alphaDir })
    const cwdEvt = await host.next('cwd')
    assert.equal(cwdEvt.cwd, alphaDir)

    // 切换到不存在的目录返回明确错误
    host.send({ cmd: 'cwd', dir: join(root, 'no-such-dir-xyz') })
    const errEvt = await host.next('error')
    assert.match(String(errEvt.message), /目录不存在/)
  } finally {
    await close()
  }
})

test('host: list-models 单家拉取超时后按时回包且不阻塞其它命令，并支持 silent 自动保存回执', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-timeout-ws-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-timeout-data-'))
  // 故意永不响应的 HTTP 服务，模拟上游卡死
  const sockets = new Set<import('node:net').Socket>()
  const hung = createServer((_req, _res) => {
    /* keep open forever */
  })
  hung.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((ok) => hung.listen(0, '127.0.0.1', () => ok()))
  const { port } = hung.address() as { port: number }
  const hungUrl = `http://127.0.0.1:${port}/v1`

  const host = new HostProc(
    ['--cwd', root, '--data-dir', dataDir, '--mode', 'read-only'],
    { PL_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  )
  try {
    await host.next('ready')

    // 1. 发起一个 2 秒超时的 list-models 请求
    const t0 = Date.now()
    host.send({ cmd: 'list-models', requestId: 42, timeoutMs: 2_000, baseURL: hungUrl })

    // 2. 在拉模型挂起期间立刻发 provider-add（带 silent + requestId），证明主循环没有被阻塞
    host.send({
      cmd: 'provider-add',
      requestId: 7,
      silent: true,
      name: '自动保存测试',
      baseURL: hungUrl,
      apiKey: '',
      model: 'demo-m',
    })
    const cfgEvt = await host.next('config', 1_500)
    assert.equal(cfgEvt.requestId, 7)
    assert.equal(cfgEvt.silent, true)
    assert.equal(cfgEvt.saved, true)

    // 3. 约 2 秒后 list-models 按时返回超时结果，不会一直卡着
    const modelsEvt = await host.next('models', 6_000)
    const elapsed = Date.now() - t0
    assert.equal(modelsEvt.requestId, 42)
    assert.equal(modelsEvt.timedOut, true)
    assert.match(String(modelsEvt.error ?? ''), /超时/)
    assert.ok(elapsed >= 1_500 && elapsed < 5_500, `应在约 2 秒超时返回，实际耗时 ${elapsed}ms`)
  } finally {
    await host.close()
    for (const s of sockets) s.destroy()
    await new Promise<void>((ok) => hung.close(() => ok()))
  }
})

test('host: git-branches / git-switch / git-refresh / git-pull 完整流程与冲突提示', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const runGit = async (cwd: string, args: string[]) =>
    (await promisify(execFile)('git', args, { cwd, windowsHide: true })).stdout.trim()

  const base = await mkdtemp(join(tmpdir(), 'pl-git-e2e-'))
  const remoteDir = join(base, 'remote.git')
  const peerDir = join(base, 'peer')
  const workDir = join(base, 'work')
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-git-data-'))

  await runGit(base, ['init', '--bare', remoteDir])
  await runGit(base, ['clone', remoteDir, workDir])
  await runGit(workDir, ['config', 'user.email', 'test@example.com'])
  await runGit(workDir, ['config', 'user.name', 'Test'])
  await writeFile(join(workDir, 'a.txt'), 'v1\n', 'utf8')
  await runGit(workDir, ['add', 'a.txt'])
  await runGit(workDir, ['commit', '-m', 'init'])
  await runGit(workDir, ['branch', '-M', 'main'])
  await runGit(workDir, ['push', '-u', 'origin', 'main'])
  await runGit(workDir, ['checkout', '-b', 'feat'])
  await writeFile(join(workDir, 'a.txt'), 'feat\n', 'utf8')
  await runGit(workDir, ['add', 'a.txt'])
  await runGit(workDir, ['commit', '-m', 'feat change'])
  await runGit(workDir, ['checkout', 'main'])

  // 另一份克隆向远端推一个新提交和一个远端分支
  await runGit(base, ['clone', remoteDir, peerDir])
  await runGit(peerDir, ['config', 'user.email', 'peer@example.com'])
  await runGit(peerDir, ['config', 'user.name', 'Peer'])
  await runGit(peerDir, ['checkout', 'main'])
  await writeFile(join(peerDir, 'b.txt'), 'from remote\n', 'utf8')
  await runGit(peerDir, ['add', 'b.txt'])
  await runGit(peerDir, ['commit', '-m', 'remote update'])
  await runGit(peerDir, ['push', 'origin', 'main'])
  await runGit(peerDir, ['checkout', '-b', 'remote-only'])
  await runGit(peerDir, ['push', 'origin', 'remote-only'])

  const host = new HostProc(
    ['--cwd', workDir, '--data-dir', dataDir, '--mode', 'guarded'],
    { PL_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  )
  try {
    await host.next('ready')

    // 1. 初始查询本地分支
    host.send({ cmd: 'git-branches', cwd: workDir, requestId: 1 })
    const b1 = await host.next('git-branches')
    assert.equal(b1.requestId, 1)
    assert.equal(b1.current, 'main')
    assert.equal(b1.dirtyCount, 0)
    assert.ok((b1.branches as string[]).includes('feat'))

    // 2. 刷新（git fetch --prune）：发现 behind=1 与远端分支 origin/remote-only
    host.send({ cmd: 'git-refresh', cwd: workDir, requestId: 2 })
    const b2 = await host.next('git-branches', 15_000)
    assert.equal(b2.requestId, 2)
    assert.equal(b2.behind, 1)
    assert.ok((b2.remoteBranches as string[]).includes('origin/remote-only'))

    // 3. 拉取（git pull）：同步远端提交，behind 归零
    host.send({ cmd: 'git-pull', cwd: workDir, requestId: 3 })
    const b3 = await host.next('git-branches', 15_000)
    assert.equal(b3.requestId, 3)
    assert.equal(b3.behind, 0)
    assert.match(String(b3.notice ?? ''), /拉取/)

    // 4. 制造工作区冲突后切 feat：应返回友好中文提示，而非原始 Command failed
    await writeFile(join(workDir, 'a.txt'), 'dirty local\n', 'utf8')
    host.send({ cmd: 'git-switch', cwd: workDir, branch: 'feat', requestId: 4 })
    const b4 = await host.next('git-branches', 10_000)
    assert.equal(b4.requestId, 4)
    assert.match(String(b4.error ?? ''), /工作区有未提交的本地改动/)

    // 5. 恢复干净后切到本地 feat 与远程 origin/remote-only 均成功
    await runGit(workDir, ['checkout', '--', 'a.txt'])
    host.send({ cmd: 'git-switch', cwd: workDir, branch: 'feat', requestId: 5 })
    const b5 = await host.next('git-branches', 10_000)
    assert.equal(b5.current, 'feat')

    host.send({ cmd: 'git-switch', cwd: workDir, branch: 'origin/remote-only', remote: true, requestId: 6 })
    const b6 = await host.next('git-branches', 10_000)
    assert.equal(b6.current, 'remote-only')
  } finally {
    await host.close()
  }
})
