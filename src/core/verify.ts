/**
 * 验证闭环：这一轮真的改过文件，就在收尾前替你把项目测试跑一遍。
 *
 * 为什么值得做：模型说"改好了"是最不可信的一句话。让它自己看到红的测试输出，
 * 修起来比让人去看、再回来描述，成本低一个数量级。
 *
 * 三条自我约束：
 *  - 只有 write/edit 成功落盘才算"改过"，纯读的轮次不跑（省时间）
 *  - 最多重试 maxVerifyRounds 轮，避免"测试永远红 → 无限修"烧钱
 *  - 超时/输出都截断，测试挂住不能把 agent 一起挂住
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runShell } from '../tools/shell.ts'
import { checkAllChapters } from './novel.ts'

export interface Verifier {
  /** 人类可读的命令（界面与日志里显示这个）；没给 command 时也拿它去 shell 跑 */
  label: string
  /** 从哪认出来的（写进日志，方便解释为什么跑了这个） */
  reason: string
  /**
   * 真正拿去执行命令。只有「显示名」和「可执行名」不一致时才需要：
   * Windows 上 npm/pnpm/yarn 得写成 npm.cmd（见 detectVerifier 里的注释）。
   */
  command?: string
  /** 进程内验证器（可选，如 novel check）：不启 shell，直接返回 VerifyResult */
  run?: (root: string) => Promise<VerifyResult>
}

/**
 * 认项目：node 优先看 package.json 的 test script（这是最普遍、最不容易误判的信号），
 * 然后 Rust / Go / Python 的常见标记文件。
 * 认不出来就返回 null —— 宁可不验证，也不要瞎跑一条错的命令。
 */
export function detectVerifier(root: string): Verifier | null {
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      // Windows 上的 package.json 常带 BOM（PowerShell 的 Set-Content 默认就写），
      // 不剥掉 JSON.parse 会直接抛，然后就会误判成"没有测试入口"
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '')) as { scripts?: Record<string, string> }
      if (pkg.scripts?.test?.trim()) {
        const pm = existsSync(join(root, 'pnpm-lock.yaml'))
          ? 'pnpm'
          : existsSync(join(root, 'yarn.lock'))
            ? 'yarn'
            : 'npm'
        // Windows 上验证命令是在 PowerShell 里跑的，而 PATH 里的 npm 会被解析成 npm.ps1：
        // 机器执行策略是 Restricted（默认）时直接拒绝执行脚本，于是「npm test」永远 exit 1。
        // 后果不是"少验证一次"，而是把假的失败输出回灌给模型让它去改本来对的代码。
        // 走 .cmd 批处理 shim 才能真跑起来；显示名仍写 npm，别让日志里出现 npm.cmd。
        const exe = process.platform === 'win32' ? `${pm}.cmd` : pm
        return {
          label: `${pm} test`,
          reason: 'package.json 的 test script',
          command: `${exe} test`,
        }
      }
    } catch {
      // package.json 坏了就当没有；真坏了模型自己会发现
    }
  }
  if (existsSync(join(root, 'Cargo.toml'))) return { label: 'cargo test -q', reason: 'Cargo.toml' }
  if (existsSync(join(root, 'go.mod'))) return { label: 'go test ./...', reason: 'go.mod' }
  for (const f of ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini']) {
    if (existsSync(join(root, f))) return { label: 'python -m pytest -q', reason: f }
  }
  if (existsSync(join(root, 'novel', 'novel.json'))) {
    return {
      label: 'novel check',
      reason: 'novel/novel.json',
      run: async (r) => {
        const t0 = Date.now()
        const { checked, issues } = await checkAllChapters(join(r, 'novel'), { limit: 3 })
        const errors = issues.filter((i) => i.level === 'error')
        const output = issues.length
          ? issues.map((i) => `[${i.level.toUpperCase()}][${i.rule}]${i.chapter ? ` ${i.chapter}` : ''} ${i.message}`).join('\n')
          : `novel check 通过（已检查最近 ${checked} 章，0 问题）`
        return {
          ok: errors.length === 0,
          label: 'novel check',
          exitCode: errors.length === 0 ? 0 : 1,
          ms: Date.now() - t0,
          output,
          timedOut: false,
        }
      },
    }
  }
  return null
}

export interface VerifyResult {
  ok: boolean
  label: string
  exitCode: number
  ms: number
  output: string
  timedOut: boolean
}

/** 只留头 2KB + 尾 6KB：测试结论在尾部，头部留着能看出跑了什么 */
export function clipOutput(stdout: string, stderr: string, headBytes = 2048, tailBytes = 6144): string {
  const text = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.trim()
  if (Buffer.byteLength(text, 'utf8') <= headBytes + tailBytes) return text
  const head = text.slice(0, headBytes)
  const tail = text.slice(-tailBytes)
  return `${head}\n\n… [中间省略 ${text.length - headBytes - tailBytes} 字] …\n\n${tail}`
}

/**
 * 退出码非 0，但输出看起来"全是通过"。
 *
 * 典型场景：测试进程被外部中断（杀进程、关窗口、机器重启、OOM）——输出停在半截，
 * 已经有若干 pass，统计里 fail 是 0，进程却没正常收尾，于是退出码不是 0。
 *
 * 为什么要单独识别：这时候输出里**没有失败信息**。如果照旧把"退出码 1"当成
 * "测试失败"回灌给模型让它修，它只能对着一段全绿的输出瞎改，把本来对的代码改坏。
 * 假失败回灌比不验证更糟 —— 和 Windows 上 npm.ps1 被策略拦住是同一类坑。
 *
 * 只认几种常见 runner 的统计行，认不出就老实返回 false（宁可当作真失败）。
 */
export function looksPassedDespiteExit(output: string): boolean {
  if (!output) return false
  const text = output
  // 出现过失败记号就不算（避免把"pass 5 / fail 0"以外的真实失败错判）
  if (/(?:^|\s)fail\s+[1-9]\d*\b/im.test(text)) return false
  if (/\b[1-9]\d*\s+(?:failing|failed)\b/i.test(text)) return false
  if (/^\s*(?:✖|✗|not ok\b)/m.test(text)) return false
  if (/\bFAILED\b/.test(text) && !/\b0 failed\b/i.test(text)) return false

  // node --test：'ℹ pass 278' / 'ℹ fail 0'
  const nodePass = /(?:^|\s)pass\s+[1-9]\d*\b/im.test(text) && /(?:^|\s)fail\s+0\b/im.test(text)
  // vitest / jest：'Tests  12 passed (12)'
  const vitest = /\b[1-9]\d*\s+passed\b/i.test(text) && !/\bfailed\b/i.test(text)
  // pytest：'5 passed in 0.12s'
  const pytest = /\b[1-9]\d*\s+passed\b/i.test(text) && /\bin\s+\d/i.test(text)
  // cargo：'test result: ok. 5 passed; 0 failed'
  const cargo = /test result: ok\./i.test(text)
  // go：'ok  \tpkg\t0.12s' 或 'PASS'
  const go = /^ok\s+\S+/m.test(text) || /^PASS$/m.test(text)

  return nodePass || vitest || pytest || cargo || go
}

/**
 * 本轮已经成功跑过的 shell 命令里，是否包含这条验证命令。
 *
 * 目的很窄：模型刚自己跑完 `npm test` 全绿、用户也让提交了，收尾时再替它跑一遍是纯重复。
 * 认不出就当作没跑过——宁可多跑一次，也不要因为认错了而漏掉真失败。
 *
 * 两条限制：
 *  - 带管道的命令（`npm test | Select-String`）退出码来自管道末端，不能证明测试通过，不算数
 *  - 只比命令主体（`npm test` / `cargo test -q`），`cd ui-web && npm test` 这类前置串联也算
 */
export function alreadyRanVerifier(passed: readonly string[], v: Verifier): boolean {
  if (v.run) return false
  const want = normCmd(v.command ?? v.label)
  if (!want) return false
  return passed.some((raw) => {
    const got = normCmd(raw)
    if (!got || got.includes('|')) return false
    return ` ${got} `.includes(` ${want} `)
  })
}

/** 小写、去 .cmd/.exe/.bat、去 2>&1、压空白：让 `npm.cmd test` 与 `npm test` 等价 */
function normCmd(s: string): string {
  return s
    .toLowerCase()
    .replace(/\.(?:cmd|exe|bat)\b/g, '')
    .replace(/2>&1/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export async function runVerifier(
  v: Verifier,
  opts: { root: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<VerifyResult> {
  if (v.run) return v.run(opts.root)
  const r = await runShell(v.command ?? v.label, {
    cwd: opts.root,
    timeoutMs: opts.timeoutMs ?? 180_000,
    signal: opts.signal,
  })
  const output = clipOutput(r.stdout, r.stderr)
  return {
    ok: r.exitCode === 0 && !r.timedOut,
    label: v.label,
    exitCode: r.exitCode,
    ms: r.ms,
    output: output || '(没有输出)',
    timedOut: r.timedOut,
  }
}
