/**
 * 服务器运维查看（开发/测试环境直连 SSH，密码认证，纯 Node ssh2，无 Python）。
 *
 * 用法: node ssh_exec.mjs <host> <user> <command> [--password-env VAR] [--timeout N]
 * 凭据经环境变量传入（默认 SERVER_SSH_PASSWORD），不出现在命令行参数里。
 * ssh2 已 vendor 在本目录 node_modules/，随技能资源一起物化，无需安装时 npm install。
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(here, 'noop.js'))
const { Client } = require('ssh2')

const args = process.argv.slice(2)
if (args.length < 3) {
  console.error('用法: ssh_exec.mjs <host> <user> <command> [--password-env VAR] [--timeout N]')
  process.exit(2)
}
const [host, user, command] = args
let pwEnv = 'SERVER_SSH_PASSWORD'
let timeoutSec = 30
for (let i = 3; i < args.length; i++) {
  if (args[i] === '--password-env' && args[i + 1]) pwEnv = args[++i]
  else if (args[i] === '--timeout' && args[i + 1]) timeoutSec = Number(args[++i]) || 30
}
const password = process.env[pwEnv] || ''
if (!password) {
  console.error(`[错误] 环境变量 ${pwEnv} 未设置（SSH 密码）`)
  process.exit(2)
}

const conn = new Client()
let out = ''
let errOut = ''
const timer = setTimeout(() => {
  if (out) process.stdout.write(out.endsWith('\n') ? out : out + '\n')
  if (errOut.trim()) process.stdout.write('[stderr] ' + (errOut.endsWith('\n') ? errOut : errOut + '\n'))
  console.error(`[超时] ${timeoutSec}s 内未完成`)
  try { conn.end() } catch {}
  process.exit(1)
}, timeoutSec * 1000)

conn.on('ready', () => {
  conn.exec(command, (err, stream) => {
    if (err) {
      console.error(`[执行失败] ${err.message}`)
      clearTimeout(timer)
      conn.end()
      process.exit(1)
    }
    stream.on('data', (d) => { out += d.toString('utf8') })
    stream.stderr.on('data', (d) => { errOut += d.toString('utf8') })
    stream.on('close', (code) => {
      clearTimeout(timer)
      if (out) process.stdout.write(out.endsWith('\n') ? out : out + '\n')
      if (errOut.trim()) process.stdout.write('[stderr] ' + (errOut.endsWith('\n') ? errOut : errOut + '\n'))
      conn.end()
      process.exit(code ?? 0)
    })
  })
})
conn.on('error', (e) => {
  clearTimeout(timer)
  console.error(`[连接失败] ${user}@${host}: ${e.message}`)
  process.exit(1)
})
conn.connect({
  host,
  port: 22,
  username: user,
  password,
  readyTimeout: 10000,
  tryKeyboard: true,
})
// 部分服务器只放行 keyboard-interactive 密码认证
conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
  finish([password])
})