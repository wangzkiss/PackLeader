#!/usr/bin/env node
/**
 * Archery (v1.8.5) 查询客户端 — Session 认证，零依赖 Node.js 实现
 * 用法:
 *   node archery_api.mjs login                          登录并缓存 session
 *   node archery_api.mjs instances [搜索词]              列可查询实例
 *   node archery_api.mjs dbs <实例名>                    列实例的数据库
 *   node archery_api.mjs tables <实例名> <库名>          列库里的表
 *   node archery_api.mjs desc <实例名> <库名> <表名>     查表结构(字段/类型/键/注释)
 *   node archery_api.mjs query <实例名> <库名> <SQL>     执行只读查询 (默认限100行)
 *   node archery_api.mjs query <实例名> <库名> <SQL> --limit N
 * 配置: 环境变量 ARCHERY_CONFIG (JSON: url/username/password)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const USAGE = `Archery 查询客户端（Node.js 零依赖版）
用法:
  node archery_api.mjs login
  node archery_api.mjs instances [搜索词]
  node archery_api.mjs dbs <实例名>
  node archery_api.mjs tables <实例名> <库名>
  node archery_api.mjs desc <实例名> <库名> <表名>
  node archery_api.mjs query <实例名> <库名> <SQL> [--limit N]`

const CONFIG_FILE = process.env.ARCHERY_CONFIG || 'C:\\Users\\2025\\archery_config.txt'
const COOKIE_FILE = join(process.env.TEMP || tmpdir(), 'archery_session_node.json')

// ── 只读门禁: 只允许查询类语句 ──────────────────────────
const READONLY_START = new Set(['select', 'show', 'desc', 'describe', 'explain', 'with'])
const FORBIDDEN = new RegExp(
  '\\b(insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|' +
    'rename|lock|unlock|call|exec|execute|set|use|load|outfile|dumpfile|' +
    'handler|install|uninstall|analyze|optimize|repair|check|flush|reset|kill)\\b',
  'i',
)

function guardSql(sql) {
  const s = sql.trim().replace(/;+$/, '')
  if (s.includes(';')) {
    console.error('[拒绝] 不允许多语句执行')
    process.exit(3)
  }
  const first = (s.split(/\s+/, 1)[0] || '').toLowerCase()
  // SHOW CREATE TABLE/VIEW 是只读元数据查询，豁免 create 关键字误杀
  const checked = first === 'show' ? s.replace(/^show\s+create\s+(table|view)\b/i, 'show $1') : s
  if (!READONLY_START.has(first) || FORBIDDEN.test(checked)) {
    console.error('[拒绝] 只允许 SELECT/SHOW/DESC/EXPLAIN 只读语句')
    console.error('  写操作请走 Archery 网页工单流程(需人工审批), 本工具不自动化')
    process.exit(3)
  }
}

function loadConfig() {
  const raw = readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

class SessionExpired extends Error {
  constructor() {
    super('session expired')
  }
}

class ArcheryClient {
  constructor() {
    const cfg = loadConfig()
    this.base = String(cfg.url || '').replace(/\/+$/, '')
    this.username = String(cfg.username || '')
    this.password = String(cfg.password || '')
    /** @type {Map<string, string>} */
    this.cookies = new Map()
    this.csrf = null
    this._loadCookies()
  }

  _saveCookies() {
    try {
      const list = [...this.cookies.entries()].map(([name, value]) => ({ name, value }))
      writeFileSync(
        COOKIE_FILE,
        JSON.stringify({ base: this.base, user: this.username, cookies: list, csrf: this.csrf }),
        'utf8',
      )
    } catch {
      /* 缓存写失败不影响主流程 */
    }
  }

  _loadCookies() {
    if (!existsSync(COOKIE_FILE)) return
    try {
      const d = JSON.parse(readFileSync(COOKIE_FILE, 'utf8'))
      if (d.base && d.base !== this.base) return
      if (d.user && d.user !== this.username) return
      this.csrf = d.csrf || null
      for (const c of d.cookies || []) {
        if (c && c.name) this.cookies.set(c.name, String(c.value ?? ''))
      }
    } catch {
      /* 忽略损坏缓存 */
    }
  }

  _ingestCookies(setCookies) {
    if (!setCookies) return
    const list = Array.isArray(setCookies) ? setCookies : [setCookies]
    for (const raw of list) {
      const pair = String(raw).split(';', 1)[0]
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      this.cookies.set(name, value)
      if (name === 'csrftoken') this.csrf = value
    }
  }

  _cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  _httpOnce(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr)
      const mod = u.protocol === 'https:' ? https : http
      const reqHeaders = { ...headers }
      const ck = this._cookieHeader()
      if (ck) reqHeaders.Cookie = ck
      if (body !== null) reqHeaders['Content-Length'] = Buffer.byteLength(body)
      const req = mod.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method,
          headers: reqHeaders,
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
      req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${urlStr}`)))
      req.on('error', reject)
      if (body !== null) req.write(body)
      req.end()
    })
  }

  async _http(urlStr, opts = {}) {
    let curUrl = urlStr
    let method = opts.method || 'GET'
    let body = opts.body ?? null
    const baseHeaders = { ...(opts.headers || {}) }
    for (let hop = 0; hop < 8; hop++) {
      const res = await this._httpOnce(curUrl, {
        method,
        headers: baseHeaders,
        body,
        timeoutMs: opts.timeoutMs ?? 30_000,
      })
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        curUrl = new URL(res.headers.location, curUrl).toString()
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          method = 'GET'
          body = null
          delete baseHeaders['Content-Type']
        }
        continue
      }
      return res
    }
    throw new Error(`重定向次数过多: ${urlStr}`)
  }

  async _req(method, path, data = null, timeoutMs = 30_000) {
    const url = this.base + path
    const headers = { 'X-Requested-With': 'XMLHttpRequest' }
    let body = null
    if (data !== null) {
      body = new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)])).toString()
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      if (this.csrf) headers['X-CSRFToken'] = this.csrf
    }
    const res = await this._http(url, { method, headers, body, timeoutMs })
    if (res.status >= 400) {
      if ((res.status === 401 || res.status === 403) && res.text.toLowerCase().includes('login')) {
        throw new SessionExpired()
      }
      throw new Error(`HTTP ${res.status} ${url}: ${res.text.slice(0, 300)}`)
    }
    try {
      return JSON.parse(res.text)
    } catch {
      if (res.text.includes('/login') || res.text.includes('login.html') || res.url.includes('/login')) {
        throw new SessionExpired()
      }
      return { _raw: res.text.slice(0, 2000) }
    }
  }

  async login() {
    await this._http(`${this.base}/login/`, { method: 'GET' })
    const r = await this._req('POST', '/authenticate/', {
      username: this.username,
      password: this.password,
    })
    if (r.status !== 0) {
      console.log('登录失败:', JSON.stringify(r).slice(0, 300))
      process.exit(1)
    }
    this._saveCookies()
    return true
  }

  async ensureLogin() {
    try {
      const r = await this._req('GET', '/group/user_all_instances/?type=master&limit=1')
      if (r && r.status === 0) return
    } catch (e) {
      if (!(e instanceof SessionExpired)) throw e
    }
    await this.login()
  }

  async get(path) {
    try {
      return await this._req('GET', path)
    } catch (e) {
      if (e instanceof SessionExpired) {
        await this.login()
        return this._req('GET', path)
      }
      throw e
    }
  }

  async post(path, data) {
    try {
      return await this._req('POST', path, data)
    } catch (e) {
      if (e instanceof SessionExpired) {
        await this.login()
        return this._req('POST', path, data)
      }
      throw e
    }
  }
}

function out(d) {
  console.log(JSON.stringify(d, null, 2))
}

async function cmdInstances(client, kw = '') {
  const r = await client.get('/group/user_all_instances/?type=master')
  let items = r.data || []
  if (kw) {
    const low = kw.toLowerCase()
    items = items.filter((i) => String(i.instance_name || '').toLowerCase().includes(low))
  }
  console.log(`实例数: ${items.length}${kw ? ` (搜索: ${kw})` : ''}`)
  for (const i of items) {
    console.log(`- [${i.id}] ${i.instance_name} (${i.db_type}, ${i.type})`)
  }
}

async function cmdDbs(client, instance) {
  const q = new URLSearchParams({ instance_name: instance, resource_type: 'database' }).toString()
  const r = await client.get(`/instance/instance_resource/?${q}`)
  if (r.status !== 0) {
    console.log('失败:', r.msg)
    process.exit(1)
  }
  for (const db of r.data || []) console.log('-', db)
}

async function cmdTables(client, instance, db) {
  const q = new URLSearchParams({ instance_name: instance, resource_type: 'table', db_name: db }).toString()
  const r = await client.get(`/instance/instance_resource/?${q}`)
  if (r.status !== 0) {
    console.log('失败:', r.msg)
    process.exit(1)
  }
  const data = r.data || []
  console.log('表数:', data.length)
  for (const t of data) console.log('-', t)
}

async function cmdQuery(client, instance, db, sql, limit = 100) {
  guardSql(sql)
  const r = await client.post('/query/', {
    instance_name: instance,
    db_name: db,
    sql_content: sql,
    limit_num: String(limit),
  })
  if (r.status !== 0) {
    console.log('查询失败:', r.msg)
    process.exit(1)
  }
  const d = r.data || {}
  if (d.error) {
    console.log('SQL 错误:', d.error)
    process.exit(1)
  }
  const cols = d.column_list || []
  const rows = d.rows || []
  const masked = d.mask_rule_hit ? ' [脱敏命中]' : ''
  console.error(`返回 ${rows.length} 行 (${Number(d.query_time || 0).toFixed(2)}s)${masked}`)
  out({ columns: cols, rows })
}

async function cmdDesc(client, instance, db, table) {
  const safeDb = db.replace(/['\\]/g, '')
  const safeTb = table.replace(/['\\]/g, '')
  const sql =
    `SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_KEY, IS_NULLABLE, COLUMN_COMMENT ` +
    `FROM information_schema.columns ` +
    `WHERE table_schema='${safeDb}' AND table_name='${safeTb}' ORDER BY ORDINAL_POSITION`
  const r = await client.post('/query/', {
    instance_name: instance,
    db_name: db,
    sql_content: sql,
    limit_num: '500',
  })
  if (r.status !== 0) {
    console.log('查询失败:', r.msg)
    process.exit(1)
  }
  const d = r.data || {}
  if (d.error) {
    console.log('SQL 错误:', d.error)
    process.exit(1)
  }
  const rows = d.rows || []
  if (!rows.length) {
    console.log(`表不存在或无字段: ${db}.${table}`)
    process.exit(1)
  }
  console.log(`${db}.${table} 共 ${rows.length} 个字段:`)
  for (const [name, ctype, key, nullable, comment] of rows) {
    console.log(
      `${String(name || '').padEnd(32)} ${String(ctype || '').padEnd(18)} ${String(key || '').padEnd(4)} ${String(nullable || '').padEnd(4)} ${comment || ''}`,
    )
  }
}

async function main() {
  let args = process.argv.slice(2)
  if (!args.length) {
    console.log(USAGE)
    process.exit(2)
  }
  const cmd = args[0]
  // query 门禁优先于网络连接，确保危险 SQL 离线也能立刻被拦截
  if (cmd === 'query') {
    let limit = 100
    const li = args.indexOf('--limit')
    if (li !== -1) {
      limit = Number.parseInt(args[li + 1], 10) || 100
      args = [...args.slice(0, li), ...args.slice(li + 2)]
    }
    if (args.length < 4) {
      console.log('用法: query <实例名> <库名> <SQL> [--limit N]')
      process.exit(2)
    }
    guardSql(args[3])
    const client = new ArcheryClient()
    await client.ensureLogin()
    await cmdQuery(client, args[1], args[2], args[3], limit)
    return
  }

  const client = new ArcheryClient()
  if (cmd === 'login') {
    await client.login()
    console.log('登录成功, session 已缓存')
    return
  }
  await client.ensureLogin()
  if (cmd === 'instances') {
    await cmdInstances(client, args[1] || '')
  } else if (cmd === 'dbs') {
    if (args.length < 2) {
      console.log('用法: dbs <实例名>')
      process.exit(2)
    }
    await cmdDbs(client, args[1])
  } else if (cmd === 'tables') {
    if (args.length < 3) {
      console.log('用法: tables <实例名> <库名>')
      process.exit(2)
    }
    await cmdTables(client, args[1], args[2])
  } else if (cmd === 'desc') {
    if (args.length < 4) {
      console.log('用法: desc <实例名> <库名> <表名>')
      process.exit(2)
    }
    await cmdDesc(client, args[1], args[2], args[3])
  } else {
    console.log(`未知命令: ${cmd}`)
    console.log(USAGE)
    process.exit(2)
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
