#!/usr/bin/env node
/**
 * EO 部署工具 - Jenkins 打包发版 + GitLab 分支合并（零依赖 Node.js 实现）
 *
 * 用法:
 *   node eo.mjs build <service(s)> <branch> [--pushswr] [--concurrency N]
 *   node eo.mjs deploy <service(s)> <branch> <env(s)> [--pushswr] [--merge-from <src>] [--squash] [--concurrency N]
 *   node eo.mjs redeploy <service(s)> <branch> <env(s)> [--merge-from <src>] [--squash] [--concurrency N]
 *   node eo.mjs merge <service(s)> --from <src> --to <target> [--squash] [--remove-source] [--deploy <envs>] [--concurrency N]
 *   node eo.mjs list {services|envs}
 *   node eo.mjs branches <service>
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = join(HERE, 'logs')

// ── 配置 ────────────────────────────────────────────────
const JENKINS_URL = (process.env.JENKINS_URL || 'http://10.1.10.141:8080/').replace(/\/+$/, '')
const JENKINS_USER = process.env.JENKINS_USER || 'wangzhaowen'
const JENKINS_TOKEN = process.env.JENKINS_TOKEN || ''

const GITLAB_URL = (process.env.GITLAB_URL || 'http://10.1.1.217/').replace(/\/+$/, '')
const GITLAB_TOKEN = process.env.GITLAB_TOKEN || ''
const GITLAB_NAMESPACE = 'dev-energy'

const POLL_QUEUE_MS = Number(process.env.EO_POLL_MS) || 2000
const POLL_BUILD_MS = Number(process.env.EO_POLL_MS) || 5000
const POLL_MR_MS = Number(process.env.EO_POLL_MS) || 3000

const BACKEND_SERVICES = [
  'airflow',
  'alarm',
  'authmgr',
  'carbon',
  'device',
  'deviceaccesshw',
  'deviceaccesslinksoft',
  'devicecontrolhw',
  'devicecontrollinksoft',
  'devicedataadapterhw',
  'devicedataadapterlinksoft',
  'energy',
  'environment',
  'file',
  'gateway',
  'identification',
  'iotda',
  'log',
  'message',
  'oneaccess',
  'public',
  'report',
  'space',
  'strategy',
  'tenant',
  'thirdauthentication',
  'user',
  'workorder',
]

const DEPLOY_ENVS = {
  dev: {
    job: 'eo_deploy_env_dev',
    env_value: 'dev_10.1.10.125',
    name: '开发环境',
    choices: ['dev_10.1.10.125'],
  },
  test: {
    job: 'eo_deploy_env_test',
    env_value: '标准版-saastest_10.1.10.147',
    name: '测试环境',
    choices: ['标准版-saastest_10.1.10.147', '国网测试中心测试-lgyszx_10.218.0.3'],
  },
  prod: {
    job: 'eo_deploy_env_prod',
    env_value: '标准版-saas生产_113.45.146.23',
    name: '生产环境',
    choices: ['标准版-saas生产_113.45.146.23', '国网一采部署测试_10.216.0.113'],
  },
}

const CUSTOM_REPO_MAP = {
  authmgr: 'eoauthmgr',
  identification: 'eoidentification',
  iotda: 'eoiotda',
  message: 'eomessage',
  oneaccess: 'eooneaccess',
  thirdauthentication: 'eothirdauthentication',
  user: 'eouser',
}

const getBuildJob = (service) => `eo_build_${service}`
const getRepoPath = (service) => `${GITLAB_NAMESPACE}/${CUSTOM_REPO_MAP[service] || `eo${service}`}`
const getBuildParams = (service, branch, pushSwr = false) =>
  service === 'airflow' ? { branch } : { branch, pushswr: pushSwr }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function httpRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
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

async function runParallel(items, worker, maxWorkers) {
  const results = new Array(items.length)
  const limit = Math.max(1, Math.min(maxWorkers || 1, items.length))
  if (limit <= 1 || items.length <= 1) {
    for (let i = 0; i < items.length; i++) {
      try {
        results[i] = await worker(items[i])
      } catch (e) {
        results[i] = { error: e instanceof Error ? e.message : String(e) }
      }
    }
    return results
  }
  let cursor = 0
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      try {
        results[idx] = await worker(items[idx])
      } catch (e) {
        results[idx] = { error: e instanceof Error ? e.message : String(e) }
      }
    }
  })
  await Promise.all(runners)
  return results
}

// ── Jenkins 客户端 ──────────────────────────────────────
class JenkinsError extends Error {
  constructor(msg, status = 0) {
    super(msg)
    this.status = status
  }
}

class JenkinsClient {
  constructor(url, username, token) {
    this.url = url.replace(/\/+$/, '')
    const auth = Buffer.from(`${username}:${token}`).toString('base64')
    this.headers = { Authorization: `Basic ${auth}` }
  }

  async _request(method, path, { form = null, timeoutMs = 30_000 } = {}) {
    const url = `${this.url}${path}`
    const headers = { ...this.headers }
    let body = null
    if (form !== null) {
      body = new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])).toString()
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
    const res = await httpRequest(url, { method, headers, body, timeoutMs })
    if (res.status >= 400) {
      throw new JenkinsError(`HTTP ${res.status} ${method} ${path}: ${res.text.slice(0, 200)}`, res.status)
    }
    return res
  }

  async getJobInfo(jobName) {
    const res = await this._request('GET', `/job/${encodeURIComponent(jobName)}/api/json`)
    return JSON.parse(res.text)
  }

  async getJobBranches(jobName) {
    const info = await this.getJobInfo(jobName)
    for (const prop of info.property || []) {
      if (!prop || !Array.isArray(prop.parameterDefinitions)) continue
      for (const p of prop.parameterDefinitions) {
        if (p.name !== 'branch') continue
        if (p._class !== 'net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition') continue
        const values = p.allValueItems?.values || []
        return values.filter((v) => v && 'value' in v).map((v) => v.value)
      }
    }
    return []
  }

  async triggerBuild(jobName, parameters = null) {
    const path = parameters
      ? `/job/${encodeURIComponent(jobName)}/buildWithParameters`
      : `/job/${encodeURIComponent(jobName)}/build`
    const res = await this._request('POST', path, { form: parameters })
    const location = String(res.headers.location || '')
    const m = location.match(/\/queue\/item\/(\d+)\//)
    if (!m) throw new JenkinsError(`无法解析 queue ID: ${location}`)
    return Number.parseInt(m[1], 10)
  }

  async getQueueItem(queueId) {
    const res = await this._request('GET', `/queue/item/${queueId}/api/json`)
    return JSON.parse(res.text)
  }

  async waitQueueToExecutable(queueId, timeoutSec = 3600) {
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      let item
      try {
        item = await this.getQueueItem(queueId)
      } catch (e) {
        if (e instanceof JenkinsError && e.status === 404) {
          throw new JenkinsError(`队列项 ${queueId} 不存在或已取消`, 404)
        }
        throw e
      }
      if (item.cancelled) throw new JenkinsError(`队列项 ${queueId} 已被取消`)
      const buildUrl = item.executable?.url || ''
      const m = buildUrl.match(/\/(\d+)\/?$/)
      if (m) return Number.parseInt(m[1], 10)
      await sleep(POLL_QUEUE_MS)
    }
    throw new JenkinsError(`等待队列项 ${queueId} 超时`)
  }

  async getBuildInfo(jobName, buildNumber) {
    const res = await this._request('GET', `/job/${encodeURIComponent(jobName)}/${buildNumber}/api/json`)
    return JSON.parse(res.text)
  }

  async getBuildConsole(jobName, buildNumber) {
    const res = await this._request('GET', `/job/${encodeURIComponent(jobName)}/${buildNumber}/consoleText`)
    return res.text
  }

  async waitBuildComplete(jobName, buildNumber, timeoutSec = 3600) {
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      let info
      try {
        info = await this.getBuildInfo(jobName, buildNumber)
      } catch (e) {
        if (e instanceof JenkinsError) {
          await sleep(POLL_QUEUE_MS)
          continue
        }
        throw e
      }
      if (!info.building) {
        if (info.result == null) throw new JenkinsError(`构建 #${buildNumber} 状态异常: result=None`)
        return info.result
      }
      await sleep(POLL_BUILD_MS)
    }
    throw new JenkinsError(`等待构建 #${buildNumber} 完成超时`)
  }

  async triggerAndWait(jobName, parameters = null, timeoutSec = 3600) {
    const queueId = await this.triggerBuild(jobName, parameters)
    console.log(`  [队列] ${jobName} 已入队 queue_id=${queueId}`)
    const buildNumber = await this.waitQueueToExecutable(queueId, timeoutSec)
    console.log(`  [构建] ${jobName} 开始执行 build=#${buildNumber}`)
    const result = await this.waitBuildComplete(jobName, buildNumber, timeoutSec)
    console.log(`  [完成] ${jobName} build=#${buildNumber} result=${result}`)
    const consoleText = await this.getBuildConsole(jobName, buildNumber)
    return { job: jobName, queue_id: queueId, build_number: buildNumber, result, console: consoleText }
  }
}

// ── GitLab 客户端 ───────────────────────────────────────
class GitLabError extends Error {}

class GitLabClient {
  constructor(url, token) {
    if (!token) {
      throw new GitLabError(
        '未配置 GITLAB_TOKEN：请在 设置 → 技能插件 → EO 部署工具 中填写 GitLab Token。',
      )
    }
    this.url = url.replace(/\/+$/, '')
    this.headers = { 'PRIVATE-TOKEN': token }
  }

  async _request(method, path, { params = null, json = null } = {}) {
    const q = params
      ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()}`
      : ''
    const url = `${this.url}${path}${q}`
    const headers = { ...this.headers }
    let body = null
    if (json !== null) {
      body = JSON.stringify(json)
      headers['Content-Type'] = 'application/json'
    }
    const res = await httpRequest(url, { method, headers, body, timeoutMs: 30_000 })
    if (res.status === 401) throw new GitLabError('GitLab Token 无效或过期，请检查 GITLAB_TOKEN')
    if (res.status === 403) throw new GitLabError('权限不足，请检查 Token 权限范围')
    if (res.status === 404) throw new GitLabError(`资源不存在: ${path}`)
    return res
  }

  _pid(projectPath) {
    return encodeURIComponent(projectPath)
  }

  async getProject(projectPath) {
    const res = await this._request('GET', `/api/v4/projects/${this._pid(projectPath)}`)
    return JSON.parse(res.text)
  }

  async branchExists(projectPath, branch) {
    try {
      await this._request(
        'GET',
        `/api/v4/projects/${this._pid(projectPath)}/repository/branches/${encodeURIComponent(branch)}`,
      )
      return true
    } catch (e) {
      if (e instanceof GitLabError && e.message.includes('资源不存在')) return false
      throw e
    }
  }

  async listMergeRequests(projectPath, { state = 'opened', source = null, target = null } = {}) {
    const params = { state, per_page: 20 }
    if (source) params.source_branch = source
    if (target) params.target_branch = target
    const res = await this._request('GET', `/api/v4/projects/${this._pid(projectPath)}/merge_requests`, { params })
    return JSON.parse(res.text)
  }

  async createMergeRequest(projectPath, source, target, { title = null, description = null, removeSource = false, squash = false } = {}) {
    const body = {
      source_branch: source,
      target_branch: target,
      remove_source_branch: removeSource,
      squash,
      title: title || `Merge ${source} into ${target}`,
      ...(description ? { description } : {}),
    }
    const res = await this._request('POST', `/api/v4/projects/${this._pid(projectPath)}/merge_requests`, { json: body })
    if (res.status >= 400) {
      let msg = res.text
      try {
        const d = JSON.parse(res.text)
        msg = d.message || res.text
      } catch {
        /* 保持原文 */
      }
      throw new GitLabError(`创建 MR 失败: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`)
    }
    return JSON.parse(res.text)
  }

  async getMergeRequest(projectPath, mrIid) {
    const res = await this._request('GET', `/api/v4/projects/${this._pid(projectPath)}/merge_requests/${mrIid}`)
    return JSON.parse(res.text)
  }

  async acceptMergeRequest(projectPath, mrIid, { squash = false, removeSource = false } = {}) {
    const body = { squash, should_remove_source_branch: removeSource }
    const res = await this._request(
      'PUT',
      `/api/v4/projects/${this._pid(projectPath)}/merge_requests/${mrIid}/merge`,
      { json: body },
    )
    let data = {}
    try {
      data = res.text ? JSON.parse(res.text) : {}
    } catch {
      /* 非 JSON */
    }
    if (res.status >= 400) {
      const msg = data.message || res.text
      throw new GitLabError(`合并 MR 失败: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`)
    }
    return data
  }

  async waitMergeRequest(projectPath, mrIid, timeoutSec = 300) {
    const deadline = Date.now() + timeoutSec * 1000
    const blockedStates = new Set(['conflict', 'not_approved', 'blocked_status', 'blocked_branch', 'ci_must_pass'])
    while (Date.now() < deadline) {
      const mr = await this.getMergeRequest(projectPath, mrIid)
      if (mr.state === 'merged') return mr
      if (mr.state === 'closed') throw new GitLabError(`MR !${mrIid} 已被关闭`)
      if (blockedStates.has(mr.detailed_merge_status || '')) {
        throw new GitLabError(
          `MR !${mrIid} 无法合并: ${mr.detailed_merge_status}\n请在 GitLab 页面处理: ${this.url}/${projectPath}/-/merge_requests/${mrIid}`,
        )
      }
      await sleep(POLL_MR_MS)
    }
    throw new GitLabError(`等待 MR !${mrIid} 合并超时`)
  }

  async mergeBranch(projectPath, source, target, { title = null, squash = false, removeSource = false, timeoutSec = 300 } = {}) {
    try {
      await this.getProject(projectPath)
    } catch {
      throw new GitLabError(`项目不存在: ${projectPath}`)
    }
    if (!(await this.branchExists(projectPath, source))) throw new GitLabError(`源分支不存在: ${source}`)
    if (!(await this.branchExists(projectPath, target))) throw new GitLabError(`目标分支不存在: ${target}`)

    const existing = await this.listMergeRequests(projectPath, { state: 'opened', source, target })
    let mr
    if (existing.length) {
      mr = existing[0]
      console.log(`  [复用] 已存在打开的 MR !${mr.iid}`)
    } else {
      mr = await this.createMergeRequest(projectPath, source, target, {
        title,
        description: '由 EO 部署工具自动创建并合并',
        removeSource,
        squash,
      })
      console.log(`  [创建] MR !${mr.iid}`)
    }
    const mrIid = mr.iid
    try {
      await this.acceptMergeRequest(projectPath, mrIid, { squash, removeSource })
    } catch (e) {
      const latest = await this.getMergeRequest(projectPath, mrIid)
      if (latest.state === 'merged') return latest
      throw e
    }
    return this.waitMergeRequest(projectPath, mrIid, timeoutSec)
  }
}

// ── 日志与流水线 ────────────────────────────────────────
const jenkins = new JenkinsClient(JENKINS_URL, JENKINS_USER, JENKINS_TOKEN)

function fmtStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function fmtDateTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function saveLog(action, service, branch, env, result) {
  mkdirSync(LOGS_DIR, { recursive: true })
  const stamp = fmtStamp()
  const buildNum = result.build_number ?? 'unknown'
  const job = result.job ?? 'unknown'
  const resultStatus = result.result ?? 'unknown'
  const filename = `${action}_${service}_${branch}_${env || ''}_${buildNum}_${stamp}.log`.replace(/[/\\]/g, '_')
  const logPath = join(LOGS_DIR, filename)
  const content = [
    '# 构建日志',
    `服务: ${service}`,
    `分支: ${branch}`,
    `环境: ${env || '-'}`,
    `操作: ${action}`,
    `Job: ${job}`,
    `构建号: #${buildNum}`,
    `结果: ${resultStatus}`,
    `队列ID: ${result.queue_id ?? '-'}`,
    `时间: ${fmtDateTime()}`,
    `Jenkins: ${JENKINS_URL}`,
    '',
    '# 控制台输出',
    result.console || '',
    '',
  ].join('\n')
  writeFileSync(logPath, content, 'utf8')
  console.log(`  [日志] 已保存: logs/${filename}`)
  return logPath
}

async function runStep(name, job, params, logContext = null) {
  console.log(`\n>>> ${name}: ${job}\n    参数: ${JSON.stringify(params)}`)
  const result = await jenkins.triggerAndWait(job, params)
  if (logContext) {
    try {
      saveLog(
        logContext.action || 'build',
        logContext.service || 'unknown',
        logContext.branch || 'unknown',
        logContext.env || '',
        result,
      )
    } catch (e) {
      console.log(`  [警告] 日志保存失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return result
}

function parseServiceSpecs(specsStr, defaultBranch) {
  const parsed = []
  for (const sub of String(specsStr || '').split(',')) {
    const trimmed = sub.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon >= 0) {
      const service = trimmed.slice(0, colon).trim()
      const branch = trimmed.slice(colon + 1).trim() || defaultBranch
      parsed.push([service, branch])
    } else {
      parsed.push([trimmed, defaultBranch])
    }
  }
  return parsed
}

function parseEnvs(s) {
  return String(s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

async function runDeployPipeline({
  specs,
  defaultBranch,
  envs,
  withBuild,
  pushSwr = false,
  mergeFrom = null,
  squash = false,
  concurrency = 4,
}) {
  const parsed = parseServiceSpecs(specs, defaultBranch)
  for (const [s] of parsed) {
    if (!BACKEND_SERVICES.includes(s)) {
      console.log(`未知服务: ${s}`)
      console.log(`可用服务: ${BACKEND_SERVICES.join(', ')}`)
      return false
    }
  }

  if (mergeFrom) {
    const gitlab = new GitLabClient(GITLAB_URL, GITLAB_TOKEN)
    console.log(`\n[预合并] ${mergeFrom} -> 各服务目标分支`)
    const mergeResults = await runParallel(
      parsed,
      async ([service, branch]) => {
        const repoPath = getRepoPath(service)
        console.log(`\n  >>> ${service} (${repoPath}): ${mergeFrom} -> ${branch}`)
        try {
          const mr = await gitlab.mergeBranch(repoPath, mergeFrom, branch, {
            title: `EO: Auto-merge ${mergeFrom} into ${branch}`,
            squash,
          })
          const sha = mr.merge_commit_sha || ''
          console.log(`  [完成] ${service} MR !${mr.iid} 已合并: ${sha.slice(0, 12)}`)
          return { service, ok: true }
        } catch (e) {
          console.log(`  [失败] ${service}: ${e instanceof Error ? e.message : String(e)}`)
          return { service, ok: false, error: e instanceof Error ? e.message : String(e) }
        }
      },
      concurrency,
    )
    const allMerged = mergeResults.every((r) => r && r.ok)
    if (!allMerged) {
      console.log('\n部分合并失败，是否仍要继续打包发版？(y/N)')
      if (process.env.EO_FORCE_CONTINUE === '1') {
        console.log('  [非交互] EO_FORCE_CONTINUE=1，继续打包发版')
      } else {
        console.log('  [非交互] 默认取消；确认要继续请带 EO_FORCE_CONTINUE=1 重试')
        return false
      }
    }
  }

  const actionName = withBuild ? '打包+发版' : '重新发版'
  const servicesStr = parsed.map(([s, b]) => `${s}(${b})`).join(', ')
  console.log(`\n${'='.repeat(60)}`)
  console.log(`  ${actionName}: ${servicesStr}  环境: [${envs.join(', ')}]`)
  console.log('='.repeat(60))

  if (parsed.length > 1 && concurrency > 1) {
    console.log(`\n[并发] ${parsed.length} 个服务同时执行流水线（并发数 ${Math.min(concurrency, parsed.length)}）`)
  }

  const results = await runParallel(
    parsed,
    async ([service, branch]) => {
      if (withBuild) {
        try {
          const res = await runStep(`打包 ${service}`, getBuildJob(service), getBuildParams(service, branch, pushSwr), {
            action: 'build',
            service,
            branch,
            env: '',
          })
          if (res.result !== 'SUCCESS') {
            console.log(`\n${service} 打包失败: ${res.result}`)
            return { service, branch, ok: false }
          }
        } catch (e) {
          console.log(`\n${service} 打包异常: ${e instanceof Error ? e.message : String(e)}`)
          return { service, branch, ok: false }
        }
      }

      for (const env of envs) {
        const envCfg = DEPLOY_ENVS[env]
        if (!envCfg) {
          console.log(`未知环境: ${env}`)
          continue
        }
        const envValue = envCfg.choices[0] || envCfg.env_value
        const serviceDeployName = `eo_${service}`
        try {
          const res = await runStep(
            `${envCfg.name} 发版 ${service}`,
            envCfg.job,
            {
              branch,
              env: envValue,
              service_list: serviceDeployName,
              'service_list.value': serviceDeployName,
            },
            { action: 'deploy', service, branch, env },
          )
          if (res.result !== 'SUCCESS') {
            console.log(`\n${envCfg.name} ${service} 发版失败: ${res.result}`)
            return { service, branch, ok: false }
          }
        } catch (e) {
          console.log(`\n${envCfg.name} ${service} 发版异常: ${e instanceof Error ? e.message : String(e)}`)
          return { service, branch, ok: false }
        }
      }
      return { service, branch, ok: true }
    },
    concurrency,
  )

  const failed = results.filter((r) => !r || !r.ok).map((r, i) => `${parsed[i][0]}(${parsed[i][1]})`)
  console.log(`\n${'='.repeat(60)}`)
  if (failed.length) {
    console.log(`  完成，但有失败: ${failed.join(', ')}`)
    console.log('='.repeat(60))
    return false
  }
  console.log('  全部完成!')
  console.log('='.repeat(60))
  return true
}

async function listBranches(service) {
  if (!BACKEND_SERVICES.includes(service)) {
    console.log(`未知服务: ${service}`)
    process.exit(1)
  }
  const job = getBuildJob(service)
  console.log(`加载 ${job} 的分支列表...`)
  const branches = await jenkins.getJobBranches(job)
  if (!branches.length) {
    console.log('(无分支或 Job 不支持 Git 参数化)')
    return
  }
  console.log(`\n${service} 可用分支 (共 ${branches.length} 个):`)
  for (const b of branches) console.log(`  ${b}`)
}

async function mergeBranches(servicesStr, { source, target, squash = false, removeSource = false, autoDeployEnvs = null, concurrency = 4 }) {
  const gitlab = new GitLabClient(GITLAB_URL, GITLAB_TOKEN)
  const services = String(servicesStr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const s of services) {
    if (!BACKEND_SERVICES.includes(s)) {
      console.log(`未知服务: ${s}`)
      console.log(`可用服务: ${BACKEND_SERVICES.join(', ')}`)
      return false
    }
  }
  console.log(`\n${'='.repeat(60)}`)
  console.log(`  合并分支: ${services.join(', ')}`)
  console.log(`  ${source} -> ${target}`)
  console.log(`  选项: squash=${squash}, remove_source=${removeSource}`)
  console.log('='.repeat(60))

  if (services.length > 1 && concurrency > 1) {
    console.log(`\n[并发] ${services.length} 个服务同时合并（并发数 ${Math.min(concurrency, services.length)}）`)
  }
  const results = await runParallel(
    services,
    async (service) => {
      const repoPath = getRepoPath(service)
      console.log(`\n>>> ${service} (${repoPath})`)
      try {
        const mr = await gitlab.mergeBranch(repoPath, source, target, {
          title: `EO: Merge ${source} into ${target}`,
          squash,
          removeSource,
        })
        const sha = mr.merge_commit_sha || mr.sha || ''
        console.log(`  [完成] ${service} MR !${mr.iid} 已合并: ${sha ? sha.slice(0, 12) : '-'}`)
        return { service, mr_iid: mr.iid, merge_sha: sha, state: mr.state, web_url: mr.web_url }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        console.log(`  [失败] ${service}: ${msg}`)
        return { service, error: msg }
      }
    },
    concurrency,
  )

  const success = results.filter((r) => r && !r.error)
  const failed = results.filter((r) => !r || r.error)
  console.log(`\n${'='.repeat(60)}`)
  console.log(`  合并完成: ${success.length} 成功, ${failed.length} 失败`)
  for (const r of success) console.log(`    ✓ ${r.service} MR !${r.mr_iid}`)
  for (const r of failed) console.log(`    ✗ ${r.service || 'unknown'}: ${r.error}`)
  console.log('='.repeat(60))

  if (autoDeployEnvs && autoDeployEnvs.length && success.length) {
    const names = success.map((r) => r.service)
    console.log(`\n合并成功，开始自动部署 ${names.join(', ')} 到 [${autoDeployEnvs.join(', ')}]`)
    const ok = await runDeployPipeline({
      specs: names.join(','),
      defaultBranch: target,
      envs: autoDeployEnvs,
      withBuild: true,
      concurrency,
    })
    return ok && failed.length === 0
  }
  return failed.length === 0
}

const BOOL_FLAGS = new Set(['pushswr', 'squash', 'remove_source'])

function parseArgs(argv) {
  const positional = []
  const options = {}
  let i = 0
  while (i < argv.length) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-/g, '_')
      if (BOOL_FLAGS.has(key)) {
        options[key] = true
        i += 1
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        options[key] = argv[i + 1]
        i += 2
      } else {
        options[key] = true
        i += 1
      }
    } else {
      positional.push(a)
      i += 1
    }
  }
  return [positional, options]
}

function printHelp() {
  console.log(`EO 部署工具（Node.js 零依赖版）
用法:
  node eo.mjs build <service(s)> <branch> [--pushswr] [--concurrency N]
  node eo.mjs deploy <service(s)> <branch> <env(s)> [--pushswr] [--merge-from <src>] [--squash] [--concurrency N]
  node eo.mjs redeploy <service(s)> <branch> <env(s)> [--merge-from <src>] [--squash] [--concurrency N]
  node eo.mjs merge <service(s)> --from <src> --to <target> [--squash] [--remove-source] [--deploy <envs>] [--concurrency N]
  node eo.mjs list {services|envs}
  node eo.mjs branches <service>`)
}

async function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || ['-h', '--help', 'help'].includes(argv[0])) {
    printHelp()
    return
  }
  const cmd = argv[0]

  if (cmd === 'list') {
    const sub = argv[1] || ''
    if (sub === 'services') {
      console.log(`\n可用服务 (共 ${BACKEND_SERVICES.length} 个):`)
      for (const s of BACKEND_SERVICES) console.log(`  ─ ${s}`)
    } else if (sub === 'envs') {
      console.log('\n可用环境:')
      for (const [key, cfg] of Object.entries(DEPLOY_ENVS)) {
        console.log(`  ─ ${key} (${cfg.name})`)
        cfg.choices.forEach((c, idx) => console.log(`      [${idx}] ${c}`))
      }
    } else {
      console.log('用法: eo list {services|envs}')
      process.exit(2)
    }
    return
  }

  if (cmd === 'branches') {
    if (!argv[1]) {
      console.log('用法: eo branches <service>')
      process.exit(2)
    }
    await listBranches(argv[1])
    return
  }

  if (cmd === 'merge') {
    const [pos, opts] = parseArgs(argv.slice(1))
    if (!pos.length || !opts.from || !opts.to) {
      console.log('用法: eo merge <service(s)> --from <src> --to <target> [--squash] [--remove-source] [--deploy <envs>]')
      process.exit(2)
    }
    const ok = await mergeBranches(pos[0], {
      source: String(opts.from),
      target: String(opts.to),
      squash: opts.squash === true,
      removeSource: opts.remove_source === true,
      autoDeployEnvs: opts.deploy ? parseEnvs(opts.deploy) : null,
      concurrency: Number.parseInt(String(opts.concurrency || '4'), 10) || 4,
    })
    if (!ok) process.exit(1)
    return
  }

  const [pos, opts] = parseArgs(argv.slice(1))
  const pushSwr = opts.pushswr === true
  const mergeFrom = opts.merge_from ? String(opts.merge_from) : null
  const squash = opts.squash === true
  const concurrency = Number.parseInt(String(opts.concurrency || '4'), 10) || 4

  const services = pos[0] || ''
  const branch = pos[1] || ''
  const envs = pos[2] ? parseEnvs(pos[2]) : ['dev']

  if (!services || !branch) {
    console.log('错误: 请指定服务名和分支')
    console.log('  eo deploy <service> <branch> <env>')
    process.exit(2)
  }

  if (cmd === 'build') {
    const specs = parseServiceSpecs(services, branch)
    for (const [s] of specs) {
      if (!BACKEND_SERVICES.includes(s)) {
        console.log(`未知服务: ${s}`)
        process.exit(1)
      }
    }
    if (specs.length > 1 && concurrency > 1) {
      console.log(`\n[并发] ${specs.length} 个服务同时打包（并发数 ${Math.min(concurrency, specs.length)}）`)
    }
    const results = await runParallel(
      specs,
      async ([s, b]) => {
        const res = await runStep(`打包 ${s}`, getBuildJob(s), getBuildParams(s, b, pushSwr), {
          action: 'build',
          service: s,
          branch: b,
          env: '',
        })
        return { service: s, ok: res.result === 'SUCCESS' }
      },
      concurrency,
    )
    if (results.some((r) => !r || !r.ok)) process.exit(1)
  } else if (cmd === 'deploy') {
    const ok = await runDeployPipeline({
      specs: services,
      defaultBranch: branch,
      envs,
      withBuild: true,
      pushSwr,
      mergeFrom,
      squash,
      concurrency,
    })
    if (!ok) process.exit(1)
  } else if (cmd === 'redeploy') {
    const ok = await runDeployPipeline({
      specs: services,
      defaultBranch: branch,
      envs,
      withBuild: false,
      pushSwr: false,
      mergeFrom,
      squash,
      concurrency,
    })
    if (!ok) process.exit(1)
  } else {
    console.log(`未知命令: ${cmd}`)
    console.log('可用命令: build, deploy, redeploy, merge, list, branches')
    process.exit(2)
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
