import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { applyDeltaPlan, checkForUpdate, compareVersions, downloadUpdate } from '../src/core/updater.ts'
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

test('updater: 同版本多次发版时按 buildHash 判定内容更新并返回更新日志', async () => {
  const srv = createServer((req, res) => {
    if (req.url === '/latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: '0.1.7',
          buildHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
          commit: 'fba0610',
          notes: '- 修复上下文连续压缩\n- 修复字号与滚轮缩放同步',
          url: 'http://127.0.0.1/PackLeader-Setup-0.1.7.exe',
          fileName: 'PackLeader-Setup-0.1.7.exe',
          size: 1024,
        }),
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const feedUrl = `http://127.0.0.1:${port}/latest.json`
  try {
    // 同版本但 buildHash 不同 → 识别为内容更新
    const rDiff = await checkForUpdate(feedUrl, '0.1.7', undefined, {
      currentBuildHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
      isPackaged: true,
    })
    assert.equal(rDiff.hasUpdate, true)
    assert.equal(rDiff.updateReason, 'content')
    assert.equal(rDiff.latest.commit, 'fba0610')
    assert.ok(rDiff.latest.notes?.includes('修复上下文连续压缩'))

    // 同版本且 buildHash 一致 → 已是最新版本
    const rSame = await checkForUpdate(feedUrl, '0.1.7', undefined, {
      currentBuildHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
      isPackaged: true,
    })
    assert.equal(rSame.hasUpdate, false)
    assert.equal(rSame.updateReason, undefined)

    // 旧版已安装客户端尚无 build-meta.json（isPackaged=true）→ 也能检测到更新
    const rLegacy = await checkForUpdate(feedUrl, '0.1.7', undefined, { isPackaged: true })
    assert.equal(rLegacy.hasUpdate, true)
    assert.equal(rLegacy.updateReason, 'content')
  } finally {
    srv.close()
  }
})

test('updater: 按文件哈希增量更新（仅下载变动文件、跳过未变大文件、清理旧 bundle、失败自动回退全量包）', async () => {
  const installRoot = mkdtempSync(join(tmpdir(), 'pl-delta-install-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'pl-delta-data-'))
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

  // 本地已有安装目录：包含 1 个 200KB 未变大文件、1 个待更新源码文件、1 个过期前端 bundle
  const bigAsset = Buffer.alloc(200_000, 0x5a)
  const oldCode = Buffer.from('export const ver = 1;\n'.repeat(20), 'utf8')
  const newCode = Buffer.from('export const ver = 2; // updated!\n'.repeat(20), 'utf8')
  const newBundle = Buffer.from('console.log("new-bundle");\n'.repeat(30), 'utf8')
  const fullInstaller = Buffer.from('FULL_SETUP_EXE_'.repeat(20_000))

  mkdirSync(join(installRoot, 'src', 'assets'), { recursive: true })
  mkdirSync(join(installRoot, 'src', 'core'), { recursive: true })
  mkdirSync(join(installRoot, 'ui-web', 'dist', 'assets'), { recursive: true })
  writeFileSync(join(installRoot, 'PackLeader.exe'), 'dummy-exe')
  writeFileSync(join(installRoot, 'src', 'assets', 'geoip.metadb.gz'), bigAsset)
  writeFileSync(join(installRoot, 'src', 'core', 'app.ts'), oldCode)
  writeFileSync(join(installRoot, 'ui-web', 'dist', 'assets', 'index-old.js'), 'old-bundle')

  const bigHash = sha(bigAsset)
  const newCodeHash = sha(newCode)
  const newCodeGz = gzipSync(newCode, { level: 9 })
  const newBundleHash = sha(newBundle)
  const newBundleGz = gzipSync(newBundle, { level: 9 })
  const fullHash = sha(fullInstaller)

  const requestedUrls: string[] = []
  let failDeltaManifest = false

  const srv = createServer((req, res) => {
    const url = req.url ?? '/'
    requestedUrls.push(url)
    const port = (srv.address() as { port: number }).port
    if (url === '/files-manifest.json') {
      if (failDeltaManifest) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: '0.1.9',
          buildHash: 'cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333',
          blobBaseUrl: `http://127.0.0.1:${port}/blobs/`,
          files: {
            'src/assets/geoip.metadb.gz': { sha256: bigHash, size: bigAsset.length, gz: false, gzSize: bigAsset.length },
            'src/core/app.ts': { sha256: newCodeHash, size: newCode.length, gz: true, gzSize: newCodeGz.length },
            'ui-web/dist/assets/index-new.js': { sha256: newBundleHash, size: newBundle.length, gz: true, gzSize: newBundleGz.length },
          },
        }),
      )
      return
    }
    if (url === `/blobs/${newCodeHash}.gz`) {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      res.end(newCodeGz)
      return
    }
    if (url === `/blobs/${newBundleHash}.gz`) {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      res.end(newBundleGz)
      return
    }
    if (url === '/PackLeader-Setup-0.1.9.exe') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(fullInstaller.length) })
      res.end(fullInstaller)
      return
    }
    res.writeHead(404).end('not found')
  })

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    const manifest = {
      version: '0.1.9',
      buildHash: 'cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333',
      url: `http://127.0.0.1:${port}/PackLeader-Setup-0.1.9.exe`,
      fileName: 'PackLeader-Setup-0.1.9.exe',
      size: fullInstaller.length,
      sha256: fullHash,
      deltaManifestUrl: `http://127.0.0.1:${port}/files-manifest.json`,
    }

    // 1) 增量下载：仅下载 2 个变动文件，绝不下载未变大文件与全量安装包
    const dl = await downloadUpdate(manifest, dataDir, undefined, undefined, { installRoot })
    assert.equal(dl.kind, 'delta')
    assert.equal(dl.changedCount, 2)
    assert.equal(dl.size, newCodeGz.length + newBundleGz.length)
    assert.equal(requestedUrls.includes('/PackLeader-Setup-0.1.9.exe'), false)
    assert.equal(requestedUrls.some((u) => u.includes(bigHash)), false)

    // 2) 应用增量计划：覆盖新文件、保留大文件、清理旧 bundle
    const applied = await applyDeltaPlan(dl.path)
    assert.equal(applied.applied, 2)
    assert.equal(applied.removed, 1)
    assert.deepEqual(readFileSync(join(installRoot, 'src', 'core', 'app.ts')), newCode)
    assert.deepEqual(readFileSync(join(installRoot, 'ui-web', 'dist', 'assets', 'index-new.js')), newBundle)
    assert.deepEqual(readFileSync(join(installRoot, 'src', 'assets', 'geoip.metadb.gz')), bigAsset)
    assert.equal(existsSync(join(installRoot, 'ui-web', 'dist', 'assets', 'index-old.js')), false)

    // 3) 服务端增量清单 404 时，自动平滑回退到完整安装包下载
    failDeltaManifest = true
    const fallback = await downloadUpdate(manifest, dataDir, undefined, undefined, { installRoot })
    assert.equal(fallback.kind, 'installer')
    assert.equal(fallback.sha256, fullHash)
  } finally {
    srv.close()
    rmSync(installRoot, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
