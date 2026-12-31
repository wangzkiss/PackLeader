/**
 * 命令工具：一次性 shell（不做持久 PTY）。
 *
 * shell 解析顺序（Windows）：PL_SHELL > PATH 里的 pwsh > Program Files\PowerShell\7 >
 * PATH 里的 powershell > %SystemRoot%\System32\WindowsPowerShell\v1.0。
 * 只装了 Windows PowerShell 5.1 的机器上必须能跑——5.1 不支持 `&&`，工具描述里会说明。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { killProcessTree } from '../core/proc.ts'
import type { Tool } from '../core/tools.ts'
import { needString, optNumber } from '../core/tools.ts'

const isWin = process.platform === 'win32'

// 明确的失败字样：出现这些就别再当「良性进度」安慰模型
const FAIL_HINT_RE =
  /(?:^|\n)\s*(?:fatal:|error:|remote:[ \t]*(?:error|fatal)|!\s*\[rejected\]|Permission denied|Authentication failed|Could not read from remote|\[ERROR\]|(?:\[INFO\]\s*)?BUILD FAILURE\b|(?:\[INFO\]\s*)?Tests run:\s*\d+,\s*(?:Failures:\s*[1-9]\d*|Errors:\s*[1-9]\d*))/i

// Maven 等工具在 stdout 明确宣告构建/测试成功（即使管道/PowerShell 返回非 0 退出码）
const MAVEN_SUCCESS_RE =
  /(?:^|\n)\s*(?:(?:\[INFO\]\s*)?BUILD SUCCESS\s*$|(?:\[INFO\]\s*)?Tests run:\s*\d+,\s*Failures:\s*0,\s*Errors:\s*0\b)/im

const FAKE_FAILURE_HINT =
  '[提示] 上面的非 0 退出码不是命令真的失败：Windows PowerShell 把原生命令（git / ssh 等）写到 stderr 的' +
  '正常进度/提示当成了错误记录（NativeCommandError / RemoteException），命令实际已执行成功，已按成功处理。' +
  '先看实际效果（分支推上去没、文件变没变、输出里的结果）再决定下一步，别重跑同一条命令。'

// 原生命令（git / curl 等）写到 stderr 的正常进度与提示行——只有这些行时，非 0 退出码多半是 PowerShell 的锅
const BENIGN_LINE_RES: RegExp[] = [
  /^\s*$/,
  /^\s*remote:/i,
  /^\s*\S+\s*:\s*remote:/i, // PowerShell 给命令套了前缀时的 "git : remote: ..."
  /^\s*To\s+\S+/,
  /^\s*\S+:\S+\s*$/, // To 10.1.1.217:dev-energy/eoenergy.git（走 2>&1 合并时也可能单独成行）
  /^\s*\S+(?:\s+\S+)*\s+->\s+\S+/, // 13ad7a25..77dcf04a  2.11.0.p1215 -> 2.11.0.p1215 / * [new branch] a -> a
  /^\s*(?:Counting|Compressing|Writing|Receiving|Resolving|Enumerating|Delta|Unpacking|Checking)\b/i,
  /^\s*Total\s+\d+/i,
  /^\s*hint:/i,
  /^\s*Warning:\s*Permanently added\b/i, // ssh 首次连主机的 known_hosts 提示
  /^\s*\[(?:INFO|WARNING)\]/i, // Maven 进度与告警行
  /^\s*BUILD SUCCESS\s*$/i,
  /^\s*Tests run:\s*\d+,\s*Failures:\s*0,\s*Errors:\s*0\b/i,
]

/**
 * PowerShell 给原生命令 stderr 套的报错壳子：英文（At line:1 char:1）与中文（所在位置 行:1 字符: 141）
 * 两种形态都要认——只认英文的话中文 Windows 上 git push 的假失败全都认不出来。
 */
const PS_WRAP_RE =
  /^\s*(?:At (?:line|char|position)\s*[:：]|At [\w.]+:|所在位置|行\s*[:：]|字符\s*[:：]|\+|~+\s*$|\s*CategoryInfo\b|\s*FullyQualifiedErrorId\b|Exception\b)/i

/**
 * stderr 是不是「只有外部工具的良性进度/提示行」——例如 git push 的 remote: / To ... / 分支更新行。
 * 这类 stderr 配上非 0 退出码，基本都是 Windows PowerShell 把 stderr 当错误记录的假失败。
 */
export function looksLikeProgressOnlyStderr(stderr: string): boolean {
  const s = stderr.trim()
  if (!s) return false
  if (FAIL_HINT_RE.test(s)) return false
  let matched = 0
  for (const line of s.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (PS_WRAP_RE.test(line)) continue
    if (BENIGN_LINE_RES.some((re) => re.test(line))) {
      matched++
      continue
    }
    // PowerShell 给原生命令写的行会加「命令名 : 」前缀（"git : To ssh://..."），剥掉后再认一次
    const stripped = line.replace(/^\S+\s+:\s+/, '')
    if (stripped !== line && BENIGN_LINE_RES.some((re) => re.test(stripped))) {
      matched++
      continue
    }
    return false
  }
  return matched > 0
}

/**
 * 这次非 0 退出码是不是 PowerShell 把 stderr 当错误记的「假失败」。
 * 先看有没有真错误字样（rejected / fatal: / error: …）——有就绝不能算成功，
 * 否则会把 git push 被拒这种真失败也归成 ok。
 */
export function looksLikeFalseFailure(stderr: string, exitCode: number, stdout = ''): boolean {
  if (exitCode === 0) return false
  if (FAIL_HINT_RE.test(stderr) || (stdout && FAIL_HINT_RE.test(stdout))) return false
  if (stdout && MAVEN_SUCCESS_RE.test(stdout)) return true
  return /NativeCommandError|RemoteException/i.test(stderr) || looksLikeProgressOnlyStderr(stderr)
}

// 控制台输出统一成 UTF-8：中文 Windows 上 PowerShell 5.1 默认按 GBK 往管道里写，
// 我们按 UTF-8 解就是一片「����」。前面拼在每条命令上，模型不用再自己 chcp。
const PS_UTF8 = 'try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{};'
const PS51_UTF8 = PS_UTF8 + 'try{$OutputEncoding=[Text.Encoding]::UTF8}catch{};'
const CMD_UTF8 = 'chcp 65001>nul & '

export interface ShellSpec {
  file: string
  label: string
  /** 5.1 不支持 && / ||，需要提示模型 */
  legacy: boolean
  /** 每条命令前拼的初始化片段：把输出编码定成 UTF-8 */
  prefix: string
  args: (command: string) => string[]
}

function findOnPath(name: string): string | undefined {
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, name + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function firstExisting(paths: Array<string | undefined>): string | undefined {
  return paths.filter((p): p is string => Boolean(p)).find((p) => existsSync(p))
}

function inferLegacy(file: string): boolean {
  return /powershell(\.exe)?$/i.test(basename(file)) || basename(file).toLowerCase() === 'cmd.exe'
}

function specFor(file: string): ShellSpec {
  const base = basename(file).toLowerCase()
  if (base.startsWith('cmd')) {
    return { file, label: 'cmd.exe', legacy: true, prefix: CMD_UTF8, args: (c) => ['/d', '/s', '/c', CMD_UTF8 + c] }
  }
  if (!isWin || base.includes('pwsh')) {
    if (!isWin) return { file, label: basename(file), legacy: false, prefix: '', args: (c) => ['-lc', c] }
    return {
      file,
      label: 'PowerShell 7',
      legacy: false,
      prefix: PS_UTF8,
      // -ExecutionPolicy Bypass 只对本次子进程生效：否则默认 Restricted 下 npm test 会因为
      // 找到 npm.ps1 而被「禁止运行脚本」拦掉（Windows 上 npm / pnpm 等都有 .ps1 shim）
      args: (c) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8 + c],
    }
  }
  return {
    file,
    label: inferLegacy(file) ? 'Windows PowerShell 5.1' : basename(file),
    legacy: inferLegacy(file),
    prefix: PS51_UTF8,
    args: (c) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS51_UTF8 + c],
  }
}

let cached: ShellSpec | undefined

export function resolveShell(): ShellSpec {
  if (cached) return cached
  const override = process.env.PL_SHELL
  if (override) {
    cached = specFor(override)
    return cached
  }
  if (!isWin) {
    const bash = findOnPath('bash') ?? findOnPath('sh')
    cached = bash ? specFor(bash) : specFor('/bin/sh')
    return cached
  }
  const pwsh =
    findOnPath('pwsh') ??
    firstExisting([
      process.env.ProgramFiles ? join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe') : undefined,
      process.env.ProgramW6432 ? join(process.env.ProgramW6432, 'PowerShell', '7', 'pwsh.exe') : undefined,
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe') : undefined,
    ])
  if (pwsh) {
    cached = specFor(pwsh)
    return cached
  }
  const legacy =
    findOnPath('powershell') ??
    firstExisting([
      process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : undefined,
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ]) ??
    findOnPath('cmd')
  cached = specFor(legacy ?? 'powershell.exe')
  return cached
}

export interface ShellRunResult {
  stdout: string
  stderr: string
  exitCode: number
  /** 撞了 timeoutMs 被杀 */
  timedOut: boolean
  /** 被外部 signal 取消（用户点停止 / 切会话 / 步数预算收尾），不是命令自己的毛病 */
  aborted: boolean
  ms: number
}

export function runShell(
  command: string,
  opts: {
    cwd: string
    timeoutMs?: number
    signal?: AbortSignal
    maxBytes?: number
    shell?: ShellSpec
    env?: Record<string, string>
  } = { cwd: process.cwd() },
): Promise<ShellRunResult> {
  const started = Date.now()
  const timeoutMs = opts.timeoutMs ?? 300_000
  const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024
  const shell = opts.shell ?? resolveShell()

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const child = spawn(shell.file, shell.args(command), {
      cwd: opts.cwd,
      windowsHide: true,
      env: {
        ...process.env,
        NO_COLOR: '1',
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        // 中文 Windows 上 Python 管道默认走 GBK，不设这两项会把中文输出变成乱码
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        ...(opts.env ?? {}),
      },
    })

    const finish = (exitCode: number) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr, exitCode, timedOut, aborted, ms: Date.now() - started })
    }

    // 中断 / 超时：Windows 上 child.kill() 只杀掉直接子进程（powershell / cmd），命令里再拉起的
    // 孙进程（node、python、构建工具）还活着并握着 stdout 管道，close 事件就一直不来——
    // runShell 的 promise 永远不 resolve，界面上就是「点了停止还在跑」。所以按整棵树杀。
    const killTree = () => {
      killProcessTree(child, {
        sigkillAfterMs: 2000,
        onFallback: () => finish(-1),
        fallbackMs: 4000,
      })
    }

    // 超时与取消要分开记：日志里出现过 992ms 就报「超时被终止」的，实际是点了停止——
    // 模型看到「超时」会去重跑并加长 timeout，同一条命令白白跑了 7 遍。
    const onTimeout = () => {
      if (settled) return
      timedOut = true
      killTree()
    }
    const onAbort = () => {
      if (settled) return
      aborted = true
      killTree()
    }

    timer = setTimeout(onTimeout, timeoutMs)
    // 已经 abort 过的 signal 不会再触发事件，这里补一次，免得工具白跑到底
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })

    // 一个 UTF-8 汉字可能横跨两个 chunk，逐块 toString('utf8') 会把末尾半个字变成「�」。
    // StringDecoder 留着跨块的半个字符，下一块到了再拼——日志里满屏的「四步走一�?」就是这个。
    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    child.stdout?.on('data', (b: Buffer) => {
      if (stdout.length + b.length <= maxBytes) stdout += outDec.write(b)
    })
    child.stderr?.on('data', (b: Buffer) => {
      if (stderr.length + b.length <= maxBytes) stderr += errDec.write(b)
    })
    child.on('error', (e) => {
      stderr = `[无法启动 shell] ${shell.file}\n${e.message}\n` +
        `可用 PL_SHELL 指定解释器；Windows 上也可安装 PowerShell 7。`
      finish(127)
    })
    child.on('close', (code) => {
      // 把两个解码器里可能剩的半个字吐完，再算完
      stdout += outDec.end()
      stderr += errDec.end()
      finish(code ?? -1)
    })
  })
}

export function createShellTools(opts: {
  cwd: string
  timeoutMs?: number
  jobs?: import('./jobs.ts').JobManager
  onJobDone?: (job: import('./jobs.ts').Job) => void
}): Tool[] {
  const shell: ShellSpec = resolveShell()
  const legacyHint = shell.legacy ? '注意这是 Windows PowerShell 5.1：不支持 && 和 ||，请用 ; 分隔语句。' : ''
  // 输出编码由 runShell 在每条命令前自动设好，但描述里不写明的话模型会照旧自己拼
  // chcp 65001 / $OutputEncoding（日志里 219/271 条命令带了手工前缀，还有拼错把注释带崩的）。
  const utf8Hint = shell.prefix
    ? '输出已由工具自动按 UTF-8 解码，中文不会乱码：不要再自己加 chcp 65001 或设 $OutputEncoding，纯属多余。'
    : ''
  const tool: Tool = {
    name: 'shell',
    description: isWin
      ? `执行一条 ${shell.label} 命令（一次性，不保留状态）。工作目录是 workspace 根。${legacyHint}${utf8Hint}` +
        '复杂脚本、带中文或引号的命令，先 write 到临时文件再用 -File 执行，比在命令行里拼更稳。' +
        '预计要跑几十秒以上的命令（全套测试、构建、下载、长时间等待）直接 background=true 起后台作业，' +
        '再用 job_output 取结果，不要同步干等。' +
        '要等进程/端口/窗口/文件出现，用 waitfor，别在命令里 sleep。'
      : `执行一条 ${shell.label} 命令（一次性，不保留状态）。工作目录是 workspace 根。${utf8Hint}` +
        '预计要跑很久的命令直接 background=true 起后台作业，用 job_output 取结果。' +
        '要等端口/文件出现，用 waitfor，别在命令里 sleep。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令' },
        timeout_ms: { type: 'integer', description: '超时毫秒，默认 300000' },
        background: { type: 'boolean', description: '后台运行：立即返回作业号不阻塞，用 job_output 取输出、job_kill 终止。构建/部署/长扫描用它' },
        description: { type: 'string', description: '一句话说明这条命令干什么（进作业列表，方便回看）' },
      },
      required: ['command'],
    },
    permission: 'write',
    async run(ctx, args) {
      const command = needString(args, 'command')
      const timeoutMs = optNumber(args, 'timeout_ms') ?? opts.timeoutMs ?? 300_000
      if (args.background === true) {
        if (!opts.jobs) return { content: '后台作业未启用（缺少作业管理器）', exitCode: 2 }
        const job = opts.jobs.start({
          command,
          cwd: opts.cwd,
          sessionId: ctx.sessionId,
          description: typeof args.description === 'string' ? args.description : undefined,
          shell,
          onDone: opts.onJobDone,
        })
        return {
          content: `已转后台运行：${job.id}（pid ${job.pid ?? '?'}）。用 job_output(job="${job.id}") 取输出（支持 wait_ms 等增量），job_list 看全部，job_kill 终止。完成后会自动收到提醒。`,
          exitCode: 0,
          meta: { jobId: job.id },
        }
      }
      // 有作业管理器时，前台命令也落成临时作业跑：
      //  - 未超时前标记为 foreground（不进界面作业条、不触发 onJobDone 插话、跑完自动清日志）
      //  - 一旦超时才 promoteToBackground 正式转为后台作业并挂上 onJobDone 提醒
      if (opts.jobs) {
        const job = opts.jobs.start({
          command,
          cwd: opts.cwd,
          sessionId: ctx.sessionId,
          foreground: true,
          description: typeof args.description === 'string' ? args.description : undefined,
          shell,
        })
        const deadline = Date.now() + timeoutMs
        let cursor = 0
        let text = ''
        let truncated = false
        for (;;) {
          if (ctx.signal?.aborted) {
            opts.jobs.kill(job.id)
            void opts.jobs.remove(job.id)
            return {
              content:
                (text ? text.trimEnd() + '\n' : '') +
                '[命令被取消：不是命令本身出错——用户点了停止或切走了会话。同一命令可以直接重发，不用加长 timeout]\n[exit code: -1]',
              exitCode: -1,
            }
          }
          const r = await opts.jobs.read(job, cursor, 60_000)
          if (r.text && !truncated) {
            text += r.text
            if (text.length > 300_000) {
              text = text.slice(0, 300_000) + '\n… [输出过长，已截断]'
              truncated = true
            }
          }
          cursor = r.next
          // r.done 仅在进程已结束且 cursor >= job.bytes（所有已刷盘字节都读完）时才为 true
          if (r.done) break
          if (Date.now() >= deadline) {
            opts.jobs.promoteToBackground(job.id, opts.onJobDone)
            const head = text.trimEnd() ? text.trimEnd() + '\n' : ''
            return {
              content:
                head +
                `[命令超过 ${timeoutMs}ms 仍未结束，已转后台继续运行：${job.id}。` +
                `用 job_output(job="${job.id}", cursor=${cursor}) 取后续输出（可加 wait_ms / until_exit），job_kill 可终止。完成后会自动收到提醒。]`,
              exitCode: 0,
              meta: { jobId: job.id },
            }
          }
          // 还有未读字节时立即继续抽干，避免输出 >60KB 时白等 200ms
          if (cursor < job.bytes) continue
          await new Promise((res) => setTimeout(res, 200))
        }
        const status = job.status
        const exitCode = job.exitCode
        const stderr = job.stderr
        const elapsedMs = Date.now() - job.startedAt
        await opts.jobs.remove(job.id)
        if (status === 'killed') {
          return { content: (text ? text.trimEnd() + '\n' : '') + `[作业 ${job.id} 已被终止]\n[exit code: ${exitCode ?? -1}]`, exitCode: exitCode ?? -1, meta: { jobId: job.id } }
        }
        const out = text.trimEnd()
        const parts2: string[] = []
        if (out) parts2.push(out)
        parts2.push(`[exit code: ${exitCode}]`)
        // PowerShell 假失败（与原 runShell 分支同口径）：真的假失败就把退出码归 0，
        // 否则审计里还是记成 failed、模型看到非 0 又去重跑同一条命令。
        const fake = looksLikeFalseFailure(stderr, exitCode ?? 0, out)
        if (fake) parts2.push(FAKE_FAILURE_HINT)
        return {
          content: parts2.join('\n'),
          exitCode: fake ? 0 : (exitCode ?? 0),
          meta: { ms: elapsedMs, ...(fake ? { fakeExit: exitCode ?? 1 } : {}) },
        }
      }
      const r = await runShell(command, {
        cwd: opts.cwd,
        timeoutMs,
        signal: ctx.signal,
        shell,
      })
      const parts: string[] = []
      if (r.stdout.trim()) parts.push(r.stdout.trimEnd())
      if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trimEnd()}`)
      if (r.timedOut) parts.push(`[命令超时被终止：超过 ${timeoutMs}ms]`)
      if (r.aborted) {
        parts.push(
          '[命令被取消：不是命令本身出错——用户点了停止或切走了会话。同一命令可以直接重发，不用加长 timeout]',
        )
      }
      parts.push(`[exit code: ${r.exitCode}]`)
      // PowerShell 5.1 会把原生命令（git / curl / 进度条类）写到 stderr 的信息当 NativeCommandError，
      // 退出码跟着变非 0，命令其实已成功。这里说一句并把退出码归 0，免得模型当成失败去重跑、
      // 审计里也把它记成一次失败（日志里 3 次 git push 成功全是这种假失败）。
      const fake = looksLikeFalseFailure(r.stderr, r.exitCode, r.stdout)
      if (fake) parts.push(FAKE_FAILURE_HINT)
      return {
        content: parts.join('\n'),
        exitCode: fake ? 0 : r.exitCode,
        meta: { ms: r.ms, ...(fake ? { fakeExit: r.exitCode } : {}) },
      }
    },
  }
  return [tool]
}
