import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleGitCommand, parsePorcelainV2Status, sharesGitWorkspace } from '../src/host/git.ts'

test('git: parsePorcelainV2Status 解析正常分支、上游领先落后与脏文件数', () => {
  const out = [
    '# branch.oid 579f537dcbb16c074e54b459cd7a05ba25d7bd6f',
    '# branch.head 12.10.0.p2230',
    '# branch.upstream origin/12.10.0.p2230',
    '# branch.ab +3 -2',
    '1 .M N... 100644 100644 100644 abc abc src/a.ts',
    '? untracked.txt',
  ].join('\n')
  const st = parsePorcelainV2Status(out)
  assert.deepEqual(st, {
    current: '12.10.0.p2230',
    detached: '',
    upstream: 'origin/12.10.0.p2230',
    ahead: 3,
    behind: 2,
    dirtyCount: 2,
  })
})

test('git: parsePorcelainV2Status 解析游离 HEAD 与空仓库', () => {
  const detached = parsePorcelainV2Status(
    ['# branch.oid 1234567890abcdef', '# branch.head (detached)'].join('\n'),
  )
  assert.equal(detached.current, '')
  assert.equal(detached.detached, '1234567')
  assert.equal(detached.dirtyCount, 0)

  const unborn = parsePorcelainV2Status(['# branch.oid (initial)', '# branch.head main'].join('\n'))
  assert.equal(unborn.current, 'main')
  assert.equal(unborn.detached, '')
})

test('git: handleGitCommand 支持 summaryOnly 轻量模式与完整分支列表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pl-git-'))
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  await writeFile(join(dir, 'a.txt'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'a.txt'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['branch', 'feat-1'], { cwd: dir, stdio: 'ignore' })
  await writeFile(join(dir, 'dirty.txt'), 'x\n', 'utf8')

  const ask = (cmd: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      handleGitCommand(cmd, {
        root: dir,
        mode: 'guarded',
        hasActiveRuns: false,
        send: (ev) => resolve(ev),
      })
    })

  const summary = await ask({ cmd: 'git-branches', cwd: dir, requestId: 1, summaryOnly: true })
  assert.equal(summary.type, 'git-branches')
  assert.equal(summary.summaryOnly, true)
  assert.equal(summary.current, 'main')
  assert.equal(summary.dirtyCount, 1)
  assert.equal(summary.branches, undefined)

  const full = await ask({ cmd: 'git-branches', cwd: dir, requestId: 2, summaryOnly: false })
  assert.equal(full.current, 'main')
  assert.ok(Array.isArray(full.branches) && full.branches.includes('main') && full.branches.includes('feat-1'))
  assert.equal(full.dirtyCount, 1)
})

test('git: 仅在同仓库/同工作目录有运行中对话时锁定 switch/pull，其他目录独立放行', async () => {
  const repoA = await mkdtemp(join(tmpdir(), 'pl-git-a-'))
  const repoB = await mkdtemp(join(tmpdir(), 'pl-git-b-'))
  for (const dir of [repoA, repoB]) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
    await writeFile(join(dir, 'a.txt'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'a.txt'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['branch', 'feat-1'], { cwd: dir, stdio: 'ignore' })
  }
  const subA = join(repoA, 'packages', 'sub')
  await mkdir(subA, { recursive: true })

  assert.equal(sharesGitWorkspace(repoA, repoA), true)
  assert.equal(sharesGitWorkspace(repoA, subA), true)
  assert.equal(sharesGitWorkspace(repoA, repoB), false)

  const ask = (root: string, activeRunRoots: string[], cmd: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      handleGitCommand(cmd, {
        root,
        mode: 'guarded',
        activeRunRoots,
        send: (ev) => resolve(ev),
      })
    })

  // repoB 有运行中的对话，不应阻止 repoA 切换分支
  const okSwitch = await ask(repoA, [repoB], { cmd: 'git-switch', cwd: repoA, branch: 'feat-1', requestId: 10 })
  assert.equal(okSwitch.error, undefined)
  assert.equal(okSwitch.current, 'feat-1')

  // repoA 的子目录有运行中的对话（同仓库），应阻止 repoA 切换分支与拉取
  const blockedSwitch = await ask(repoA, [subA], { cmd: 'git-switch', cwd: repoA, branch: 'main', requestId: 11 })
  assert.match(String(blockedSwitch.error ?? ''), /同一仓库|正在运行/)

  const blockedPull = await ask(repoA, [subA], { cmd: 'git-pull', cwd: repoA, requestId: 12 })
  assert.match(String(blockedPull.error ?? ''), /同一仓库|正在运行/)
})
