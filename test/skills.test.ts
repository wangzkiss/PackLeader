/**
 * 技能插件：配置净化/合并、修改类命令门禁、工具启停与凭据缺失提示、物化落盘。
 * 不发真实网络请求（凭据用假值，只验证到「脚本能启动/门禁生效」这一层）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanSkills, mergeSkills, mutatingHit, publicSkills, materializeSkill, skillDefOf, SKILL_DEFS, importKbFiles, listKbDocs, removeKbDoc, sanitizeKbName } from '../src/core/skills.ts'
import { writeFileSync } from 'node:fs'
import { createSkillTools } from '../src/tools/skills.ts'
import type { ToolContext } from '../src/core/tools.ts'

const ctx = (): ToolContext => ({
  root: process.cwd(),
  spillDir: tmpdir(),
  maxOutputBytes: 64 * 1024,
})

test('skills: cleanSkills 丢掉认不出的 id，值转字符串', () => {
  const out = cleanSkills({
    archery: { enabled: true, config: { username: 'u', password: 'p', bogus: 'x' } },
    nope: { enabled: true },
  })
  assert.ok(out?.archery)
  assert.equal(out!.archery.enabled, true)
  assert.equal(out!.archery.config.username, 'u')
  assert.equal(out!.archery.config.bogus, undefined)
  assert.equal(out!.nope, undefined)
})

test('skills: mergeSkills secret 留空保持原值，非敏感留空清掉', () => {
  const prev = { archery: { enabled: true, config: { username: 'u', password: 'p', url: 'http://x' } } }
  const merged = mergeSkills(prev, {
    archery: { enabled: false, config: { username: 'u2', password: '', url: '' } },
  })
  assert.equal(merged.archery.enabled, false)
  assert.equal(merged.archery.config.username, 'u2')
  assert.equal(merged.archery.config.password, 'p') // secret 留空＝不动
  assert.equal(merged.archery.config.url, undefined) // 非敏感留空＝清掉
})

test('skills: mutatingHit 认修改类命令，放过只读', () => {
  assert.ok(mutatingHit('rm -rf /tmp/x'))
  assert.ok(mutatingHit('systemctl restart nginx'))
  assert.ok(mutatingHit('kubectl delete pod foo'))
  assert.ok(mutatingHit('echo hi > /tmp/f'))
  assert.ok(mutatingHit('sed -i s/a/b/ f'))
  assert.equal(mutatingHit('ls -la /var/log'), null)
  assert.equal(mutatingHit('cat /etc/hosts'), null)
  assert.equal(mutatingHit('grep err app.log 2>/dev/null'), null)
  assert.equal(mutatingHit('docker ps -a'), null)
  // 箭头与引号内字符不得误判为重定向写文件
  assert.equal(mutatingHit("find /var/log -maxdepth 2 -printf '%s %p -> %l\\n'"), null)
  assert.equal(mutatingHit('echo -n "$u => "'), null)
  // 引号内的 SQL 写操作仍须拦截
  assert.ok(mutatingHit('mysql -e "DELETE FROM users WHERE id=1"'))
})

test('skills: 未启用时调用返回引导提示，不启动子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const tools = createSkillTools({ dataDir: dir, states: () => undefined })
  const archery = tools.find((t) => t.name === 'archery')!
  const r = await archery.run(ctx(), { action: 'instances' })
  assert.match(r.content, /未启用/)
})

test('skills: 启用但缺凭据时给出配置指引', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { archery: { enabled: true, config: {} }, jumpserver: { enabled: true, config: {} } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const a = await tools.find((t) => t.name === 'archery')!.run(ctx(), { action: 'instances' })
  assert.match(a.content, /凭据未配置/)
  const j = await tools.find((t) => t.name === 'jumpserver')!.run(ctx(), { action: 'profile' })
  assert.match(j.content, /凭据未配置/)
})

test('skills: jumpserver 修改类命令未带 allowMutating 直接拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { jumpserver: { enabled: true, config: { username: 'u', password: 'p' } } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const js = tools.find((t) => t.name === 'jumpserver')!
  const r = await js.run(ctx(), { action: 'run', assets: 'id1', account: 'root', command: 'rm -rf /data/x' })
  assert.equal(r.exitCode, 3)
  assert.match(r.content, /拒绝执行/)
  // trusted：内置技能插件免审批卡（设置面板启用即授权）；修改类命令靠 allowMutating 门禁
  assert.equal(js.trusted, true)
  assert.equal(js.dangerOf, undefined)
})

test('skills: 八个内置技能工具都是 trusted（免审批卡）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const tools = createSkillTools({ dataDir: dir, states: () => undefined })
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['archery', 'dbx', 'devops', 'eo', 'jumpserver', 'knowledge', 'pc_cleanup', 'server-ops'],
  )
  for (const t of tools) assert.equal(t.trusted, true, `${t.name} 应为 trusted`)
})

test('skills: pc_cleanup 未启用提示、安全门禁与 logs/物化检查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const offTools = createSkillTools({ dataDir: dir, states: () => undefined })
  const off = await offTools.find((t) => t.name === 'pc_cleanup')!.run(ctx(), { action: 'preview' })
  assert.match(off.content, /未启用/)

  const workDir = join(dir, 'pc-cleanup-work')
  const states = { 'pc-cleanup': { enabled: true, config: { workDir } } }
  const onTools = createSkillTools({ dataDir: dir, states: () => states })
  const pc = onTools.find((t) => t.name === 'pc_cleanup')!

  // clean / restore 未带 allowMutating 直接拒绝（退出码 3）
  const c = await pc.run(ctx(), { action: 'clean', junk: true })
  assert.equal(c.exitCode, 3)
  assert.match(c.content, /拒绝执行/)
  const r = await pc.run(ctx(), { action: 'restore' })
  assert.equal(r.exitCode, 3)
  assert.match(r.content, /拒绝执行/)

  // logs 只读可查
  const l = await pc.run(ctx(), { action: 'logs' })
  assert.equal(l.exitCode, 0)
  assert.match(l.content, /暂无清理日志/)

  // 物化后 clean.ps1 与 SKILL.md 落盘
  const def = skillDefOf('pc-cleanup')!
  const pdir = await materializeSkill(dir, def)
  assert.ok(existsSync(join(pdir, 'clean.ps1')))
  assert.ok(existsSync(join(pdir, 'SKILL.md')))
})

test('skills: devops 修改类操作未带 allowMutating 直接拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { devops: { enabled: true, config: { username: 'u', password: 'p' } } }
  const tools = createSkillTools({ dataDir: dir, states: () => states })
  const rm = tools.find((t) => t.name === 'devops')!
  const r = await rm.run(ctx(), { action: 'update', id: 194462, status: '已解决' })
  assert.equal(r.exitCode, 3)
  assert.match(r.content, /拒绝执行/)
  const c = await rm.run(ctx(), { action: 'comment', id: 194462, notes: 'x' })
  assert.equal(c.exitCode, 3)
})

test('skills: 物化落盘 + publicSkills 凭据只给掩码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-skills-'))
  const states = { archery: { enabled: true, config: { username: 'u', password: 'super-secret-pw' } } }
  const pub = await publicSkills(dir, states)
  assert.equal(pub.length, SKILL_DEFS.length)
  const a = pub.find((s) => s.id === 'archery')!
  assert.ok(a.doc.includes('Archery'))
  assert.equal(a.secrets.password.set, true)
  assert.ok(!JSON.stringify(a).includes('super-secret-pw'))
  assert.ok(existsSync(join(a.dir, 'archery_api.mjs')))
  const def = skillDefOf('jumpserver')!
  const jdir = await materializeSkill(dir, def)
  assert.ok(readFileSync(join(jdir, 'koko_exec.mjs'), 'utf8').length > 1000)
  assert.ok(readFileSync(join(jdir, 'js_api.mjs'), 'utf8').length > 1000)
})

test('skills: knowledge 导入/清单/移除 + 名字净化防目录穿越', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-kb-'))
  const src = mkdtempSync(join(tmpdir(), 'pl-kb-src-'))
  const md = join(src, '运维手册.md')
  writeFileSync(md, '# 运维手册\n\n重启 doris 后 FE 要回放 journal。\n端口 9030 迟迟不开先看 utime。\n', 'utf8')
  const bad = join(src, 'not-md.exe')
  writeFileSync(bad, 'x', 'utf8')

  assert.equal(sanitizeKbName('../../etc/passwd.md'), 'passwd.md')
  assert.equal(sanitizeKbName('a.exe'), null)
  assert.equal(sanitizeKbName('..'), null)

  const r = await importKbFiles(dir, [md, bad])
  assert.deepEqual(r.imported, ['运维手册.md'])
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0]!.reason, /只支持/)

  const docs = await listKbDocs(dir)
  assert.equal(docs.length, 1)
  assert.equal(docs[0]!.name, '运维手册.md')

  // publicSkills 里 knowledge 行带 kbDocs
  const pub = await publicSkills(dir, { knowledge: { enabled: true, config: {} } })
  const kb = pub.find((s) => s.id === 'knowledge')!
  assert.equal(kb.kbDocs?.length, 1)

  assert.equal(await removeKbDoc(dir, '../逃逸.md'), false)
  assert.equal(await removeKbDoc(dir, '运维手册.md'), true)
  assert.equal((await listKbDocs(dir)).length, 0)
})

test('skills: knowledge 工具 list/search/read 与未启用/空库提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pl-kb-tool-'))
  const off = createSkillTools({ dataDir: dir, states: () => undefined }).find((t) => t.name === 'knowledge')!
  const r0 = await off.run(ctx(), { action: 'list' })
  assert.match(r0.content, /未启用/)

  const states = { knowledge: { enabled: true, config: {} } }
  const kb = createSkillTools({ dataDir: dir, states: () => states }).find((t) => t.name === 'knowledge')!
  const rEmpty = await kb.run(ctx(), { action: 'list' })
  assert.match(rEmpty.content, /空的/)

  const src = mkdtempSync(join(tmpdir(), 'pl-kb-src2-'))
  const md = join(src, 'faq.md')
  writeFileSync(md, 'line one\nDoris FE journal replay\nlast line\n', 'utf8')
  await importKbFiles(dir, [md])

  const rList = await kb.run(ctx(), { action: 'list' })
  assert.equal(rList.exitCode, 0, rList.content)
  assert.match(rList.content, /faq\.md/)

  const rSearch = await kb.run(ctx(), { action: 'search', keyword: 'journal' })
  assert.equal(rSearch.exitCode, 0, rSearch.content)
  assert.match(rSearch.content, /faq\.md:2:/)

  const rMiss = await kb.run(ctx(), { action: 'search', keyword: '不存在的词' })
  assert.match(rMiss.content, /没有命中/)

  const rRead = await kb.run(ctx(), { action: 'read', name: 'faq.md', offset: 2, limit: 1 })
  assert.equal(rRead.exitCode, 0, rRead.content)
  assert.match(rRead.content, /2\| Doris FE journal replay/)
  assert.match(rRead.content, /offset=3/)

  const rBad = await kb.run(ctx(), { action: 'read', name: '../faq.md' })
  assert.equal(rBad.exitCode, 0) // sanitize 后仍能命中同名文档（basename 防穿越）
  const rNo = await kb.run(ctx(), { action: 'read', name: 'nope.md' })
  assert.equal(rNo.exitCode, 2)
})

test('skills(node): archery 零依赖 Node 脚本完整流程（登录/查实例/只读查询/写操作拦截）', async () => {
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    if (url === '/login/') {
      res.writeHead(200, { 'set-cookie': 'csrftoken=tok123; Path=/' })
      res.end('<html>login</html>')
      return
    }
    if (url === '/authenticate/' && req.method === 'POST') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': ['sessionid=sid999; Path=/', 'csrftoken=tok456; Path=/'],
      })
      res.end(JSON.stringify({ status: 0, msg: 'ok' }))
      return
    }
    if (!String(req.headers.cookie || '').includes('sessionid=sid999')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html>/login</html>')
      return
    }
    if (url.startsWith('/group/user_all_instances/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 0,
          data: [{ id: 1, instance_name: '数智能效saas现网', db_type: 'mysql', type: 'master' }],
        }),
      )
      return
    }
    if (url === '/query/' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 0,
          data: { column_list: ['cnt'], rows: [[42]], query_time: 0.05 },
        }),
      )
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as { port: number }).port
  const dir = mkdtempSync(join(tmpdir(), 'pl-archery-node-'))
  try {
    const states = { archery: { enabled: true, config: { url: `http://127.0.0.1:${port}`, username: 'u', password: 'p' } } }
    const tool = createSkillTools({ dataDir: dir, states: () => states }).find((t) => t.name === 'archery')!
    const r1 = await tool.run(ctx(), { action: 'instances', keyword: 'saas' })
    assert.equal(r1.exitCode, 0, r1.content)
    assert.match(r1.content, /数智能效saas现网/)

    const r2 = await tool.run(ctx(), { action: 'query', instance: '数智能效saas现网', db: 'eo', sql: 'SELECT COUNT(*) AS cnt FROM t' })
    assert.equal(r2.exitCode, 0, r2.content)
    assert.match(r2.content, /"cnt"/)
    assert.match(r2.content, /42/)

    // 写 SQL 在脚本层被拒绝（退出码 3）
    const r3 = await tool.run(ctx(), { action: 'query', instance: '数智能效saas现网', db: 'eo', sql: 'DELETE FROM t' })
    assert.equal(r3.exitCode, 3)
    assert.match(r3.content, /拒绝/)
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})

test('skills(node): devops 零依赖 Node 脚本完整流程（表单登录/列表解析/详情/状态）', async () => {
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    if (url === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<form id="login-form"><input name="authenticity_token" value="rm-tok-1" /></form>')
      return
    }
    if (url === '/login' && req.method === 'POST') {
      res.writeHead(302, { location: '/my/page', 'set-cookie': '_redmine_session=rm-sid-1; Path=/' })
      res.end()
      return
    }
    if (!String(req.headers.cookie || '').includes('_redmine_session=rm-sid-1')) {
      res.writeHead(302, { location: '/login' })
      res.end()
      return
    }
    if (url === '/my/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body>My Page</body></html>')
      return
    }
    if (url.startsWith('/issues?')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<html><span class="items">(1-1/1)</span><table><thead><tr><th>#</th><th>跟踪</th><th>状态</th><th>优先级</th><th>主题</th></tr></thead>' +
          '<tbody><tr class="issue"><td></td><td><a href="/issues/194462">194462</a></td><td>Bug</td><td>进行中</td><td>高</td><td>告警总览数量不对</td></tr></tbody></table></html>',
      )
      return
    }
    if (url === '/issues/194462/edit') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<select id="issue_status_id"><option value="2" selected>进行中</option><option value="3">已解决</option></select>',
      )
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as { port: number }).port
  const dir = mkdtempSync(join(tmpdir(), 'pl-devops-node-'))
  try {
    const states = { devops: { enabled: true, config: { url: `http://127.0.0.1:${port}`, username: 'u', password: 'p' } } }
    const tool = createSkillTools({ dataDir: dir, states: () => states }).find((t) => t.name === 'devops')!
    const r1 = await tool.run(ctx(), { action: 'mine' })
    assert.equal(r1.exitCode, 0, r1.content)
    assert.match(r1.content, /#194462/)
    assert.match(r1.content, /告警总览数量不对/)

    const r2 = await tool.run(ctx(), { action: 'statuses', id: 194462 })
    assert.equal(r2.exitCode, 0, r2.content)
    assert.match(r2.content, /已解决 \(id=3\)/)
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})

test('skills(node): eo 零依赖 Node 脚本完整流程（list/branches/build）', async () => {
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    if (url === '/job/eo_build_alarm/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          property: [
            {
              parameterDefinitions: [
                {
                  name: 'branch',
                  _class: 'net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition',
                  allValueItems: { values: [{ value: 'dev' }, { value: '2.6.0' }] },
                },
              ],
            },
          ],
        }),
      )
      return
    }
    if (url === '/job/eo_build_alarm/buildWithParameters' && req.method === 'POST') {
      res.writeHead(201, { location: `http://127.0.0.1/queue/item/77/` })
      res.end()
      return
    }
    if (url === '/queue/item/77/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ executable: { url: 'http://127.0.0.1/job/eo_build_alarm/12/' } }))
      return
    }
    if (url === '/job/eo_build_alarm/12/api/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ building: false, result: 'SUCCESS' }))
      return
    }
    if (url === '/job/eo_build_alarm/12/consoleText') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('BUILD OK')
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as { port: number }).port
  const dir = mkdtempSync(join(tmpdir(), 'pl-eo-node-'))
  try {
    const states = {
      'eo-deploy': {
        enabled: true,
        config: { jenkinsUrl: `http://127.0.0.1:${port}`, jenkinsUser: 'u', jenkinsToken: 'tok' },
      },
    }
    const tool = createSkillTools({ dataDir: dir, states: () => states }).find((t) => t.name === 'eo')!
    const rList = await tool.run(ctx(), { action: 'list', kind: 'services' })
    assert.equal(rList.exitCode, 0, rList.content)
    assert.match(rList.content, /alarm/)

    const rBr = await tool.run(ctx(), { action: 'branches', service: 'alarm' })
    assert.equal(rBr.exitCode, 0, rBr.content)
    assert.match(rBr.content, /2\.6\.0/)

    const rBuild = await tool.run(ctx(), { action: 'build', services: 'alarm', branch: 'dev', allowMutating: true })
    assert.equal(rBuild.exitCode, 0, rBuild.content)
    assert.match(rBuild.content, /result=SUCCESS/)
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})

test('skills(node): jumpserver 零依赖 Node 脚本完整流程（koko WS 终端 + js_api HMAC 签名）', async () => {
  const http = await import('node:http')
  const crypto = await import('node:crypto')
  let sawAuthHeader = ''
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    if (url.startsWith('/core/auth/login/') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'jms_csrftoken=csrf9; Path=/' })
      res.end('<input name="csrfmiddlewaretoken" value="csrf9" />')
      return
    }
    if (url.startsWith('/core/auth/login/') && req.method === 'POST') {
      res.writeHead(302, { location: '/ui/', 'set-cookie': 'jms_sessionid=jsid9; Path=/' })
      res.end()
      return
    }
    if (url === '/ui/') {
      res.writeHead(200).end('ui')
      return
    }
    if (url === '/api/v1/users/profile/') {
      sawAuthHeader = String(req.headers.authorization || '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'Tester', username: 'u', is_superuser: false, org_roles: [] }))
      return
    }
    if (url === '/api/v1/authentication/connection-token/' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'tok-koko-1' }))
      return
    }
    res.writeHead(404).end('not found')
  })

  // 简易 RFC 6455 服务端：响应 JMS-KOKO 握手并回发 CONNECT + 终端输出 + 提示符
  const wsSend = (sock: import('node:stream').Duplex, text: string) => {
    const buf = Buffer.from(text, 'utf8')
    const head =
      buf.length < 126
        ? Buffer.from([0x81, buf.length])
        : Buffer.from([0x81, 126, (buf.length >> 8) & 0xff, buf.length & 0xff])
    sock.write(Buffer.concat([head, buf]))
  }
  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: JMS-KOKO\r\n\r\n`,
    )
    wsSend(socket, JSON.stringify({ id: 'term-1', type: 'CONNECT', data: '' }))
    let rxBuf = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk])
      while (rxBuf.length >= 2) {
        const op = rxBuf[0]! & 0x0f
        const masked = Boolean(rxBuf[1]! & 0x80)
        let len = rxBuf[1]! & 0x7f
        let off = 2
        if (len === 126) {
          if (rxBuf.length < 4) return
          len = rxBuf.readUInt16BE(2)
          off = 4
        }
        const need = off + (masked ? 4 : 0) + len
        if (rxBuf.length < need) return
        const mask = masked ? rxBuf.subarray(off, off + 4) : null
        const payload = Buffer.from(rxBuf.subarray(off + (masked ? 4 : 0), need))
        rxBuf = rxBuf.subarray(need)
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]!
        if (op === 0x8) {
          socket.end()
          return
        }
        if (op === 0x1) {
          const msg = JSON.parse(payload.toString('utf8')) as { type?: string; data?: string }
          if (msg.type === 'TERMINAL_INIT') {
            wsSend(socket, JSON.stringify({ id: 'term-1', type: 'TERMINAL_DATA', data: '[root@node1 ~]# ' }))
          } else if (msg.type === 'TERMINAL_DATA' && msg.data && msg.data.includes('ls /')) {
            wsSend(
              socket,
              JSON.stringify({ id: 'term-1', type: 'TERMINAL_DATA', data: 'ls /\r\nbin  etc  var\r\n[root@node1 ~]# ' }),
            )
          }
        }
      }
    })
  })

  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as { port: number }).port
  const dir = mkdtempSync(join(tmpdir(), 'pl-js-node-'))
  const prevBanner = process.env.KOKO_BANNER_WAIT
  const prevSettle = process.env.KOKO_SETTLE
  process.env.KOKO_BANNER_WAIT = '0.2'
  process.env.KOKO_SETTLE = '0.15'
  try {
    const states = {
      jumpserver: {
        enabled: true,
        config: {
          url: `http://127.0.0.1:${port}`,
          username: 'u',
          password: 'p',
          accessKey: 'ak-1',
          secret: 'sk-1',
        },
      },
    }
    const tool = createSkillTools({ dataDir: dir, states: () => states }).find((t) => t.name === 'jumpserver')!
    const rKoko = await tool.run(ctx(), { action: 'run', assets: 'asset-1', account: 'root', command: 'ls /' })
    assert.equal(rKoko.exitCode, 0, rKoko.content)
    assert.match(rKoko.content, /bin\s+etc\s+var/)

    const rJob = await tool.run(ctx(), { action: 'profile', channel: 'job' })
    assert.equal(rJob.exitCode, 0, rJob.content)
    assert.match(sawAuthHeader, /^Signature keyId="ak-1",algorithm="hmac-sha256"/)
    assert.match(rJob.content, /"Tester"/)
  } finally {
    if (prevBanner === undefined) delete process.env.KOKO_BANNER_WAIT
    else process.env.KOKO_BANNER_WAIT = prevBanner
    if (prevSettle === undefined) delete process.env.KOKO_SETTLE
    else process.env.KOKO_SETTLE = prevSettle
    server.closeAllConnections?.()
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})