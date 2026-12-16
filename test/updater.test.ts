import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkForUpdate, compareVersions, downloadUpdate } from '../src/core/updater.ts'
import { loadSettings, saveSettings, updateSettingsOf } from '../src/core/settings.ts'

test('updater: compareVersions 语义化版本比对', () => {
  assert.equal(compareVersions('0.1.2', '0.1.1'), 1)
  assert.equal(compareVersions('v1.0.0', '0.9.9'), 1)
  assert.equal(compareVersions('0.1.1', '0.1.1'), 0)
  assert.equal(compareVersions('0.1.1', '0.2.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1)
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1)
})

test('updater: checkForUpdate 与 downloadUpdate（流式下载 + SHA-256 校验 + 本地复用 + 校验失败拦截）', async () => {
  const payload = Buffer.from('FAKE_INSTALLER_PAYLOAD_'.repeat(4000))
  const sha256 = createHash('sha256').update(payload).digest('hex')
  let downloadHits = 0

  const srv = createServer((req, res) => {
    if (req.url === '/latest.json') {
      const port = (srv.address() as { port: number }).port
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: '0.2.0',
          publishedAt: '2026-12-16T00:00:00.000Z',
          notes: '新增自动更新功能',
          url: `http://127.0.0.1:${port}/PackLeader-Setup-0.2.0.exe`,
          fileName: 'PackLeader-Setup-0.2.0.exe',
          size: payload.length,
          sha256,
        }),
      )
    } else if (req.url === '/PackLeader-Setup-0.2.0.exe') {
      downloadHits++
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.length),
      })
      res.end(payload)
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const dataDir = mkdtempSync(join(tmpdir(), 'pl-updater-'))
  try {
    // 1) 检查更新：0.1.1 -> 0.2.0 有更新
    const r = await checkForUpdate(`http://127.0.0.1:${port}/latest.json`, '0.1.1')
    assert.equal(r.hasUpdate, true)
    assert.equal(r.latest.version, '0.2.0')
    assert.equal(r.latest.notes, '新增自动更新功能')

    // 2) 检查更新：已是 0.2.0 无更新
    const rSame = await checkForUpdate(`http://127.0.0.1:${port}/latest.json`, '0.2.0')
    assert.equal(rSame.hasUpdate, false)

    // 3) 下载并校验 SHA-256
    let lastPct = 0
    const dl = await downloadUpdate(r.latest, dataDir, (p) => {
      lastPct = p.percent
    })
    assert.equal(dl.size, payload.length)
    assert.equal(dl.sha256, sha256)
    assert.equal(lastPct, 100)
    assert.equal(downloadHits, 1)
    assert.deepEqual(readFileSync(dl.path), payload)

    // 4) 再次下载同版本应直接复用本地已校验文件（不重复发请求）
    const dl2 = await downloadUpdate(r.latest, dataDir)
    assert.equal(dl2.path, dl.path)
    assert.equal(downloadHits, 1)

    // 5) SHA-256 不匹配必须报错拒绝
    await assert.rejects(
      () =>
        downloadUpdate(
          { ...r.latest, fileName: 'bad.exe', sha256: '0'.repeat(64) },
          dataDir,
        ),
      /SHA-256 校验失败/,
    )
  } finally {
    srv.close()
  }
})

test('settings: update 配置读写与默认值回落', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pl-upd-cfg-'))
  const def = updateSettingsOf(await loadSettings(dataDir))
  assert.equal(def.mode, 'notify')
  assert.ok(def.feedUrl.endsWith('/packleader/latest.json'))

  await saveSettings(dataDir, { update: { feedUrl: 'http://example.com/latest.json', mode: 'auto' } })
  const saved = updateSettingsOf(await loadSettings(dataDir))
  assert.equal(saved.feedUrl, 'http://example.com/latest.json')
  assert.equal(saved.mode, 'auto')
})
