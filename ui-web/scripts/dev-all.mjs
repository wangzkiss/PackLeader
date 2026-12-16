/**
 * 一键启动 PackLeader Web 开发环境：
 *   1) Host 开发桥（WebSocket ↔ src/host.ts，默认 ws://127.0.0.1:4399）
 *   2) Vite 前端开发服务器（默认 http://localhost:5173）
 *
 * 启动完成后打印带 ?bridge= 的完整访问地址，并自动打开浏览器。
 *
 *   node ui-web/scripts/dev-all.mjs [--cwd <dir>] [--data-dir <dir>] [--session <id>]
 *                                   [--port 4399] [--vite-port 5173] [--no-open]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const here = dirname(fileURLToPath(import.meta.url))
const uiWeb = resolve(here, '..')
const repo = resolve(uiWeb, '..')

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback
}
const hasFlag = (name) => args.includes(`--${name}`)

const bridgePort = String(Number(flag('port', '4399')) || 4399)
const vitePort = flag('vite-port', '')
const cwd = resolve(flag('cwd', process.cwd()))
const dataDir = flag('data-dir', '')
const session = flag('session', '')
const autoOpen = !hasFlag('no-open')

const bridgeScript = join(uiWeb, 'scripts', 'bridge.mjs')
const hostEntry = join(repo, 'src', 'host.ts')
const viteBin = join(uiWeb, 'node_modules', 'vite', 'bin', 'vite.js')

for (const [what, p] of [['Host 入口', hostEntry], ['开发桥脚本', bridgeScript]]) {
  if (!existsSync(p)) {
    console.error(`[dev] 找不到${what}：${p}`)
    process.exit(1)
  }
}
if (!existsSync(viteBin)) {
  console.error('[dev] 找不到 vite，请先在 ui-web 目录执行 npm install')
  process.exit(1)
}

const children = []
let shuttingDown = false

const killChild = (child) => {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      child.kill('SIGTERM')
    } catch {
      /* 忽略 */
    }
  }
}

const shutdown = (code = 0) => {
  if (shuttingDown) return
  shuttingDown = true
  for (const c of children) killChild(c)
  process.exit(code)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('exit', () => {
  for (const c of children) killChild(c)
})

const waitPort = (port, timeoutMs = 20_000) =>
  new Promise((resolvePort) => {
    const deadline = Date.now() + timeoutMs
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port: Number(port) })
      sock.once('connect', () => {
        sock.destroy()
        resolvePort(true)
      })
      sock.once('error', () => {
        sock.destroy()
        if (Date.now() > deadline) resolvePort(false)
        else setTimeout(tryOnce, 200)
      })
    }
    tryOnce()
  })

const openBrowser = (url) => {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
    }
  } catch {
    /* 打不开浏览器不影响服务 */
  }
}

let viteUrl = ''
let announced = false

const announce = async () => {
  if (announced) return
  if (!viteUrl) return
  announced = true
  const ok = await waitPort(bridgePort, 20_000)
  if (!ok) console.warn(`[dev] 等待开发桥端口 ${bridgePort} 超时，请看上方日志`)
  const openUrl = `${viteUrl}?bridge=ws://127.0.0.1:${bridgePort}`
  console.log('')
  console.log('────────────────────────────────────────────────────────')
  console.log(`[dev] 前端地址：      ${viteUrl}`)
  console.log(`[dev] 后端开发桥：    ws://127.0.0.1:${bridgePort}  (→ src/host.ts)`)
  console.log(`[dev] 打开这个地址：  ${openUrl}`)
  console.log('────────────────────────────────────────────────────────')
  console.log('')
  if (autoOpen) openBrowser(openUrl)
}

console.log(`[dev] 工作目录：${cwd}`)
console.log(`[dev] 启动 Host 开发桥 ws://127.0.0.1:${bridgePort} …`)
const bridgeArgs = [bridgeScript, '--port', bridgePort, '--cwd', cwd, '--quiet']
if (dataDir) bridgeArgs.push('--data-dir', resolve(dataDir))
if (session) bridgeArgs.push('--session', session)
const bridge = spawn(process.execPath, bridgeArgs, { cwd: repo, stdio: 'inherit' })
children.push(bridge)
bridge.on('error', (e) => {
  console.error(`[dev] 开发桥启动失败：${e.message}`)
  shutdown(1)
})
bridge.on('exit', (code) => {
  if (shuttingDown) return
  console.error(`[dev] 开发桥已退出（code=${code}），正在停止前端…`)
  shutdown(code ?? 0)
})

console.log('[dev] 启动 Vite 前端 …')
const viteArgs = [viteBin]
if (vitePort) viteArgs.push('--port', vitePort)
const vite = spawn(process.execPath, viteArgs, {
  cwd: uiWeb,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
})
children.push(vite)
vite.on('error', (e) => {
  console.error(`[dev] Vite 启动失败：${e.message}`)
  shutdown(1)
})
vite.on('exit', (code) => {
  if (shuttingDown) return
  console.error(`[dev] Vite 已退出（code=${code}），正在停止后端…`)
  shutdown(code ?? 0)
})

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
const onViteOutput = (chunk, isErr) => {
  const text = chunk.toString()
  ;(isErr ? process.stderr : process.stdout).write(text)
  if (viteUrl) return
  const m = /(https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?)/.exec(stripAnsi(text))
  if (m) {
    viteUrl = m[1]
    void announce()
  }
}
vite.stdout.on('data', (c) => onViteOutput(c, false))
vite.stderr.on('data', (c) => onViteOutput(c, true))

// 兜底：vite 输出格式变了没解析到地址时，按默认端口拼一个
setTimeout(() => {
  if (viteUrl) return
  viteUrl = `http://localhost:${vitePort || '5173'}/`
  void announce()
}, 8000).unref?.()
