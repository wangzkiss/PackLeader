/**
 * DBX MCP 桥接：以 stdio 方式拉起 @dbx-app/mcp-server，做一次 MCP 调用后退出。
 *
 * 用法：node dbx_mcp_bridge.js <toolName> [argsJSON]
 *   node dbx_mcp_bridge.js dbx_list_connections
 *   node dbx_mcp_bridge.js dbx_execute_query '{"connection_name":"dev-mysql","sql":"SELECT 1"}'
 *   node dbx_mcp_bridge.js --list-tools          # 只列服务端工具清单（探路用）
 *
 * 连接配置来自 DBX 本地存储（DBX_DATA_DIR 可覆盖）或 DBX Web（DBX_WEB_URL/PASSWORD）。
 * 启动命令由环境变量 DBX_MCP_COMMAND 指定（默认 dbx-mcp-server，npm 全局安装后可用）。
 */
'use strict'
const { spawn } = require('node:child_process')

const toolName = process.argv[2]
let toolArgs = {}
// 参数两种给法：第三个参数直接传 JSON，或 --args-file <path>（避免 shell 剥引号）
const argsFileIdx = process.argv.indexOf('--args-file')
if (argsFileIdx >= 0 && process.argv[argsFileIdx + 1]) {
  try {
    toolArgs = JSON.parse(require('node:fs').readFileSync(process.argv[argsFileIdx + 1], 'utf8'))
  } catch (e) {
    console.error('args-file 读取/解析失败: ' + e.message)
    process.exit(2)
  }
} else if (process.argv[3] && process.argv[3] !== '--args-file') {
  try {
    toolArgs = JSON.parse(process.argv[3])
  } catch (e) {
    console.error('argsJSON 不是合法 JSON: ' + e.message)
    process.exit(2)
  }
}
if (!toolName) {
  console.error('用法: node dbx_mcp_bridge.js <toolName|--list-tools> [argsJSON]')
  process.exit(2)
}

// 启动命令：DBX_MCP_COMMAND 可以是 "dbx-mcp-server" 或 "node C:\\path\\dbx-mcp-server.js"
const cmdLine = (process.env.DBX_MCP_COMMAND || 'dbx-mcp-server').trim()
const parts = cmdLine.match(/(?:[^\s"]+|"[^"]*")+/g) || ['dbx-mcp-server']
const cmd = parts[0].replace(/^"|"$/g, '')
const cmdArgs = parts.slice(1).map((s) => s.replace(/^"|"$/g, ''))

const child = spawn(cmd, cmdArgs, {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: process.env,
  // Windows 上 npm 全局命令是 .cmd shim，必须经 shell 才能解析
  shell: process.platform === 'win32',
})

let stderrBuf = ''
child.stderr.on('data', (b) => {
  stderrBuf += b.toString('utf8')
  if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192)
})

let spawnFailed = false
child.on('error', (e) => {
  spawnFailed = true
  console.error(
    `[无法启动 DBX MCP] ${cmd}\n${e.message}\n` +
      '先安装：npm install -g @dbx-app/mcp-server；或在设置里把 DBX_MCP_COMMAND 填成完整启动命令。'
  )
  process.exit(127)
})

// ---- 极简 MCP stdio 客户端：按行读 JSON-RPC ----
let buf = ''
const pending = new Map()
let nextId = 1
function send(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}
child.stdout.on('data', (b) => {
  buf += b.toString('utf8')
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue // 非 JSON 行（日志）忽略
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else p.resolve(msg.result)
    }
  }
})

const TIMEOUT_MS = Number(process.env.DBX_MCP_TIMEOUT_MS || 90000)
const timer = setTimeout(() => {
  console.error(`[超时] DBX MCP ${TIMEOUT_MS}ms 未响应。stderr 尾部:\n${stderrBuf.slice(-2000)}`)
  try { child.kill() } catch {}
  process.exit(1)
}, TIMEOUT_MS)

function textOf(result) {
  // MCP tools/call 结果：{ content: [{type:'text',text}], isError? }
  if (!result) return '(空结果)'
  if (Array.isArray(result.content)) {
    const texts = result.content.filter((c) => c.type === 'text').map((c) => c.text)
    const out = texts.join('\n')
    return result.isError ? `[DBX 报错] ${out}` : out || '(无文本输出)'
  }
  return JSON.stringify(result, null, 2)
}

async function main() {
  await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'packleader-dbx-skill', version: '1.0.0' },
  })
  notify('notifications/initialized', {})

  if (toolName === '--list-tools') {
    const r = await send('tools/list', {})
    const tools = (r && r.tools) || []
    console.log(`DBX MCP 工具数: ${tools.length}`)
    for (const t of tools) console.log(`- ${t.name}: ${(t.description || '').split('\n')[0].slice(0, 120)}`)
  } else {
    const r = await send('tools/call', { name: toolName, arguments: toolArgs })
    console.log(textOf(r))
    if (r && r.isError) process.exitCode = 1
  }
  clearTimeout(timer)
  try { child.stdin.end() } catch {}
  try { child.kill() } catch {}
  // 给子进程一点时间退出，避免 Windows 上管道挂住
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref()
}

main().catch((e) => {
  clearTimeout(timer)
  if (!spawnFailed) {
    console.error(`[DBX MCP 调用失败] ${e.message}`)
    if (stderrBuf) console.error('stderr 尾部:\n' + stderrBuf.slice(-2000))
  }
  try { child.kill() } catch {}
  process.exit(1)
})