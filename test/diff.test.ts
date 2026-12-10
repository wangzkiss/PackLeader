import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { unifiedDiff } from '../src/core/diff.ts'
import { createFsTools } from '../src/tools/fs.ts'
import type { Tool } from '../src/core/tools.ts'

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'pl-diff-'))

/** 从 diff 正文里挑出变化行（去掉 hunk 头），方便断言 */
const changes = (text: string): string[] =>
  text.split('\n').filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'))

test('diff: 改一行只显示那一行，上下文默认 3 行', () => {
  const before = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n')
  const after = before.replace('l6', 'L6')
  const r = unifiedDiff(before, after, { path: 'x.txt' })

  assert.deepEqual(changes(r.text), ['-l6', '+L6'])
  assert.equal(r.added, 1)
  assert.equal(r.removed, 1)
  assert.equal(r.truncated, false)
  // 头里带路径，且是 a/ b/ 形式
  assert.match(r.text, /^--- a\/x\.txt\n\+\+\+ b\/x\.txt/)
  // 前后各留 3 行上下文：l3..l5 与 l7..l9 在，l0..l2 与 l10..l11 不在
  assert.match(r.text, /^ l3$/m)
  assert.match(r.text, /^ l9$/m)
  assert.doesNotMatch(r.text, /^ l2$/m)
  assert.doesNotMatch(r.text, /^ l10$/m)
})

test('diff: 新建文件全是 +，且标 created 由调用方判断', () => {
  const r = unifiedDiff('', 'one\ntwo\n', { path: 'new.txt' })
  assert.deepEqual(changes(r.text), ['+one', '+two'])
  assert.equal(r.added, 2)
  assert.equal(r.removed, 0)
})

test('diff: 删空文件全是 -', () => {
  const r = unifiedDiff('one\ntwo\n', '', { path: 'gone.txt' })
  assert.deepEqual(changes(r.text), ['-one', '-two'])
  assert.equal(r.removed, 2)
})

test('diff: 内容一样时不给正文（避免让人以为要改）', () => {
  const r = unifiedDiff('same\n', 'same\n')
  assert.equal(r.text, '')
  assert.equal(r.note, '内容没有变化')
})

test('diff: CRLF 文件只改内容时不算整篇都改', () => {
  const before = 'a\r\nb\r\nc\r\n'
  const after = 'a\r\nB\r\nc\r\n'
  const r = unifiedDiff(before, after, { path: 'crlf.txt' })
  assert.deepEqual(changes(r.text), ['-b', '+B'])
})

test('diff: 两处相距很远的变化拆成两个 hunk', () => {
  const before = Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n')
  const after = before.replace('l1', 'L1').replace('l38', 'L38')
  const r = unifiedDiff(before, after, { path: 'far.txt' })
  const hunks = r.text.split('\n').filter((l) => l.startsWith('@@'))
  assert.equal(hunks.length, 2)
  assert.deepEqual(changes(r.text), ['-l1', '+L1', '-l38', '+L38'])
})

test('diff: 超过上限就截断，但计数仍然是完整的', () => {
  const before = Array.from({ length: 200 }, (_, i) => `l${i}`).join('\n')
  // 200 行全换掉：正文很长，必须截断
  const after = Array.from({ length: 200 }, (_, i) => `L${i}`).join('\n')
  const r = unifiedDiff(before, after, { path: 'big.txt', maxLines: 40 })

  assert.equal(r.truncated, true)
  assert.ok(r.text.split('\n').length < 60)
  assert.match(r.text, /还有 \d+ 行未显示/)
  // 截断不能把统计弄丢：这是人判断"这次改动大不大"的唯一依据
  assert.equal(r.added, 200)
  assert.equal(r.removed, 200)
})

test('diff: 几千行文件超限只给摘要，不做逐行比对', () => {
  const before = 'x\n'.repeat(30_000)
  const after = `${before}y\n`
  const r = unifiedDiff(before, after, { path: 'huge.log' })
  assert.equal(r.text, '')
  assert.equal(r.truncated, true)
  assert.match(r.note ?? '', /文件太大/)
})

test('diff: 二进制内容不往卡片里塞字节', () => {
  const r = unifiedDiff('abc', 'ab\u0000c')
  assert.equal(r.text, '')
  assert.match(r.note ?? '', /二进制/)
})

test('fs.write 预览：新建文件标 created，且不落盘', async () => {
  const root = await tmp()
  const tools = new Map<string, Tool>(createFsTools(root).map((t) => [t.name, t]))
  const write = tools.get('write')!

  const p = await write.previewOf!({ path: 'a/b.txt', content: 'hello\nworld\n' })
  assert.equal(p?.created, true)
  assert.equal(p?.path, 'a/b.txt')
  assert.equal(p?.added, 2)
  // 预览绝不能真的写文件
  await assert.rejects(readFile(join(root, 'a/b.txt'), 'utf8'))
})

test('fs.write 预览：改已有文件给出前后差异', async () => {
  const root = await tmp()
  await writeFile(join(root, 'f.txt'), 'one\ntwo\nthree\n', 'utf8')
  const tools = new Map<string, Tool>(createFsTools(root).map((t) => [t.name, t]))
  const p = await tools.get('write')!.previewOf!({ path: 'f.txt', content: 'one\nTWO\nthree\n' })

  assert.equal(p?.created, false)
  assert.deepEqual(changes(p?.text ?? ''), ['-two', '+TWO'])
  // 磁盘上还是旧内容
  assert.equal(await readFile(join(root, 'f.txt'), 'utf8'), 'one\ntwo\nthree\n')
})

test('fs.edit 预览：和真执行用的是同一套匹配，改完的差异对得上', async () => {
  const root = await tmp()
  const file = join(root, 'e.ts')
  await writeFile(file, 'const a = 1\nconst b = 2\n', 'utf8')
  const tools = new Map<string, Tool>(createFsTools(root).map((t) => [t.name, t]))
  const edit = tools.get('edit')!

  const p = await edit.previewOf!({ path: 'e.ts', old: 'const b = 2', new: 'const b = 3' })
  assert.deepEqual(changes(p?.text ?? ''), ['-const b = 2', '+const b = 3'])

  await edit.run({ root, spillDir: root, maxOutputBytes: 1e6, readFiles: new Set() }, {
    path: 'e.ts',
    old: 'const b = 2',
    new: 'const b = 3',
  })
  assert.equal(await readFile(file, 'utf8'), 'const a = 1\nconst b = 3\n')
})

test('fs.edit 预览：注定失败（多处命中）时返回 null，不假装能改', async () => {
  const root = await tmp()
  await writeFile(join(root, 'dup.txt'), 'x\nx\n', 'utf8')
  const tools = new Map<string, Tool>(createFsTools(root).map((t) => [t.name, t]))

  assert.equal(await tools.get('edit')!.previewOf!({ path: 'dup.txt', old: 'x', new: 'y' }), null)
})

test('fs.edit 预览：文件不存在时返回 null（编辑不会成功，别弹 diff）', async () => {
  const root = await tmp()
  const tools = new Map<string, Tool>(createFsTools(root).map((t) => [t.name, t]))
  assert.equal(await tools.get('edit')!.previewOf!({ path: 'nope.txt', old: 'a', new: 'b' }), null)
})
