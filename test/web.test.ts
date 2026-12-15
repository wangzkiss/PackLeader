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