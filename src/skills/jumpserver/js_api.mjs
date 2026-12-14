#!/usr/bin/env node
/**
 * JumpServer AccessKey 签名认证 API 客户端（零依赖 Node.js 实现）
 * 用法:
 *   node js_api.mjs <METHOD> <path> [json_body]     通用调用, path 以 /api/... 开头
 *   node js_api.mjs profile                          验证身份
 *   node js_api.mjs assets [搜索词]                   列有权限的资产
 *   node js_api.mjs run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]
 * 配置: 环境变量 JS_URL / JS_KEY_FILE / JS_KEY_ID / JS_KEY_SECRET
 */
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

export const JS_URL = (process.env.JS_URL || 'http://js.everhomes.com').replace(/\/+$/, '')
const JS_KEY_FILE = process.env.JS_KEY_FILE || 'C:\\Users\\2025\\bastion_apikey.txt'
const POLL_MS = Number(process.env.JS_POLL_MS) || 2000

const USAGE = `JumpServer AccessKey API 客户端（Node.js 零依赖版）
用法:
  node js_api.mjs <METHOD> <path> [json_body]
  node js_api.mjs profile
  node js_api.mjs assets [搜索词]
  node js_api.mjs run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]`

// ── 安全门禁: 删除/修改类命令必须用户同意后加 --allow-mutating ──
export const MUTATING_PATTERNS = [
  '\\brm\\b',
  '\\brmdir\\b',
  '\\bmv\\b',
  '\\bcp\\b',
  '\\bdd\\b',
  '\\bmkfs\\w*\\b',
  '\\btruncate\\b',
  '\\bshred\\b',
  '\\btee\\b',
  '\\bshutdown\\b',
  '\\breboot\\b',
  '\\bpoweroff\\b',
  '\\bhalt\\b',
  '\\binit\\s+[06]\\b',
  '\\bsystemctl\\s+(start|stop|restart|reload|enable|disable|mask)\\b',
  '\\bservice\\s+\\S+\\s+(start|stop|restart|reload)\\b',
  '\\bkill\\b',
  '\\bkillall\\b',
  '\\bpkill\\b',
  '\\bchmod\\b',
  '\\bchown\\b',
  '\\bchgrp\\b',
  '\\bsetfacl\\b',
  '\\bsed\\s+([^|]*\\s)?-i\\b',
  '\\bperl\\s+-\\S*[pi]',
  '\\byum\\s+(install|remove|erase|update|upgrade)\\b',
  '\\bapt(-get)?\\s+(install|remove|purge|update|upgrade)\\b',
  '\\bpip3?\\s+(install|uninstall)\\b',
  '\\biptables\\b',
  '\\bfirewall-cmd\\b',
  '\\bufw\\s+\\S+',
  '\\buser(add|del|mod)\\b',
  '\\bgroup(add|del|mod)\\b',
  '\\bpasswd\\b',
  '\\bcrontab\\s+-[re]\\b',
  '\\bkubectl\\s+(delete|scale|apply|edit|patch|replace|create|rollout\\s+(restart|undo|pause))\\b',
  '\\bhelm\\s+(uninstall|install|upgrade|rollback)\\b',
  '\\bdocker\\s+(rm|rmi|stop|kill|restart|create|run|build|push|volume\\s+rm|system\\s+prune)\\b',
  '\\bdocker-compose\\s+(down|rm|stop|up|build)\\b',
  '\\bscp\\b',
  '\\brsync\\b',
  '(?<![0-9&])>>?\\s*(?!/dev/(?:null|stdout|stderr|tcp/|udp/)|&)\\S',
  '\\b(DROP|TRUNCATE|ALTER)\\s+(TABLE|DATABASE|INDEX)\\b',
  '\\bDELETE\\s+FROM\\b',
  '\\bUPDATE\\s+\\S+\\s+SET\\b',
  '\\bINSERT\\s+INTO\\b',
]

export const MUTATING_RE = new RegExp(MUTATING_PATTERNS.join('|'), 'i')

export function guardCommand(command, allowMutating) {
  if (allowMutating) return
  const m = MUTATING_RE.exec(command)
  if (m) {
    console.error(`[拒绝执行] 命令包含删除/修改类操作: "${m[0]}"`)
    console.error('必须先征得用户明确同意，然后加 --allow-mutating 重跑。')
    console.error(`完整命令: ${command}`)
    process.exit(3)
  }
}

export function loadKey() {
  if (process.env.JS_KEY_ID && process.env.JS_KEY_SECRET) {
    return { accessKey: process.env.JS_KEY_ID, secret: process.env.JS_KEY_SECRET }
  }
  const raw = readFileSync(JS_KEY_FILE, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

export function signedHeaders(method, target, ak, sk) {
  const date = new Date().toUTCString()
  const signing = `(request-target): ${method.toLowerCase()} ${target}\naccept: application/json\ndate: ${date}`
  const sig = crypto.createHmac('sha256', sk).update(signing).digest('base64')
  const auth = `Signature keyId="${ak}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${sig}"`
  return {
    Authorization: auth,
    Date: date,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
}

function httpOnce(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const mod = u.protocol === 'https:' ? https : http
    const reqHeaders = { ...headers }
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
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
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

export async function api(method, path, body = null, org = null) {
  const { accessKey, secret } = loadKey()
  const target = path.startsWith('/') ? path : `/${path}`
  const url = `${JS_URL}${target}`
  const headers = signedHeaders(method, target, accessKey, secret)
  if (org) headers['X-JMS-ORG'] = org
  const payload = body !== null ? JSON.stringify(body) : null
  const res = await httpOnce(url, { method: method.toUpperCase(), headers, body: payload })
  if (!res.text.trim()) return [res.status, {}]
  try {
    return [res.status, JSON.parse(res.text)]
  } catch {
    return [res.status, { _raw: res.text.slice(0, 2000) }]
  }
}

function out(data) {
  console.log(JSON.stringify(data, null, 2))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ANSI_RE = /\x1b\[[0-9;]*m/g

async function findExecution(jobId) {
  const [, exes] = await api('GET', '/api/v1/ops/job-executions/?limit=20')
  const items = Array.isArray(exes) ? exes : exes?.results || []
  for (const e of items) {
    const j = e.job
    const jid = j && typeof j === 'object' ? j.id : j
    if (jid === jobId) return e.id || e.task_id
  }
  return null
}

async function getExecutionDetail(execId) {
  const [, detail] = await api('GET', `/api/v1/ops/job-executions/${execId}/`)
  if (Array.isArray(detail)) return detail[0] || {}
  return detail || {}
}

async function getExecutionLog(execId) {
  const [status, d] = await api('GET', `/api/v1/ops/ansible/job-execution/${execId}/log/`)
  if (status >= 400) return null
  const data = d && typeof d === 'object' ? d.data || '' : String(d || '')
  return String(data).replace(ANSI_RE, '')
}

let cachedChannel = null
async function detectChannel() {
  if (cachedChannel) return cachedChannel
  if ((process.env.JS_CHANNEL || '').toLowerCase() === 'koko') {
    cachedChannel = 'koko'
  } else {
    const [status] = await api('GET', '/api/v1/ops/jobs/?limit=1')
    cachedChannel = status === 403 ? 'koko' : 'job'
  }
  return cachedChannel
}

async function runViaKoko(assetIds, account, command) {
  let K
  try {
    K = await import('./koko_exec.mjs')
  } catch (e) {
    console.log(`作业中心命令执行已禁用, 且 koko 通道不可用: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
  const client = await K.login(K.JS_URL)
  const lines = command
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
  if (!lines.length) {
    console.log('命令是空的')
    process.exit(1)
  }
  const assets = assetIds
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
  let failed = 0
  for (const asset of assets) {
    try {
      const token = await K.connectionToken(client, K.JS_URL, asset, account)
      const text = K.tidy(await K.kokoSession(K.JS_URL, client.cookieHeader(), token, lines), lines)
      console.log(text)
      if (text.includes('是被禁止的')) {
        failed += 1
        console.error(
          '[失败] 该节点的命令过滤器(ACL)拒绝执行上面的命令。交互终端只放行白名单(ls/cat/grep/docker/kubectl/base64 等)，curl/gzip/sed/echo/df 都被拦。',
        )
      }
    } catch (e) {
      failed += 1
      console.error(`[失败] 资产 ${asset}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  process.exit(failed === 0 ? 0 : 1)
}

async function cmdRun(assetIds, account, command, allowMutating = false) {
  guardCommand(command, allowMutating)
  if (command.includes('{{') || command.includes('{%')) {
    console.error('[拒绝执行] 命令含 {{ }} / {% %}, 会被 Ansible Jinja2 模板解析报错。请改写 (如 docker ps 去掉 --format)。')
    process.exit(3)
  }
  const assets = assetIds
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
  if ((await detectChannel()) === 'koko') {
    console.error('[降级] 作业中心已禁用命令执行 (SECURITY_COMMAND_EXECUTION=false), 改走 koko 网页终端')
    await runViaKoko(assetIds, account, command)
    return
  }
  const [status, job] = await api('POST', '/api/v1/ops/jobs/', {
    name: `packleader-${Math.floor(Date.now() / 1000)}`,
    type: 'adhoc',
    module: 'shell',
    args: command,
    assets,
    accounts: [account],
    run_immediately: true,
    is_periodic: false,
    timeout: -1,
  })
  if (status >= 400) {
    const body = JSON.stringify(job)
    if (body.includes('Command execution disabled')) {
      console.error('[降级] 作业中心已禁用命令执行 (SECURITY_COMMAND_EXECUTION=false), 改走 koko 网页终端')
      await runViaKoko(assetIds, account, command)
      return
    }
    console.log(`创建 job 失败 HTTP ${status}:`)
    out(job)
    process.exit(1)
  }
  const jobId = job.id
  console.error(`[job] ${jobId} 已创建 (${assets.length} 台资产)`)

  let execId = null
  for (let i = 0; i < 5; i++) {
    execId = await findExecution(jobId)
    if (execId) break
    await sleep(Math.min(1000, POLL_MS))
  }
  if (!execId) {
    console.error('[job] 未自动执行, 手动触发...')
    const [st2, r] = await api('POST', '/api/v1/ops/job-executions/', { job: jobId })
    if (st2 >= 400) {
      console.log(`触发执行失败 HTTP ${st2}:`)
      out(r)
      process.exit(1)
    }
    execId = r.id || r.task_id
  }
  if (!execId) {
    console.log(`找不到 execution, job_id=${jobId}`)
    process.exit(1)
  }
  console.error(`[execution] ${execId}`)

  for (let i = 0; i < 90; i++) {
    const detail = await getExecutionDetail(execId)
    if (detail.is_finished) {
      const ok = Boolean(detail.is_success)
      console.error(`[完成] is_success=${ok}, 耗时 ${detail.time_cost}s`)
      const log = await getExecutionLog(execId)
      if (log) console.log(log)
      else out(detail)
      process.exit(ok ? 0 : 1)
    }
    console.error(`[${i + 1}] 执行中...`)
    await sleep(POLL_MS)
  }
  console.log(`轮询超时, execution_id=${execId}`)
  process.exit(1)
}

async function main() {
  const rawArgs = process.argv.slice(2)
  const allowMutating = rawArgs.includes('--allow-mutating') || process.env.JS_ALLOW_MUTATING === '1'
  const args = rawArgs.filter((a) => a !== '--allow-mutating')
  if (!args.length) {
    console.log(USAGE)
    process.exit(2)
  }
  const cmd = args[0]
  if (cmd === 'profile') {
    const [s, d] = await api('GET', '/api/v1/users/profile/')
    console.log('HTTP', s)
    out(d)
  } else if (cmd === 'assets') {
    const q = `?limit=100${args[1] ? `&search=${encodeURIComponent(args[1])}` : ''}`
    const [s, d] = await api('GET', `/api/v1/perms/users/self/assets/${q}`)
    console.log('HTTP', s)
    out(d)
  } else if (cmd === 'run') {
    if (args.length < 4) {
      console.log('用法: run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]')
      process.exit(2)
    }
    await cmdRun(args[1], args[2], args[3], allowMutating)
  } else if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(cmd.toUpperCase())) {
    let path = args[1] || ''
    const idx = path.indexOf('/api/')
    if (idx > 0) path = path.slice(idx)
    const body = args.length > 2 ? JSON.parse(args[2]) : null
    if (body && typeof body === 'object' && 'args' in body && path.includes('/ops/jobs')) {
      guardCommand(String(body.args || ''), allowMutating)
    }
    const [s, d] = await api(cmd.toUpperCase(), path, body)
    console.log('HTTP', s)
    out(d)
  } else {
    console.log(`未知命令: ${cmd}`)
    console.log(USAGE)
    process.exit(2)
  }
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()
if (isEntry) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
