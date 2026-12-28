/**
 * PackLeader 内置插件 MCP Stdio Server（零第三方依赖）：
 *   - 将 PackLeader 已启用的内置技能（server-ops / eo-deploy / devops / archery / jumpserver /
 *     dbx-mcp / knowledge / pc-cleanup / novel）、长期记忆（remember）、定时任务（schedule_*）
 *     与已配置的 web_search 暴露为标准 MCP 工具；
 *   - 供 Antigravity CLI (ACP) 与 Codex CLI 动态挂载，使 CLI 模式与原生 HTTP 模式同样丝滑使用内置插件；
 *   - 复用了 config.json 中的插件开关、凭据、只读/写门禁与日志脱敏，未启用插件零 Schema 占位。
 */

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from './core/memory.ts'
import type { McpServersMap } from './core/mcp.ts'
import { redact, registerSecret } from './core/redact.ts'
import { TaskScheduler } from './core/scheduler.ts'
import { loadSettings, type Settings } from './core/settings.ts'
import { registerSkillSecrets } from './core/skills.ts'
import type { Tool, ToolContext } from './core/tools.ts'
import { APP_VERSION } from './core/version.ts'
import { createMemoryTools } from './tools/memory.ts'
import { createNovelTools } from './tools/novel.ts'
import { createProxyTools } from './tools/proxy.ts'
import { createScheduleTools } from './tools/schedule.ts'
import { ProxyManager } from './core/proxy-manager.ts'
import { createSkillTools } from './tools/skills.ts'
import { createWebTools } from './tools/web.ts'

/** 内置技能工具名 → config.json 技能 id 映射 */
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
}

/** 构造启动内置插件 MCP Server 的 Node 命令与参数 */
export function resolveBuiltinMcpServerCommand(dataDir: string, cwd: string): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url))
  const scriptPath = resolve(here, 'mcp-server.ts')
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', scriptPath, '--data-dir', resolve(dataDir), '--cwd', resolve(cwd)],
  }
}

/**
 * 构造 Antigravity ACP (`session/new` / `session/resume`) 标准的 `mcpServers` 列表：
 * 1) 默认挂载 PackLeader 内置插件 MCP Server（`packleader-plugins`）
 * 2) 同步挂载用户在 PackLeader `config.json` 中已启用的外部 MCP 服务
 */
export function buildAcpMcpServers(opts: {
  dataDir: string
  cwd: string
  userMcpServers?: McpServersMap
}): Array<Record<string, unknown>> {
  const builtin = resolveBuiltinMcpServerCommand(opts.dataDir, opts.cwd)
  const list: Array<Record<string, unknown>> = [
    {
      name: 'packleader-plugins',
      command: builtin.command,
      args: builtin.args,
      env: [],
    },
  ]

  if (opts.userMcpServers) {
    for (const [name, cfg] of Object.entries(opts.userMcpServers)) {
      if (!cfg || cfg.enabled === false) continue
      if (name === 'packleader-plugins') continue
      if (cfg.url && /^https?:\/\//i.test(cfg.url.trim())) {
        const headers = cfg.headers
          ? Object.entries(cfg.headers).map(([k, v]) => ({ name: k, value: String(v ?? '') }))
          : []
        list.push({
          type: 'http',
          name,
          url: cfg.url.trim(),
          headers,
        })
      } else if (cfg.command && cfg.command.trim()) {
        const env = cfg.env
          ? Object.entries(cfg.env).map(([k, v]) => ({ name: k, value: String(v ?? '') }))
          : []
        list.push({
          name,
          command: cfg.command.trim(),
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          env,
        })
      }
    }
  }

  return list
}

/** 构造 Codex CLI (`-c`) 动态挂载 PackLeader 内置插件 MCP Server 的参数 */
export function buildCodexMcpConfigArgs(opts: { dataDir: string; cwd: string }): string[] {
  const builtin = resolveBuiltinMcpServerCommand(opts.dataDir, opts.cwd)
  return [
    '-c',
    `mcp_servers.packleader_plugins.command=${JSON.stringify(builtin.command)}`,
    '-c',
    `mcp_servers.packleader_plugins.args=${JSON.stringify(builtin.args)}`,
  ]
}

/** 组装当前启用的 PackLeader 内置插件工具列表（不含 CLI 自带的 read/write/shell，避免重复占位） */
export async function collectBuiltinPluginTools(opts: {
  dataDir: string
  cwd: string
  settings?: Settings
}): Promise<Tool[]> {
  const settings = opts.settings ?? (await loadSettings(opts.dataDir))
  registerSkillSecrets(settings.skills)
  if (settings.webSearch?.tavilyApiKey) registerSecret(settings.webSearch.tavilyApiKey)
  if (settings.webSearch?.exaApiKey) registerSecret(settings.webSearch.exaApiKey)
  if (settings.webSearch?.searchApiKey) registerSecret(settings.webSearch.searchApiKey)

  const enabled = (toolName: string): boolean => {
    const sid = SKILL_TOOL_TO_ID[toolName]
    if (!sid) return true
    return settings.skills?.[sid]?.enabled === true
  }

  const tools: Tool[] = []
  for (const t of createSkillTools({ dataDir: opts.dataDir, states: () => settings.skills })) {
    if (enabled(t.name)) tools.push(t)
  }
  for (const t of createNovelTools({ root: opts.cwd, states: () => settings.skills })) {
    if (enabled(t.name)) tools.push(t)
  }
  if (enabled('proxy')) {
    const pm = new ProxyManager(opts.dataDir)
    await pm.load()
    for (const t of createProxyTools(pm)) tools.push(t)
  }

  const memory = new MemoryStore(opts.dataDir, opts.cwd)
  const globalMemory = MemoryStore.forGlobal(opts.dataDir)
  for (const t of createMemoryTools(memory, globalMemory)) {
    tools.push(t)
  }

  const scheduler = new TaskScheduler(opts.dataDir)
  await scheduler.load()
  for (const t of createScheduleTools(scheduler)) {
    tools.push(t)
  }

  const hasWebSearch = Boolean(
    process.env.PL_SEARCH_URL?.trim() ||
      process.env.TAVILY_API_KEY?.trim() ||
      process.env.EXA_API_KEY?.trim() ||
      settings.webSearch?.searchUrl?.trim() ||
      settings.webSearch?.tavilyApiKey?.trim() ||
      settings.webSearch?.exaApiKey?.trim(),
  )
  if (hasWebSearch) {
    const webTools = createWebTools({ getSearchConfig: () => settings.webSearch })
    const ws = webTools.find((t) => t.name === 'web_search')
    if (ws) tools.push(ws)
  }

  return tools
}

function parseServerArgs(argv: string[]): { dataDir: string; cwd: string } {
  let dataDir = process.env.PACKLEADER_HOME?.trim() || join(homedir(), '.packleader')
  let cwd = process.cwd()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]!
    } else if (a.startsWith('--data-dir=')) {
      dataDir = a.slice('--data-dir='.length)
    } else if (a === '--cwd' && argv[i + 1]) {
      cwd = argv[++i]!
    } else if (a.startsWith('--cwd=')) {
      cwd = a.slice('--cwd='.length)
    }
  }
  return { dataDir: resolve(dataDir), cwd: resolve(cwd) }
}

/** 启动 MCP Stdio Server（同时兼容换行分隔 JSON-RPC 与 Content-Length 帧格式） */
export function startBuiltinMcpStdioServer(opts: { dataDir: string; cwd: string }): void {
  let useContentLength = false
  let buf = Buffer.alloc(0)
  let queue: Promise<void> = Promise.resolve()

  const writeMsg = (payload: Record<string, unknown>): void => {
    const json = JSON.stringify(payload)
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, 'utf8')
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`)
    } else {
      process.stdout.write(`${json}\n`)
    }
  }

  const handleRequest = async (msg: Record<string, unknown>): Promise<void> => {
    const id = msg.id
    const method = typeof msg.method === 'string' ? msg.method : ''
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>

    // 无 id 的通知消息不需要回复
    if (id === undefined || id === null) return

    try {
      if (method === 'initialize') {
        const protocolVersion =
          typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : '2024-11-05'
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'packleader-plugins', version: APP_VERSION },
          },
        })
        return
      }

      if (method === 'ping') {
        writeMsg({ jsonrpc: '2.0', id, result: {} })
        return
      }

      if (method === 'tools/list') {
        const tools = await collectBuiltinPluginTools(opts)
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.parameters,
            })),
          },
        })
        return
      }

      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name.trim() : ''
        const args =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {}
        const tools = await collectBuiltinPluginTools(opts)
        const tool = tools.find((t) => t.name === name)
        if (!tool) {
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `未找到已启用的 PackLeader 插件工具：${name}` }],
              isError: true,
            },
          })
          return
        }
        const ctx: ToolContext = {
          root: opts.cwd,
          spillDir: join(opts.dataDir, 'spill'),
          maxOutputBytes: 64 * 1024,
        }
        const out = await tool.run(ctx, args)
        const safeText = redact(String(out.content ?? ''))
        const isError = typeof out.exitCode === 'number' && out.exitCode !== 0
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: safeText || (isError ? '(执行失败)' : '(已完成)') }],
            ...(isError ? { isError: true } : {}),
          },
        })
        return
      }

      writeMsg({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
    } catch (e) {
      writeMsg({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: redact((e as Error).message || String(e)) },
      })
    }
  }

  const enqueueLine = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }
    queue = queue.then(() => handleRequest(parsed)).catch(() => undefined)
  }

  const drainBuffer = (): void => {
    for (;;) {
      if (buf.length === 0) return
      // 检查是否以 Content-Length 帧头开头
      const headPreview = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii')
      if (/^Content-Length:/i.test(headPreview)) {
        const sepIdx = buf.indexOf('\r\n\r\n')
        if (sepIdx < 0) return
        const headerStr = buf.subarray(0, sepIdx).toString('ascii')
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr)
        if (!m) {
          buf = buf.subarray(sepIdx + 4)
          continue
        }
        const len = Number(m[1])
        const bodyStart = sepIdx + 4
        if (buf.length < bodyStart + len) return
        useContentLength = true
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8')
        buf = buf.subarray(bodyStart + len)
        enqueueLine(body)
        continue
      }

      const nlIdx = buf.indexOf(0x0a)
      if (nlIdx < 0) return
      const line = buf.subarray(0, nlIdx).toString('utf8')
      buf = buf.subarray(nlIdx + 1)
      enqueueLine(line)
    }
  }

  process.stdin.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    drainBuffer()
  })
  process.stdin.resume()
}

// 仅作为独立子进程直接运行时启动 Stdio MCP Server
const isMain = (() => {
  try {
    return Boolean(process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)))
  } catch {
    return false
  }
})()

if (isMain) {
  startBuiltinMcpStdioServer(parseServerArgs(process.argv.slice(2)))
}
