/**
 * 开发桥：浏览器里的 UI（vite dev）↔ src/host.ts（stdin/stdout NDJSON）。
 * 正式形态是 C# 壳直接转发，不需要这个进程；这里只为了让前端能在普通浏览器里调。
 *
 *   node ui-web/scripts/bridge.mjs [--port 4399] [--cwd <dir>] [--data-dir <dir>] [--session <id>]
 *   打开 http://127.0.0.1:5173/?bridge=ws://127.0.0.1:4399
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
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

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

const broadcast = (obj) => {
  const text = JSON.stringify(obj)
  for (const c of clients) {
    if (c.readyState === c.OPEN) c.send(text)
  }
}

/**
 * 浏览器开发模式下没有 C# 壳，原本由壳处理的「读本地图片成 base64」在这里代劳：
 * 前端发 {t:'read-file', path, id} → 回 {t:'file-data', id, path, mime, data}
 * （协议与 build/desk.cs 的 ReadFileForUi 保持一致）。
 */
const handleReadFile = async (msg) => {
  const path = typeof msg.path === 'string' ? msg.path : ''
  const id = typeof msg.id === 'string' ? msg.id : path
  if (!path) {
    console.warn('[bridge] read-file 缺少 path，已忽略')
    return
  }
  try {
    const st = await stat(path)
    if (!st.isFile()) {
      console.warn(`[bridge] read-file 不是文件：${path}`)
      return
    }
    if (st.size > MAX_IMAGE_BYTES) {
      console.warn(`[bridge] read-file 超过 12MB 上限，已跳过：${path}`)
      return
    }
    const mime = MIME_BY_EXT[extname(path).toLowerCase()]
    if (!mime) {
      console.warn(`[bridge] read-file 不是可预览的图片类型，已跳过：${path}`)
      return
    }
    const buf = await readFile(path)
    broadcast({ t: 'file-data', id, path, mime, data: buf.toString('base64') })
  } catch (e) {
    console.warn(`[bridge] read-file 读取失败：${path}（${e?.message ?? e}）`)
  }
}

wss.on('connection', (ws) => {
  clients.add(ws)
  ws.on('message', (data) => {
    const line = data.toString().trim()
    if (!line) return
    // 带 t 字段且没有 cmd 字段的是「壳消息」（浏览器模式下的窗口/文件类请求），
    // 由开发桥本地处理，不再转给 host（否则 host 会报「未知命令」）
    if (line.startsWith('{')) {
      try {
        const msg = JSON.parse(line)
        if (msg && typeof msg.t === 'string') {
          if (msg.t === 'read-file') void handleReadFile(msg)
          return
        }
      } catch {
        /* 不是 JSON，按 host 命令转发 */
      }
    }
    host.stdin.write(`${line}\n`)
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