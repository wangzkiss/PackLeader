/**
 * 默认工具集：read / write / edit / glob / grep / list / find / outline / stat / hash / move / remove
 * + shell + todo_write + logtail / processlist / netprobe / sysstat + screenshot / view_image + remember。
 */

import { MemoryStore } from '../core/memory.ts'
import { createFsTools } from './fs.ts'
import { createMemoryTools } from './memory.ts'
import { createRuntimeTools } from './runtime.ts'
import { createScreenshotTools } from './screenshot.ts'
import { createShellTools } from './shell.ts'
import { JobManager, type Job } from './jobs.ts'
import { createJobTools } from './jobtools.ts'
import { createWebTools } from './web.ts'
import { createSubagentControlTools, createSubagentTool, type SubagentRunner } from './subagent.ts'
import { createScheduleTools } from './schedule.ts'
import { createProxyTools } from './proxy.ts'
import { createDailyReportTool } from './daily-report.ts'
import type { ProxyManager } from '../core/proxy-manager.ts'
import type { SubagentManager } from '../core/subagent-manager.ts'
import type { TaskScheduler } from '../core/scheduler.ts'
import { createTodoTools } from './todo.ts'
import { createPlanTools } from './plan.ts'
import { createGitTools } from './git.ts'
import { createLspTools } from './lsp.ts'
import { LspManager } from '../core/lsp.ts'
import { relative } from 'node:path'
import { createAskTools } from './ask.ts'
import { createSkillTools } from './skills.ts'
import { createNovelTools } from './novel.ts'
import { createToolSearchTool } from './tool-search.ts'
import { ToolRegistry } from '../core/tools.ts'
import type { SkillState } from '../core/skills.ts'
import type { WebSearchSettings } from '../core/settings.ts'
import type { McpManager } from '../core/mcp.ts'

/** 内置技能工具名 → config.json 中的技能 id，用于未启用技能零 Schema 占位 */
const SKILL_TOOL_TO_ID: Record<string, string> = {
  archery: 'archery',
  jumpserver: 'jumpserver',
  eo: 'eo-deploy',
  devops: 'devops',
  'server-ops': 'server-ops',
  dbx: 'dbx-mcp',
  knowledge: 'knowledge',
  pc_cleanup: 'pc-cleanup',
  novel: 'novel',
  novel_write: 'novel',
  proxy: 'clash-proxy',
  daily_report: 'daily-report',
}

export function createDefaultTools(opts: {
  root: string
  /** 数据目录：截图与记忆落盘位置；不给时截图落临时目录且不注册 remember */
  dataDir?: string
  /** 后台作业完成时的回调（host 用它向会话注入提醒） */
  onJobDone?: (job: Job) => void
  /** 外部共享的作业管理器（host 用它把作业状态推给界面）；不传就按 dataDir 新建 */
  jobs?: JobManager
  /** 外部共享的 store（host 用它注入提示、做撤销）；不传就按 dataDir 新建 */
  memory?: MemoryStore
  /** 跨目录全局个人偏好记忆库 */
  globalMemory?: MemoryStore
  shellTimeoutMs?: number
  /** 技能插件配置（取函数而非快照：设置保存后立刻生效） */
  skills?: () => Record<string, SkillState> | undefined
  /** 外部 MCP 服务管理器（已连接的 MCP 工具会动态注册进 ToolRegistry） */
  mcp?: McpManager
  /** 子代理执行器：注册进默认工具集，避免 host/CLI 重建工具集时静默丢失 subagent */
  subagent?: SubagentRunner
  /** 异步子代理管理器（可选：提供后支持 async=true 后台并发派发及控制面工具） */
  subagentManager?: SubagentManager
  /** Cron 定时任务调度器（可选：提供后注册 schedule_* 管理工具） */
  scheduler?: TaskScheduler
  /** 内置网络代理管理器（可选：启用 clash-proxy 插件后注册 proxy 工具） */
  proxyManager?: ProxyManager
  /** 联网搜索（web_search）持久化配置读取函数（优先级低于环境变量） */
  webSearch?: () => WebSearchSettings | undefined
}): ToolRegistry {
  const registry = new ToolRegistry()
  const lspManager = new LspManager(opts.root)
  const postEditDiagnostics = lspManager.hasAnyServer()
    ? async (absFile: string): Promise<string | null> => {
        const errs = await lspManager.quickErrorDiagnostics(absFile)
        if (!errs.length) return null
        return errs
          .slice(0, 10)
          .map((d) => `[ERROR] ${relative(opts.root, d.file).replace(/\\/g, '/')}:${d.line}:${d.col} ${d.message}`)
          .join('\n')
      }
    : undefined
  for (const t of createFsTools(opts.root, { postEditDiagnostics })) registry.register(t)
  const jobManager = opts.jobs ?? (opts.dataDir ? new JobManager(opts.dataDir) : undefined)
  for (const t of createShellTools({ cwd: opts.root, timeoutMs: opts.shellTimeoutMs, jobs: jobManager, onJobDone: opts.onJobDone })) registry.register(t)
  if (jobManager) for (const t of createJobTools(jobManager)) registry.register(t)
  for (const t of createRuntimeTools({ root: opts.root })) registry.register(t)
  for (const t of createWebTools({ getSearchConfig: opts.webSearch })) registry.register(t)
  for (const t of createScreenshotTools({ dataDir: opts.dataDir })) registry.register(t)
  for (const t of createTodoTools()) registry.register(t)
  for (const t of createPlanTools(opts.dataDir)) registry.register(t)
  for (const t of createGitTools(opts.root)) registry.register(t)
  for (const t of createLspTools(opts.root, { manager: lspManager })) registry.register(t)
  for (const t of createAskTools()) registry.register(t)
  const memory = opts.memory ?? (opts.dataDir ? new MemoryStore(opts.dataDir, opts.root) : null)
  const globalMemory = opts.globalMemory ?? (opts.dataDir ? MemoryStore.forGlobal(opts.dataDir) : undefined)
  if (memory) for (const t of createMemoryTools(memory, globalMemory)) registry.register(t)
  // 技能插件：注册但按配置启停（未启用时不进 schemas()/describe()，实现零 Token 占位）
  if (opts.dataDir && opts.skills) {
    const getSkills = opts.skills
    const bindSkillToggle = (t: import('../core/tools.ts').Tool) => {
      const sid = SKILL_TOOL_TO_ID[t.name]
      if (!sid) return t
      return {
        ...t,
        category: `skill:${sid}`,
        isEnabled: () => getSkills()?. [sid]?.enabled === true,
      }
    }
    for (const t of createSkillTools({ dataDir: opts.dataDir, states: opts.skills })) registry.register(bindSkillToggle(t))
    for (const t of createNovelTools({ root: opts.root, states: opts.skills })) registry.register(bindSkillToggle(t))
    if (opts.proxyManager) {
      for (const t of createProxyTools(opts.proxyManager)) registry.register(bindSkillToggle(t))
    }
    registry.register(
      bindSkillToggle(
        createDailyReportTool({
          dataDir: opts.dataDir,
          getSkillConfig: () => getSkills()?.['daily-report'],
        }),
      ),
    )
  }
  // 外部 MCP 工具：来自已连接的 MCP 服务
  if (opts.mcp) {
    for (const t of opts.mcp.tools()) registry.register(t)
  }
  if (opts.subagent) {
    registry.register(createSubagentTool(opts.subagent, opts.subagentManager))
  }
  if (opts.subagentManager) {
    for (const t of createSubagentControlTools(opts.subagentManager)) registry.register(t)
  }
  if (opts.scheduler) {
    for (const t of createScheduleTools(opts.scheduler)) registry.register(t)
  }
  // 按需工具发现元工具：仅在存在 deferred 工具时暴露给模型
  registry.register(createToolSearchTool(registry))
  return registry
}
