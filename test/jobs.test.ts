import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobManager } from '../src/tools/jobs.ts'
import { createJobTools } from '../src/tools/jobtools.ts'
import { ToolRegistry } from '../src/core/tools.ts'

function waitDone(jobs: JobManager, id: string, ms = 20000) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('作业超时未结束')), ms)
    const tick = () => {
      const j = jobs.get(id)
      if (j && j.status !== 'running') {
        clearTimeout(t)
        resolve()
      } else setTimeout(tick, 50)
    }
    tick()
  })
}

test('jobs: 后台启动 → 完成回调 → 游标增量读完整输出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const jobs = new JobManager(dir)
  let doneId = ''
  const job = jobs.start({
    command: process.platform === 'win32' ? 'echo hello-job' : 'echo hello-job',
    cwd: dir,
    description: '测试作业',
    onDone: (j) => {
      doneId = j.id
    },
  })
  assert.ok(jobs.list().some((j) => j.id === job.id))
  await waitDone(jobs, job.id)
  assert.equal(doneId, job.id)
  const j = jobs.get(job.id)!
  assert.equal(j.status, 'exited')
  assert.equal(j.exitCode, 0)
  // 分段游标读：从 0 读能拿到全部内容
  const r = await jobs.read(j, 0, 4)
  assert.ok(r.text.length > 0)
  const r2 = await jobs.read(j, r.next, 100000)
  assert.ok((r.text + r2.text).includes('hello-job'))
  assert.equal(r2.done, true)
})

test('jobs: summaries 与变更通知（起停各推一次，可直接 JSON 序列化给界面）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const snaps: number[] = []
  let last: ReturnType<JobManager['summaries']> = []
  const jobs = new JobManager(dir, (list) => {
    snaps.push(list.length)
    last = list
  })
  const job = jobs.start({ command: 'echo summary-ok', cwd: dir, description: '摘要测试' })
  assert.equal(snaps.length, 1, '启动时推一次')
  await waitDone(jobs, job.id)
  assert.equal(snaps.length, 2, '结束时再推一次')
  const s = last.find((x) => x.id === job.id)!
  assert.equal(s.status, 'exited')
  assert.equal(s.exitCode, 0)
  assert.equal(s.description, '摘要测试')
  assert.equal(s.last, 'summary-ok')
  assert.ok(s.bytes > 0)
  // 快照里不能带 child/stream 这类句柄，否则 JSON 序列化会把界面通道撑爆
  const json = JSON.stringify(last)
  assert.ok(!json.includes('stdout'))
  assert.ok(json.length < 4000)
})

test('jobs: 作业按会话归属，summaries(sessionId) 只给本会话的；clear 只摘已结束的', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const jobs = new JobManager(dir)
  const a = jobs.start({ command: 'echo a', cwd: dir, sessionId: 'sess-a', description: 'A 的作业' })
  const b = jobs.start({ command: 'echo b', cwd: dir, sessionId: 'sess-b', description: 'B 的作业' })
  assert.equal(jobs.summaries('sess-a').length, 1)
  assert.equal(jobs.summaries('sess-a')[0]!.id, a.id)
  assert.equal(jobs.summaries('sess-b')[0]!.id, b.id)
  // 新会话（没发起过作业）不该看到别人的作业条
  assert.deepEqual(jobs.summaries('sess-new'), [])
  // 不传 sessionId 时给全量（host 不带会话时才用）
  assert.equal(jobs.summaries().length, 2)

  await waitDone(jobs, a.id)
  await waitDone(jobs, b.id)
  // clear(会话) 只清这个会话的已结束作业
  assert.equal(await jobs.clear('sess-a'), 1)
  assert.equal(jobs.get(a.id), undefined)
  assert.ok(jobs.get(b.id), '别的会话的作业不受影响')
  // clear 指定 ids：只摘那一条
  assert.equal(await jobs.clear('sess-b', [b.id]), 1)
  assert.equal(jobs.summaries().length, 0)

  // 运行中的作业即使命中 clear 也不摘掉
  const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30'
  const running = jobs.start({ command: cmd, cwd: dir, sessionId: 'sess-c' })
  assert.equal(await jobs.clear('sess-c'), 0)
  assert.ok(jobs.get(running.id))
  jobs.kill(running.id)
  await waitDone(jobs, running.id)
})

test('jobs: 删除会话时 killSession 终止它还在跑的作业并清掉记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const jobs = new JobManager(dir)
  const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30'
  const a = jobs.start({ command: cmd, cwd: dir, sessionId: 'sess-a' })
  const b = jobs.start({ command: cmd, cwd: dir, sessionId: 'sess-b' })
  await jobs.killSession('sess-a')
  assert.equal(jobs.get(a.id), undefined, '被删会话的作业记录已摘掉')
  assert.ok(jobs.get(b.id), '别的会话的作业不受影响')
  assert.equal(jobs.get(b.id)!.status, 'running')
  // b 还在跑，先杀掉让测试进程好退出
  jobs.kill(b.id)
  await waitDone(jobs, b.id)
})

test('jobs: job_list 按 ctx.sessionId 过滤（别的会话的作业不出现）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const jobs = new JobManager(dir)
  const reg = new ToolRegistry()
  for (const t of createJobTools(jobs)) reg.register(t)
  const a = jobs.start({ command: 'echo x-a', cwd: dir, sessionId: 'sess-a' })
  const b = jobs.start({ command: 'echo x-b', cwd: dir, sessionId: 'sess-b' })
  await waitDone(jobs, a.id)
  await waitDone(jobs, b.id)

  const listA = await reg.get('job_list')!.run({ sessionId: 'sess-a' } as never, {})
  assert.ok(String(listA.content).includes(a.id))
  assert.ok(!String(listA.content).includes(b.id), '不该列出别的会话的作业')
  const listNew = await reg.get('job_list')!.run({ sessionId: 'sess-new' } as never, {})
  assert.ok(String(listNew.content).includes('没有后台作业'))
})

test('jobs: job_list / job_output / job_kill 工具可用，kill 后状态为 killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-jobs-'))
  const jobs = new JobManager(dir)
  const reg = new ToolRegistry()
  for (const t of createJobTools(jobs)) reg.register(t)
  const names = reg.all().map((t) => t.name)
  assert.deepEqual(names.sort(), ['job_kill', 'job_list', 'job_output'])

  // 跑一个不退出的命令
  const cmd = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30'
  const job = jobs.start({ command: cmd, cwd: dir })
  const listOut = await reg.get('job_list')!.run({} as never, {})
  assert.ok(String(listOut.content).includes(job.id))

  const killOut = await reg.get('job_kill')!.run({} as never, { job: job.id })
  assert.equal(killOut.exitCode, 0)
  await waitDone(jobs, job.id)
  assert.equal(jobs.get(job.id)!.status, 'killed')

  const out = await reg.get('job_output')!.run({} as never, { job: job.id, cursor: 0 })
  assert.equal(out.exitCode, 0)
  assert.ok(String(out.content).includes(job.id))
})