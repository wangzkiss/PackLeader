import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createShellTools, looksLikeFalseFailure, looksLikeProgressOnlyStderr, resolveShell, runShell } from '../src/tools/shell.ts'

const isWin = process.platform === 'win32'

test('shell: 能解析出真实存在的解释器', () => {
  const shell = resolveShell()
  assert.ok(shell.file.length > 0)
  assert.ok(existsSync(shell.file), `${shell.file} 不存在`)
  assert.ok(shell.args('echo hi').length > 0)
})

test('shell: 执行并拿到 stdout 与 exit code', async () => {
  const r = await runShell('echo packleader-ok', { cwd: process.cwd() })
  assert.equal(r.exitCode, 0)
  assert.match(r.stdout, /packleader-ok/)
  assert.equal(r.timedOut, false)
})

test('shell: 命令失败时 exit code 非 0', async () => {
  const r = await runShell(isWin ? 'exit 3' : 'exit 3', { cwd: process.cwd() })
  assert.equal(r.exitCode, 3)
})

test('shell: 超时会被标记并终止', async () => {
  const cmd = isWin ? 'Start-Sleep -Seconds 5' : 'sleep 5'
  const started = Date.now()
  const r = await runShell(cmd, { cwd: process.cwd(), timeoutMs: 400 })
  assert.equal(r.timedOut, true)
  assert.equal(r.aborted, false, '超时不应被当成取消')
  assert.ok(Date.now() - started < 4000, '应该被提前杀掉')
})

// 中文 Windows 上 PS 5.1 默认按 GBK 往管道里写，按 UTF-8 解就是一片「����」。
// 现在每条命令前拼了 [Console]::OutputEncoding=UTF8，这里盯住它别再退回去。
test('shell: 中文输出不会变成乱码', async () => {
  const cmd = isWin ? "Write-Output '包老大中文测试'" : "printf '包老大中文测试\\n'"
  const r = await runShell(cmd, { cwd: process.cwd() })
  assert.equal(r.exitCode, 0)
  assert.match(r.stdout, /包老大中文测试/)
  assert.doesNotMatch(r.stdout, /\ufffd/, 'stdout 里不该出现替换字符')
})

test('shell: stderr 的中文也能正确解出来', async () => {
  const cmd = isWin ? "Write-Error '中文错误信息'" : "echo '中文错误信息' 1>&2"
  const r = await runShell(cmd, { cwd: process.cwd() })
  assert.match(r.stderr, /中文错误信息/)
})

test('shell: Windows 上每条命令都带 UTF-8 前缀', () => {
  if (!isWin) return
  const shell = resolveShell()
  const line = shell.args('echo hi').join(' ')
  assert.ok(/OutputEncoding|chcp 65001/.test(line), `前缀丢了：${line}`)
})

test('shell: 工具超时不再抛 timeoutMs is not defined，且保留已有 stdout', async () => {
  const [tool] = createShellTools({ cwd: process.cwd() })
  // 用原生命令直接写 stdout：PowerShell 的 Write-Output 走格式化管道，进程被强杀时
  // 缓冲区里的对象还没落到管道就丢了——测「保留已有 stdout」必须用真正写出去的字节
  const cmd = isWin
    ? "[Console]::Out.WriteLine('partial-before-timeout'); [Console]::Out.Flush(); Start-Sleep -Seconds 5"
    : "echo 'partial-before-timeout'; sleep 5"
  const out = await tool!.run(
    // spillDir 用临时目录而不是 process.cwd()：这个用例故意让命令超时被强杀，
    // 输出一旦超限就会落 spill 文件——写进项目根的话，并发跑测试会互相踩同一个目录，
    // 还会往仓库里留垃圾（之前排查就发现过根目录多出来的临时文件）
    { root: process.cwd(), spillDir: await mkdtemp(join(tmpdir(), 'pl-shell-spill-')), maxOutputBytes: 65536 },
    // 超时给宽一点：并发跑测试/机器繁忙时 PowerShell 冷启动本身就可能超过半秒，
    // 那样命令还没来得及写出 partial 就被杀了，测的就不是「保留已有 stdout」了
    { command: cmd, timeout_ms: 1500 },
  )
  assert.match(out.content, /partial-before-timeout/, '超时前的输出必须保留，不能被异常吞掉')
  assert.match(out.content, /命令超时被终止：超过 1500ms/)
})

test('shell: 子进程环境注入 PYTHONIOENCODING=utf-8 与 PYTHONUTF8=1', async () => {
  const cmd = isWin
    ? 'Write-Output "$env:PYTHONIOENCODING|$env:PYTHONUTF8"'
    : 'printf "%s|%s\\n" "$PYTHONIOENCODING" "$PYTHONUTF8"'
  const r = await runShell(cmd, { cwd: process.cwd() })
  assert.equal(r.exitCode, 0)
  assert.match(r.stdout.trim(), /^utf-8\|1$/)
})

// 2026-12-15 日志里 git push 推送成功（输出里有 x..y -> branch），却被记成 exit=1 failed：
// stderr 里既有 NativeCommandError 也有纯 remote:/To/-> 进度行的形态。两种都要认成「假失败」。
test('shell: stderr 只有 git 进度行时判为良性（假失败），有真错误字样则不算', () => {
  const gitProgress = "remote: \nTo 10.1.1.217:dev-energy/eoenergy.git\n   13ad7a25..77dcf04a  2.11.0.p1215 -> 2.11.0.p1215\n"
  assert.equal(looksLikeProgressOnlyStderr(gitProgress), true)

  const withNativeErr = 'git : remote: \nAt line:1 char:1\n+ git push\n+ ~~~~~~~~\n    + CategoryInfo : NotSpecified\n    + FullyQualifiedErrorId : NativeCommandError\n'
  assert.equal(looksLikeProgressOnlyStderr(withNativeErr), true)

  // 真失败：rejected / error: 一律不当良性
  assert.equal(looksLikeProgressOnlyStderr('To github.com:x/y.git\n ! [rejected]  main -> main (non-fast-forward)\n'), false)
  assert.equal(looksLikeProgressOnlyStderr('error: failed to push some refs\n'), false)
  assert.equal(looksLikeProgressOnlyStderr('fatal: Authentication failed for https://github.com/x/y.git\n'), false)
  assert.equal(looksLikeProgressOnlyStderr('remote: error: hook declined\n'), false)

  // 无关普通输出不是进度行
  assert.equal(looksLikeProgressOnlyStderr('some random failure\n'), false)
  assert.equal(looksLikeProgressOnlyStderr(''), false)
})

// 2026-12-16 日志里 3 次 git push 成功却被记成 failed：中文 Windows 上 PowerShell 的报错壳子是
// 「所在位置 行:1 字符: 141」「+ …」「~~~」，而且首行带「git : To ssh://…」前缀——以前只认英文壳和裸 To 行。
test('shell: 中文 PowerShell 壳的 git push 假失败也认得出来，真失败不当良性', () => {
  const zhWrap = [
    'git : To ssh://ssh.github.com:443/wangzkiss/PackLeader.git',
    '所在位置 行:1 字符: 141',
    '+ ... PackLeader; git -c core.sshCommand="ssh -F C:/Users/x/AppData...',
    '+                  ~~~',
    '    + CategoryInfo          : NotSpecified: (To ssh://ssh.github.com:443/wangzkiss/PackLeader.git :) [], RemoteException',
    '    + FullyQualifiedErrorId : NativeCommandError',
    ' ',
    '   4da1818..a885254  2.1 -> 2.1',
    '',
  ].join('\n')
  assert.equal(looksLikeProgressOnlyStderr(zhWrap), true)
  assert.equal(looksLikeFalseFailure(zhWrap, 1), true)
  assert.equal(looksLikeFalseFailure(zhWrap, 0), false, '退出码 0 就不叫假失败')

  // 同样的中文壳，但下面跟着真的 rejected：绝不能归成功
  const zhRejected = zhWrap.replace('   4da1818..a885254  2.1 -> 2.1', ' ! [rejected]        2.1 -> 2.1 (non-fast-forward)')
  assert.equal(looksLikeFalseFailure(zhRejected, 1), false)

  // ssh 首次连主机的 known_hosts 提示也算良性
  const sshWarn = "ssh : Warning: Permanently added '[ssh.github.com]:443' (ED25519) to the list of known hosts.\n   a -> b\n"
  assert.equal(looksLikeFalseFailure(sshWarn, 1), true)
  // 没有任何良性内容时不能猜成功
  assert.equal(looksLikeFalseFailure('some random failure\n', 1), false)
})

test('shell: Maven 测试/构建成功时的非 0 退出码归为假失败，真失败（BUILD FAILURE / Failures>0 / [ERROR]）仍判失败', () => {
  const mvnOkOut = [
    '[INFO] Tests run: 27, Failures: 0, Errors: 0, Skipped: 0',
    '[INFO] BUILD SUCCESS',
  ].join('\n')
  assert.equal(looksLikeFalseFailure('', 1, mvnOkOut), true)
  assert.equal(looksLikeProgressOnlyStderr('[INFO] Scanning for projects...\n[WARNING] deprecated\n'), true)

  const mvnFailOut = [
    '[ERROR] Tests run: 27, Failures: 1, Errors: 0, Skipped: 0',
    '[INFO] BUILD FAILURE',
  ].join('\n')
  assert.equal(looksLikeFalseFailure('', 1, mvnFailOut), false)
  assert.equal(looksLikeFalseFailure('[ERROR] compilation failed\n', 1, mvnOkOut), false)
})
