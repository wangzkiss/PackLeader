import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { htmlToText, pickTitle, createWebTools } from '../src/tools/web.ts'

test('web: htmlToText 去标签去脚本、保留正文与段落', () => {
  const html =
    '<html><head><title>示例 页面</title><style>p{color:red}</style></head>' +
    '<body><h1>标题</h1><p>第一段 &amp; 实体 &lt;x&gt;</p><script>alert(1)</script><p>第二段</p></body></html>'
  assert.equal(pickTitle(html), '示例 页面')
  const t = htmlToText(html)
  assert.ok(t.includes('标题'))
  assert.ok(t.includes('第一段 & 实体 <x>'))
  assert.ok(t.includes('第二段'))
  assert.ok(!t.includes('alert(1)'))
  assert.ok(!t.includes('color:red'))
})

// 这些用例要用 127.0.0.1 起本地测试服务，放开内网拦截；单独一条用例验证内网拦截本身
process.env.PL_WEB_ALLOW_PRIVATE = '1'

test('web_fetch: 抓本地 http 页面返回标题与正文；非 http 地址被拒', async () => {
  const srv = createServer((req, res) => {
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>本地测试页</title></head><body><p>hello web_fetch 内容</p></body></html>')
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const tool = createWebTools()[0]!
    const r = await tool.run({} as never, { url: `http://127.0.0.1:${port}/page` })
    assert.equal(r.exitCode, 0)
    assert.ok(r.content.includes('标题：本地测试页'))
    assert.ok(r.content.includes('hello web_fetch 内容'))
    const bad = await tool.run({} as never, { url: 'ftp://x/y' })
    assert.equal(bad.exitCode, 2)
    const r404 = await tool.run({} as never, { url: `http://127.0.0.1:${port}/nope` })
    assert.equal(r404.exitCode, 1)
  } finally {
    srv.close()
  }
})

test('web: 禁止 URL 内嵌凭据、拒绝二进制响应、非法 HTML 实体不崩溃、超大响应流式截断', async () => {
  // 非法实体码点不抛 RangeError
  assert.equal(htmlToText('<p>&#99999999; &#xdeadbeef; ok</p>'), '&#99999999; &#xdeadbeef; ok')

  const srv = createServer((req, res) => {
    if (req.url === '/bin') {
      res.writeHead(200, { 'content-type': 'application/pdf' })
      res.end(Buffer.from([0x25, 0x50, 0x44, 0x46]))
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('X'.repeat(300_000))
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const tool = createWebTools()[0]!
    const cred = await tool.run({} as never, { url: `http://user:pass@127.0.0.1:${port}/ok` })
    assert.equal(cred.exitCode, 2)
    assert.ok(cred.content.includes('凭据'))

    const bin = await tool.run({} as never, { url: `http://127.0.0.1:${port}/bin` })
    assert.equal(bin.exitCode, 1)
    assert.ok(bin.content.includes('二进制'))

    const big = await tool.run({} as never, { url: `http://127.0.0.1:${port}/big`, max_chars: 200_000 })
    assert.equal(big.exitCode, 0)
    assert.ok(big.content.includes('已流式截断'))
  } finally {
    srv.close()
  }
})

test('web_fetch: SSRF 防护拒绝内网/回环地址、重定向跳内网与 localhost', async () => {
  const prev = process.env.PL_WEB_ALLOW_PRIVATE
  delete process.env.PL_WEB_ALLOW_PRIVATE
  const srv = createServer((req, res) => {
    if (req.url === '/jump') {
      // 公网可达的测试入口跳转到内网目标
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('should not reach')
    }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const tool = createWebTools()[0]!
    for (const url of [
      'http://127.0.0.1:1/x',
      'http://localhost:1/x',
      'http://10.0.0.1/x',
      'http://192.168.1.1/x',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/x',
      'http://[::ffff:127.0.0.1]/x',
    ]) {
      const r = await tool.run({} as never, { url })
      assert.equal(r.exitCode, 2, `应拒绝 ${url}，实际：${r.content}`)
      assert.ok(r.content.includes('SSRF'), url)
    }
    // 开放拦截开关后 302 跳内网被拦（本用例环境已 delete，故直接测 redirect 分支不可达；
    // 这里改为验证 blockedFetchReason 本身，见下方导出函数测试）
    const { blockedFetchReason } = await import('../src/tools/web.ts')
    assert.equal(await blockedFetchReason(new URL('http://127.0.0.1/')), '主机 127.0.0.1 属于内网/回环/保留地址')
    assert.equal(await blockedFetchReason(new URL('http://169.254.169.254/')), '主机 169.254.169.254 属于内网/回环/保留地址')
    assert.equal(await blockedFetchReason(new URL('http://localhost/')), '主机 localhost 是本地地址')
    assert.ok(await blockedFetchReason(new URL('http://[64:ff9b::7f00:1]/')), 'NAT64 内嵌回环应被拒')
    assert.ok(await blockedFetchReason(new URL('http://[2002:7f00:1::]/')), '6to4 内嵌回环应被拒')
    assert.ok(await blockedFetchReason(new URL('http://[2001:0::80ff:fffe]/')), 'Teredo 内嵌 127.0.0.1 应被拒')
    assert.equal(await blockedFetchReason(new URL('http://example.com/')), null)
    assert.equal(await blockedFetchReason(new URL('http://127.0.0.1/'), { allowPrivate: true }), null)
    // 重定向到内网：先用 allowPrivate 起服（127.0.0.1），redirect 校验仍应拦截 169.254
    process.env.PL_WEB_ALLOW_PRIVATE = '1'
    const jump = await tool.run({} as never, { url: `http://127.0.0.1:${port}/jump` })
    assert.ok(jump.exitCode !== 0)
    assert.ok(jump.content.includes('重定向目标'), jump.content)
  } finally {
    srv.close()
    if (prev === undefined) delete process.env.PL_WEB_ALLOW_PRIVATE
    else process.env.PL_WEB_ALLOW_PRIVATE = prev
  }
})

test('web_search: 支持从 settings.webSearch 读取自定义搜索端点与 Key（含持久化与清除）', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { loadSettings, saveSettings } = await import('../src/core/settings.ts')
  const dir = await mkdtemp(join(tmpdir(), 'pl-web-search-cfg-'))
  const prevUrl = process.env.PL_SEARCH_URL
  const prevKey = process.env.PL_SEARCH_API_KEY
  const prevTavily = process.env.TAVILY_API_KEY
  const prevExa = process.env.EXA_API_KEY
  delete process.env.PL_SEARCH_URL
  delete process.env.PL_SEARCH_API_KEY
  delete process.env.TAVILY_API_KEY
  delete process.env.EXA_API_KEY

  let seenAuth = ''
  const srv = createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? '')
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        results: [{ title: 'PackLeader 文档', url: 'https://example.com/pl', content: '来自本地设置面板的搜索配置' }],
      }),
    )
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    await saveSettings(dir, {
      webSearch: {
        searchUrl: `http://127.0.0.1:${port}/search`,
        searchApiKey: 'secret-token-123',
      },
    })
    const loaded = await loadSettings(dir)
    assert.equal(loaded.webSearch?.searchApiKey, 'secret-token-123')

    const tools = createWebTools({ getSearchConfig: () => loaded.webSearch })
    const searchTool = tools.find((t) => t.name === 'web_search')!
    const res = await searchTool.run({} as never, { query: 'PackLeader' })
    assert.equal(res.exitCode, undefined)
    assert.equal(seenAuth, 'Bearer secret-token-123')
    assert.match(res.content, /PackLeader 文档/)

    // 空串清除指定字段
    await saveSettings(dir, { webSearch: { searchApiKey: '', searchUrl: '' } })
    const cleared = await loadSettings(dir)
    assert.equal(cleared.webSearch, undefined)
  } finally {
    srv.close()
    await rm(dir, { recursive: true, force: true })
    if (prevUrl !== undefined) process.env.PL_SEARCH_URL = prevUrl
    if (prevKey !== undefined) process.env.PL_SEARCH_API_KEY = prevKey
    if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily
    if (prevExa !== undefined) process.env.EXA_API_KEY = prevExa
  }
})


test('web_search: 兼容 DeepSeek Search API (POST /v1/tools/search) 与 summary/site_name/date 解析', async () => {
  const prevUrl = process.env.PL_SEARCH_URL
  const prevKey = process.env.PL_SEARCH_API_KEY
  const prevTavily = process.env.TAVILY_API_KEY
  const prevExa = process.env.EXA_API_KEY
  delete process.env.PL_SEARCH_URL
  delete process.env.PL_SEARCH_API_KEY
  delete process.env.TAVILY_API_KEY
  delete process.env.EXA_API_KEY

  let seenMethod = ''
  let seenAuth = ''
  let seenBody: Record<string, unknown> = {}
  const srv = createServer((req, res) => {
    seenMethod = req.method || ''
    seenAuth = String(req.headers.authorization ?? '')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch {
        seenBody = {}
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          type: 'text',
          results: [
            {
              title: 'DeepSeek V4 发布说明',
              url: 'https://api-docs.deepseek.com/zh-cn/guides/search/',
              summary: '由 DeepSeek 自研搜索引擎提供支持的结构化搜索长摘要',
              site_name: 'DeepSeek API Docs',
              date: '2026-12-29T10:00:00+08:00',
              rerank_score: 2.4,
            },
          ],
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  try {
    const tools = createWebTools({
      getSearchConfig: () => ({
        searchUrl: `http://127.0.0.1:${port}/v1/tools/search`,
        searchApiKey: 'sk-deepseek-demo',
      }),
    })
    const searchTool = tools.find((t) => t.name === 'web_search')!
    const res = await searchTool.run({} as never, { query: 'DeepSeek V4', max_results: 3 })
    assert.equal(res.exitCode, undefined)
    assert.equal(seenMethod, 'POST')
    assert.equal(seenAuth, 'Bearer sk-deepseek-demo')
    assert.equal(seenBody.type, 'text')
    assert.equal(seenBody.query, 'DeepSeek V4')
    assert.equal(seenBody.count, 3)
    assert.match(res.content, /DeepSeek V4 发布说明/)
    assert.match(res.content, /DeepSeek API Docs · 2026-12-29/)
    assert.match(res.content, /结构化搜索长摘要/)
  } finally {
    srv.close()
    if (prevUrl !== undefined) process.env.PL_SEARCH_URL = prevUrl
    if (prevKey !== undefined) process.env.PL_SEARCH_API_KEY = prevKey
    if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily
    if (prevExa !== undefined) process.env.EXA_API_KEY = prevExa
  }
})
