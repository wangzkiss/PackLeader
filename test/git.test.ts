import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleGitCommand, parsePorcelainV2Status } from '../src/host/git.ts'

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
