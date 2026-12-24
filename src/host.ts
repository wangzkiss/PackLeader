#!/usr/bin/env node
/**
 * PackLeader 主机：给 GUI 用的 NDJSON 双向通道。
 *
 *   stdin  ← 命令（每行一个 JSON）
 *   stdout → 事件（每行一个 JSON）
 *
 * 命令：task / approve / abort / mode / model / config / load-config / cwd / new-session / delete-session /
 *       list-sessions / load-session / history-slice / rename-session / group-session / ping
 * 事件：ready / turn-start / step / text / reasoning / assistant-end / tool-start / tool-end /
 *       approval / usage / turn-end / sessions / history-slice / config / config-loaded / notice / error
 *
 * GUI 只做渲染，不碰 agent 逻辑；协议是纯 JSON 行，前端换成 WPF / 浏览器 / 终端都不用改核心。
 */

import { createInterface } from 'node:readline'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { ApprovalBroker } from './core/approval.ts'
import { Checkpoints } from './core/checkpoint.ts'
import { Agent, type PendingInsert, type Renderer } from './core/loop.ts'
import { estimateMessagesTokens, estimateTextTokens } from './core/compact.ts'
import { Policy } from './core/policy.ts'
import { Session } from './core/session.ts'
import { ingestFiles } from './core/attach.ts'
import {
  PERF_MODES,
  cleanContextOverrides,
  contextWindowOf,
  llmTimeoutsOf,
  loadSettings,
  maskKey,
  modelsOf,
  normalizeProviders,
  providersOf,
  reasoningFrom,
  reasoningExtraBody,
  REASONING_LEVELS,
  saveSettings,
  updateSettingsOf,
  visionFrom,
} from './core/settings.ts'
import type { PerfMode, Provider, ReasoningEffort } from './core/settings.ts'
import { PerfLog, resolveLogsDir, shouldEmitResSample, type ResThrottleState } from './core/perf.ts'
import { registerSecret } from './core/redact.ts'
import { formatSkillsContext, importKbFiles, publicSkills, registerSkillSecrets, removeKbDoc, type SkillState } from './core/skills.ts'
import { checkAllChapters, exportNovel, getNovelStatus, readChapter, resolveNovelDir } from './core/novel.ts'
import {
  McpManager,
  cleanMcpServers,
  formatMcpConfigJson,
  registerMcpSecrets,
  type McpServersMap,
} from './core/mcp.ts'
import { GLOBAL_MEMORY_KEY, MemoryStore, listAllMemoryBuckets, memoryKey } from './core/memory.ts'
import { ReadModel } from './core/readmodel.ts'
import type { Attachment, Decision, Mode, ToolCall } from './core/types.ts'
import { LLM_DEFAULT_TIMEOUTS, OpenAiClient, resolveApiStyle } from './llm/openai.ts'
import { detectCodexCli, installCodexCli } from './llm/codex-cli.ts'
import { replayAgyConversation } from './llm/agy-cli.ts'
import { findTurnRunner } from './llm/runner.ts'
import { createDefaultTools } from './tools/index.ts'
import { JobManager } from './tools/jobs.ts'
import type { Audit } from './core/audit.ts'
import { PREVIEW_CHARS, TurnTimeline } from './core/timeline.ts'
import { APP_VERSION } from './core/version.ts'
import { checkForUpdate, downloadUpdate, launchInstaller, readLocalBuildMeta, type DownloadProgress, type UpdateManifest, type UpdateMode } from './core/updater.ts'
import {
  closeTtsWorker,
  detectEdgeTts,
  detectSapiNaturalVoices,
  detectWin11NaturalVoicePackages,
  installEdgeTts,
  installSapiAdapter,
  synthesizeEdgeTts,
  synthesizeSapiTts,
} from './core/tts.ts'
import {
  deleteImportedBook,
  importTxtBook,
  listImportedBooks,
  readImportedChapter,
  renameImportedBook,
  searchImportedBook,
  updateBookMeta,
  type BookBookmark,
} from './core/novel-books.ts'
import {
  HostApprover,
  HostAsker,
  createHostEmitter,
  parseHostArgs,
  summarizeCall,
} from './host/protocol.ts'
import { handleGitCommand } from './host/git.ts'
import { handleListModels } from './host/models.ts'
import { handleListDirs } from './host/dirs.ts'
import { handleFsRead, handleFsTree, handleFsWrite } from './host/files.ts'
import { handleMemoryCommand } from './host/memory.ts'
import { handleAgyCommand } from './host/cli-agents.ts'

export { summarizeCall }

const { send, flushDeltas } = createHostEmitter()

// ---------- 主流程 ----------

async function main(): Promise<void> {
  const opts = parseHostArgs(process.argv.slice(2))
  const saved = await loadSettings(opts.dataDir)
  // 性能日志：界面进程通过 PL_PERF* 把档位与 run 带下来（「双击 → 窗口 → 一轮回答」是同一条时间轴），
  // 命令行直接跑时按 config.json。写不出来一律静默降级，不影响主流程。
  const perfMode = ((): PerfMode => {
    const raw = process.env.PL_PERF ?? saved.perf ?? 'basic'
    return (PERF_MODES as readonly string[]).includes(raw) ? (raw as PerfMode) : 'basic'
  })()
  // 日志根：命令行 --logs-dir > 自定义 dataDir 下的 logs > PL_LOGS > config.json 的 logsDir > 默认 ~/.packleader/logs
  // 显式 --data-dir 是「整套隔离」的意思：测试/独立实例的日志必须跟着数据目录走，
  // 不能被用户真实 config.json 的 logsDir 或继承来的 PL_LOGS 环境变量拽回 ~/.packleader/logs。
  const logsRoot =
    opts.logsDir?.trim() ||
    (opts.dataDirSet
      ? join(opts.dataDir, 'logs')
      : process.env.PL_LOGS?.trim() || saved.logsDir?.trim() || resolveLogsDir(saved))
  const perf = new PerfLog('host', { mode: perfMode, dir: logsRoot })
  const bootT0 = Date.now()
  perf.point('start', { mode: perfMode, pid: process.pid, node: process.version })

  /** 崩溃/未捕获异常同步落盘到 logs/crash-YYYYMMDD.jsonl（不依赖异步队列，进程崩前也能写出去） */
  const writeHostCrash = (name: string, err: unknown): void => {
    try {
      const d = new Date()
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
      const message = err instanceof Error ? err.message : String(err ?? 'unknown')
      const stack = err instanceof Error && err.stack ? err.stack.slice(0, 2000) : ''
      const rec = {
        v: 1,
        src: 'host',
        ts: Date.now(),
        type: 'crash',
        name,
        pid: process.pid,
        message,
        ...(stack ? { stack } : {}),
      }
      mkdirSync(logsRoot, { recursive: true })
      appendFileSync(join(logsRoot, `crash-${ymd}.jsonl`), `${JSON.stringify(rec)}\n`, 'utf8')
      perf.point(name, { message: message.slice(0, 300) })
    } catch {
      /* ignore */
    }
  }
  process.on('uncaughtException', (err) => {
    writeHostCrash('host-uncaught-exception', err)
  })
  process.on('unhandledRejection', (reason) => {
    writeHostCrash('host-unhandled-rejection', reason)
  })
  // 没有 key 也要开窗口：第一次用的人是先在界面上填端点/Key 的。
  // 真正拦在 runTask 里（见下），而不是启动时直接死掉。
  //
  // 取值优先级：命令行 / PL_* 环境变量（用户显式）> config.json（界面里存过的）> 第三方环境变量 > 内置默认。
  // DEEPSEEK_API_KEY / OPENAI_API_KEY 只做兜底：开发机上跑过别家工具时它们常有值，
  // 要是排到 config.json 前面，就会拿别家的 Key 去打界面上配的端点，开局就是一发 401
  // （界面上「点一下设置」能好，正是因为 load-config 会从磁盘重读一遍）。
  //
  // 供应商列表：一家都没配（老版本只有顶层 baseURL/apiKey）时 providersOf 会把它折成唯一一家，行为不变。
  const { list: savedProviders, active: savedActive } = providersOf(saved)
  const curProvider = savedProviders.find((p) => p.id === savedActive)
  const cfgKey = curProvider?.apiKey || saved.apiKey || ''
  const cfgBase = curProvider?.baseURL || saved.baseURL || ''
  const cfgModel = curProvider?.model || saved.model || ''
  if (!opts.apiKey) opts.apiKey = cfgKey || opts.apiKeyEnv
  if (!opts.baseURL) opts.baseURL = cfgBase || 'https://api.deepseek.com/v1'
  if (!opts.model) opts.model = cfgModel || 'deepseek-chat'
  // verify 同理：命令行没给 --verify 就听 config.json 的（--no-verify 仍然压过它）
  if (saved.verify && !opts.noVerify && !opts.verify) opts.verify = saved.verify
  // 看图：命令行/环境变量没显式指定就听 config.json 的，那里也没有就按默认（开）。
  // 注意这条不能塞进上面的 if：Key 来自环境变量时也得读到用户存过的开关。
  // 权限档同理：界面上切过一次就记进了 config.json，命令行没显式指定时按它来。
  // 不读这个字段的话，用户切到「完全权限」一关窗口就丢，下次启动又是每步都问。
  if (!opts.modeSet && saved.mode) opts.mode = saved.mode
  if (!opts.visionSet) opts.vision = visionFrom(saved)
  // 请求超时同理：config.json 写过就按它，没写过由客户端给默认（首字节 120s / 空闲 180s / 整体 900s）
  opts.llmTimeouts = llmTimeoutsOf(saved)

  const { Audit: AuditClass } = await import('./core/audit.ts')
  const audit: Audit = await AuditClass.open(join(opts.dataDir, 'audit.sqlite'), { logsDir: logsRoot })
  // 把当前 key 登记进脉教器：日志/审计落盘时按字面遮掉它
  registerSecret(opts.apiKey)
  // 技能插件配置：取函数给工具层（保存后立刻生效）；凭据同样登记脱敏
  let skillStates: Record<string, SkillState> | undefined = saved.skills
  registerSkillSecrets(skillStates)
  // 外部 MCP 服务配置与管理器：启动后在后台异步连接，绝不拖慢首屏 ready
  let mcpServers: McpServersMap | undefined = saved.mcpServers
  registerMcpSecrets(mcpServers)
  let hostReady = false
  // ---------- 自动更新状态与操作 ----------
  const initUpd = updateSettingsOf(saved)
  interface HostUpdateState {
    currentVersion: string
    feedUrl: string
    mode: UpdateMode
    status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'ready' | 'installing' | 'error'
    latest: UpdateManifest | null
    downloadedPath: string
    progress: DownloadProgress | null
    error: string
    checkedAt: number
  }
  const localBuild = readLocalBuildMeta()
  const updateState: HostUpdateState & { currentBuildHash?: string; currentCommit?: string; updateReason?: 'version' | 'content' } = {
    currentVersion: APP_VERSION,
    ...(localBuild.buildHash ? { currentBuildHash: localBuild.buildHash } : {}),
    ...(localBuild.commit ? { currentCommit: localBuild.commit } : {}),
    feedUrl: initUpd.feedUrl,
    mode: initUpd.mode,
    status: 'idle',
    latest: null,
    downloadedPath: '',
    progress: null,
    error: '',
    checkedAt: 0,
  }
  let updateDownloadCtrl: AbortController | null = null
  const pushUpdateState = (): void => {
    if (hostReady) send({ type: 'update', update: { ...updateState } })
  }
  const runUpdateDownload = async (): Promise<void> => {
    if (!updateState.latest) {
      updateState.status = 'error'
      updateState.error = '尚未检测到可用版本，请先检查更新'
      pushUpdateState()
      return
    }
    if (updateState.status === 'downloading') return
    updateDownloadCtrl?.abort()
    const ctrl = new AbortController()
    updateDownloadCtrl = ctrl
    updateState.status = 'downloading'
    updateState.error = ''
    updateState.progress = { downloaded: 0, total: updateState.latest.size ?? 0, percent: 0 }
    pushUpdateState()
    try {
      const dl = await downloadUpdate(
        updateState.latest,
        opts.dataDir,
        (prog) => {
          updateState.progress = prog
          pushUpdateState()
        },
        ctrl.signal,
      )
      updateState.downloadedPath = dl.path
      updateState.status = 'ready'
      updateState.progress = { downloaded: dl.size, total: dl.size, percent: 100 }
      pushUpdateState()
      send({ type: 'notice', text: `PackLeader v${updateState.latest.version} 已下载就绪，可在「设置 → 更新与关于」中立即安装` })
    } catch (e) {
      updateState.status = 'error'
      updateState.error = (e as Error).message
      pushUpdateState()
    } finally {
      if (updateDownloadCtrl === ctrl) updateDownloadCtrl = null
    }
  }
  const runUpdateCheck = async (manual = false): Promise<void> => {
    if (updateState.status === 'checking' || updateState.status === 'downloading') return
    updateState.status = 'checking'
    updateState.error = ''
    pushUpdateState()
    try {
      const r = await checkForUpdate(updateState.feedUrl, APP_VERSION, undefined, {
        currentBuildHash: localBuild.buildHash,
        isPackaged: localBuild.isPackaged,
      })
      updateState.latest = r.latest
      updateState.checkedAt = r.checkedAt
      updateState.updateReason = r.updateReason
      if (r.hasUpdate) {
        updateState.status = 'available'
        pushUpdateState()
        if (!manual && updateState.mode === 'auto') {
          void runUpdateDownload()
        } else if (!manual && updateState.mode === 'notify') {
          const kindLabel = r.updateReason === 'content' ? `同版本新构建 v${r.latest.version}` : `新版本 v${r.latest.version}`
          const brief = (r.latest.notes || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('；')
          send({
            type: 'notice',
            text: `发现 PackLeader ${kindLabel}${brief ? `：${brief.slice(0, 120)}` : ''}（可在右上角更新图标中查看并更新）`,
          })
        }
      } else {
        updateState.status = 'up-to-date'
        pushUpdateState()
      }
    } catch (e) {
      updateState.status = manual ? 'error' : 'idle'
      updateState.error = manual ? (e as Error).message : ''
      pushUpdateState()
    }
  }
  const checkpoints = new Checkpoints(join(opts.dataDir, 'ckpt'))
  // 记忆按工作目录分文件；切 cwd 时要重建，否则会往上一个仓库的记忆文件里写；另维护跨目录全局个人偏好库
  let memory = new MemoryStore(opts.dataDir, opts.root)
  const globalMemory = MemoryStore.forGlobal(opts.dataDir)
  const mcpManager = new McpManager({
    onChange: () => {
      if (!hostReady) return
      tools = createDefaultTools({ root: opts.root, dataDir: opts.dataDir, memory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent })
      void buildAgent().then((a) => {
        agent = a
      }).catch(() => {})
      send({
        type: 'mcp',
        servers: mcpManager.statuses(),
        configJson: formatMcpConfigJson(mcpServers),
      })
    },
  })
  // 共享作业管理器：工具层（shell/job_*）与界面共用同一份状态，作业起停/结束时推 jobs 事件给界面。
  // 界面只画当前会话的作业：一个进程里多会话并发跑，别的会话的作业条不能粘在新对话上。
  const jobManager = new JobManager(opts.dataDir, () => {
    if (hostReady) send({ type: 'jobs', jobs: jobManager.summaries(session?.id) })
  })
  /**
   * 作业完成提醒：有在跑的会话就作为插话塞进它队列，否则提示界面（用户下轮可看到作业结束）。
   * 插话要回到作业所属的那个会话：别的会话不该收到这条（否则新对话会被上一个对话的作业提醒污染）。
   */
  const notifyJobDone = (job: import('./tools/jobs.ts').Job): void => {
    const target = job.sessionId ? activeRuns.get(job.sessionId) : (activeRuns.values().next().value as ActiveRun | undefined)
    const line = `[后台作业完成] ${job.id} ${job.status}${job.exitCode != null ? ` exit=${job.exitCode}` : ''}${job.description ? `（${job.description}）` : ''}，用 job_output(job="${job.id}") 取输出。`
    if (target && (!job.sessionId || activeRuns.get(job.sessionId))) {
      target.insertQueue.push({ text: line, at: Date.now() })
      return
    }
    send({ type: 'notice', text: line })
  }
  /** subagent：只读临时子会话跑一轮，只回结论，跑完清理后台作业与临时会话目录 */
  const runSubagent: import('./tools/subagent.ts').SubagentRunner = async ({ prompt, label, maxSteps, signal, sessionId, model }) => {
    const t0 = Date.now()
    let sub: Session | null = null
    try {
      // 子会话要沿用发起调用的那个会话生效的供应商/模型/思考等级：
      // 以前用全局 meta() 建子会话，既没 providerId、model 也是全局单例的值，
      // sessionLlmConfig 只能按模型名去猜供应商，猜错就是整轮 400（2026-12-16 四个子代理 4/4 秒失败）。
      const parent = sessionId && sessionId !== session.id ? await Session.open(opts.dataDir, sessionId).catch(() => session) : session
      const parentEff = sessionLlmConfig(parent)
      const wantModel = (model && model.trim()) || parentEff.model
      sub = await Session.create(opts.dataDir, { ...meta(), model: wantModel, baseURL: parentEff.baseURL })
      sub.meta = await Session.setMeta(opts.dataDir, sub.id, {
        providerId: parentEff.providerId,
        model: wantModel,
        reasoning: parentEff.reasoning,
      })
      const subRoot = rootOf(sub)
      // 强制 read-only：subagent 本身权限为 read（不弹审批），绝不能借 noApproval 绕过 guarded 审批去写文件/跑 shell
      const subAgent = await buildAgent(sub, {
        signal,
        noApproval: true,
        policy: new Policy(subRoot, 'read-only'),
        maxSteps: Math.max(1, Math.min(maxSteps ?? 12, opts.maxSteps)),
      })
      const task = label ? `[${label}]\n${prompt}` : prompt
      const res = await subAgent.runTurn(task)
      const ok = res.reason === 'done'
      const error =
        res.reason === 'cancelled'
          ? '子代理已被取消'
          : res.reason === 'max-steps'
            ? `子代理达到最大步数上限（${res.steps} 步）`
            : res.reason === 'error'
              ? '子代理执行出错'
              : undefined
      return { ok, text: (res.text ?? '').trim(), steps: res.steps, ms: Date.now() - t0, ...(error ? { error } : {}) }
    } catch (e) {
      return { ok: false, text: '', error: (e as Error).message, ms: Date.now() - t0 }
    } finally {
      if (sub) {
        try {
          await jobManager.killSession(sub.id)
        } catch {
          /* 清理子会话作业失败不影响结果 */
        }
        try {
          await Session.remove(opts.dataDir, sub.id)
        } catch {
          /* 清理失败不影响结果 */
        }
      }
    }
  }
  let tools = createDefaultTools({
    root: opts.root,
    dataDir: opts.dataDir,
    memory,
    globalMemory,
    skills: () => skillStates,
    mcp: mcpManager,
    jobs: jobManager,
    onJobDone: notifyJobDone,
    subagent: runSubagent,
  })
  // 思考等级：auto 时不加额外字段（reasoningExtraBody 返回 undefined）
  let reasoning = reasoningFrom(saved)
  const llm = new OpenAiClient({
    baseURL: opts.baseURL,
    apiKey: opts.apiKey,
    model: opts.model,
    api: curProvider?.api,
    extraBody: reasoningExtraBody(reasoning),
    ...opts.llmTimeouts,
  })
  const policy = new Policy(opts.root, opts.mode)

  // 会话对象在下面才创建，但下面的 applyRoot / policyOf 都要引用它：先声明、后赋值
  let session!: Session

  // ---------- 性能采样：event loop lag 与资源占用 ----------
  // 主线程被同步代码占住时，定时器会跪到；跪多少就是「这次卡了多久」的直接证据。
  const lagState = { busy: false }
  let lagPrev = Date.now()
  const lagTimer = setInterval(() => {
    const now = Date.now()
    const lag = now - lagPrev - 100
    lagPrev = now
    // 定时器一次迟到 10 秒以上不可能是同步代码阻塞，是机器休眠/挂起后补跑（日志里出现过 1,404,707ms 的一条，
    // 把「主线程最长迟到」整个带偏）。单独记 suspend，不计入 loop-lag。
    if (lag >= 10_000) {
      perf.point('suspend', { gap_ms: Math.round(lag) })
      return
    }
    if (lag >= 100) perf.point('loop-lag', { lag_ms: Math.round(lag), busy: lagState.busy })
  }, 100)
  lagTimer.unref?.()

  // 每 5 秒采样一次资源占用：活跃期 / CPU 偏高 / 内存明显波动 / 状态切换立即落盘；
  // 完全空闲且无变化时降频到每 60 秒记一条心跳，避免挂机期间日志被 97% 重复空行撑大。
  let cpuPrev = process.cpuUsage()
  let cpuPrevAt = Date.now()
  const resThrottle: ResThrottleState = { lastWriteAt: 0, lastRss: -1, lastBusy: null }
  const resTimer = setInterval(() => {
    const now = Date.now()
    const du = process.cpuUsage(cpuPrev)
    const gap = now - cpuPrevAt
    cpuPrev = process.cpuUsage()
    cpuPrevAt = now
    const m = process.memoryUsage()
    const cpu = gap > 0 ? Math.round(((du.user + du.system) / 1000 / gap) * 100) / 10 : 0
    const rssMb = Math.round(m.rss / 1048576)
    const heapMb = Math.round(m.heapUsed / 1048576)
    const busy = lagState.busy
    if (!shouldEmitResSample(resThrottle, { cpu, rssMb, busy }, now)) return
    perf.point('res', {
      cpu,
      rss_mb: rssMb,
      heap_mb: heapMb,
      busy,
    })
  }, 5000)
  resTimer.unref?.()

  // 每个会话记住自己的工作目录：切会话时工具根跟着它走。
  // 没记过（老会话）就落到当前默认目录，从此固定在这个会话上。
  const defaultRoot = opts.root

  // 每个会话一份策略实例：切会话要换 root，而 policy 是共享对象时 setRoot 会波及
  // 「另一个会话里还跑着的那一轮」，让它按别人的目录判越界。分开之后各用各的。
  const sessionPolicies = new Map<string, Policy>()
  /** 会话记的目录；没记过或目录已经不在了 = 用默认目录 */
  const rootOf = (s: Session): string => {
    const want = (s.meta.cwd ?? '').trim()
    return want && existsSync(want) ? want : defaultRoot
  }
  const policyOf = (s: Session): Policy => {
    let p = sessionPolicies.get(s.id)
    if (!p) {
      p = new Policy(rootOf(s), policy.mode)
      sessionPolicies.set(s.id, p)
    }
    return p
  }
  /** 权限档是全局设置：改一次就该对所有会话生效（包括后台正跑着的那一轮） */
  const setModeAll = (m: Mode): void => {
    policy.setMode(m)
    for (const p of sessionPolicies.values()) p.setMode(m)
  }
  /** 换工具根：策略、记忆、工具集都跟着换，之后由调用方重建 agent */
  const applyRoot = (dir: string): void => {
    opts.root = dir
    policy.setRoot(dir)
    policyOf(session).setRoot(dir)
    // 记忆按目录分文件；工具都相对 root 定位（原来是 cwd 命令里内联写死的，抽出来复用）
    memory = new MemoryStore(opts.dataDir, dir)
    tools = createDefaultTools({ root: dir, dataDir: opts.dataDir, memory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent })
  }
  /** 切会话时调到该会话的目录，并把目录定下来（老会话首次打开就写进 meta.json） */
  const adoptSessionRoot = async (s: Session): Promise<void> => {
    const want = rootOf(s)
    if (want !== opts.root) applyRoot(want)
    if ((s.meta.cwd ?? '').trim() !== want) {
      await Session.setMeta(opts.dataDir, s.id, { cwd: want })
      s.meta.cwd = want
    }
  }

  const approver = new HostApprover(send)

  const meta = (): { cwd: string; model: string; baseURL: string; mode: string; version: string } => ({
    cwd: opts.root,
    mode: policy.mode,
    model: llm.cfg.model,
    baseURL: opts.baseURL,
    version: APP_VERSION,
  })

  if (opts.session) session = await Session.open(opts.dataDir, opts.session)
  else if (opts.cont) session = (await Session.latest(opts.dataDir)) ?? (await Session.create(opts.dataDir, meta()))
  else session = await Session.create(opts.dataDir, meta())

  // UI 读模型：投影不是真相，打不开就当没有（界面回退到 history-slice）
  const readModel = ReadModel.open(opts.dataDir)
  const attachReadModel = (s: Session): void => {
    s.onAppend = undefined
    if (!readModel) return
    s.onAppend = (e) => readModel.onEvent(s, e)
    readModel.syncSession(s)
  }
  attachReadModel(session)

  // 把这个会话自己的工作目录恢复出来（要在 send(state()) 之前定好，界面一上来就显示对）
  await adoptSessionRoot(session)

  interface LiveToolRow {
    id: string
    name: string
    summary: string
    status: 'run' | 'ok' | 'fail'
    ok?: boolean
    ms?: number
    preview?: string
    args?: unknown
    step: number
    images?: Array<{ path: string; mime?: string }>
  }
  interface LiveStepSnapshot {
    n: number
    reasoning: string
    reasoningMs?: number
    reasoningStartedAt?: number
    text: string
    textDone?: boolean
    tools: LiveToolRow[]
    verifies?: Array<{ round: number; label: string; status: 'running' | 'ok' | 'fail'; ms?: number; exitCode?: number; output?: string }>
    interjections?: Array<{ text: string; files?: Attachment[]; at?: number }>
  }
  interface LiveTurnSnapshot {
    turn: number
    userText: string
    files: Attachment[]
    startedAt: number
    step: number
    reasoning: string
    text: string
    tools: LiveToolRow[]
    steps: LiveStepSnapshot[]
    verifies: Array<{ round: number; label: string; status: 'running' | 'ok' | 'fail'; ms?: number; exitCode?: number; output?: string }>
    todo: Array<{ text: string; done: boolean }>
    memories: Array<{ id: string; text: string }>
  }
  interface ActiveRun {
    sessionId: string
    session: Session
    root: string
    agent: Agent
    memory: MemoryStore
    controller: AbortController
    promise?: Promise<void>
    stopWatchdog?: ReturnType<typeof setTimeout>
    timeline: TurnTimeline
    reasonT0: number
    turnPerf: { t0: number; deltas: number; texts: number; firstMs: number } | null
    step: number
    liveTurn: LiveTurnSnapshot | null
    insertQueue: PendingInsert[]
  }

  /** 每个正在运行的会话一份独立上下文：多个会话可以同时跑，互不串台、互不阻塞 */
  const activeRuns = new Map<string, ActiveRun>()
  let agyPath: string = typeof saved.agyPath === 'string' ? saved.agyPath.trim() : ''
  let agyAddDirs: string[] = Array.isArray(saved.agyAddDirs)
    ? saved.agyAddDirs.map((d) => String(d ?? '').trim()).filter(Boolean)
    : []
  /** 防止并发重复触发「一键安装 Codex CLI」 */
  let codexInstallPromise: Promise<void> | null = null

  // 索引悬停预览用：这一轮的回答开头（找下一条 assistant/message，碰到新的提问就停）
  const answerAfter = (forSession: Session, start: number): string => {
    for (let i = start + 1; i < forSession.events.length; i++) {
      const event = forSession.events[i]!
      if (event.kind === 'user/message') return ''
      if (event.kind === 'assistant/message') {
        const text = event.text.replace(/\s+/g, ' ').trim()
        if (text) return text.slice(0, 160)
      }
    }
    return ''
  }

  const questionPositions = (
    forSession: Session = session,
  ): Array<{ eventIndex: number; seq: number; text: string; answer: string; at: number }> =>
    forSession.events.flatMap((event, eventIndex) =>
      event.kind === 'user/message' && !event.text.startsWith('[自动验证]')
        ? [{
            eventIndex,
            seq: event.seq,
            text: event.text.replace(/\s+/g, ' ').trim().slice(0, 100),
            answer: answerAfter(forSession, eventIndex),
            at: event.at,
          }]
        : [],
    )

  /** 为某一轮运行构造独立渲染器：所有出站事件显式带上该会话 id，避免并发串台 */
  const createRunRenderer = (run: ActiveRun): Renderer => {
    const sid = run.sessionId
    const emit = (e: Record<string, unknown>): void => send({ ...e, session: sid })
    const closeThought = (): void => {
      if (!run.reasonT0) return
      const ms = Math.max(0, Date.now() - run.reasonT0)
      run.timeline.closeThought(ms)
      if (run.liveTurn) {
        const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
        if (cur) {
          cur.reasoningMs = (cur.reasoningMs ?? 0) + ms
          cur.reasoningStartedAt = undefined
        }
      }
      run.reasonT0 = 0
    }
    return {
      onTurnStart: (turn, text, files) => {
        run.turnPerf = { t0: Date.now(), deltas: 0, texts: 0, firstMs: 0 }
        lagState.busy = true
        run.step = 1
        run.liveTurn = {
          turn,
          userText: text,
          files: files ?? [],
          startedAt: run.turnPerf.t0,
          step: 1,
          reasoning: '',
          text: '',
          tools: [],
          steps: [{ n: 1, reasoning: '', text: '', tools: [] }],
          verifies: [],
          todo: [],
          memories: [],
        }
        emit({ type: 'turn-start', turn, text, files: files ?? [] })
        emit({
          type: 'index',
          historyCount: run.session.events.length,
          questions: questionPositions(run.session),
        })
      },
      onStepStart: (step) => {
        closeThought()
        run.step = step
        if (run.liveTurn) {
          run.liveTurn.step = step
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (!cur || cur.reasoning || cur.text || cur.tools.length || cur.verifies?.length || cur.interjections?.length) {
            run.liveTurn.steps.push({ n: step, reasoning: '', text: '', tools: [] })
          } else {
            cur.n = step
          }
        }
        emit({ type: 'step', step })
      },
      onText: (delta) => {
        closeThought()
        run.timeline.answer()
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.text += delta
            run.liveTurn.text = cur.text
          } else {
            run.liveTurn.text += delta
          }
        }
        if (run.turnPerf) {
          run.turnPerf.texts++
          if (!run.turnPerf.firstMs) {
            run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
            perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'text' })
          }
        }
        emit({ type: 'text', delta })
      },
      onReasoning: (delta) => {
        if (!run.reasonT0) run.reasonT0 = Date.now()
        run.timeline.reason(delta)
        if (run.liveTurn) {
          run.liveTurn.reasoning += delta
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.reasoning += delta
            if (!cur.reasoningStartedAt) cur.reasoningStartedAt = run.reasonT0
          }
        }
        if (run.turnPerf) {
          run.turnPerf.deltas++
          if (!run.turnPerf.firstMs) {
            run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
            perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'reasoning' })
          }
        }
        emit({ type: 'reasoning', delta })
      },
      onAssistantEnd: (text) => {
        closeThought()
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            if (text) cur.text = text
            cur.textDone = true
          }
          if (text) run.liveTurn.text = text
        }
        emit({ type: 'assistant-end', text })
      },
      onUsage: (usage) => {
        // 每次模型调用的耗时单独记一笔：turn 的 first_ms 只反映首字节，长会话里
        // 第 10 步卡 40s 还是在等模型，性能日志里以前看不出来。
        if (usage.ms && usage.ms > 0) {
          perf.span('llm', usage.ms, {
            model: usage.model,
            prompt: usage.prompt,
            completion: usage.completion,
            cache_read: usage.cacheRead,
          })
        }
        // 顺带把本会话累计用量一起推给界面：底栏的「缓存命中率」按累计口径算
        // （和平台账单一致），只靠 turn-end 的 usage 事件会等到这一轮结束才刷新
        const agg = sessionUsage(run.session)
        emit({
          type: 'context-usage',
          ...usage,
          totalCalls: agg.calls,
          totalPrompt: agg.prompt,
          totalCompletion: agg.completion,
          totalCacheRead: agg.cacheRead,
          totalCacheWrite: agg.cacheWrite,
          contextWindow: contextWindowFor(usage.model),
        })
      },
      onNotice: (text) => emit({ type: 'notice', text }),
      onToolStart: (call: ToolCall) => {
        closeThought()
        if (run.turnPerf && !run.turnPerf.firstMs) {
          run.turnPerf.firstMs = Date.now() - run.turnPerf.t0
          perf.span('first-delta', run.turnPerf.firstMs, { model: sessionLlmConfig(run.session).model, kind: 'tool' })
        }
        const summary = summarizeCall(call.name, call.args)
        run.timeline.toolStart(call, summary)
        if (run.liveTurn) {
          const row: LiveToolRow = {
            id: call.id,
            name: call.name,
            summary,
            status: 'run',
            args: call.args,
            step: run.liveTurn.step,
          }
          run.liveTurn.tools.push(row)
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) cur.tools.push({ ...row })
        }
        emit({ type: 'tool-start', id: call.id, name: call.name, summary, args: call.args })
      },
      onToolEnd: (call: ToolCall, result) => {
        run.timeline.toolEnd(call.id, { ok: result.ok, ms: result.ms, content: result.content })
        if (result.ms >= 5000) perf.span('slow-tool', result.ms, { tool: call.name, ok: result.ok })
        if (result.ok && (call.name === 'write' || call.name === 'edit' || call.name === 'novel_write')) {
          const rawP = (call.args as Record<string, unknown> | undefined)?.path
          const metaP = (result.meta as Record<string, unknown> | undefined)?.path
          const p = typeof rawP === 'string' && rawP.trim() ? rawP.trim() : typeof metaP === 'string' && metaP.trim() ? metaP.trim() : ''
          if (p) {
            const absP = isAbsolute(p) ? resolve(p) : resolve(opts.root, p)
            send({ type: 'file-changed', path: absP })
          }
        }
        const preview = result.content.slice(0, PREVIEW_CHARS)
        const images = result.images ?? []
        if (run.liveTurn) {
          const patch = (list: LiveToolRow[]): void => {
            for (const t of list) {
              if (t.id !== call.id) continue
              t.status = result.ok ? 'ok' : 'fail'
              t.ok = result.ok
              t.ms = result.ms
              t.preview = preview
              if (images.length) t.images = images
            }
          }
          patch(run.liveTurn.tools)
          for (const st of run.liveTurn.steps) patch(st.tools)
          const data = result.data as { items?: Array<{ text: string; done: boolean }> } | undefined
          if (call.name === 'todo_write' && Array.isArray(data?.items)) {
            run.liveTurn.todo = data.items
          }
        }
        emit({
          type: 'tool-end',
          id: call.id,
          name: call.name,
          ok: result.ok,
          ms: result.ms,
          bytes: result.content.length,
          preview,
          error: result.ok ? '' : result.content.slice(0, 500),
          data: result.data,
          images,
        })
      },
      onVerifyStart: (label, round) => {
        if (run.liveTurn) {
          const item = { round, label, status: 'running' as const }
          run.liveTurn.verifies.push({ ...item })
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.verifies = cur.verifies ?? []
            cur.verifies.push({ ...item })
          }
        }
        emit({ type: 'verify-start', label, round })
      },
      onVerifyEnd: (r, round) => {
        const out = r.output.slice(0, 3000)
        if (run.liveTurn) {
          const patchVerify = (list: LiveTurnSnapshot['verifies']): boolean => {
            const hit = list.find((v) => v.round === round && v.status === 'running')
            if (!hit) return false
            hit.label = r.label || hit.label
            hit.status = r.ok ? 'ok' : 'fail'
            hit.ms = r.ms
            hit.exitCode = r.exitCode
            hit.output = out
            return true
          }
          const doneItem = { round, label: r.label, status: (r.ok ? 'ok' : 'fail') as 'ok' | 'fail', ms: r.ms, exitCode: r.exitCode, output: out }
          if (!patchVerify(run.liveTurn.verifies)) run.liveTurn.verifies.push({ ...doneItem })
          let patchedStep = false
          for (let i = run.liveTurn.steps.length - 1; i >= 0; i--) {
            const st = run.liveTurn.steps[i]!
            if (st.verifies && patchVerify(st.verifies)) {
              patchedStep = true
              break
            }
          }
          if (!patchedStep) {
            const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
            if (cur) {
              cur.verifies = cur.verifies ?? []
              cur.verifies.push({ ...doneItem })
            }
          }
        }
        emit({
          type: 'verify-end',
          label: r.label,
          round,
          ok: r.ok,
          exitCode: r.exitCode,
          ms: r.ms,
          timedOut: r.timedOut,
          output: out,
        })
      },
      onUserInsert: (text, files) => {
        if (run.liveTurn) {
          const cur = run.liveTurn.steps[run.liveTurn.steps.length - 1]
          if (cur) {
            cur.interjections = cur.interjections ?? []
            cur.interjections.push({ text, ...(files?.length ? { files } : {}), at: Date.now() })
          }
        }
        emit({ type: 'user-insert', text, files: files ?? [] })
        emit({
          type: 'index',
          historyCount: run.session.events.length,
          questions: questionPositions(run.session),
        })
      },
    }
  }

  /** 静态记忆规则放进 systemPrompt（保持不变以利于 Prompt Cache）；具体记忆条目走 runtimeContext */
  const MEMORY_RULE_PROMPT =
    '记忆规则：每轮结束前，把值得长期记住的事实写进记忆（remember 工具，自动去重），默认就记，不要问用户要不要记。' +
    '项目约定/踩坑/决策记到默认 project；跨项目的个人通用偏好/回答风格/长期禁忌传 scope="global" 记到全局偏好。一条只写一件事，写成陈述句。'

  const formatMemoryContext = (
    projectItems: Array<{ text: string }>,
    globalItems: Array<{ text: string }> = [],
  ): string => {
    const blocks: string[] = []
    if (globalItems.length) {
      const shown = globalItems.slice(-30)
      const body = shown.map((i) => `- ${i.text}`).join('\n')
      const more = globalItems.length > shown.length ? `\n（更早的 ${globalItems.length - shown.length} 条省略）` : ''
      blocks.push(`全局个人偏好记忆（跨所有工作目录生效，共 ${globalItems.length} 条）：\n${body}${more}`)
    }
    if (projectItems.length) {
      const shown = projectItems.slice(-40)
      const body = shown.map((i) => `- ${i.text}`).join('\n')
      const more = projectItems.length > shown.length ? `\n（更早的 ${projectItems.length - shown.length} 条省略）` : ''
      blocks.push(`当前工作目录已有的记忆（${projectItems.length} 条）：\n${body}${more}`)
    }
    return blocks.join('\n\n')
  }

  /** 已启用技能的使用要点进 runtimeContext（声明式定义见 core/skills.ts） */
  const skillsContext = (rootDir: string): string => formatSkillsContext(skillStates, { root: rootDir })

  const asker = new HostAsker(send)

  /**
   * 供应商列表的运行时视图与当前默认供应商 id（启动值来自 config.json）。
   * 声明在 buildAgent 之前，确保首轮构造 session 级 LLM 客户端时可直接按会话 meta 解析供应商。
   */
  let providerList: Provider[] = savedProviders
  let activeId = savedActive

  /** 解析指定会话生效的供应商 / 模型 / 思考等级：优先会话自身设置，缺省回退全局默认 */
  const sessionLlmConfig = (forSession: Session = session): {
    provider: Provider | undefined
    providerId: string
    model: string
    baseURL: string
    apiKey: string
    reasoning: ReasoningEffort
    contextWindow: number | null
  } => {
    const sm = forSession?.meta ?? {}
    const wantPid = (sm.providerId ?? '').trim()
    const wantModel = (sm.model ?? '').trim()
    let provider = wantPid ? providerList.find((p) => p.id === wantPid) : undefined
    if (!provider && wantModel) {
      const globalActive = providerList.find((p) => p.id === activeId)
      if (globalActive && (globalActive.model === wantModel || globalActive.models?.includes(wantModel))) {
        provider = globalActive
      } else {
        provider = providerList.find((p) => p.model === wantModel || p.models?.includes(wantModel)) ?? globalActive
      }
    }
    if (!provider) provider = providerList.find((p) => p.id === activeId)
    const providerId = provider?.id ?? activeId
    const model = wantModel || provider?.model || opts.model
    const baseURL = provider?.baseURL ?? opts.baseURL
    const apiKey = provider?.apiKey ?? opts.apiKey
    const effReasoning: ReasoningEffort =
      sm.reasoning === 'auto' || sm.reasoning === 'low' || sm.reasoning === 'medium' || sm.reasoning === 'high'
        ? sm.reasoning
        : reasoning
    return {
      provider,
      providerId,
      model,
      baseURL,
      apiKey,
      reasoning: effReasoning,
      contextWindow: contextWindowOf(provider, model) ?? null,
    }
  }

  /** 为指定会话构造独立 LLM 客户端：避免多会话并发或切换模型时互相串台 */
  const createSessionLlm = (forSession: Session): OpenAiClient => {
    const eff = sessionLlmConfig(forSession)
    registerSecret(eff.apiKey)
    return new OpenAiClient({
      baseURL: eff.baseURL,
      apiKey: eff.apiKey,
      model: eff.model,
      api: eff.provider?.api,
      extraBody: reasoningExtraBody(eff.reasoning),
      ...opts.llmTimeouts,
    })
  }

  const buildAgent = async (
    forSession: Session = session,
    overrides?: {
      memory?: MemoryStore
      tools?: ReturnType<typeof createDefaultTools>
      renderer?: Renderer
      signal?: AbortSignal
      insertQueue?: PendingInsert[]
      /** 子代理：审批一律自动放行，不弹界面审批卡 */
      noApproval?: boolean
      /** 覆盖策略（子代理强制 read-only，防止绕过审批） */
      policy?: Policy
      /** 覆盖单轮步数上限（子代理按自己的 max_steps 走，不继承 host 的 opts.maxSteps） */
      maxSteps?: number
    },
  ): Promise<Agent> => {
    const sid = forSession.id
    const sessRoot = rootOf(forSession)
    const curMemory = overrides?.memory ?? (sessRoot === opts.root ? memory : new MemoryStore(opts.dataDir, sessRoot))
    const curTools =
      overrides?.tools ??
      (sessRoot === opts.root
        ? tools
        : createDefaultTools({ root: sessRoot, dataDir: opts.dataDir, memory: curMemory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent }))
    const sessBroker = overrides?.noApproval ? new ApprovalBroker('allow') : new ApprovalBroker('ask', approver.forSession(sid))
    const sessLlm = createSessionLlm(forSession)
    return new Agent({
      session: forSession,
      llm: sessLlm,
      tools: curTools,
      policy: overrides?.policy ?? policyOf(forSession),
      broker: sessBroker,
      checkpoints,
      audit,
      dataDir: opts.dataDir,
      renderer: overrides?.renderer,
      maxSteps: overrides?.maxSteps ?? opts.maxSteps,
      verify: opts.noVerify ? null : opts.verify === '' ? undefined : { label: opts.verify },
      systemPrompt: MEMORY_RULE_PROMPT,
      runtimeContext: async () =>
        [
          formatMemoryContext(await curMemory.all(), await globalMemory.all()),
          skillsContext(sessRoot),
          mcpManager.describeForContext(),
        ]
          .filter(Boolean)
          .join('\n\n'),
      ask: (req) => asker.ask(req, sid),
      signal: overrides?.signal,
      // 关掉看图时，截图只给路径、不读 base64
      vision: opts.vision,
      insertQueue: overrides?.insertQueue,
      contextWindow: () => contextWindowFor(sessLlm.cfg.model),
    })
  }

  let agent = await buildAgent()

  /** 最后一轮有没有收尾（进程被杀/崩掉时 turn/start 后面就不会有 turn/end 了） */
  const unfinishedTurn = (): boolean => {
    let open = false
    for (const ev of session.events) {
      if (ev.kind === 'turn/start') open = true
      else if (ev.kind === 'turn/end') open = false
    }
    return open
  }

  /**
   * 把一家供应商设为「当前生效」：客户端 cfg 与 opts 一起改。
   *
   * 为什么不是给每轮传参：llm 是共享对象，中途切换要立刻影响下一轮；
   * 而正在跑的那一轮已经发出的请求不受影响（这符合直觉：改设置不该动已在飞的回答）。
   */
  const applyProvider = (p: Provider | undefined): void => {
    // 列表被清空时保留原来那套（老配置的顶层字段仍可用），不要把人打到没端点的状态
    if (!p) return
    activeId = p.id
    opts.baseURL = p.baseURL
    opts.apiKey = p.apiKey
    opts.model = p.model
    llm.cfg.baseURL = p.baseURL
    llm.cfg.apiKey = p.apiKey
    llm.cfg.model = p.model
    llm.cfg.api = p.api
    registerSecret(p.apiKey)
  }

  /** 给界面看的供应商：Key 只出门牌号，不让整个 key 走 IPC 落到前端内存里 */
  const publicProvider = (p: Provider): Record<string, unknown> => ({
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    model: p.model,
    api: p.api ?? '',
    contextWindow: p.contextWindow ?? null,
    modelContextWindows: p.modelContextWindows ?? null,
    // 这家的模型列表：没拉取过时用当前 model 兜底，菜单总能有东西可列
    models: modelsOf(p),
    apiKeyMasked: maskKey(p.apiKey),
    hasKey: Boolean(p.apiKey),
  })

  const state = (): Record<string, unknown> => {
    const curRun = activeRuns.get(session.id)
    const runningSessions = [...activeRuns.keys()]
    const primaryRunning = curRun ? session.id : (runningSessions[0] ?? null)
    const primaryStep = curRun ? curRun.step : (primaryRunning ? (activeRuns.get(primaryRunning)?.step ?? 0) : 0)
    const eff = sessionLlmConfig(session)
    return {
      type: 'ready',
      version: APP_VERSION,
      nodeVersion: process.version,
      session: session.id,
      title: session.title(),
      cwd: opts.root,
      mode: policy.mode,
      model: eff.model,
      baseURL: eff.baseURL,
      apiKeyMasked: maskKey(eff.apiKey),
      hasKey: Boolean(eff.apiKey),
      maxSteps: opts.maxSteps,
      verify: opts.verify,
      vision: opts.vision,
      // 思考等级：按当前会话独立生效（缺省沿用全局默认）
      reasoning: eff.reasoning,
      // 供应商列表：界面上的下拉/列表按它画；Key 只给门牌号
      providers: providerList.map(publicProvider),
      activeProvider: eff.providerId,
      usage: sessionUsage(),
      contextWindow: eff.contextWindow ?? contextWindowFor(sessionUsage().latestModel),
      historyCount: session.events.length,
      questions: questionPositions(),
      // 轮区间：界面先画轮摘要行，滚到跟前再展开细节（不把上千条事件一次建完）
      outline: session.outline(),
      // 工具调用日志目录：界面上「设置」里直接显示出来，方便按日志改
      logsDir: audit.logsDir,
      // 所有正在跑的会话列表 + 兼容旧字段 runningSession/runningStep
      runningSessions,
      runningSession: primaryRunning,
      runningStep: primaryStep,
      runningTurn: curRun ? curRun.liveTurn : null,
      // 上一次进程退出时这一轮没跑完：界面上如实标出来，别看着像正常结束
      // 正在跑的这一轮本来就没闭合，不算「没跑完」——切回正在跑的会话时别多一条黄字吓人
      unfinished: curRun ? false : unfinishedTurn(),
      // 切回正在跑的会话时，挂着的审批/提问要重新画出来，否则看着在跑却没法继续
      pendingApproval: approver.lastFor(session.id) ?? null,
      pendingQuestion: asker.lastFor(session.id) ?? null,
      // 后台作业快照：界面上一条作业条，能看状态/终止
      jobs: jobManager.summaries(session.id),
      update: { ...updateState },
    }
  }

  // 本会话的用量（audit.cost() 是全库累计，界面上看着会误导）
  const sessionUsage = (forSession: Session = session): {
    calls: number; prompt: number; completion: number; cacheRead: number; cacheWrite: number
    latestPrompt: number; latestCacheRead: number; latestModel: string
  } => {
    let calls = 0
    let prompt = 0
    let completion = 0
    let cacheRead = 0
    let cacheWrite = 0
    let latestPrompt = 0
    let latestCacheRead = 0
    let latestModel = ''
    let lastUsageSeq = 0
    let lastCompactionSeq = 0
    for (const e of forSession.events) {
      if (e.kind === 'compaction/summary' || e.kind === 'compaction/prune') {
        lastCompactionSeq = Math.max(lastCompactionSeq, e.seq)
        // 生成摘要那次模型调用也算用量（它不体现在 llm/usage 里）；
        // 但不更新 latestPrompt/latestCacheRead——压缩后「本次调用」应是压缩后的估算占用
        if (e.kind === 'compaction/summary' && e.usage) {
          calls++
          prompt += e.usage.prompt
          completion += e.usage.completion
          cacheRead += e.usage.cacheRead
          cacheWrite += e.usage.cacheWrite ?? 0
        }
        continue
      }
      if (e.kind !== 'llm/usage') continue
      calls++
      prompt += e.prompt
      completion += e.completion
      cacheRead += e.cacheRead
      cacheWrite += e.cacheWrite ?? 0
      latestPrompt = e.prompt
      latestCacheRead = e.cacheRead
      latestModel = e.model
      lastUsageSeq = e.seq
    }
    // 压缩/剪枝发生在最新 llm/usage 之后时，用压缩后的投影上下文估算最新占用，让底栏进度条立刻刷新
    if (lastCompactionSeq > lastUsageSeq) {
      if (forSession === session && agent) {
        latestPrompt = agent.estimateCurrentContextTokens()
      } else {
        latestPrompt =
          estimateMessagesTokens(forSession.deriveMessages({ vision: opts.vision })) +
          estimateTextTokens(JSON.stringify(tools.schemas())) +
          600
      }
      latestCacheRead = 0
    }
    return { calls, prompt, completion, cacheRead, cacheWrite, latestPrompt, latestCacheRead, latestModel }
  }

  const contextWindowFor = (model: string): number | null => {
    const active = providerList.find((p) => p.id === activeId)
    let provider = active
    if (model && !(active && (active.model === model || active.models?.includes(model)))) {
      // 模型名不在当前这家（比如命令行 --model 指定了别家的模型）：按名字去找那家
      provider = providerList.find((p) => p.model === model || p.models?.includes(model)) ?? active
    }
    return contextWindowOf(provider, model) ?? null
  }

  send(state())
  hostReady = true
  if (updateState.mode !== 'manual' && !process.env.PL_NO_AUTO_UPDATE) {
    const t = setTimeout(() => {
      void runUpdateCheck(false)
    }, 4000)
    t.unref()
  }
  perf.point('ready', { ms: Date.now() - bootT0, events: session.events.length, tools: tools.all().length })
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    // 后台异步连接已配置的 MCP 服务，避免阻塞主窗口首屏渲染
    void mcpManager.sync(mcpServers).catch(() => {})
  }

  // 把「文字 + 本地文件」整理成一条要落进会话的用户消息：
  // 附件先入库（拷进数据目录），文本类内联，图片留给 deriveMessages 按需读成 base64。
  // 正着一轮（task）和插队（insert）共用，插话带附件才不会有第二套逻辑。
  const prepare = async (
    text: string,
    paths: string[],
    forSession: Session = session,
  ): Promise<{ text: string; files?: Attachment[] }> => {
    if (!paths.length) return { text }
    const ing = await ingestFiles(opts.dataDir, forSession.id, paths, { vision: opts.vision })
    if (ing.attachments.length) return { text: `${text}\n\n${ing.text}`, files: ing.attachments }
    // 拷贝失败/被删就让模型知道，而不是静默少一个文件
    return { text: `${text}\n\n[附件] 指定的 ${paths.length} 个文件都没读到（可能已被删除或没有权限）` }
  }

  /**
   * 为指定会话开启一轮：不同会话可以同时并发运行；同一会话内同时只允许一轮在跑。
   * 同步占坑 activeRuns，避免连点两次发送在 prepare() 期间竞态重入。
   */
  const startTurn = (targetSession: Session, text: string, paths: string[]): void => {
    const sid = targetSession.id
    if (activeRuns.has(sid)) {
      send({
        type: 'error',
        session: sid,
        message: '当前会话上一轮还没结束：可以直接发消息插话，或点停止',
        runningSession: sid,
      })
      return
    }
    // 一家供应商都没配过才拦：有的端点（本地 llama.cpp、免鉴权网关）根本不需要 Key，
    // 那时 baseURL 要填、apiKey 可以空，不能因为缺 Key 就不让人开跑
    if (!opts.apiKey && providerList.length === 0) {
      send({
        type: 'error',
        message: '还没配置模型：点右上角的设置，填端点地址（端点不校验鉴权时 API Key 可以留空）',
        needsSetup: true,
      })
      return
    }

    const t0 = Date.now()
    const sessRoot = rootOf(targetSession)
    const turnMemory = sessRoot === opts.root ? memory : new MemoryStore(opts.dataDir, sessRoot)
    const turnTools =
      sessRoot === opts.root
        ? tools
        : createDefaultTools({ root: sessRoot, dataDir: opts.dataDir, memory: turnMemory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent })
    const runController = new AbortController()
    const run: ActiveRun = {
      sessionId: sid,
      session: targetSession,
      root: sessRoot,
      agent: undefined as unknown as Agent,
      memory: turnMemory,
      controller: runController,
      timeline: new TurnTimeline(t0),
      reasonT0: 0,
      turnPerf: null,
      step: 0,
      liveTurn: null,
      insertQueue: [],
    }
    activeRuns.set(sid, run)
    lagState.busy = true

    const execPromise = (async (): Promise<void> => {
      let turnAgent: Agent | null = null
      try {
        const turnRenderer = createRunRenderer(run)
        const eff = sessionLlmConfig(targetSession)
        const apiStyle = resolveApiStyle(eff.baseURL, eff.provider?.api)
        const externalRunner = findTurnRunner(apiStyle)
        turnAgent = externalRunner
          ? null
          : await buildAgent(targetSession, {
              memory: turnMemory,
              tools: turnTools,
              renderer: turnRenderer,
              signal: runController.signal,
              insertQueue: run.insertQueue,
            })
        if (turnAgent) run.agent = turnAgent
        const prepared = await prepare(text, paths, targetSession)
        const r = externalRunner
          ? await externalRunner.runTurn(
              {
                dataDir: opts.dataDir,
                cwd: sessRoot,
                session: targetSession,
                audit,
                mode: policyOf(targetSession).mode,
                model: eff.model,
                baseURL: eff.baseURL,
                apiKey: eff.apiKey,
                reasoning: eff.reasoning,
                vision: opts.vision,
                customPath: agyPath || undefined,
                addDirs: agyAddDirs,
                requestSecs: Math.round((llm.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs) / 1000),
                idleSecs: Math.round((llm.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs) / 1000),
                renderer: turnRenderer,
                approver: approver.forSession(sid),
                insertQueue: run.insertQueue,
                signal: runController.signal,
              },
              prepared.text,
              prepared.files,
            )
          : await turnAgent!.runTurn(prepared.text, prepared.files)
        // 本轮记下的记忆：按时间戳挑出这一轮新写的，落进会话事件（历史回放要用）
        try {
          const [projAll, globAll] = await Promise.all([turnMemory.all(), globalMemory.all()])
          const fresh = [...projAll, ...globAll].filter((m) => m.at >= t0 - 1)
          if (fresh.length) {
            const items = fresh.map((m) => ({ id: m.id, text: m.text, at: m.at }))
            await targetSession.append({ kind: 'memory/saved', items })
            if (run.liveTurn) run.liveTurn.memories.push(...items.map((m) => ({ id: m.id, text: m.text })))
            send({ type: 'memory-saved', session: sid, items })
          }
        } catch (e) {
          send({ type: 'error', session: sid, message: `记忆收尾失败：${(e as Error).message}` })
        }
        if (run.turnPerf) {
          perf.span('turn', Date.now() - run.turnPerf.t0, {
            reason: r.reason,
            first_ms: run.turnPerf.firstMs,
            deltas: run.turnPerf.deltas,
            texts: run.turnPerf.texts,
            steps: run.step,
          })
          run.turnPerf = null
        }
        // 只有「还是这一轮」才发 turn-end：兜底强制收尾后同会话可能已发起新一轮，
        // 旧 run 迟到的 turn-end 会把新一轮的运行态清掉
        if (activeRuns.get(sid) === run) {
          send({
            type: 'turn-end',
            session: sid,
            reason: r.reason,
            ms: Date.now() - t0,
            text: r.text,
            stats: run.timeline.stats(),
          })
        }
      } catch (e) {
        if (run.turnPerf) {
          perf.span('turn', Date.now() - run.turnPerf.t0, {
            reason: 'error',
            first_ms: run.turnPerf.firstMs,
            deltas: run.turnPerf.deltas,
            error: (e as Error).message.slice(0, 200),
          })
          run.turnPerf = null
        }
        if (activeRuns.get(sid) === run) {
          const errMsg = (e as Error).message
          send({ type: 'error', session: sid, message: errMsg })
          send({
            type: 'turn-end',
            session: sid,
            reason: 'error',
            error: errMsg,
            ms: Date.now() - t0,
            text: '',
            stats: run.timeline.stats(),
          })
        }
      } finally {
        // 只有「还是这一轮」才清状态：兜底强制收尾后同会话可能已发起新一轮
        if (activeRuns.get(sid) === run) {
          if (run.stopWatchdog) {
            clearTimeout(run.stopWatchdog)
            run.stopWatchdog = undefined
          }
          if (turnAgent) turnAgent.signal = undefined
          const usage = sessionUsage(targetSession)
          send({ type: 'usage', session: sid, ...usage, contextWindow: contextWindowFor(usage.latestModel) })
          activeRuns.delete(sid)
          lagState.busy = activeRuns.size > 0
        }
      }
    })()

    run.promise = execPromise
  }

  /**
   * 切目录 / 删会话之前，只停掉指定会话正在跑的那一轮，不影响其他并发会话。
   * 返回 false 表示没停下来（有工具不响应中断）。
   */
  const stopSessionTurn = async (sid: string): Promise<boolean> => {
    const run = activeRuns.get(sid)
    if (!run) return true
    run.controller.abort()
    approver.rejectSession(sid)
    asker.rejectSession(sid)
    const c = run.promise
    if (c) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cap = new Promise<void>((ok) => {
        timer = setTimeout(ok, 5000)
      })
      try {
        await Promise.race([c.catch(() => {}), cap])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return !activeRuns.has(sid)
  }

  // 紧急控制命令绕过串行队列立即执行，防止 stopSessionTurn / Session.open / rebuild-readmodel 等长耗时操作阻塞 stdin
  const FAST_CMDS = new Set([
    'abort', 'approve', 'answer', 'job-kill', 'job-clear', 'ping',
    'fs-tree', 'fs-read', 'tts-speak', 'tts-status', 'tts-install',
    'book-list', 'book-import', 'book-chapter', 'book-delete',
    'agy-status', 'agy-usage', 'agy-models', 'agy-login', 'agy-conversations', 'agy-server', 'agy-add-dirs', 'agy-path',
  ])
  const handleCommand = async (cmd: Record<string, unknown>): Promise<void> => {
    switch (cmd.cmd) {
      case 'task': {
        const text = String(cmd.text ?? '').trim()
        const paths = Array.isArray(cmd.files) ? (cmd.files as unknown[]).filter((x): x is string => typeof x === 'string') : []
        const wantSid = typeof cmd.session === 'string' ? cmd.session.trim() : ''
        // 关键：不能 await 整轮执行 —— 否则执行期间读不到 stdin，approve/abort 与其他会话的 task 都进不来
        if (text || paths.length) {
          let target = session
          if (wantSid && wantSid !== session.id) {
            const existing = activeRuns.get(wantSid)
            if (existing) {
              target = existing.session
            } else {
              try {
                target = await Session.open(opts.dataDir, wantSid)
                attachReadModel(target)
              } catch {
                send({ type: 'error', session: wantSid, message: `找不到目标会话：${wantSid}` })
                break
              }
            }
          }
          startTurn(target, text, paths)
        }
        break
      }
      // 插队：当前会话还在跑时，将这句话排入本轮插话队列，由循环在步骤边界落盘（防止与在途 LLM/工具因果倒置）；
      // 若目标会话没在跑，等同于在目标会话正常发一轮
      case 'insert': {
        const text = String(cmd.text ?? '').trim()
        const paths = Array.isArray(cmd.files) ? (cmd.files as unknown[]).filter((x): x is string => typeof x === 'string') : []
        if (!text && !paths.length) break
        const wantSid = typeof cmd.session === 'string' ? cmd.session.trim() : ''
        const targetId = wantSid || session.id
        const active = activeRuns.get(targetId)
        if (active) {
          // 附件照样先入库再排队：图片会被 deriveMessages 读成 base64，文本类内联，
          // 所以插话带图和带文件跟正常发一轮是同一套处理
          const target = active.session
          const p = await prepare(text, paths, target)
          const display = text || p.text
          active.insertQueue.push({
            text: p.text,
            displayText: display,
            ...(p.files?.length ? { files: p.files } : {}),
            at: Date.now(),
          })
          const n = p.files?.length ?? 0
          send({
            type: 'notice',
            session: target.id,
            text: n ? `已插话（带 ${n} 个附件）：当前步骤完成后模型立即看到` : '已插话：当前步骤完成后模型立即看到',
          })
        } else {
          // 目标会话没在跑（即使别的会话在跑）就等同于在目标会话正常发一轮
          let target = session
          if (wantSid && wantSid !== session.id) {
            try {
              target = await Session.open(opts.dataDir, wantSid)
              attachReadModel(target)
            } catch {
              send({ type: 'error', session: wantSid, message: `找不到目标会话：${wantSid}` })
              break
            }
          }
          startTurn(target, text, paths)
        }
        break
      }
      case 'list-models': {
        handleListModels(cmd, {
          dataDir: opts.dataDir,
          defaultBaseURL: opts.baseURL,
          defaultApiKey: opts.apiKey,
          providerList,
          activeId,
          publicProvider,
          send,
        })
        break
      }
      case 'approve': {
        // 界面发 decision（allowed-once / denied）；老版本发 allowed:true/false，两种都认
        const dec: Decision =
          cmd.decision === 'allowed-once' || cmd.allowed === true
            ? 'allowed-once'
            : cmd.decision === 'allowed-session'
              ? 'allowed-session'
              : 'denied'
        approver.decide(String(cmd.reqId ?? ''), dec)
        break
      }
      case 'abort': {
        // 按目标会话精确停止，绝不波及其他并发会话
        const want = String(cmd.session ?? '').trim()
        const targetId = want || session.id
        const active = activeRuns.get(targetId) ?? (!want && activeRuns.size === 1 ? [...activeRuns.values()][0] : undefined)
        if (!active) {
          if (activeRuns.size > 0) {
            send({ type: 'error', message: '当前会话没有在跑的轮次（另一个会话在跑，切回去再停）' })
          }
          break
        }
        active.controller.abort()
        approver.rejectSession(active.sessionId)
        asker.rejectSession(active.sessionId)
        // 连点两下停止：只回一句，别再造一颗兜底定时器
        if (active.stopWatchdog) {
          send({ type: 'notice', text: '正在中断中，等这一轮退出' })
          break
        }
        send({ type: 'notice', text: '已中断当前轮' })
        // 兜底：有工具不响应中断（长命令、挂着子进程树）时，20 秒后强制解锁该会话，
        // 不让「点了停止」永远停在「执行中」
        const sid = active.sessionId
        active.stopWatchdog = setTimeout(() => {
          active.stopWatchdog = undefined
          if (activeRuns.get(sid) !== active) return
          activeRuns.delete(sid)
          lagState.busy = activeRuns.size > 0
          send({ type: 'notice', text: '这一轮 20 秒还没有退出（有工具不响应中断），已强制结束并解锁界面' })
          send({ type: 'turn-end', session: sid, reason: 'cancelled', ms: 0, text: '', stats: active.timeline.stats() })
        }, 20_000)
        active.stopWatchdog.unref?.()
        break
      }
      case 'job-kill': {
        // 界面作业条上的「终止」：与 job_kill 工具同一套（杀整棵进程树），结果推一次快照
        const id = String(cmd.job ?? cmd.id ?? '').trim()
        const r = jobManager.kill(id)
        send({ type: 'notice', text: r.message })
        send({ type: 'jobs', jobs: jobManager.summaries(session.id) })
        break
      }
      case 'job-clear': {
        // 界面作业条上的「清除」/ 单条关闭：只摘掉已结束的作业，运行中的要先用终止
        const ids = Array.isArray(cmd.ids)
          ? (cmd.ids as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
          : undefined
        const n = await jobManager.clear(session.id, ids && ids.length ? ids : undefined)
        send({ type: 'jobs', jobs: jobManager.summaries(session.id) })
        if (n > 0 && ids && ids.length) send({ type: 'notice', text: `已清除 ${n} 个已结束的后台作业` })
        break
      }
      case 'answer': {
        // ask 工具的答复：value 是用户点中的选项原文，null = 跳过
        const value = typeof cmd.value === 'string' && cmd.value ? cmd.value : null
        asker.answer(String(cmd.reqId ?? ''), value)
        break
      }
      case 'set-reasoning': {
        // 思考等级：只对当前会话生效、不改全局默认，也不打断正在跑的那一轮
        const want = String(cmd.reasoning ?? '').trim()
        if (!(REASONING_LEVELS as readonly string[]).includes(want)) {
          send({ type: 'error', message: `未知思考等级：${want}（可选 auto / low / medium / high）` })
          break
        }
        const level = want as ReasoningEffort
        session.meta = { ...session.meta, reasoning: level }
        try {
          session.meta = await Session.setMeta(opts.dataDir, session.id, { reasoning: level })
        } catch (e: unknown) {
          send({ type: 'notice', level: 'warn', message: `思考等级已生效，但没能存进本对话配置：${String(e)}` })
        }
        agent = await buildAgent(session)
        // 事件名不能叫 reasoning：那个名字已经被"思考流增量"占了（store 里同名 case 会撞车）
        send({ type: 'reasoning-level', session: session.id, reasoning: level })
        break
      }
      case 'mode': {
        const m = String(cmd.mode ?? '') as Mode
        if (['read-only', 'guarded', 'full'].includes(m)) {
          setModeAll(m)
          // 界面里切的档要留住：不然关掉重开又回到 guarded，用户每一步还在被问
          void saveSettings(opts.dataDir, { mode: m }).catch(() => {})
          send({ type: 'mode', mode: m })
        } else send({ type: 'error', message: `未知权限档：${m}` })
        break
      }
      case 'model': {
        // 只切换当前对话的模型，不影响其他对话与全局默认配置
        const m = String(cmd.model ?? '').trim()
        if (m) {
          session.meta = { ...session.meta, model: m }
          try {
            session.meta = await Session.setMeta(opts.dataDir, session.id, { model: m })
          } catch {
            /* 落盘失败仍保留内存态 */
          }
          agent = await buildAgent(session)
          const eff = sessionLlmConfig(session)
          send({ type: 'model', session: session.id, model: eff.model, providerId: eff.providerId, contextWindow: eff.contextWindow })
        }
        break
      }
      case 'use-model': {
        // 底部模型菜单选中的「某一家的某个模型」：只对当前会话生效，不改全局默认、不影响其他对话
        const wantPid = String(cmd.providerId ?? '').trim()
        const wantModel = String(cmd.model ?? '').trim()
        if (!wantModel) {
          send({ type: 'error', message: '没有指定模型' })
          break
        }
        const curEff = sessionLlmConfig(session)
        const target = wantPid
          ? providerList.find((p) => p.id === wantPid)
          : providerList.find((p) => p.id === curEff.providerId) ?? providerList.find((p) => p.id === activeId)
        if (!target) {
          send({ type: 'error', message: '找不到这个供应商（可能在设置里被删了），重开一下模型菜单' })
          break
        }
        // 只写当前会话的 meta.json，不覆盖全局 config.json 与其他会话的模型
        session.meta = { ...session.meta, providerId: target.id, model: wantModel }
        try {
          session.meta = await Session.setMeta(opts.dataDir, session.id, { providerId: target.id, model: wantModel })
        } catch (e) {
          send({ type: 'error', message: `本对话模型已切换，但没写进磁盘：${(e as Error).message}` })
        }
        agent = await buildAgent(session)
        send({
          type: 'model',
          session: session.id,
          model: wantModel,
          providerId: target.id,
          providerName: target.name || target.baseURL,
          contextWindow: contextWindowOf(target, wantModel) ?? null,
        })
        break
      }
      case 'provider-use': {
        const p = providerList.find((x) => x.id === String(cmd.id ?? ''))
        if (!p) { send({ type: 'error', message: '找不到这家供应商' }); break }
        applyProvider(p)
        try {
          await saveSettings(opts.dataDir, { providers: providerList, activeProvider: p.id, baseURL: p.baseURL, apiKey: p.apiKey, model: p.model })
          agent = await buildAgent()
          send({
            type: 'config',
            reasoning,
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            providers: providerList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) { send({ type: 'error', message: `切换供应商失败：${(e as Error).message}` }) }
        break
      }
      case 'codex-status': {
        void (async () => {
          const st = await detectCodexCli(opts.dataDir)
          send({
            type: 'codex-status',
            installed: st.installed,
            version: st.version,
            source: st.source,
            path: st.path,
            installing: Boolean(codexInstallPromise),
          })
        })()
        break
      }
      case 'codex-install': {
        if (codexInstallPromise) {
          send({ type: 'codex-status', installing: true, progress: '正在安装 Codex CLI，请稍候…' })
          break
        }
        send({ type: 'codex-status', installing: true, progress: '正在准备下载安装 @openai/codex…' })
        codexInstallPromise = (async () => {
          try {
            const st = await installCodexCli(opts.dataDir, {
              onProgress: (progress) => send({ type: 'codex-status', installing: true, progress }),
            })
            send({
              type: 'codex-status',
              installed: st.installed,
              version: st.version,
              source: st.source,
              path: st.path,
              installing: false,
              justInstalled: true,
            })
          } catch (e) {
            const cur = await detectCodexCli(opts.dataDir).catch(() => ({
              installed: false,
              version: '',
              source: '' as const,
              path: '',
            }))
            send({
              type: 'codex-status',
              installed: cur.installed,
              version: cur.version,
              source: cur.source,
              path: cur.path,
              installing: false,
              error: (e as Error).message,
            })
          } finally {
            codexInstallPromise = null
          }
        })()
        break
      }
      case 'agy-status':
      case 'agy-usage':
      case 'agy-models':
      case 'agy-login':
      case 'agy-conversations':
      case 'agy-server': {
        await handleAgyCommand(cmd, send, { addDirs: agyAddDirs, agyPath })
        break
      }
      case 'agy-path': {
        const nextPath = typeof cmd.path === 'string' ? cmd.path.trim() : ''
        agyPath = nextPath
        try {
          await saveSettings(opts.dataDir, { agyPath: nextPath })
          send({ type: 'agy-path', ok: true, agyPath })
        } catch (e) {
          send({ type: 'agy-path', ok: false, agyPath, error: (e as Error).message })
        }
        break
      }
      case 'agy-add-dirs': {
        const rawDirs = Array.isArray(cmd.dirs) ? (cmd.dirs as unknown[]) : []
        const seen = new Set<string>()
        const next: string[] = []
        for (const item of rawDirs) {
          const s = String(item ?? '').trim()
          if (!s) continue
          const k = process.platform === 'win32' ? s.toLowerCase() : s
          if (seen.has(k)) continue
          seen.add(k)
          next.push(s)
        }
        agyAddDirs = next.slice(0, 12)
        try {
          const cur = await loadSettings(opts.dataDir)
          await saveSettings(opts.dataDir, { ...cur, agyAddDirs })
          send({ type: 'agy-add-dirs', ok: true, addDirs: agyAddDirs })
        } catch (e) {
          send({ type: 'agy-add-dirs', ok: false, addDirs: agyAddDirs, error: (e as Error).message })
        }
        break
      }
      case 'agy-resume-conv': {
        const convId = String(cmd.conversationId ?? '').trim()
        const title = String(cmd.title ?? '').trim()
        const providerId = String(cmd.providerId ?? '').trim()
        const model = String(cmd.model ?? '').trim()
        if (!convId) break
        session = await Session.create(opts.dataDir, meta())
        const patch = {
          cwd: opts.root,
          agyConversationId: convId,
          ...(title ? { title: `[AGY] ${title}` } : {}),
          ...(providerId ? { providerId } : {}),
          ...(model ? { model } : {}),
        }
        await Session.setMeta(opts.dataDir, session.id, patch)
        Object.assign(session.meta, patch)
        attachReadModel(session)
        let replayedTurns = 0
        let replayErr = ''
        try {
          const rep = await replayAgyConversation({
            conversationId: convId,
            cwd: opts.root,
            session,
            customPath: agyPath || undefined,
            timeoutMs: 20_000,
          })
          replayedTurns = rep.turns
          if (!title && rep.title) {
            const nextTitle = `[AGY] ${rep.title}`
            await Session.setMeta(opts.dataDir, session.id, { title: nextTitle })
            session.meta.title = nextTitle
          }
          await session.flushIndex().catch(() => {})
        } catch (e) {
          replayErr = (e as Error).message
        }
        agent = await buildAgent()
        send(state())
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
        send({
          type: 'notice',
          text:
            replayedTurns > 0
              ? `已续接 Antigravity 会话 ${convId.slice(0, 8)}…，已回放 ${replayedTurns} 轮历史消息`
              : replayErr
                ? `已关联 Antigravity 会话 ${convId.slice(0, 8)}…（历史回放失败：${replayErr}），可直接继续对话`
                : `已关联 Antigravity 会话 ${convId.slice(0, 8)}…，直接发送消息即可继续对话`,
        })
        break
      }
      case 'provider-add': {
        const requestId = typeof cmd.requestId === 'number' ? cmd.requestId : undefined
        const silent = cmd.silent === true
        const url = String(cmd.baseURL ?? '').trim()
        if (!url) { send({ type: 'error', message: '端点地址不能为空' }); break }
        const rawModels = Array.isArray(cmd.models)
          ? cmd.models.map((x) => String(x ?? '').trim()).filter(Boolean)
          : []
        const dedupModels = rawModels.filter((m, idx) => rawModels.indexOf(m) === idx)
        const p: Provider = {
          id: `p-${Date.now().toString(36)}`,
          name: String(cmd.name ?? '').trim(),
          baseURL: url,
          apiKey: String(cmd.apiKey ?? '').trim(),
          model: String(cmd.model ?? '').trim() || dedupModels[0] || 'deepseek-chat',
          ...(cmd.api === 'openai' || cmd.api === 'openai-responses' || cmd.api === 'anthropic' || cmd.api === 'codex-cli' || cmd.api === 'agy-cli'
            ? { api: cmd.api }
            : {}),
        }
        if (dedupModels.length) p.models = modelsOf({ ...p, models: dedupModels })
        const cw = Number(cmd.contextWindow)
        if (Number.isSafeInteger(cw) && cw > 0) p.contextWindow = cw
        if (Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')) {
          const overrides = cleanContextOverrides(cmd.modelContextWindows)
          if (overrides) p.modelContextWindows = overrides
        }
        providerList = [...providerList, p]
        registerSecret(p.apiKey)
        applyProvider(p)
        if (typeof cmd.verify === 'string') opts.verify = cmd.verify.trim()
        if (typeof cmd.vision === 'boolean') opts.vision = cmd.vision
        const logsDirInput = typeof cmd.logsDir === 'string' ? cmd.logsDir.trim() : undefined
        try {
          await saveSettings(opts.dataDir, {
            providers: providerList,
            activeProvider: p.id,
            baseURL: p.baseURL,
            apiKey: p.apiKey,
            model: p.model,
            ...(typeof cmd.verify === 'string' ? { verify: opts.verify } : {}),
            ...(typeof cmd.vision === 'boolean' ? { vision: opts.vision } : {}),
            ...(logsDirInput !== undefined ? { logsDir: logsDirInput } : {}),
          })
          if (logsDirInput !== undefined) opts.logsDir = logsDirInput
          agent = await buildAgent()
          send({
            type: 'config',
            ...(requestId !== undefined ? { requestId } : {}),
            ...(silent ? { silent: true } : {}),
            reasoning,
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            logsDir: logsDirInput !== undefined ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            providers: providerList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) { send({ type: 'error', message: `保存新供应商失败：${(e as Error).message}` }) }
        break
      }
      case 'provider-remove': {
        const id = String(cmd.id ?? '')
        if (providerList.length <= 1) { send({ type: 'error', message: '至少保留一家供应商' }); break }
        providerList = providerList.filter((x) => x.id !== id)
        if (id === activeId) applyProvider(providerList[0])
        try {
          const cur = providerList.find((x) => x.id === activeId) ?? providerList[0]!
          await saveSettings(opts.dataDir, { providers: providerList, activeProvider: cur.id, baseURL: cur.baseURL, apiKey: cur.apiKey, model: cur.model })
          agent = await buildAgent()
          send({
            type: 'config',
            reasoning,
            baseURL: cur.baseURL,
            model: cur.model,
            apiKeyMasked: maskKey(cur.apiKey),
            hasKey: Boolean(cur.apiKey),
            providers: providerList.map(publicProvider),
            activeProvider: cur.id,
            contextWindow: contextWindowFor(cur.model) ?? null,
            saved: true,
          })
        } catch (e) { send({ type: 'error', message: `删除供应商失败：${(e as Error).message}` }) }
        break
      }
      case 'load-config': {
        // 设置文件可能在进程运行期间被手动编辑。打开设置时重新读取磁盘，
        // 同步更新当前客户端和 agent，让修改无需重启或再点一次保存就生效。
        const saved = await loadSettings(opts.dataDir)
        const { list: providers, active } = providersOf(saved)
        providerList = providers
        applyProvider(providers.find((p) => p.id === active))
        opts.verify = saved.verify ?? ''
        opts.vision = visionFrom(saved)
        // 技能插件配置同样从磁盘重读（手改 config.json 也能生效）
        skillStates = saved.skills
        registerSkillSecrets(skillStates)
        // 超时：文件里删掉了就回到内置默认，不能让上一次调大的值一直粘着
        opts.llmTimeouts = llmTimeoutsOf(saved)
        llm.cfg.firstByteMs = opts.llmTimeouts.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs
        llm.cfg.idleMs = opts.llmTimeouts.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs
        llm.cfg.timeoutMs = opts.llmTimeouts.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs
        agent = await buildAgent()
        // 列表里每家的 Key 都登记：切来切去时旧 key 仍可能出现在历史文本里
        for (const p of providers) registerSecret(p.apiKey)
        send({
          type: 'config-loaded',
          baseURL: opts.baseURL,
          model: llm.cfg.model,
          apiKeyMasked: maskKey(opts.apiKey),
          hasKey: Boolean(opts.apiKey),
          verify: opts.verify,
          vision: opts.vision,
          logsDir: audit.logsDir,
          providers: providers.map(publicProvider),
          activeProvider: active,
          contextWindow: contextWindowOf(providers.find((p) => p.id === active), String(llm.cfg.model)),
          // 把客户端当前实际生效的毫秒超时折成秒报回去：界面/测试据此确认 config.json 里的值已经落地
          firstByteSecs: Math.round((llm.cfg.firstByteMs ?? LLM_DEFAULT_TIMEOUTS.firstByteMs) / 1000),
          idleSecs: Math.round((llm.cfg.idleMs ?? LLM_DEFAULT_TIMEOUTS.idleMs) / 1000),
          requestSecs: Math.round((llm.cfg.timeoutMs ?? LLM_DEFAULT_TIMEOUTS.timeoutMs) / 1000),
        })
        break
      }
      case 'skills-list': {
        // 设置面板「技能插件」区：清单 + SKILL.md 全文 + 凭据掩码（明文永不回传）
        try {
          send({ type: 'skills', skills: await publicSkills(opts.dataDir, skillStates) })
        } catch (e) {
          send({ type: 'error', message: `读取技能清单失败：${(e as Error).message}` })
        }
        break
      }
      case 'skills-save': {
        // 整份提交 { <id>: { enabled, config } }；secret 字段留空＝保持原值（mergeSkills）
        const raw = cmd.skills
        if (!raw || typeof raw !== 'object') {
          send({ type: 'error', message: 'skills-save 需要 skills 对象' })
          break
        }
        try {
          const merged = await saveSettings(opts.dataDir, {
            skills: raw as Record<string, { enabled?: boolean; config?: Record<string, unknown> }>,
          })
          skillStates = merged.skills
          registerSkillSecrets(skillStates)
          send({ type: 'skills', skills: await publicSkills(opts.dataDir, skillStates), saved: true })
        } catch (e) {
          send({ type: 'error', message: `保存技能配置失败：${(e as Error).message}` })
        }
        break
      }
      case 'kb-import': {
        // 知识库导入：壳的文件选择框给绝对路径，这里复制进 dataDir/knowledge（同名覆盖）
        const paths = Array.isArray(cmd.paths) ? (cmd.paths as unknown[]).map(String).filter(Boolean) : []
        if (!paths.length) {
          send({ type: 'error', message: 'kb-import 需要 paths 数组' })
          break
        }
        try {
          const r = await importKbFiles(opts.dataDir, paths)
          const parts: string[] = []
          if (r.imported.length) parts.push(`已导入 ${r.imported.length} 份文档（${r.imported.join('、')}）`)
          for (const s of r.skipped) parts.push(`跳过 ${s.path}：${s.reason}`)
          send({ type: 'notice', text: parts.join('；') || '没有可导入的文档' })
          send({ type: 'skills', skills: await publicSkills(opts.dataDir, skillStates) })
        } catch (e) {
          send({ type: 'error', message: `导入知识库失败：${(e as Error).message}` })
        }
        break
      }
      case 'kb-remove': {
        const name = typeof cmd.name === 'string' ? cmd.name : ''
        if (!name) {
          send({ type: 'error', message: 'kb-remove 需要 name' })
          break
        }
        try {
          const ok = await removeKbDoc(opts.dataDir, name)
          send({ type: 'notice', text: ok ? `已从知识库移除 ${name}` : `移除失败：${name} 不存在或名字非法` })
          send({ type: 'skills', skills: await publicSkills(opts.dataDir, skillStates) })
        } catch (e) {
          send({ type: 'error', message: `移除知识库文档失败：${(e as Error).message}` })
        }
        break
      }
      case 'mcp-list': {
        send({
          type: 'mcp',
          servers: mcpManager.statuses(),
          configJson: formatMcpConfigJson(mcpServers),
        })
        break
      }
      case 'mcp-save': {
        try {
          let rawObj: unknown = cmd.mcpServers
          if (typeof cmd.configJson === 'string') {
            const txt = cmd.configJson.trim()
            rawObj = txt ? JSON.parse(txt) : { mcpServers: {} }
          }
          if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
            send({ type: 'error', message: 'MCP 配置必须是 JSON 对象（例如 { "mcpServers": { ... } }）' })
            break
          }
          const cleaned = cleanMcpServers(rawObj) ?? {}
          const merged = await saveSettings(opts.dataDir, { mcpServers: cleaned })
          mcpServers = merged.mcpServers
          registerMcpSecrets(mcpServers)
          await mcpManager.sync(mcpServers)
          tools = createDefaultTools({ root: opts.root, dataDir: opts.dataDir, memory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent })
          agent = await buildAgent()
          send({
            type: 'mcp',
            servers: mcpManager.statuses(),
            configJson: formatMcpConfigJson(mcpServers),
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `保存 MCP 配置失败：${(e as Error).message}` })
        }
        break
      }
      case 'mcp-reconnect': {
        try {
          const name = typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim() : undefined
          await mcpManager.reconnect(name)
          tools = createDefaultTools({ root: opts.root, dataDir: opts.dataDir, memory, globalMemory, skills: () => skillStates, mcp: mcpManager, jobs: jobManager, onJobDone: notifyJobDone, subagent: runSubagent })
          agent = await buildAgent()
          send({
            type: 'mcp',
            servers: mcpManager.statuses(),
            configJson: formatMcpConfigJson(mcpServers),
          })
        } catch (e) {
          send({ type: 'error', message: `重连 MCP 服务失败：${(e as Error).message}` })
        }
        break
      }
      case 'config-active': {
        // 新界面只改「当前这一家」的字段：Key 从不回传给前端，
        // 所以整份 providers 回传会把别家的 Key 抹成空。这里按字段就地更新。
        const requestId = typeof cmd.requestId === 'number' ? cmd.requestId : undefined
        const silent = cmd.silent === true
        const wantId = String(cmd.id ?? '').trim() || activeId
        let p = providerList.find((x) => x.id === wantId)
        const url = String(cmd.baseURL ?? '').trim()
        const key = String(cmd.apiKey ?? '').trim()
        const model = String(cmd.model ?? '').trim()
        if (!p) {
          if (!url) {
            // 尚未配置任何供应商时，单独切换 vision 等全局开关也能直接落盘
            if (typeof cmd.vision === 'boolean') {
              opts.vision = cmd.vision
              try {
                await saveSettings(opts.dataDir, { vision: opts.vision })
                agent = await buildAgent()
                send({
                  type: 'config',
                  ...(requestId !== undefined ? { requestId } : {}),
                  ...(silent ? { silent: true } : {}),
                  reasoning,
                  baseURL: opts.baseURL,
                  model: llm.cfg.model,
                  apiKeyMasked: maskKey(opts.apiKey),
                  hasKey: Boolean(opts.apiKey),
                  verify: opts.verify,
                  vision: opts.vision,
                  logsDir: audit.logsDir,
                  providers: providerList.map(publicProvider),
                  activeProvider: activeId,
                  contextWindow: contextWindowFor(llm.cfg.model) ?? null,
                  saved: true,
                })
              } catch (e) {
                send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
              }
              break
            }
            send({ type: 'error', message: '没有可编辑的供应商' })
            break
          }
          p = {
            id: `p-${Date.now().toString(36)}`,
            name: String(cmd.name ?? '').trim(),
            baseURL: url,
            apiKey: key,
            model: model || 'deepseek-chat',
            ...(cmd.api === 'openai' || cmd.api === 'openai-responses' || cmd.api === 'anthropic' || cmd.api === 'codex-cli' || cmd.api === 'agy-cli'
            ? { api: cmd.api }
            : {}),
          }
          providerList = [...providerList, p]
        } else {
          if (url) p.baseURL = url
          if (key) p.apiKey = key
          else if (cmd.clearApiKey === true) p.apiKey = ''
          if (model) p.model = model
          if (typeof cmd.name === 'string') p.name = cmd.name.trim()
          if (Object.prototype.hasOwnProperty.call(cmd, 'api')) {
            if (cmd.api === 'openai' || cmd.api === 'openai-responses' || cmd.api === 'anthropic' || cmd.api === 'codex-cli' || cmd.api === 'agy-cli') {
              p.api = cmd.api
            } else delete p.api
          }
        }
        if (Object.prototype.hasOwnProperty.call(cmd, 'contextWindow')) {
          const cw = Number(cmd.contextWindow)
          if (Number.isSafeInteger(cw) && cw > 0) p.contextWindow = cw
          else delete p.contextWindow
        }
        if (Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')) {
          const overrides = cleanContextOverrides(cmd.modelContextWindows)
          if (overrides) p.modelContextWindows = overrides
          else delete p.modelContextWindows
        }
        if (Array.isArray(cmd.models)) {
          const cleaned = cmd.models
            .map((x) => String(x ?? '').trim())
            .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx)
          if (cleaned.length) {
            if (!p.model) p.model = cleaned[0]!
            p.models = modelsOf({ ...p, models: cleaned })
          } else {
            p.models = modelsOf({ ...p, models: undefined })
          }
        } else {
          p.models = modelsOf(p)
        }
        if (typeof cmd.verify === 'string') opts.verify = cmd.verify.trim()
        if (typeof cmd.vision === 'boolean') opts.vision = cmd.vision
        const logsDirInput = typeof cmd.logsDir === 'string' ? cmd.logsDir.trim() : undefined
        applyProvider(p)
        for (const x of providerList) registerSecret(x.apiKey)
        try {
          await saveSettings(opts.dataDir, {
            providers: providerList,
            activeProvider: p.id,
            baseURL: p.baseURL,
            apiKey: p.apiKey,
            model: p.model,
            verify: opts.verify,
            vision: opts.vision,
            ...(logsDirInput !== undefined ? { logsDir: logsDirInput } : {}),
          })
          if (logsDirInput !== undefined) opts.logsDir = logsDirInput
          agent = await buildAgent()
          send({
            type: 'config',
            ...(requestId !== undefined ? { requestId } : {}),
            ...(silent ? { silent: true } : {}),
            reasoning,
            baseURL: p.baseURL,
            model: p.model,
            apiKeyMasked: maskKey(p.apiKey),
            hasKey: Boolean(p.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            logsDir: logsDirInput !== undefined ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            providers: providerList.map(publicProvider),
            activeProvider: p.id,
            contextWindow: contextWindowFor(p.model) ?? null,
            saved: true,
          })
        } catch (e) {
          send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
        }
        break
      }
      case 'config': {
        // 界面上填的端点 / Key：立刻生效（不用重启），并落盘给下次启动用。
        //
        // 供应商列表（providers）是「整份」提交的：界面里增删改完点保存一次发过来。
        // 列表里每项带自己的 Key，所以每条都要登记脱敏；只有「当前」那条会真正生效。
        const hasProviders = Array.isArray(cmd.providers)
        const formUrl = String(cmd.baseURL ?? '').trim()
        const formKey = String(cmd.apiKey ?? '').trim()
        const clearApiKey = cmd.clearApiKey === true
        const formModel = String(cmd.model ?? '').trim()
        const wantId = String(cmd.activeProvider ?? '').trim()
        // verify 允许被"清空成自动识别"，所以单独判断有没有传这个字段
        const hasVerify = Object.prototype.hasOwnProperty.call(cmd, 'verify')
        const verify = String(cmd.verify ?? '').trim()
        const hasVision = Object.prototype.hasOwnProperty.call(cmd, 'vision')
        const hasContextWindow = Object.prototype.hasOwnProperty.call(cmd, 'contextWindow')
        // 多个模型共用一个供应商时，上限按「模型名 → 上限」覆盖；值是整数 token 数。
        // 「有没有传这个字段」要单独判：界面把整张模型表发过来，表被清空时也要能清掉旧值。
        const hasCtxOverrides = Object.prototype.hasOwnProperty.call(cmd, 'modelContextWindows')
        const ctxOverrides = cleanContextOverrides(cmd.modelContextWindows) ?? {}
        // 日志目录：空串＝回默认，所以按「有没有传这个字段」判断
        const hasLogsDir = Object.prototype.hasOwnProperty.call(cmd, 'logsDir')
        const logsDirInput = String(cmd.logsDir ?? '').trim()

        // 界面传来的列表先清洗（去空白、丢空端点、补 id）
        let incoming: Provider[] = hasProviders ? normalizeProviders(cmd.providers as Provider[]) : providerList
        let picked = incoming.find((p) => p.id === wantId) ?? incoming[0]
        // 表单里同时带着当前这家的三个字段（用户可能只改了其中一个）：
        // 以表单值为准回写到被选中的那家，保存后列表和表单不会互相打脸。
        if (picked && hasProviders) {
          if (formUrl) picked.baseURL = formUrl
          if (formKey) picked.apiKey = formKey
          else if (clearApiKey) picked.apiKey = ''
          if (formModel) picked.model = formModel
          if (hasContextWindow) {
            if (Number.isSafeInteger(Number(cmd.contextWindow)) && Number(cmd.contextWindow) > 0) {
              picked.contextWindow = Number(cmd.contextWindow)
            } else delete picked.contextWindow
          }
          // 「模型名 → 上限」：同一家挂了多个模型时各自的上限不一样（128K 的便宜模型和 950K 的长上下文）。
          // 界面每次保存都发整张表，所以按整份覆盖：表里的行删掉了，这里的覆盖也要跟着消失。
          if (hasCtxOverrides) {
            if (Object.keys(ctxOverrides).length) picked.modelContextWindows = ctxOverrides
            else delete picked.modelContextWindows
          }
        }
        // 列表里一家都没有、表单也没填端点：退回「单端点」老写法，别把人卡在保存不了上
        if (!picked && !formUrl) {
          send({ type: 'error', message: '至少配一个供应商：端点地址不能为空' })
          break
        }
        if (!picked) {
          picked = { id: `p-${Date.now().toString(36)}`, name: '', baseURL: formUrl, apiKey: formKey, model: formModel }
          incoming = [picked]
        }
        if (!picked.apiKey && !clearApiKey) {
          // Key 留空＝保持原值（显式 clearApiKey 时清空）；新填的那家留空也允许：有的端点不校验鉴权（本地 llama.cpp、免鉴权网关），
          // 以空的 apiKey 存下去，请求时就不带 authorization 头
          const prev = providerList.find((p) => p.id === picked!.id)
          if (prev?.apiKey) picked.apiKey = prev.apiKey
        }
        if (!incoming.some((p) => p.id === picked!.id)) incoming.unshift(picked)
        // 界面没带 models 的那家沿用之前的列表（老版本界面、或只改了端点/Key）：
        // 不补的话保存一次就把对话框模型菜单里那家的模型全抹掉了
        for (const p of incoming) {
          const prev = providerList.find((x) => x.id === p.id)
          // 正在编辑的那家以表单为准（上面对 picked 已经处理过），这里只补其他家的旧值
          if (p.id !== picked!.id) {
            if (p.contextWindow === undefined && prev?.contextWindow) p.contextWindow = prev.contextWindow
            if (p.modelContextWindows === undefined && prev?.modelContextWindows) p.modelContextWindows = prev.modelContextWindows
          }
          if (p.models?.length) continue
          if (prev?.models?.length) p.models = modelsOf({ ...p, models: prev.models })
        }
        // 这家当前用的模型必须留在列表里：菜单靠它给当前项打勾
        if (picked.models?.length) picked.models = modelsOf(picked)
        providerList = incoming
        // 立刻生效：下一轮请求就走这家
        applyProvider(picked)
        for (const p of incoming) registerSecret(p.apiKey)
        if (hasVerify) opts.verify = verify
        if (hasVision) opts.vision = Boolean(cmd.vision)
        try {
          await saveSettings(opts.dataDir, {
            providers: incoming,
            activeProvider: picked.id,
            // 顶层快照（baseURL/apiKey/model）与当前供应商保持一致：
            // 旧版本和手写配置文件只认这三个字段
            baseURL: picked.baseURL,
            apiKey: picked.apiKey,
            model: picked.model,
            verify: hasVerify ? verify : undefined,
            vision: hasVision ? Boolean(cmd.vision) : undefined,
            // 日志目录留空＝把字段删掉回到默认（见 saveSettings）
            logsDir: hasLogsDir ? logsDirInput : undefined,
          })
          // 日志目录改了：下次启动生效（性能日志文件已经按旧目录打开着，
          // 当场换会把一份文件劈成两半），这一轮先只回显给界面。
          if (hasLogsDir) opts.logsDir = logsDirInput
          // 验证命令变了要重建 agent，否则还用着旧的
          agent = await buildAgent()
          send({
            type: 'config',
            reasoning,
            baseURL: opts.baseURL,
            model: llm.cfg.model,
            apiKeyMasked: maskKey(opts.apiKey),
            verify: opts.verify,
            vision: opts.vision,
            saved: true,
            logsDir: hasLogsDir ? resolveLogsDir({ logsDir: logsDirInput }) : audit.logsDir,
            contextWindow: contextWindowFor(llm.cfg.model) ?? null,
            providers: providerList.map(publicProvider),
            activeProvider: activeId,
          })
        } catch (e) {
          send({ type: 'error', message: `配置已生效，但没写进磁盘：${(e as Error).message}` })
        }
        break
      }
      case 'list-dirs': {
        await handleListDirs(cmd, opts.root, send)
        break
      }
      case 'fs-tree': {
        await handleFsTree(cmd, opts.root, send)
        break
      }
      case 'fs-read': {
        const ckpts = session ? await checkpoints.list(session.id).catch(() => []) : []
        const knownPaths: string[] = []
        const extraDirs: string[] = []
        const seenPath = new Set<string>()
        const seenDir = new Set<string>()
        const addKnown = (p: unknown) => {
          if (typeof p !== 'string') return
          const s = p.trim().replace(/^["'`]|["'`]$/g, '')
          if (!s || !isAbsolute(s)) return
          const norm = resolve(s)
          const key = process.platform === 'win32' ? norm.toLowerCase() : norm
          if (!seenPath.has(key)) {
            seenPath.add(key)
            knownPaths.push(norm)
          }
          const d = dirname(norm)
          const dKey = process.platform === 'win32' ? d.toLowerCase() : d
          if (!seenDir.has(dKey)) {
            seenDir.add(dKey)
            extraDirs.push(d)
          }
        }
        const addDir = (d: unknown) => {
          if (typeof d !== 'string') return
          const s = d.trim().replace(/^["'`]|["'`]$/g, '')
          if (!s || !isAbsolute(s)) return
          const norm = resolve(s)
          const key = process.platform === 'win32' ? norm.toLowerCase() : norm
          if (!seenDir.has(key)) {
            seenDir.add(key)
            extraDirs.push(norm)
          }
        }
        // 1) 检查点里的被修改文件（最权威、按从新到旧）
        for (let i = ckpts.length - 1; i >= 0; i--) {
          const m = ckpts[i]!
          addDir(m.cwd)
          for (const f of m.files) addKnown(f.path)
        }
        // 2) 会话事件里出现过的所有跨目录文件/目录（tool/call、附件、文本中的绝对路径）
        let latestTurn = 0
        const evs = session?.events ?? []
        const absPathRe = /[A-Za-z]:[\\/][^\s"'`<>|*?]+/g
        for (let i = evs.length - 1; i >= 0; i--) {
          const ev = evs[i]!
          if (ev.kind === 'turn/start' && ev.turn > latestTurn) latestTurn = ev.turn
          if (ev.kind === 'tool/call') {
            const a = ev.call.args as Record<string, unknown> | undefined
            if (a && typeof a === 'object') {
              for (const k of ['path', 'file', 'filePath', 'target', 'from', 'to', 'src', 'dest']) addKnown(a[k])
              for (const k of ['cwd', 'dir', 'directory', 'root']) addDir(a[k])
              if (typeof a.command === 'string') {
                for (const m of a.command.matchAll(absPathRe)) addKnown(m[0].replace(/[),.;:]+$/, ''))
              }
            }
          } else if (ev.kind === 'user/message' && ev.files?.length) {
            for (const f of ev.files) addKnown(f.path)
          } else if (ev.kind === 'assistant/message' && ev.text) {
            for (const m of ev.text.matchAll(absPathRe)) addKnown(m[0].replace(/[),.;:]+$/, ''))
          }
        }
        await handleFsRead(cmd, opts.root, send, {
          knownPaths,
          extraDirs,
          checkpoints: ckpts,
          latestTurn: latestTurn || undefined,
        })
        break
      }
      case 'fs-write': {
        await handleFsWrite(cmd, opts.root, send)
        break
      }
      case 'query-usage': {
        const reqId = cmd.requestId ?? null
        const rawRange = String(cmd.range ?? 'month')
        const range =
          rawRange === 'today' ||
          rawRange === '24h' ||
          rawRange === '7d' ||
          rawRange === '30d' ||
          rawRange === 'month' ||
          rawRange === 'all'
            ? rawRange
            : 'month'
        const month = typeof cmd.month === 'string' && /^\d{4}-\d{2}$/.test(cmd.month) ? cmd.month : undefined
        const report = audit.queryUsageReport({ range, month, recentLimit: 80 })
        send({ type: 'usage-report', requestId: reqId, report })
        break
      }
      case 'git-branches':
      case 'git-refresh':
      case 'git-switch':
      case 'git-pull': {
        handleGitCommand(cmd, {
          root: opts.root,
          mode: policy.mode,
          activeRunRoots: [...activeRuns.values()].map((r) => r.root),
          send,
        })
        break
      }
      case 'cwd': {
        // 切 workspace：策略与工具都要重建（GUI 里换项目）。
        // 只在「当前会话自己这一轮在跑」时停：换了工具根，这一轮继续跑在旧根上会让人意外。
        // 另一个会话在跑不受影响（它用着自己那份 tools/agent）。
        const dir = resolve(String(cmd.dir ?? ''))
        try {
          const st = await stat(dir)
          if (!st.isDirectory()) {
            send({ type: 'error', message: `不是有效的文件夹：${dir}` })
            break
          }
        } catch {
          send({ type: 'error', message: `目录不存在或无权限访问：${dir}` })
          break
        }
        if (activeRuns.has(session.id) && !(await stopSessionTurn(session.id))) {
          send({ type: 'error', message: '这一轮没停下来（可能有工具不响应），稍后再切目录' })
          break
        }
        // 先更新 session.meta.cwd 再重建 root/agent：buildAgent 内部通过 rootOf(session) 读取 session.meta.cwd
        session.meta.cwd = dir
        await Session.setMeta(opts.dataDir, session.id, { cwd: dir })
        readModel?.syncMeta([
          {
            id: session.id,
            title: session.title(),
            group: (session.meta.group ?? '').trim(),
            cwd: dir,
            updatedAt: session.events.length ? session.events[session.events.length - 1]!.at : Date.now(),
            turns: session.events.filter((e) => e.kind === 'turn/start').length,
          },
        ])
        applyRoot(dir)
        agent = await buildAgent()
        // 非隔离实例同步记录上次工作目录，供下次双击启动时默认落入
        if (!opts.dataDirSet && process.env.LOCALAPPDATA) {
          const stateDir = join(process.env.LOCALAPPDATA, 'PackLeader')
          void mkdir(stateDir, { recursive: true })
            .then(() => writeFile(join(stateDir, 'last-cwd.txt'), dir, 'utf8'))
            .catch(() => {})
        }
        send({ type: 'cwd', cwd: dir })
        break
      }
      case 'novel-status': {
        const reqId = cmd.requestId ?? null
        try {
          const subDir = skillStates?.novel?.config?.dir || 'novel'
          const novelDir = resolveNovelDir(opts.root, subDir)
          const report = await getNovelStatus(novelDir)
          send({
            type: 'novel-status',
            requestId: reqId,
            enabled: skillStates?.novel?.enabled === true,
            report,
          })
        } catch (e) {
          send({
            type: 'novel-status',
            requestId: reqId,
            enabled: skillStates?.novel?.enabled === true,
            error: (e as Error).message,
          })
        }
        break
      }
      case 'tts-status': {
        const reqId = cmd.requestId ?? null
        const edge = detectEdgeTts()
        const sapiVoices = detectSapiNaturalVoices()
        const win11NaturalVoices = detectWin11NaturalVoicePackages()
        const needsSapiBridge = win11NaturalVoices.length > 0 && sapiVoices.length === 0
        send({
          type: 'tts-status',
          requestId: reqId,
          installed: edge.installed,
          detail: edge.detail ?? '',
          edgeInstalled: edge.installed,
          edgeDetail: edge.detail ?? '',
          sapiVoices: sapiVoices.map((v) => ({ id: v.id, label: v.label, lang: v.lang })),
          win11NaturalVoices,
          needsSapiBridge,
        })
        break
      }
      case 'tts-install': {
        const reqId = cmd.requestId ?? null
        const engine = String(cmd.engine ?? 'edge')
        if (engine === 'sapi-adapter') {
          const res = await installSapiAdapter({
            onProgress: (msg) => {
              send({ type: 'tts-install-progress', requestId: reqId, engine: 'sapi-adapter', message: msg })
            },
          })
          send({
            type: 'tts-install',
            requestId: reqId,
            engine: 'sapi-adapter',
            ok: res.ok,
            message: res.message,
            sapiVoices: res.voices.map((v) => ({ id: v.id, label: v.label, lang: v.lang })),
          })
          break
        }
        const res = await installEdgeTts()
        send({ type: 'tts-install', requestId: reqId, engine: 'edge', ok: res.ok, message: res.message })
        break
      }
      case 'book-list': {
        const reqId = cmd.requestId ?? null
        try {
          const books = await listImportedBooks(opts.dataDir)
          send({ type: 'book-list', requestId: reqId, books })
        } catch (e) {
          send({ type: 'book-list', requestId: reqId, books: [], error: (e as Error).message })
        }
        break
      }
      case 'book-import': {
        const reqId = cmd.requestId ?? null
        const rawPaths = Array.isArray(cmd.paths)
          ? cmd.paths.map((p) => String(p ?? '').trim()).filter(Boolean)
          : []
        const single = String(cmd.path ?? '').trim()
        const targets = rawPaths.length ? rawPaths : single ? [single] : []
        try {
          if (!targets.length) throw new Error('文件路径不能为空')
          const imported = []
          const errors: string[] = []
          for (const fp of targets) {
            try {
              imported.push(await importTxtBook(opts.dataDir, fp))
            } catch (err) {
              errors.push(`${fp}: ${(err as Error).message}`)
            }
          }
          const books = await listImportedBooks(opts.dataDir)
          if (!imported.length) {
            send({ type: 'book-import', requestId: reqId, ok: false, error: errors.join('；') || '导入失败', books })
          } else {
            send({
              type: 'book-import',
              requestId: reqId,
              ok: true,
              book: imported[0],
              imported,
              books,
              ...(errors.length ? { warning: `部分文件导入失败：${errors.join('；')}` } : {}),
            })
          }
        } catch (e) {
          send({ type: 'book-import', requestId: reqId, ok: false, error: (e as Error).message })
        }
        break
      }
      case 'book-rename': {
        const reqId = cmd.requestId ?? null
        const bookId = String(cmd.bookId ?? '').trim()
        const title = String(cmd.title ?? '').trim()
        try {
          const book = await renameImportedBook(opts.dataDir, bookId, title)
          const books = await listImportedBooks(opts.dataDir)
          send({ type: 'book-rename', requestId: reqId, ok: true, book, books })
        } catch (e) {
          send({ type: 'book-rename', requestId: reqId, ok: false, bookId, error: (e as Error).message })
        }
        break
      }
      case 'book-progress': {
        const reqId = cmd.requestId ?? null
        const bookId = String(cmd.bookId ?? '').trim()
        try {
          const patch: { lastChapter?: number; lastPara?: number; lastReadAt?: number; bookmarks?: BookBookmark[] } = {}
          if (typeof cmd.lastChapter === 'number') patch.lastChapter = cmd.lastChapter
          if (typeof cmd.lastPara === 'number') patch.lastPara = cmd.lastPara
          if (typeof cmd.lastReadAt === 'number') patch.lastReadAt = cmd.lastReadAt
          if (Array.isArray(cmd.bookmarks)) patch.bookmarks = cmd.bookmarks as BookBookmark[]
          const book = await updateBookMeta(opts.dataDir, bookId, patch)
          send({ type: 'book-progress', requestId: reqId, ok: true, book })
        } catch (e) {
          send({ type: 'book-progress', requestId: reqId, ok: false, bookId, error: (e as Error).message })
        }
        break
      }
      case 'book-search': {
        const reqId = cmd.requestId ?? null
        const bookId = String(cmd.bookId ?? '').trim()
        const query = String(cmd.query ?? '').trim()
        try {
          const hits = await searchImportedBook(opts.dataDir, bookId, query, 60)
          send({ type: 'book-search', requestId: reqId, ok: true, bookId, query, hits })
        } catch (e) {
          send({ type: 'book-search', requestId: reqId, ok: false, bookId, query, hits: [], error: (e as Error).message })
        }
        break
      }
      case 'book-chapter': {
        const reqId = cmd.requestId ?? null
        const bookId = String(cmd.bookId ?? '').trim()
        const chapter = Number(cmd.chapter ?? 0)
        try {
          const content = await readImportedChapter(opts.dataDir, bookId, chapter)
          send({ type: 'book-chapter', requestId: reqId, bookId, chapter, content })
        } catch (e) {
          send({ type: 'book-chapter', requestId: reqId, bookId, chapter, content: '', error: (e as Error).message })
        }
        break
      }
      case 'book-delete': {
        const reqId = cmd.requestId ?? null
        const bookId = String(cmd.bookId ?? '').trim()
        try {
          await deleteImportedBook(opts.dataDir, bookId)
          const books = await listImportedBooks(opts.dataDir)
          send({ type: 'book-delete', requestId: reqId, ok: true, bookId, books })
        } catch (e) {
          send({ type: 'book-delete', requestId: reqId, ok: false, bookId, error: (e as Error).message })
        }
        break
      }
      case 'tts-speak': {
        const reqId = cmd.requestId ?? null
        const text = String(cmd.text ?? '').trim()
        const voice = String(cmd.voice ?? '').trim()
        const rate = Number(cmd.rate ?? 1)
        if (!text) {
          send({ type: 'tts-audio', requestId: reqId, error: '朗读文本为空' })
          break
        }
        try {
          const r = voice.startsWith('sapi:')
            ? await synthesizeSapiTts({ text, voice, rate, dataDir: opts.dataDir })
            : await synthesizeEdgeTts({ text, voice: voice || undefined, rate, dataDir: opts.dataDir })
          send({
            type: 'tts-audio',
            requestId: reqId,
            mime: r.mime,
            audioBase64: r.audio.toString('base64'),
            cached: r.cached,
          })
        } catch (e) {
          send({ type: 'tts-audio', requestId: reqId, error: (e as Error).message })
        }
        break
      }
      case 'novel-chapter': {
        const reqId = cmd.requestId ?? null
        const ch = Number(cmd.chapter ?? 0)
        try {
          const subDir = skillStates?.novel?.config?.dir || 'novel'
          const novelDir = resolveNovelDir(opts.root, subDir)
          const content = ch > 0 ? await readChapter(novelDir, ch) : '缺少章节号'
          send({ type: 'novel-chapter', requestId: reqId, chapter: ch, content })
        } catch (e) {
          send({ type: 'novel-chapter', requestId: reqId, chapter: ch, content: '', error: (e as Error).message })
        }
        break
      }
      case 'novel-next': {
        try {
          if (activeRuns.has(session.id)) {
            send({ type: 'error', message: '当前对话正在运行中，请等本轮结束或先停止后再续写下一章' })
            break
          }
          const subDir = skillStates?.novel?.config?.dir || 'novel'
          const novelDir = resolveNovelDir(opts.root, subDir)
          const rep = await getNovelStatus(novelDir)
          if (!rep.exists || !rep.meta) {
            send({ type: 'error', message: '当前工作目录尚未初始化小说工程' })
            break
          }
          const nextChapter = (rep.meta.currentChapter ?? 0) + 1
          // 直接在当前打开的对话中续写：不新建分组目录、不新建会话，自动沿用当前对话的模型与思考等级
          const prompt = `请按 novel 工程续写《${rep.meta.title}》第 ${nextChapter} 章：先调 novel(action=status) 与 novel(action=context_pack, chapter=${nextChapter})，确认章纲后写正文并完成检查与提交。`
          startTurn(session, prompt, [])
        } catch (e) {
          send({ type: 'error', message: `启动下一章失败：${(e as Error).message}` })
        }
        break
      }
      case 'novel-check': {
        const reqId = cmd.requestId ?? null
        try {
          const subDir = skillStates?.novel?.config?.dir || 'novel'
          const novelDir = resolveNovelDir(opts.root, subDir)
          const res = await checkAllChapters(novelDir)
          send({ type: 'novel-check', requestId: reqId, checked: res.checked, issues: res.issues })
        } catch (e) {
          send({ type: 'novel-check', requestId: reqId, checked: 0, issues: [], error: (e as Error).message })
        }
        break
      }
      case 'novel-export': {
        const reqId = cmd.requestId ?? null
        const fmt = cmd.format === 'txt' ? 'txt' : 'md'
        try {
          const subDir = skillStates?.novel?.config?.dir || 'novel'
          const novelDir = resolveNovelDir(opts.root, subDir)
          const res = await exportNovel(novelDir, fmt)
          send({ type: 'novel-export', requestId: reqId, ...res, format: fmt })
        } catch (e) {
          send({ type: 'novel-export', requestId: reqId, error: (e as Error).message })
        }
        break
      }
      case 'new-session': {
        // 新建会话不打断正在跑的轮次：它们在原会话里继续并发跑
        const group = typeof cmd.group === 'string' ? cmd.group.trim() : ''
        session = await Session.create(opts.dataDir, meta())
        if (group) {
          await Session.setMeta(opts.dataDir, session.id, { group })
          session.meta.group = group
        }
        attachReadModel(session)
        agent = await buildAgent()
        send(state())
        if (group) {
          const items = await Session.list(opts.dataDir)
          readModel?.syncMeta(items)
          send({ type: 'sessions', items })
        }
        break
      }
      case 'delete-session': {
        const id = String(cmd.id ?? '')
        // 删掉的正是正在跑的会话：只先停下这一个会话再删，不影响其他并发会话
        if (activeRuns.has(id) && !(await stopSessionTurn(id))) {
          send({ type: 'error', message: '这一轮没停下来（可能有工具不响应），稍后再删' })
          break
        }
        try {
          await Session.remove(opts.dataDir, id)
          readModel?.removeSession(id)
          // 会话没了：它还在跑的后台作业一并终止，记录也从列表里摘掉
          await jobManager.killSession(id)
          // 会话没了，它那份策略也不用留着
          sessionPolicies.delete(id)
          // 删掉的正好是当前会话：得换一个新的，否则 agent 还指着已删除的文件
          if (id === session.id) {
            session = await Session.create(opts.dataDir, meta())
            attachReadModel(session)
            agent = await buildAgent()
            send(state())
          }
          const items = await Session.list(opts.dataDir)
          readModel?.syncMeta(items)
          send({ type: 'sessions', items })
        } catch (e) {
          send({ type: 'error', message: `删除会话失败：${(e as Error).message}` })
        }
        break
      }
      case 'rename-session': {
        try {
          await Session.setMeta(opts.dataDir, String(cmd.id ?? ''), { title: String(cmd.title ?? '') })
          const items = await Session.list(opts.dataDir)
          readModel?.syncMeta(items)
          send({ type: 'sessions', items })
        } catch (e) {
          send({ type: 'error', message: `重命名失败：${(e as Error).message}` })
        }
        break
      }
      case 'group-session': {
        try {
          await Session.setMeta(opts.dataDir, String(cmd.id ?? ''), { group: String(cmd.group ?? '') })
          const items = await Session.list(opts.dataDir)
          readModel?.syncMeta(items)
          send({ type: 'sessions', items })
        } catch (e) {
          send({ type: 'error', message: `分组失败：${(e as Error).message}` })
        }
        break
      }
      case 'undo-memory': {
        const ids = Array.isArray(cmd.ids) ? (cmd.ids as unknown[]).filter((x): x is string => typeof x === 'string') : []
        try {
          const removedProj = await memory.remove(ids)
          const removedGlob = await globalMemory.remove(ids)
          const removed = [...removedProj, ...removedGlob]
          if (removed.length) {
            await session.append({ kind: 'memory/undone', ids: removed })
            send({ type: 'memory-undone', ids: removed })
          }
        } catch (e) {
          send({ type: 'error', message: `撤销记忆失败：${(e as Error).message}` })
        }
        break
      }
      case 'memory-list':
      case 'memory-add':
      case 'memory-update':
      case 'memory-delete':
      case 'memory-dedupe': {
        await handleMemoryCommand(cmd, {
          dataDir: opts.dataDir,
          root: opts.root,
          memory,
          globalMemory,
          send,
        })
        break
      }
      case 'list-sessions': {
        const items = await Session.list(opts.dataDir)
        readModel?.syncMeta(items)
        send({ type: 'sessions', items })
        break
      }
      case 'search-sessions': {
        const query = String(cmd.query ?? '').trim()
        const requestId = Number(cmd.requestId ?? 0)
        if (!query) {
          send({ type: 'search-results', requestId, query: '', items: [] })
          break
        }
        try {
          let items = readModel?.searchSessions(query, 30) ?? []
          if (!items.length && !readModel) {
            const all = await Session.list(opts.dataDir)
            const q = query.toLowerCase()
            items = all
              .filter((s) => s.title.toLowerCase().includes(q) || s.group.toLowerCase().includes(q))
              .map((s) => ({ ...s, snippet: '' }))
          }
          send({ type: 'search-results', requestId, query, items })
        } catch (e) {
          send({ type: 'error', message: `搜索失败：${(e as Error).message}` })
        }
        break
      }
      case 'fork-session': {
        const srcId = String(cmd.id ?? '').trim() || session.id
        const turn = typeof cmd.turn === 'number' && cmd.turn > 0 ? cmd.turn : undefined
        try {
          await session.flushIndex().catch(() => {})
          const forked = await Session.fork(opts.dataDir, srcId, turn)
          session = forked
          attachReadModel(session)
          await adoptSessionRoot(session)
          agent = await buildAgent()
          send(state())
          const items = await Session.list(opts.dataDir)
          readModel?.syncMeta(items)
          send({ type: 'sessions', items })
          send({ type: 'notice', text: turn ? `已从第 ${turn} 轮分叉出新会话` : '已分叉出新会话' })
        } catch (e) {
          send({ type: 'error', message: `分叉会话失败：${(e as Error).message}` })
        }
        break
      }
      case 'ui-log': {
        try {
          const d = new Date()
          const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
          const rec = {
            v: 1,
            src: 'ui',
            ts: Date.now(),
            level: String(cmd.level ?? 'warn'),
            name: String(cmd.name ?? 'ui-event'),
            data: cmd.data ?? {},
          }
          mkdirSync(logsRoot, { recursive: true })
          appendFileSync(join(logsRoot, `ui-${ymd}.jsonl`), `${JSON.stringify(rec)}\n`, 'utf8')
        } catch {
          /* ignore */
        }
        break
      }
      case 'update-check': {
        void runUpdateCheck(true)
        break
      }
      case 'update-download': {
        void runUpdateDownload()
        break
      }
      case 'update-install': {
        if (!updateState.downloadedPath) {
          send({ type: 'error', message: '安装包尚未下载完成，请先下载更新' })
          break
        }
        try {
          updateState.status = 'installing'
          pushUpdateState()
          launchInstaller(updateState.downloadedPath, { silent: cmd.silent !== false })
          send({ type: 'notice', text: '正在启动更新安装程序，PackLeader 将自动关闭并重启到新版本…' })
        } catch (e) {
          updateState.status = 'error'
          updateState.error = `启动安装程序失败：${(e as Error).message}`
          pushUpdateState()
          send({ type: 'error', message: updateState.error })
        }
        break
      }
      case 'update-config': {
        try {
          const patchUpdate: { feedUrl?: string; mode?: UpdateMode } = {}
          if (typeof cmd.feedUrl === 'string') patchUpdate.feedUrl = cmd.feedUrl
          if (cmd.mode === 'auto' || cmd.mode === 'notify' || cmd.mode === 'manual') patchUpdate.mode = cmd.mode
          const merged = await saveSettings(opts.dataDir, { update: patchUpdate })
          const effUpd = updateSettingsOf(merged)
          updateState.feedUrl = effUpd.feedUrl
          updateState.mode = effUpd.mode
          pushUpdateState()
          send({ type: 'notice', text: '更新设置已保存' })
        } catch (e) {
          send({ type: 'error', message: `保存更新设置失败：${(e as Error).message}` })
        }
        break
      }
      case 'compact': {
        if (activeRuns.has(session.id)) {
          send({ type: 'error', message: '当前会话正在运行，等这一轮结束后再执行 /compact' })
          break
        }
        const t0 = Date.now()
        const turn = session.nextTurn()
        send({ type: 'turn-start', session: session.id, turn, text: '/compact（手动压缩上下文）' })
        await session.append({ kind: 'turn/start', turn })
        try {
          const r = await agent.compactNow('manual')
          const usage = sessionUsage(session)
          const win = contextWindowFor(usage.latestModel)
          const afterPct = win && usage.latestPrompt ? Math.round((usage.latestPrompt / win) * 100) : null
          let resultText: string
          let noticeText: string
          if (!r) {
            noticeText =
              afterPct !== null && afterPct >= 80
                ? `当前仅剩不可拆分的最近一步（上下文占用约 ${afterPct}%），无法继续压缩，建议开新会话。`
                : '没有可压缩的早期历史（当前会话内容已很精简），无需压缩。'
            resultText = noticeText
          } else {
            const pct = r.beforeChars > 0 ? Math.max(0, Math.round((1 - r.afterChars / r.beforeChars) * 100)) : 0
            const scope = r.coveredTurns > 0 ? `覆盖 ${r.coveredTurns} 轮` : '覆盖早期步骤'
            const pruneNote = r.prunedTools > 0 ? `，同时精简 ${r.prunedTools} 条大工具输出` : ''
            const ctxLine = afterPct !== null ? `\n- 压缩后上下文：约 ${afterPct}%（${usage.latestPrompt.toLocaleString()} / ${win!.toLocaleString()} tokens）` : ''
            noticeText = r.summary
              ? `已压缩早期上下文（${scope}${pruneNote}，约缩减 ${pct}%：${r.beforeChars} → ${r.afterChars} 字符）`
              : `已精简 ${r.prunedTools} 条大工具输出（约缩减 ${pct}%：${r.beforeChars} → ${r.afterChars} 字符）`
            resultText = r.summary
              ? `**已完成上下文压缩**\n\n- 压缩范围：${scope}${pruneNote}\n- 体积变化：${r.beforeChars.toLocaleString()} → ${r.afterChars.toLocaleString()} 字符（约缩减 ${pct}%）${ctxLine}\n\n---\n\n${r.summary}`
              : `**已精简工具输出**\n\n- 精简条目：${r.prunedTools} 条大工具输出\n- 体积变化：${r.beforeChars.toLocaleString()} → ${r.afterChars.toLocaleString()} 字符（约缩减 ${pct}%）${ctxLine}`
          }
          await session.append({ kind: 'turn/end', turn, reason: 'done' })
          send({ type: 'assistant-end', session: session.id, text: resultText })
          send({ type: 'turn-end', session: session.id, turn, reason: 'done', ms: Date.now() - t0, text: resultText })
          send({ type: 'usage', session: session.id, ...usage, contextWindow: win })
          send({ type: 'notice', text: noticeText })
        } catch (e) {
          const msg = `压缩失败：${(e as Error).message}`
          await session.append({ kind: 'turn/end', turn, reason: 'error', error: msg })
          send({ type: 'assistant-end', session: session.id, text: msg })
          send({ type: 'turn-end', session: session.id, turn, reason: 'error', error: msg, ms: Date.now() - t0, text: msg })
          send({ type: 'error', message: msg })
        }
        break
      }
      case 'undo': {
        if (activeRuns.has(session.id)) {
          send({ type: 'error', message: '当前会话正在运行，先停止再撤销' })
          break
        }
        try {
          const turn = typeof cmd.turn === 'number' && cmd.turn > 0 ? cmd.turn : undefined
          const r = await checkpoints.undo(session.id, turn, { force: cmd.force === true })
          if (!r.restored.length && !r.removed.length && !r.conflicts.length) {
            send({ type: 'notice', text: '本会话没有可撤销的文件改动' })
          } else {
            const parts: string[] = []
            if (r.restored.length) parts.push(`恢复 ${r.restored.length} 个文件`)
            if (r.removed.length) parts.push(`删除 ${r.removed.length} 个新建文件`)
            if (r.conflicts.length) parts.push(`${r.conflicts.length} 个冲突未覆盖`)
            send({ type: 'notice', text: `撤销完成：${parts.join('，')}` })
          }
        } catch (e) {
          send({ type: 'error', message: `撤销失败：${(e as Error).message}` })
        }
        break
      }
      case 'load-session': {
        // 切会话不中断正在跑的轮次：多个会话可以在后台继续跑（事件带各自的 session），
        // 切回正在跑的会话直接复用内存里那个活 Session 实例，保证插话与实时投影一致。
        try {
          // 切走之前把旧会话的节流索引落盘，不然下次列表页要重新解析一遍
          await session.flushIndex().catch(() => {})
          const targetId = String(cmd.id ?? '')
          const active = activeRuns.get(targetId)
          if (active) {
            session = active.session
          } else {
            session = await Session.open(opts.dataDir, targetId)
            attachReadModel(session)
          }
          // 切到它自己的工作目录：不同会话可以待在不同项目里
          await adoptSessionRoot(session)
          agent = await buildAgent()
          send(state())
        } catch (e) {
          send({ type: 'error', message: `打开会话失败：${(e as Error).message}` })
        }
        break
      }
      case 'history-slice': {
        const requestId = Number(cmd.requestId ?? 0)
        const requestedSession = String(cmd.session ?? '')
        if (requestedSession !== session.id) break
        const mode = String(cmd.mode ?? 'tail')
        const cursor = Math.max(0, Math.min(session.events.length, Number(cmd.cursor ?? session.events.length)))
        const target = Math.max(0, Math.min(session.events.length - 1, Number(cmd.target ?? 0)))
        const questions = questionPositions().map((q) => q.eventIndex)
        const questionBefore = (limit: number): number => {
          for (let i = questions.length - 1; i >= 0; i--) if (questions[i]! < limit) return questions[i]!
          return 0
        }
        const turnStart = (question: number): number => {
          for (let i = question; i >= 0; i--) if (session.events[i]?.kind === 'turn/start') return i
          return question
        }
        let from = 0
        let to = session.events.length
        let jumpTo: number | undefined
        // 「从事件中间开始」时往前找一个安全起点：回放是按事件顺序画的，
        // 从 tool/result 或 step/end 起头会画出没有父节点的孤儿行（工具行找不到 call、
        // 步骤卡没有卡头）。所以起点一律退到最近的 step/start 或 user/message。
        const safeStart = (index: number): number => {
          for (let i = index; i >= 0; i--) {
            const k = session.events[i]?.kind
            if (k === 'step/start' || k === 'user/message' || k === 'turn/start') return i
          }
          return 0
        }
        if (mode === 'before') {
          // 往上翻一段：和首屏一样按事件数限流，不再「一整轮一次性给」——
          // 一轮 240 个事件要 2.4 秒，用户点一次「显示更早的对话」就得等这么久。
          to = cursor
          const backEvents = Math.max(8, Math.min(400, Number(cmd.tailEvents ?? 40)))
          const begin = Math.max(0, to - backEvents)
          from = begin === 0 ? 0 : safeStart(begin)
        } else if (mode === 'after') {
          from = cursor
          const question = questions.find((index) => index >= from)
          const next = question === undefined ? undefined : questions.find((index) => index > question)
          to = next === undefined ? session.events.length : turnStart(next)
        } else if (mode === 'around' || mode === 'active') {
          const question = questionBefore(target + 1)
          from = turnStart(question)
          const next = questions.find((index) => index > question)
          to = next === undefined ? session.events.length : turnStart(next)
          if (mode === 'around') jumpTo = question
        } else {
          // 首屏：取最后一段事件，而不是最后一整轮。
          // 一轮长任务可能有几百个事件（实测一个 3 轮的会话里最后一轮就有 240 个），
          // 而前端每画一个事件要 10~20ms（PowerShell 侧逐控件构造，布局占不到两成），
          // 整轮交给它就是两秒以上。这里按事件数切一段，更早的部分由顶部
          // 「↑ 显示更早的对话」按 before 拉。
          const tailEvents = Math.max(8, Math.min(400, Number(cmd.tailEvents ?? 40)))
          from = safeStart(Math.max(0, session.events.length - tailEvents))
        }
        // 一次别把整段历史塞成一行大 JSON：PowerShell 侧 ConvertFrom-Json 是同步的，
        // 几 MB 的一行会把 UI 线程卡住。按字节切，切了就让前端接着拉下一段。
        const maxBytes = Math.max(16 * 1024, Math.min(4 * 1024 * 1024, Number(cmd.maxBytes ?? 512 * 1024)))
        let bytes = 0
        let cut = to
        const bytesPer = session.eventBytes()
        for (let i = from; i < to; i++) {
          bytes += (bytesPer[i] ?? 0) + 1
          if (bytes > maxBytes && i > from) {
            cut = i
            break
          }
        }
        // 这一片起始位置属于哪一轮：界面回放只把 turn/start 当轮边界，分片若从一轮
        // 中间开始（往上翻历史时几乎总是这样），它要接着下面那张已经画好的轮卡继续，
        // 而不是另起一张「已完成 0:03 · 2 次工具调用」的假轮卡。
        const turnAt = (index: number): number => {
          for (let i = Math.min(index, session.events.length - 1); i >= 0; i--) {
            const t = (session.events[i] as unknown as { turn?: unknown }).turn
            if (typeof t === 'number') return t
          }
          return 0
        }
        send({
          type: 'history-slice',
          session: session.id,
          requestId,
          mode,
          from,
          to: cut,
          truncated: cut < to,
          nextFrom: cut,
          turn: turnAt(from),
          jumpTo,
          events: session.events.slice(from, cut),
        })
        break
      }
      case 'history-index': {
        // UI 读模型：只给轮摘要，正文按需用 history-turn 取（不回放 JSONL）
        const requestId = Number(cmd.requestId ?? 0)
        const want = String(cmd.session ?? '')
        if (want && want !== session.id) break
        readModel?.syncSession(session)
        send({
          type: 'history-index',
          requestId,
          session: session.id,
          historyCount: session.events.length,
          turns: readModel?.turns(session.id) ?? [],
          source: readModel ? 'sqlite' : 'none',
        })
        break
      }
      case 'history-turn': {
        // 展开某一轮：按 seq 区间取事件正文
        const requestId = Number(cmd.requestId ?? 0)
        const turn = Number(cmd.turn ?? 0)
        const want = String(cmd.session ?? '')
        if (want && want !== session.id) break
        let events = readModel?.eventsOfTurn(session.id, turn) ?? []
        if (!events.length && readModel) {
          readModel.syncSession(session)
          events = readModel.eventsOfTurn(session.id, turn)
        }
        send({
          type: 'history-turn',
          requestId,
          session: session.id,
          turn,
          events,
          source: readModel ? 'sqlite' : 'none',
        })
        break
      }
      case 'resync': {
        // 界面发现 seq 断档：重发完整状态，界面重新拉一次轮索引
        send(state())
        send({ type: 'resync', ok: true })
        break
      }
      case 'rebuild-readmodel': {
        // 从 JSONL 重建界面读模型（投影损坏 / 升级 schema 后跑一次）
        try {
          const items = await Session.list(opts.dataDir)
          let n = 0
          for (const it of items) {
            const s = it.id === session.id ? session : await Session.open(opts.dataDir, it.id)
            readModel?.syncSession(s)
            n++
          }
          readModel?.syncMeta(items)
          send({ type: 'notice', text: `读模型已重建：${n} 个会话` })
        } catch (e) {
          send({ type: 'error', message: `重建读模型失败：${(e as Error).message}` })
        }
        break
      }
      case 'ping':
        send({ type: 'pong' })
        break
      default:
        send({ type: 'error', message: `未知命令：${String(cmd.cmd)}` })
    }
  }

  let opChain: Promise<void> = Promise.resolve()
  const runSafely = (cmd: Record<string, unknown>): Promise<void> =>
    handleCommand(cmd).catch((e) => {
      send({ type: 'error', message: `命令 ${String(cmd.cmd ?? '')} 执行失败：${(e as Error).message}` })
    })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const raw of rl) {
    const line = raw.trim()
    if (!line) continue
    let cmd: Record<string, unknown>
    try {
      cmd = JSON.parse(line) as Record<string, unknown>
    } catch {
      send({ type: 'error', message: `无法解析命令：${line.slice(0, 80)}` })
      continue
    }

    const name = String(cmd.cmd ?? '')
    const isUrgentInsert =
      name === 'insert' && activeRuns.has((typeof cmd.session === 'string' && cmd.session.trim()) || session.id)
    if (FAST_CMDS.has(name) || isUrgentInsert) {
      void runSafely(cmd)
    } else {
      opChain = opChain.then(() => runSafely(cmd))
    }
  }

  // GUI 关掉（stdin 结束）时：中断所有在跑的轮次，先清掉后台作业，把所有悬着的审批/提问拒掉，限时等待收尾后退出
  for (const r of activeRuns.values()) r.controller.abort()
  approver.rejectAll()
  asker.rejectAll()
  // 先杀后台作业子进程，防止它们阻塞退出或变成孤儿进程继续跑
  jobManager.killAll()
  const drain = Promise.allSettled([
    opChain.catch(() => {}),
    ...[...activeRuns.values()].map((r) => r.promise).filter(Boolean),
  ])
  let exitTimer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    drain,
    new Promise<void>((ok) => {
      exitTimer = setTimeout(ok, 3_000)
      exitTimer.unref?.()
    }),
  ])
  if (exitTimer) clearTimeout(exitTimer)
  // 兜底再清一次，防止收尾瞬间又拉起子作业
  jobManager.killAll()
  closeTtsWorker()
  flushDeltas()
  await session.flushIndex().catch(() => {})
  perf.summary({ uptime_ms: Date.now() - bootT0 })
  await perf.close()
  clearInterval(lagTimer)
  clearInterval(resTimer)
  await mcpManager.closeAll().catch(() => {})
  audit.close()
  readModel?.close()
}

main().catch((e) => {
  send({ type: 'error', message: (e as Error).message, fatal: true })
  process.exitCode = 1
})
