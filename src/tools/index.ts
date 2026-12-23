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
import { createSubagentTool, type SubagentRunner } from './subagent.ts'
import { createTodoTools } from './todo.ts'
import { createAskTools } from './ask.ts'
import { createSkillTools } from './skills.ts'
import { createNovelTools } from './novel.ts'
import { ToolRegistry } from '../core/tools.ts'
import type { SkillState } from '../core/skills.ts'
import type { McpManager } from '../core/mcp.ts'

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
}): ToolRegistry {
  const registry = new ToolRegistry()
  for (const t of createFsTools(opts.root)) registry.register(t)
  const jobManager = opts.jobs ?? (opts.dataDir ? new JobManager(opts.dataDir) : undefined)
  for (const t of createShellTools({ cwd: opts.root, timeoutMs: opts.shellTimeoutMs, jobs: jobManager, onJobDone: opts.onJobDone })) registry.register(t)
  if (jobManager) for (const t of createJobTools(jobManager)) registry.register(t)
  for (const t of createRuntimeTools({ root: opts.root })) registry.register(t)
  for (const t of createWebTools()) registry.register(t)
  for (const t of createScreenshotTools({ dataDir: opts.dataDir })) registry.register(t)
  for (const t of createTodoTools()) registry.register(t)
  for (const t of createAskTools()) registry.register(t)
  const memory = opts.memory ?? (opts.dataDir ? new MemoryStore(opts.dataDir, opts.root) : null)
  const globalMemory = opts.globalMemory ?? (opts.dataDir ? MemoryStore.forGlobal(opts.dataDir) : undefined)
  if (memory) for (const t of createMemoryTools(memory, globalMemory)) registry.register(t)
  // 技能插件：注册但按配置启停（未启用时调用返回「去设置里打开」的提示，不占模型注意力）
  if (opts.dataDir && opts.skills) {
    for (const t of createSkillTools({ dataDir: opts.dataDir, states: opts.skills })) registry.register(t)
    for (const t of createNovelTools({ root: opts.root, states: opts.skills })) registry.register(t)
  }
  // 外部 MCP 工具：来自已连接的 MCP 服务
  if (opts.mcp) {
    for (const t of opts.mcp.tools()) registry.register(t)
  }
  if (opts.subagent) {
    registry.register(createSubagentTool(opts.subagent))
  }
  return registry
}
