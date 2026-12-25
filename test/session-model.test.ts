import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Session } from '../src/core/session.ts'
import { saveSettings } from '../src/core/settings.ts'
import { startFakeLlm } from './fake-llm.ts'

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'pl-sess-model-'))

test('Session.setMeta / open / fork 按会话独立持久化 providerId、model、reasoning', async () => {
  const dir = await tmp()
  const a = await Session.create(dir, { cwd: dir, mode: 'guarded', model: 'default-m', baseURL: 'http://127.0.0.1:9', version: '0.1.0' })
  const b = await Session.create(dir, { cwd: dir, mode: 'guarded', model: 'default-m', baseURL: 'http://127.0.0.1:9', version: '0.1.0' })

  await Session.setMeta(dir, a.id, { providerId: 'p2', model: 'qwen4-max', reasoning: 'high' })

  const aBack = await Session.open(dir, a.id)
  const bBack = await Session.open(dir, b.id)
  assert.equal(aBack.meta.providerId, 'p2')
  assert.equal(aBack.meta.model, 'qwen4-max')
  assert.equal(aBack.meta.reasoning, 'high')
  assert.equal(bBack.meta.providerId, undefined)
  assert.equal(bBack.meta.model, undefined)
  assert.equal(bBack.meta.reasoning, undefined)

  const forked = await Session.fork(dir, a.id)
  assert.equal(forked.meta.providerId, 'p2')
  assert.equal(forked.meta.model, 'qwen4-max')
  assert.equal(forked.meta.reasoning, 'high')
})

test('host: 一个对话切换模型与思考等级只对本对话生效，不影响其他对话与全局默认', async () => {
  const dir = await tmp()
  await saveSettings(dir, {
    providers: [
      { id: 'p1', name: 'P1', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k1', model: 'model-a', models: ['model-a', 'model-b'] },
      { id: 'p2', name: 'P2', baseURL: 'http://127.0.0.1:2/v1', apiKey: 'k2', model: 'model-c', models: ['model-c'] },
    ],
    activeProvider: 'p1',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'k1',
    model: 'model-a',
    reasoningEffort: 'auto',
  })

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'src', 'host.ts'), '--cwd', dir, '--data-dir', dir],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PL_PERF: 'off', PL_LOGS: join(tmpdir(), 'pl-test-logs-' + process.pid) } },
  )

  const events: Array<Record<string, unknown>> = []
  let buf = ''
  const waiters: Array<() => void> = []
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        events.push(JSON.parse(line) as Record<string, unknown>)
        while (waiters.length) waiters.shift()?.()
      } catch {
        /* ignore */
      }
    }
  })

  const waitFor = async (pred: (e: Record<string, unknown>) => boolean, from = 0): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      for (let i = from; i < events.length; i++) {
        if (pred(events[i]!)) return events[i]!
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 50)
        waiters.push(() => {
          clearTimeout(t)
          r()
        })
      })
    }
    throw new Error('等待 host 事件超时')
  }

  const send = (cmd: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(cmd)}\n`)
  }

  try {
    const readyA = await waitFor((e) => e.type === 'ready')
    const sidA = String(readyA.session)
    assert.equal(readyA.model, 'model-a')
    assert.equal(readyA.activeProvider, 'p1')
    assert.equal(readyA.reasoning, 'auto')

    // 在对话 A 切换到 P2 / model-c + 深入思考
    let mark = events.length
    send({ cmd: 'use-model', providerId: 'p2', model: 'model-c' })
    const modelEv = await waitFor((e) => e.type === 'model', mark)
    assert.equal(modelEv.session, sidA)
    assert.equal(modelEv.model, 'model-c')
    assert.equal(modelEv.providerId, 'p2')

    mark = events.length
    send({ cmd: 'set-reasoning', reasoning: 'high' })
    const reasonEv = await waitFor((e) => e.type === 'reasoning-level', mark)
    assert.equal(reasonEv.session, sidA)
    assert.equal(reasonEv.reasoning, 'high')

    // 新建对话 B：必须仍沿用全局默认（p1 / model-a / auto），不被对话 A 污染
    mark = events.length
    send({ cmd: 'new-session' })
    const readyB = await waitFor((e) => e.type === 'ready', mark)
    const sidB = String(readyB.session)
    assert.notEqual(sidB, sidA)
    assert.equal(readyB.model, 'model-a')
    assert.equal(readyB.activeProvider, 'p1')
    assert.equal(readyB.reasoning, 'auto')

    // 切回对话 A：必须恢复对话 A 自己的 p2 / model-c / high
    mark = events.length
    send({ cmd: 'load-session', id: sidA })
    const readyABack = await waitFor((e) => e.type === 'ready' && e.session === sidA, mark)
    assert.equal(readyABack.model, 'model-c')
    assert.equal(readyABack.activeProvider, 'p2')
    assert.equal(readyABack.reasoning, 'high')
  } finally {
    child.stdin.end()
    child.kill()
  }
})

test('host: 定时任务按选定模型与供应商执行，不回落全局 active 的模型', async () => {
  const dir = await tmp()
  const fake = await startFakeLlm([{ text: '定时任务完成' }])
  await saveSettings(dir, {
    providers: [
      { id: 'p1', name: 'P1', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k1', model: 'model-a', models: ['model-a'] },
      { id: 'p2', name: 'P2', baseURL: fake.url, apiKey: 'k2', model: 'model-b', models: ['model-b'] },
    ],
    activeProvider: 'p1',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'k1',
    model: 'model-a',
    reasoningEffort: 'auto',
  })
  // 老数据只有 model 没有 providerId：必须按模型名找到提供它的那家（p2），不能落到全局 active 的 p1
  await writeFile(
    join(dir, 'schedules.json'),
    JSON.stringify([
      {
        id: 'sch-test-1',
        name: '定时测试',
        cron: '0 9 * * *',
        prompt: '说一句话',
        cwd: dir,
        mode: 'read-only',
        model: 'model-b',
        enabled: true,
        createdAt: Date.now(),
      },
    ]),
    'utf8',
  )

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'src', 'host.ts'), '--cwd', dir, '--data-dir', dir],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PL_PERF: 'off',
        PL_LOGS: join(tmpdir(), 'pl-test-logs-' + process.pid),
        PL_NO_AUTO_UPDATE: '1',
      },
    },
  )

  const events: Array<Record<string, unknown>> = []
  let buf = ''
  const waiters: Array<() => void> = []
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        events.push(JSON.parse(line) as Record<string, unknown>)
        while (waiters.length) waiters.shift()?.()
      } catch {
        /* ignore */
      }
    }
  })

  const waitFor = async (pred: (e: Record<string, unknown>) => boolean, from = 0): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      for (let i = from; i < events.length; i++) {
        if (pred(events[i]!)) return events[i]!
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 50)
        waiters.push(() => {
          clearTimeout(t)
          r()
        })
      })
    }
    throw new Error('等待 host 事件超时')
  }

  const send = (cmd: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(cmd)}\n`)
  }

  try {
    await waitFor((e) => e.type === 'ready')
    const mark = events.length
    send({ cmd: 'schedule-run', id: 'sch-test-1' })
    const end = await waitFor((e) => e.type === 'turn-end', mark)
    const sid = String(end.session)
    // 请求必须打到任务指定模型所在的 p2（假 LLM），且模型名是 model-b
    assert.equal(fake.requests.length, 1)
    assert.equal(fake.requests[0]!.model, 'model-b')
    // 会话 meta 里 model / providerId 都落了盘
    const meta = JSON.parse(await readFile(join(dir, 'sessions', sid, 'meta.json'), 'utf8')) as Record<string, unknown>
    assert.equal(meta.model, 'model-b')
    assert.equal(meta.providerId, 'p2')
  } finally {
    child.stdin.end()
    child.kill()
    await fake.close()
  }
})
