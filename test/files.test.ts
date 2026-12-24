import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Checkpoints } from '../src/core/checkpoint.ts'
import { handleFsRead } from '../src/host/files.ts'

test('files: handleFsRead 支持通过 knownPaths 和 extraDirs 打开其他目录下的文件', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pl-files-'))
  const dirA = join(base, 'eoreport')
  const dirB = join(base, 'other-repo', 'sql')
  await mkdir(dirA, { recursive: true })
  await mkdir(dirB, { recursive: true })
  const target = join(dirB, 'dm_eo_e_meter_tou_hhi.sql')
  await writeFile(target, 'SELECT 1;\n', 'utf8')

  // 1) 通过 knownPaths 命中
  const ev1: Record<string, unknown>[] = []
  await handleFsRead(
    { path: 'dm_eo_e_meter_tou_hhi.sql', requestId: 1 },
    dirA,
    (e) => ev1.push(e as Record<string, unknown>),
    { knownPaths: [target] },
  )
  assert.equal(ev1.length, 1)
  assert.equal(ev1[0]?.error, undefined)
  assert.equal(ev1[0]?.path, target)
  assert.equal(ev1[0]?.content, 'SELECT 1;\n')

  // 2) 通过 extraDirs 兜底命中
  const ev2: Record<string, unknown>[] = []
  await handleFsRead(
    { path: 'dm_eo_e_meter_tou_hhi.sql', requestId: 2 },
    dirA,
    (e) => ev2.push(e as Record<string, unknown>),
    { extraDirs: [join(base, 'other-repo')] },
  )
  assert.equal(ev2.length, 1)
  assert.equal(ev2[0]?.error, undefined)
  assert.equal(ev2[0]?.path, target)
})

test('files: handleFsRead 基于 Checkpoints 返回本轮改动 diff（修改与新建）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pl-files-diff-'))
  const workDir = join(base, 'work')
  const ckptDir = join(base, 'ckpt')
  await mkdir(workDir, { recursive: true })

  const ckpts = new Checkpoints(ckptDir)
  const existing = join(workDir, 'demo.sql')
  await writeFile(existing, 'line1\nline2\nline3\n', 'utf8')

  const m1 = await ckpts.snapshot('s1', { turn: 3, step: 1, callId: 'c1', cwd: workDir }, [existing])
  await writeFile(existing, 'line1\nline2_changed\nline3\nline4\n', 'utf8')
  await ckpts.finalize('s1', m1)

  const created = join(workDir, 'new.md')
  const m2 = await ckpts.snapshot('s1', { turn: 3, step: 2, callId: 'c2', cwd: workDir }, [created])
  await writeFile(created, '# Title\n\nhello\n', 'utf8')
  await ckpts.finalize('s1', m2)

  const list = await ckpts.list('s1')

  const ev1: Record<string, unknown>[] = []
  await handleFsRead(
    { path: existing, requestId: 1 },
    workDir,
    (e) => ev1.push(e as Record<string, unknown>),
    { checkpoints: list, latestTurn: 3 },
  )
  const diff1 = ev1[0]?.diff as { label: string; added: number; removed: number; text: string } | undefined
  assert.ok(diff1, '应返回修改文件的 diff')
  assert.equal(diff1.label, '本轮改动')
  assert.equal(diff1.added, 2)
  assert.equal(diff1.removed, 1)
  assert.match(diff1.text, /\+line2_changed/)
  assert.match(diff1.text, /-line2/)

  const ev2: Record<string, unknown>[] = []
  await handleFsRead(
    { path: created, requestId: 2 },
    workDir,
    (e) => ev2.push(e as Record<string, unknown>),
    { checkpoints: list, latestTurn: 3 },
  )
  const diff2 = ev2[0]?.diff as { label: string; added: number; removed: number; text: string } | undefined
  assert.ok(diff2, '应返回新建文件的 diff')
  assert.equal(diff2.label, '本轮改动')
  assert.equal(diff2.added, 3)
  assert.equal(diff2.removed, 0)
  assert.match(diff2.text, /\+# Title/)
})
