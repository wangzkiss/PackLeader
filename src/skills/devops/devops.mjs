#!/usr/bin/env node
/**
 * DevOps (Redmine) 客户端 — 表单登录 + HTML 解析（零依赖 Node.js 实现）
 * 用法:
 *   node devops.mjs login
 *   node devops.mjs mine [--status open|closed|all] [--limit N]
 *   node devops.mjs reported [--status ...] [--limit N]
 *   node devops.mjs search <关键词> [--status ...] [--limit N]
 *   node devops.mjs issue <id> [--comments N]
 *   node devops.mjs statuses <id>
 *   node devops.mjs update <id> [--status 名或id] [--assignee 名或id或me]
 *                               [--priority 名或id] [--done 0-100] [--notes 备注]
 *                               --allow-mutating
 *   node devops.mjs comment <id> <备注> --allow-mutating
 * 凭据: 环境变量 RM_URL / RM_USERNAME / RM_PASSWORD
 * 退出码: 0 成功 / 1 失败 / 2 用法错误 / 3 门禁拒绝
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = (process.env.RM_URL || 'http://devops.lab.everhomes.com').replace(/\/+$/, '')
const USERNAME = process.env.RM_USERNAME || ''
const PASSWORD = process.env.RM_PASSWORD || ''
const COOKIE_FILE = join(process.env.TEMP || tmpdir(), 'packleader_devops_session.json')

const USAGE = `DevOps (Redmine) 客户端（Node.js 零依赖版）
用法:
  node devops.mjs login
  node devops.mjs mine [--status open|closed|all] [--limit N]
  node devops.mjs reported [--status ...] [--limit N]
  node devops.mjs search <关键词> [--status ...] [--limit N]
  node devops.mjs issue <id> [--comments N]
  node devops.mjs statuses <id>
  node devops.mjs update <id> [--status ...] [--assignee ...] [--priority ...] [--done N] [--notes ...] --allow-mutating
  node devops.mjs comment <id> <备注> --allow-mutating`

function die(msg, code = 1) {
  console.error(msg)
  process.exit(code)
}

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
}

function unescapeHtml(s) {
  return String(s || '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z0-9]+);/g, (m, code) => {
    if (code in HTML_ENTITIES) return HTML_ENTITIES[code]
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = Number.parseInt(code.slice(2), 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m
    }
    if (code.startsWith('#')) {
      const cp = Number.parseInt(code.slice(1), 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m
    }
    return m
  })
}

function stripTags(html) {
  const t = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return unescapeHtml(t).trim()
}

function squeeze(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

class SessionExpired extends Error {
  constructor() {
    super('session expired')
  }
}

class RedmineClient {
  constructor() {
    if (!USERNAME || !PASSWORD) {
      die('凭据未配置：在 设置 → 技能插件 → DevOps 里填账号密码。')
    }
    /** @type {Map<string, string>} */
    this.cookies = new Map()
    this._loadCookies()
  }

  _saveCookies() {
    try {
      const cookies = [...this.cookies.entries()].map(([name, value]) => ({ name, value }))
      writeFileSync(COOKIE_FILE, JSON.stringify({ base: BASE, user: USERNAME, cookies }), 'utf8')
    } catch {
      /* 忽略 */
    }
  }

  _loadCookies() {
    if (!existsSync(COOKIE_FILE)) return
    try {
      const d = JSON.parse(readFileSync(COOKIE_FILE, 'utf8'))
      if (d.base !== BASE || d.user !== USERNAME) return
      for (const c of d.cookies || []) {
        if (c && c.name) this.cookies.set(c.name, String(c.value ?? ''))
      }
    } catch {
      /* 忽略 */
    }
  }

  _ingestCookies(setCookies) {
    if (!setCookies) return
    const list = Array.isArray(setCookies) ? setCookies : [setCookies]
    for (const raw of list) {
      const pair = String(raw).split(';', 1)[0]
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }

  _cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  _httpOnce(urlStr, { method = 'GET', body = null, timeoutMs = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr)
      const mod = u.protocol === 'https:' ? https : http
      const headers = { 'User-Agent': 'PackLeader-DevOps-Skill' }
      const ck = this._cookieHeader()
      if (ck) headers.Cookie = ck
      if (body !== null) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
        headers['Content-Length'] = Buffer.byteLength(body)
      }
      const req = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method,
          headers,
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        (res) => {
          this._ingestCookies(res.headers['set-cookie'])
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
              url: urlStr,
            })
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms)`)))
      req.on('error', reject)
      if (body !== null) req.write(body)
      req.end()
    })
  }

  async _open(path, data = null, timeoutMs = 30_000) {
    let curUrl = BASE + path
    let method = data !== null ? 'POST' : 'GET'
    let body =
      data !== null
        ? new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)])).toString()
        : null
    try {
      for (let hop = 0; hop < 8; hop++) {
        const res = await this._httpOnce(curUrl, { method, body, timeoutMs })
        if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
          curUrl = new URL(res.headers.location, curUrl).toString()
          if (res.status === 301 || res.status === 302 || res.status === 303) {
            method = 'GET'
            body = null
          }
          continue
        }
        if (res.status === 401 || res.status === 403) throw new SessionExpired()
        if (res.status >= 400) {
          die(`HTTP ${res.status} ${curUrl}\n${squeeze(stripTags(res.text)).slice(0, 300)}`)
        }
        return [res.text, res.url]
      }
      die(`重定向次数过多：${curUrl}`)
    } catch (e) {
      if (e instanceof SessionExpired) throw e
      die(`无法连接 ${curUrl}：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async get(path) {
    const [html, url] = await this._open(path)
    if (url.includes('/login') || html.includes('id="login-form"')) {
      throw new SessionExpired()
    }
    return html
  }

  async getAuth(path) {
    try {
      return await this.get(path)
    } catch (e) {
      if (e instanceof SessionExpired) {
        await this.login()
        return this.get(path)
      }
      throw e
    }
  }

  tokenOf(html) {
    let m = html.match(/name="authenticity_token"[^>]*value="([^"]+)"/)
    if (!m) m = html.match(/value="([^"]+)"[^>]*name="authenticity_token"/)
    if (!m) m = html.match(/name="csrf-token"\s+content="([^"]+)"/)
    if (!m) die('页面里找不到 authenticity_token（可能不是 Redmine 或页面结构变了）')
    return unescapeHtml(m[1])
  }

  async login() {
    const [html] = await this._open('/login')
    const token = this.tokenOf(html)
    const [html2, url2] = await this._open('/login', {
      utf8: '\u2713',
      authenticity_token: token,
      username: USERNAME,
      password: PASSWORD,
      back_url: `${BASE}/my/page`,
      login: 'Login',
    })
    if (html2.includes('id="login-form"') || html2.includes('errorExplanation') || url2.includes('/login')) {
      const m = html2.match(/id="errorExplanation"[^>]*>([\s\S]*?)<\/div>/)
      die(`登录失败：${m ? squeeze(stripTags(m[1])) : '账号或密码错误'}`)
    }
    this._saveCookies()
    return html2
  }

  async listIssues(filters, limit = 50) {
    const q = new URLSearchParams({
      set_filter: '1',
      sort: 'priority:desc,updated_on:desc',
      per_page: String(Math.min(limit, 100)),
      ...filters,
    })
    const html = await this.getAuth(`/issues?${q.toString()}`)
    const totalM = html.match(/class="items">\((\d+)-(\d+)\/(\d+)\)/)
    const total = totalM ? Number.parseInt(totalM[3], 10) : null
    const rows = []
    for (const trM of html.matchAll(/<tr[^>]*class="[^"]*\bissue\b[^"]*"[^>]*>[\s\S]*?<\/tr>/g)) {
      const tr = trM[0]
      const vals = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => squeeze(stripTags(m[1])))
      const idM = tr.match(/\/issues\/(\d+)/)
      if (!idM || vals.length < 6) continue
      rows.push({ id: Number.parseInt(idM[1], 10), cells: vals })
    }
    const headHtml = html.includes('<tbody') ? html.split('<tbody')[0] : html
    const headers = [...headHtml.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map((m) => squeeze(stripTags(m[1])))
      .filter((h) => h && h !== '\u2713')
    const issues = []
    for (const r of rows.slice(0, limit)) {
      const item = { id: r.id }
      let cs = r.cells
      if (cs.length === headers.length + 1) cs = cs.slice(1)
      const n = Math.min(headers.length, cs.length)
      for (let i = 0; i < n; i++) item[headers[i]] = cs[i]
      issues.push(item)
    }
    return [issues, total]
  }

  printIssues(issues, total, title) {
    const shown = issues.length
    if (total !== null) {
      console.log(`${title}：共 ${total} 条${shown < total ? `（显示前 ${shown} 条）` : ''}`)
    } else {
      console.log(`${title}：${shown} 条`)
    }
    if (!issues.length) {
      console.log('（无）')
      return
    }
    for (const it of issues) {
      const parts = [`#${it.id}`]
      for (const [k, v] of Object.entries(it)) {
        if (k === 'id' || k === '#' || !v) continue
        parts.push(`${k}:${v}`)
      }
      console.log(parts.join(' | '))
      console.log(`    ${BASE}/issues/${it.id}`)
    }
  }
}

async function cmdIssue(client, iid, nComments = 5) {
  const html = await client.getAuth(`/issues/${iid}`)
  const subject = html.match(/<div[^>]*class="subject"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/)
  console.log(`#${iid} ${subject ? squeeze(stripTags(subject[1])) : '(标题解析失败)'}`)
  for (const m of html.matchAll(
    /<div[^>]*class="[^"]*\battribute\b[^"]*"[^>]*>\s*<div[^>]*class="label"[^>]*>([\s\S]*?)<\/div>\s*<div[^>]*class="value"[^>]*>([\s\S]*?)<\/div>/g,
  )) {
    const label = squeeze(stripTags(m[1])).replace(/[:：]+$/, '')
    const value = squeeze(stripTags(m[2]))
    if (label && value) console.log(`${label}: ${value}`)
  }
  const desc = html.match(/<div[^>]*class="description"[^>]*>[\s\S]*?<div[^>]*class="wiki"[^>]*>([\s\S]*?)<\/div>/)
  if (desc) {
    const raw = desc[1]
    const text = stripTags(raw)
    const imgs = [...raw.matchAll(/<img[^>]*src="([^"]+)"/g)].map((m) => m[1])
    if (text || imgs.length) {
      console.log('\n=== 描述 ===')
      if (text) console.log(text.slice(0, 3000))
      for (const src of imgs) {
        console.log(src.startsWith('/') ? `[图片] ${BASE}${src}` : `[图片] ${src}`)
      }
    }
  }
  const notes = []
  const blocks = html.split(/<div[^>]*id="change-\d+"/)
  for (const blk of blocks.slice(1)) {
    const h4 = blk.match(/<h4[^>]*>([\s\S]*?)<\/h4>/)
    const head = h4 ? squeeze(stripTags(h4[1])) : ''
    const details = blk.match(/<ul class="details">([\s\S]*?)<\/ul>/)
    let changesTxt = ''
    if (details) {
      changesTxt = [...details[1].matchAll(/<li>([\s\S]*?)<\/li>/g)]
        .map((m) => squeeze(stripTags(m[1])))
        .join('；')
    }
    const wm = blk.match(/<div[^>]*id="journal-\d+-notes"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)
    let body = ''
    if (wm) {
      const raw = wm[1].replace(/<div[^>]*class="contextual"[^>]*>[\s\S]*?<\/div>/g, '')
      body = stripTags(raw)
    }
    if (body || changesTxt) {
      let seg = head
      if (changesTxt) seg += `\n[变更] ${changesTxt.slice(0, 500)}`
      if (body) seg += `\n${body.slice(0, 1500)}`
      notes.push(seg)
    }
  }
  if (notes.length && nComments > 0) {
    console.log(`\n=== 最近 ${Math.min(nComments, notes.length)} 条动态（共 ${notes.length} 条） ===`)
    for (const n of notes.slice(-nComments)) {
      console.log('---')
      console.log(n)
    }
  }
}

function selectOptions(html, selectId) {
  const rx = new RegExp(`<select[^>]*id="${selectId}"[^>]*>([\\s\\S]*?)<\\/select>`)
  const m = html.match(rx)
  if (!m) return []
  const out = []
  for (const om of m[1].matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/g)) {
    const attrs = om[1]
    const text = squeeze(stripTags(om[2]))
    const vm = attrs.match(/value="([^"]*)"/)
    out.push([vm ? vm[1] : '', text, attrs.includes('selected')])
  }
  return out
}

function resolveOption(options, want, what) {
  if (!options.length) die(`页面上找不到 ${what} 下拉框（可能无权限编辑该问题）`)
  for (const [v, t] of options) {
    if (v === String(want) || t === want) return [v, t]
  }
  const hits = options.filter(([, t]) => t.includes(want))
  if (hits.length === 1) return [hits[0][0], hits[0][1]]
  if (hits.length > 1) {
    die(`${what}「${want}」匹配到多项：${hits.map(([v, t]) => `${t}(${v})`).join(' / ')}；请写全名或 id`)
  }
  die(
    `${what}「${want}」不在可选项里。可选：${options
      .filter(([v]) => v)
      .map(([v, t]) => `${t}(${v})`)
      .join(' / ')}`,
  )
}

async function cmdStatuses(client, iid) {
  const html = await client.getAuth(`/issues/${iid}/edit`)
  const opts = selectOptions(html, 'issue_status_id')
  if (!opts.length) die(`拿不到状态列表（可能无权限编辑 #${iid}）`)
  console.log(`#${iid} 可切换状态：`)
  for (const [v, t, sel] of opts) {
    console.log(`- ${t} (id=${v})${sel ? '  ← 当前' : ''}`)
  }
}

async function cmdUpdate(client, iid, args, allow) {
  if (!allow) {
    die(
      '[拒绝] update/comment 是修改类操作：先向用户展示 问题号+要改的字段+新值+影响，得到本次明确同意后带 allowMutating=true 重发。',
      3,
    )
  }
  const status = args['--status']
  let assignee = args['--assignee']
  const priority = args['--priority']
  const done = args['--done']
  const notes = args['--notes']
  if (!status && !assignee && !priority && done === undefined && !notes) {
    die('update 至少要给一个改动：--status / --assignee / --priority / --done / --notes', 2)
  }
  const html = await client.getAuth(`/issues/${iid}/edit`)
  const fields = {}
  const changes = []
  if (status) {
    const [v, t] = resolveOption(selectOptions(html, 'issue_status_id'), status, '状态')
    fields['issue[status_id]'] = v
    changes.push(`状态 → ${t}`)
  }
  if (assignee) {
    const opts = selectOptions(html, 'issue_assigned_to_id')
    if (assignee === 'me') {
      const my = await client.getAuth('/my/account')
      const m = my.match(/\/users\/(\d+)/)
      if (!m) die('拿不到当前用户 id，请直接写姓名')
      assignee = m[1]
    }
    const [v, t] = resolveOption(opts, assignee, '指派人')
    fields['issue[assigned_to_id]'] = v
    changes.push(`指派 → ${t || '(取消指派)'}`)
  }
  if (priority) {
    const [v, t] = resolveOption(selectOptions(html, 'issue_priority_id'), priority, '优先级')
    fields['issue[priority_id]'] = v
    changes.push(`优先级 → ${t}`)
  }
  if (done !== undefined) {
    const opts = selectOptions(html, 'issue_done_ratio')
    if (opts.length) {
      const [v, t] = resolveOption(opts, String(done), '完成度')
      fields['issue[done_ratio]'] = v
      changes.push(`完成度 → ${t}%`)
    } else {
      fields['issue[done_ratio]'] = String(done)
      changes.push(`完成度 → ${done}%`)
    }
  }
  if (notes) {
    fields.notes = notes
    changes.push(`附备注 ${notes.length} 字`)
  }
  const lv = html.match(/name="issue\[lock_version\]"[^>]*value="(\d+)"/)
  if (lv) fields['issue[lock_version]'] = lv[1]
  fields.commit = '提交'
  fields.authenticity_token = client.tokenOf(html)
  fields.utf8 = '\u2713'
  const [out] = await client._open(`/issues/${iid}`, fields)
  if (out.includes('errorExplanation')) {
    const m = out.match(/id="errorExplanation"[^>]*>([\s\S]*?)<\/div>/)
    die(`提交失败：${m ? squeeze(stripTags(m[1])) : '未知错误'}`)
  }
  console.log(`#${iid} 已更新：${changes.join('；')}`)
  const html2 = await client.getAuth(`/issues/${iid}`)
  const sm = html2.match(
    /<div[^>]*class="[^"]*\battribute\b[^"]*"[^>]*>\s*<div[^>]*class="label"[^>]*>\s*(?:状态|Status)[\s\S]*?<\/div>\s*<div[^>]*class="value"[^>]*>([\s\S]*?)<\/div>/,
  )
  if (sm) console.log(`当前状态: ${squeeze(stripTags(sm[1]))}`)
  console.log(`${BASE}/issues/${iid}`)
}

function parseArgs(argv) {
  const pos = []
  const opts = {}
  let i = 0
  while (i < argv.length) {
    const a = argv[i]
    if (a.startsWith('--')) {
      if (a === '--allow-mutating') {
        opts[a] = true
        i += 1
      } else {
        if (i + 1 >= argv.length) die(`参数 ${a} 缺值`, 2)
        opts[a] = argv[i + 1]
        i += 2
      }
    } else {
      pos.push(a)
      i += 1
    }
  }
  return [pos, opts]
}

function statusFilter(opts) {
  const s = opts['--status'] || 'open'
  return { status_id: s === 'open' ? 'o' : s === 'closed' ? 'c' : '*' }
}

async function main() {
  const [pos, opts] = parseArgs(process.argv.slice(2))
  if (!pos.length) {
    console.log(USAGE)
    process.exit(2)
  }
  const cmd = pos[0]
  const limit = Number.parseInt(opts['--limit'] || '50', 10) || 50
  const allow = opts['--allow-mutating'] === true

  // 门禁先于凭据/网络连接检查
  if ((cmd === 'update' || cmd === 'comment') && !allow) {
    die(
      '[拒绝] update/comment 是修改类操作：先向用户展示 问题号+要改的字段+新值+影响，得到本次明确同意后带 allowMutating=true 重发。',
      3,
    )
  }

  const client = new RedmineClient()
  if (cmd === 'login') {
    await client.login()
    console.log(`登录成功（${USERNAME} @ ${BASE}），session 已缓存`)
  } else if (cmd === 'mine') {
    const [issues, total] = await client.listIssues({ ...statusFilter(opts), assigned_to_id: 'me' }, limit)
    client.printIssues(issues, total, `指派给我的问题（${opts['--status'] || 'open'}）`)
  } else if (cmd === 'reported') {
    const [issues, total] = await client.listIssues({ ...statusFilter(opts), author_id: 'me' }, limit)
    client.printIssues(issues, total, `我报告的问题（${opts['--status'] || 'open'}）`)
  } else if (cmd === 'search') {
    if (pos.length < 2) die('用法: search <关键词>', 2)
    const [issues, total] = await client.listIssues({ ...statusFilter(opts), subject: `~${pos[1]}` }, limit)
    client.printIssues(issues, total, `搜索「${pos[1]}」`)
  } else if (cmd === 'issue') {
    if (pos.length < 2) die('用法: issue <id>', 2)
    const nComments = opts['--comments'] !== undefined ? Number.parseInt(opts['--comments'], 10) : 5
    await cmdIssue(client, pos[1], Number.isFinite(nComments) ? nComments : 5)
  } else if (cmd === 'statuses') {
    if (pos.length < 2) die('用法: statuses <id>', 2)
    await cmdStatuses(client, pos[1])
  } else if (cmd === 'update') {
    if (pos.length < 2) {
      die('用法: update <id> [--status ...] [--assignee ...] [--priority ...] [--done N] [--notes ...]', 2)
    }
    await cmdUpdate(client, pos[1], opts, allow)
  } else if (cmd === 'comment') {
    if (pos.length < 3) die('用法: comment <id> <备注>', 2)
    await cmdUpdate(client, pos[1], { '--notes': pos[2] }, allow)
  } else {
    die(`未知命令: ${cmd}`, 2)
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
