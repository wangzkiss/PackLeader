/**
 * 开发桥：浏览器里的 UI（vite dev）↔ src/host.ts（stdin/stdout NDJSON）。
 * 正式形态是 C# 壳直接转发，不需要这个进程；这里只为了让前端能在普通浏览器里调。
 *
 *   node ui-web/scripts/bridge.mjs [--port 4399] [--cwd <dir>] [--data-dir <dir>] [--session <id>]
 *   打开 http://127.0.0.1:5173/?bridge=ws://127.0.0.1:4399
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const port = Number(flag('port', '4399'))
const cwd = flag('cwd', process.cwd())
const dataDir = flag('data-dir', '')
const session = flag('session', '')
// dev-all.mjs 自己会打印最终访问地址，这里就不重复提示固定的 5173（vite 换端口时会误导）
const quiet = args.includes('--quiet')

const node = process.execPath
const entry = join(repo, 'src', 'host.ts')
if (!existsSync(entry)) {
  console.error(`找不到 ${entry}`)
  process.exit(1)
}

const argv = ['--disable-warning=ExperimentalWarning', entry, '--cwd', cwd]
if (dataDir) argv.push('--data-dir', dataDir)
if (session) argv.push('--resume', session)

const host = spawn(node, argv, {
  cwd: repo,
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, PL_PERF: process.env.PL_PERF ?? 'off' },
})

const clients = new Set()

const wss = new WebSocketServer({ host: '127.0.0.1', port }, () => {
  console.log(`[bridge] ws://127.0.0.1:${port} → ${entry} (cwd=${cwd})`)
  if (!quiet) console.log(`[bridge] 打开 http://127.0.0.1:5173/?bridge=ws://127.0.0.1:${port}`)
})

wss.on('connection', (ws) => {
  clients.add(ws)
  ws.on('message', (data) => {
    const line = data.toString().trim()
    if (line) host.stdin.write(`${line}\n`)
  })
  ws.on('close', () => clients.delete(ws))
})

let buf = ''
host.stdout.setEncoding('utf8')
host.stdout.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(line)
    }
  }
})

host.on('exit', (code) => {
  console.log(`[bridge] host 退出 ${code}`)
  wss.close()
  process.exit(0)
})

process.on('SIGINT', () => {
  host.kill()
  wss.close()
  process.exit(0)
})