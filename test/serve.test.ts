import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebServer } from '../src/serve.ts'

test('serve: 独立 Web 服务支持静态页面、Token 鉴权拦截与 WebSocket 双向通信', async () => {
  const webDir = await mkdtemp(join(tmpdir(), 'pl-serve-web-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'pl-serve-data-'))
  await writeFile(join(webDir, 'index.html'), '<!doctype html><title>PackLeader Web</title><h1>OK</h1>', 'utf8')

  const srv = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    token: 'secret-test-token',
    cwd: process.cwd(),
    dataDir,
    webDistDir: webDir,
  })

  try {
    // 1. /health 免鉴权
    const health = await fetch(`http://127.0.0.1:${srv.port}/health`)
    assert.equal(health.status, 200)
    const healthJson = (await health.json()) as { ok: boolean; authRequired: boolean }
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.authRequired, true)

    // 2. 无 token 访问首页返回 401
    const unauth = await fetch(`http://127.0.0.1:${srv.port}/`)
    assert.equal(unauth.status, 401)

    // 3. 带正确 token 访问首页返回 200 + HTML
    const okPage = await fetch(srv.url)
    assert.equal(okPage.status, 200)
    assert.match(await okPage.text(), /PackLeader Web/)

    // 4. WebSocket 无 token 连接被拒绝
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`)
          ws.addEventListener('open', () => {
            ws.close()
            resolve()
          })
          ws.addEventListener('error', () => reject(new Error('ws rejected')))
        }),
    )

    // 5. WebSocket 带正确 token 握手成功，收到 ready 且 ping → pong 正常
    const events = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const got: Array<Record<string, unknown>> = []
      const ws = new WebSocket(srv.wsUrl)
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`timeout, got=${JSON.stringify(got.map((g) => g.type))}`))
      }, 8000)

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ cmd: 'ping' }))
      })
      ws.addEventListener('message', (ev) => {
        try {
          const obj = JSON.parse(String(ev.data)) as Record<string, unknown>
          got.push(obj)
          if (got.some((x) => x.type === 'ready') && got.some((x) => x.type === 'pong')) {
            clearTimeout(timer)
            ws.close()
            resolve(got)
          }
        } catch {
          /* ignore */
        }
      })
      ws.addEventListener('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
    })

    assert.ok(events.some((e) => e.type === 'ready'))
    assert.ok(events.some((e) => e.type === 'pong'))
  } finally {
    await srv.close()
    await rm(webDir, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})
