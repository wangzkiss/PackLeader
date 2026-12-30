import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { CloudSyncManager, parseRegQueryReleaseEnv, type SyncProgressInfo } from '../src/core/cloud-sync.ts'
import { importTxtBook, listImportedBooks, updateBookMeta, type BookSyncBundle } from '../src/core/novel-books.ts'

interface StoredObj {
  body: Buffer
  contentType: string
}

function readReqBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

describe('CloudSyncManager (S3 / MinIO SigV4)', () => {
  const store = new Map<string, StoredObj>()
  const putCounts = new Map<string, number>()
  const seenAuthHeaders: string[] = []
  let server: ReturnType<typeof createServer>
  let endpoint = ''
  let tempRoot = ''

  before(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'pl-cloud-sync-'))
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const auth = String(req.headers.authorization ?? '')
      seenAuthHeaders.push(auth)
      if (!auth.startsWith('AWS4-HMAC-SHA256 ')) {
        res.writeHead(403)
        res.end('Missing SigV4')
        return
      }
      const key = (req.url || '/').split('?')[0]!.replace(/^\/+/, '')
      const method = req.method || 'GET'
      if (method === 'PUT') {
        const body = await readReqBody(req)
        store.set(key, {
          body,
          contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        })
        putCounts.set(key, (putCounts.get(key) ?? 0) + 1)
        res.writeHead(200)
        res.end()
        return
      }
      if (method === 'HEAD') {
        const hit = store.get(key)
        if (!hit) {
          res.writeHead(404)
          res.end()
          return
        }
        res.writeHead(200, { 'content-length': String(hit.body.length), 'content-type': hit.contentType })
        res.end()
        return
      }
      if (method === 'GET') {
        const hit = store.get(key)
        if (!hit) {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        res.writeHead(200, { 'content-length': String(hit.body.length), 'content-type': hit.contentType })
        res.end(hit.body)
        return
      }
      if (method === 'DELETE') {
        store.delete(key)
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(405)
      res.end()
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    assert(addr && typeof addr === 'object')
    endpoint = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('connects with SigV4 and tests read/write', async () => {
    const dataDir = join(tempRoot, 'd1')
    const mgr = new CloudSyncManager(dataDir)
    await mgr.updateConfig({
      enabled: true,
      endpoint,
      bucket: 'packleader-test',
      prefix: 'sync/u1',
      region: 'us-east-1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE123456',
      pathStyle: true,
      autoSync: true,
    })
    const view = mgr.getConfigView()
    assert.equal(view.configured, true)
    assert.equal(view.hasSecretKey, true)
    assert.notEqual(view.secretKeyMasked, 'SECRETEXAMPLE123456')

    const res = await mgr.testConnection()
    assert.equal(res.ok, true, res.message)
    assert.ok(seenAuthHeaders.some((h) => h.includes('Credential=AKIAEXAMPLE/')))
  })

  it('uploads TXT/article once (gzip dedup), syncs progress, and restores on another device', async () => {
    const dataA = join(tempRoot, 'device-a')
    const dataB = join(tempRoot, 'device-b')
    const srcArticle = join(tempRoot, 'demo-article.md')
    await writeFile(srcArticle, '# 测试文章\n\n第一段内容，用于验证独立文章上传与跨端同步。\n', 'utf8')

    const book = await importTxtBook(dataA, srcArticle)
    assert.equal(book.kind, 'article')
    assert.ok(book.contentHash)

    const mgrA = new CloudSyncManager(dataA)
    await mgrA.updateConfig({
      enabled: true,
      endpoint,
      bucket: 'packleader-test',
      prefix: 'sync/u1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE123456',
      pathStyle: true,
    })

    // 首次上传：上传 bundle.json.gz + progress.json
    const up1 = await mgrA.uploadBook(book.id)
    assert.equal(up1.uploadedBundle, true)
    const bundleKey = `packleader-test/sync/u1/books/${book.contentHash}/bundle.json.gz`
    assert.equal(putCounts.get(bundleKey), 1)

    // 更新进度后二次上传：正文去重跳过，不再重传 bundle
    await updateBookMeta(dataA, book.id, {
      lastChapter: 1,
      lastPara: 2,
      lastReadAt: Date.now() + 1000,
      bookmarks: [{ id: 'bm1', chapter: 1, chapterTitle: '测试文章', excerpt: '第一段', createdAt: Date.now() }],
    })
    const up2 = await mgrA.uploadBook(book.id)
    assert.equal(up2.uploadedBundle, false)
    assert.equal(putCounts.get(bundleKey), 1)

    // 设备 B 下载恢复
    const mgrB = new CloudSyncManager(dataB)
    await mgrB.updateConfig({
      enabled: true,
      endpoint,
      bucket: 'packleader-test',
      prefix: 'sync/u1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE123456',
      pathStyle: true,
    })
    const catalog = await mgrB.listCloudCatalog()
    assert.ok(catalog.books.some((b) => b.contentHash === book.contentHash))

    const dl = await mgrB.downloadCloudBook(book.contentHash!)
    assert.equal(dl.title, book.title)
    assert.equal(dl.bookmarks?.length, 1)
    assert.equal(dl.lastPara, 2)

    const listB = await listImportedBooks(dataB)
    assert.equal(listB.length, 1)
  })

  it('uploads novel project incrementally and preserves .conflict backup on pull', async () => {
    const dataDir = join(tempRoot, 'novel-data')
    const rootA = join(tempRoot, 'root-a')
    const rootB = join(tempRoot, 'root-b')
    const novelA = join(rootA, 'novel')
    const novelB = join(rootB, 'novel')
    await mkdir(join(novelA, 'chapters', 'v01'), { recursive: true })
    await mkdir(join(novelA, 'web', 'src'), { recursive: true })
    await mkdir(join(novelA, '.backup'), { recursive: true })
    await writeFile(join(novelA, 'novel.json'), JSON.stringify({ title: '云端测试书', currentVolume: 'v01', currentChapter: 1 }), 'utf8')
    await writeFile(join(novelA, 'chapters', 'v01', 'c0001.md'), '# 第一章\n\n云端初始正文。\n', 'utf8')
    // 无关代码目录与备份目录应被白名单自动忽略
    await writeFile(join(novelA, 'web', 'src', 'app.ts'), 'console.log("ignore me")', 'utf8')
    await writeFile(join(novelA, '.backup', 'old.md'), 'ignore backup', 'utf8')
    await writeFile(join(novelA, 'README.md'), 'ignore project readme', 'utf8')

    const mgr = new CloudSyncManager(dataDir)
    await mgr.updateConfig({
      enabled: true,
      endpoint,
      bucket: 'packleader-test',
      prefix: 'sync/u1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE123456',
      pathStyle: true,
    })

    // 首次上传 2 个文件
    const up1 = await mgr.uploadNovelProject(rootA, 'novel')
    assert.equal(up1.uploaded, 2)
    assert.equal(up1.skipped, 0)

    // 未改动再次上传：全部跳过
    const up2 = await mgr.uploadNovelProject(rootA, 'novel')
    assert.equal(up2.uploaded, 0)
    assert.equal(up2.skipped, 2)

    // 设备 B 本地存在冲突修改，拉取时应保留 .conflict 备份并持续回报进度
    await mkdir(join(novelB, 'chapters', 'v01'), { recursive: true })
    await writeFile(join(novelB, 'chapters', 'v01', 'c0001.md'), '# 第一章\n\n本地冲突修改。\n', 'utf8')
    const progressEvents: SyncProgressInfo[] = []
    const pull = await mgr.pullNovelProject(up1.slug, rootB, 'novel', (p) => progressEvents.push(p))
    assert.equal(pull.downloaded, 2)
    assert.equal(pull.conflicts.length, 1)
    assert.equal(pull.conflicts[0], 'chapters/v01/c0001.md')
    assert.ok(progressEvents.length >= 3)
    assert.equal(progressEvents[progressEvents.length - 1]!.percent, 100)
    const afterPull = await readFile(join(novelB, 'chapters', 'v01', 'c0001.md'), 'utf8')
    assert.match(afterPull, /云端初始正文/)
    const { readdir } = await import('node:fs/promises')
    const v01Entries = await readdir(join(novelB, 'chapters', 'v01'))
    const conflictName = v01Entries.find((f) => f.includes('.conflict-'))
    assert.ok(conflictName, `expected .conflict backup in ${v01Entries.join(', ')}`)
    const backupText = await readFile(join(novelB, 'chapters', 'v01', conflictName!), 'utf8')
    assert.match(backupText, /本地冲突修改/)
  })

  it('retries transient 503 on pullNovelProject and streams byte progress on downloadCloudBook', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-sync-retry-'))
    const dataDir = join(dir, 'data')
    const workDir = join(dir, 'work')
    await mkdir(workDir, { recursive: true })

    const novelJson = Buffer.from(JSON.stringify({ title: '失物招领', currentChapter: 2 }), 'utf8')
    const ch1 = Buffer.from('# 第一章\n云端正文。', 'utf8')
    const manifest = Buffer.from(
      JSON.stringify({
        version: 1,
        slug: 'lost-found',
        title: '失物招领',
        chapterCount: 1,
        totalWords: 10,
        updatedAt: Date.now(),
        files: {
          'novel.json': { sha256: sha256(novelJson), size: novelJson.length, mtimeMs: Date.now() },
          'chapters/ch01.md': { sha256: sha256(ch1), size: ch1.length, mtimeMs: Date.now() },
        },
      }),
      'utf8',
    )
    const bundle: BookSyncBundle = {
      version: 1,
      contentHash: 'hash123',
      meta: {
        id: 'b-test',
        title: '测试长篇',
        kind: 'txt',
        sourcePath: 'test.txt',
        encoding: 'utf-8',
        chapterCount: 1,
        totalChars: 2000,
        importedAt: Date.now(),
        chapters: [{ num: 1, id: 'ch-1', title: '第一章', chars: 2000 }],
      },
      chapters: [{ num: 1, id: 'ch-1', title: '第一章', content: '正文内容。'.repeat(400) }],
    }
    const gz = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'))
    const progressBuf = Buffer.from(JSON.stringify({ title: '测试长篇', lastChapter: 1, lastPara: 3, updatedAt: Date.now() }), 'utf8')

    let ch1Hits = 0
    const srv = createServer((req, res) => {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      if (pathname.endsWith('/novels/lost-found/manifest.json')) {
        res.writeHead(200, { 'content-length': String(manifest.length) })
        res.end(manifest)
        return
      }
      if (pathname.endsWith('/novels/lost-found/files/novel.json')) {
        res.writeHead(200, { 'content-length': String(novelJson.length) })
        res.end(novelJson)
        return
      }
      if (pathname.endsWith('/novels/lost-found/files/chapters/ch01.md')) {
        ch1Hits++
        if (ch1Hits === 1) {
          res.writeHead(503)
          res.end('temporary busy')
          return
        }
        res.writeHead(200, { 'content-length': String(ch1.length) })
        res.end(ch1)
        return
      }
      if (pathname.endsWith('/books/hash123/bundle.json.gz')) {
        res.writeHead(200, { 'content-length': String(gz.length) })
        const mid = Math.floor(gz.length / 2)
        res.write(gz.subarray(0, mid))
        setTimeout(() => res.end(gz.subarray(mid)), 30)
        return
      }
      if (pathname.endsWith('/books/hash123/progress.json')) {
        res.writeHead(200, { 'content-length': String(progressBuf.length) })
        res.end(progressBuf)
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port

    try {
      const mgr = new CloudSyncManager(dataDir)
      await mgr.updateConfig({
        enabled: true,
        endpoint: `http://127.0.0.1:${port}`,
        bucket: 'packleader',
        prefix: 'sync/default',
        accessKey: 'ak',
        secretKey: 'sk',
        pathStyle: true,
      })

      const pullRes = await mgr.pullNovelProject('lost-found', workDir, 'novel')
      assert.equal(pullRes.downloaded, 2)
      assert.equal(ch1Hits, 2, '503 瞬断应自动重试并成功')

      const dlProgress: SyncProgressInfo[] = []
      const book = await mgr.downloadCloudBook('hash123', (p) => dlProgress.push(p))
      assert.equal(book.title, '测试长篇')
      assert.equal(book.lastPara, 3)
      assert.ok(dlProgress.some((p) => p.label.includes('正在下载云端书籍正文')))
      assert.equal(dlProgress[dlProgress.length - 1]!.percent, 100)
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('pulls new cloud novel into defaultNovelRoot instead of polluting current code directory', async () => {
    const dataDir = join(tempRoot, 'default-root-data')
    const srcRoot = join(tempRoot, 'default-root-src')
    const codeRepo = join(tempRoot, 'some-code-repo')
    const defaultNovelRoot = join(tempRoot, 'my-novels-home')
    await mkdir(join(srcRoot, 'novel', 'chapters', 'v01'), { recursive: true })
    await mkdir(codeRepo, { recursive: true })
    await writeFile(join(srcRoot, 'novel', 'novel.json'), JSON.stringify({ title: '默认目录测试书', currentChapter: 1 }), 'utf8')
    await writeFile(join(srcRoot, 'novel', 'chapters', 'v01', 'c0001.md'), '# 第一章\n\n干净隔离。\n', 'utf8')

    const mgr = new CloudSyncManager(dataDir)
    await mgr.updateConfig({
      enabled: true,
      endpoint,
      bucket: 'packleader-test',
      prefix: 'sync/u-defroot',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE123456',
      pathStyle: true,
      defaultNovelRoot,
    })
    assert.equal(mgr.getDefaultNovelRoot(), defaultNovelRoot)
    assert.equal(mgr.getConfigView().defaultNovelRoot, defaultNovelRoot)

    const up = await mgr.uploadNovelProject(srcRoot, 'novel')
    const pull = await mgr.pullNovelProject(up.slug, codeRepo, 'novel')
    assert.equal(pull.novelDir, join(defaultNovelRoot, '默认目录测试书'))
    const pulledCh = await readFile(join(pull.novelDir, 'chapters', 'v01', 'c0001.md'), 'utf8')
    assert.match(pulledCh, /干净隔离/)
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(join(codeRepo, 'novel')), false, '代码工程目录不应被创建 novel 目录')
  })

  it('inherits PL_RELEASE_* env vars without persisting env secrets to disk, and allows local overrides', async () => {
    const dataDir = join(tempRoot, 'env-fallback-data')
    const keys = [
      'PL_RELEASE_ENDPOINT',
      'PL_RELEASE_BUCKET',
      'PL_RELEASE_REGION',
      'PL_RELEASE_ACCESS_KEY',
      'PL_RELEASE_SECRET_KEY',
    ] as const
    const prev: Record<string, string | undefined> = {}
    for (const k of keys) prev[k] = process.env[k]

    process.env.PL_RELEASE_ENDPOINT = endpoint
    process.env.PL_RELEASE_BUCKET = 'env-bucket'
    process.env.PL_RELEASE_REGION = 'ap-southeast-1'
    process.env.PL_RELEASE_ACCESS_KEY = 'ENV_AK_123'
    process.env.PL_RELEASE_SECRET_KEY = 'ENV_SK_SECRET_999'

    try {
      const mgr = new CloudSyncManager(dataDir)
      await mgr.load()
      const v1 = mgr.getConfigView()
      assert.equal(v1.configured, true)
      assert.equal(v1.endpoint, endpoint)
      assert.equal(v1.bucket, 'env-bucket')
      assert.equal(v1.region, 'ap-southeast-1')
      assert.equal(v1.accessKey, 'ENV_AK_123')
      assert.equal(v1.hasSecretKey, true)
      assert.equal(v1.fromEnv?.accessKey, true)
      assert.equal(v1.fromEnv?.secretKey, true)

      const conn = await mgr.testConnection()
      assert.equal(conn.ok, true)

      // 模拟前端直接点“保存配置”（仅打开 enabled，其余沿用环境变量回填的值）
      await mgr.updateConfig({
        enabled: true,
        endpoint: v1.endpoint,
        bucket: v1.bucket,
        region: v1.region,
        accessKey: v1.accessKey,
      })
      const disk = JSON.parse(await readFile(mgr.configFile, 'utf8')) as Record<string, unknown>
      assert.equal(disk.secretKey, '', '环境变量密钥不应落盘到 cloud-sync.json')
      assert.equal(disk.accessKey, '', '未修改的环境变量 AccessKey 不应落盘固化')

      // 本地显式覆盖时优先于环境变量
      const v2 = await mgr.updateConfig({ accessKey: 'CUSTOM_AK', secretKey: 'CUSTOM_SK_888' })
      assert.equal(v2.accessKey, 'CUSTOM_AK')
      assert.equal(v2.fromEnv?.accessKey, undefined)
      assert.equal(v2.fromEnv?.secretKey, undefined)

      // 验证 reg.exe query 输出解析
      const parsed = parseRegQueryReleaseEnv([
        'HKEY_CURRENT_USER\\Environment',
        '    Path    REG_EXPAND_SZ    C:\\Windows',
        '    PL_RELEASE_ACCESS_KEY    REG_SZ    my-ak-001',
        '    PL_RELEASE_SECRET_KEY    REG_EXPAND_SZ    my-sk-002',
      ].join('\r\n'))
      assert.deepEqual(parsed, {
        PL_RELEASE_ACCESS_KEY: 'my-ak-001',
        PL_RELEASE_SECRET_KEY: 'my-sk-002',
      })
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  })
})
