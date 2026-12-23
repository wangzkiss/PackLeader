import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeTxtBuffer,
  deleteImportedBook,
  importTxtBook,
  listImportedBooks,
  readImportedChapter,
  renameImportedBook,
  searchImportedBook,
  splitTxtIntoChapters,
  updateBookMeta,
} from '../src/core/novel-books.ts'

describe('本地 TXT 小说解析与书架管理', () => {
  it('自动识别 UTF-8 / UTF-8 BOM / GB18030 编码', () => {
    const utf8 = decodeTxtBuffer(Buffer.from('第一章 启程\n内容', 'utf8'))
    assert.equal(utf8.encoding, 'utf-8')
    assert.ok(utf8.text.includes('第一章 启程'))

    const bom = decodeTxtBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带BOM正文', 'utf8')]))
    assert.equal(bom.encoding, 'utf-8-bom')
    assert.equal(bom.text, '带BOM正文')

    // GBK 编码的「第一章 测试」: B5 DA D2 BB D5 C2 20 B2 E2 CA D4
    const gbkBuf = Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xb2, 0xe2, 0xca, 0xd4])
    const gbk = decodeTxtBuffer(gbkBuf)
    assert.equal(gbk.encoding, 'gb18030')
    assert.equal(gbk.text, '第一章 测试')
  })

  it('智能识别中文章节标题并保留前言；无章节标题时按字数自动分节', () => {
    const withChapters = [
      '这是一段超过四十个字的前言简介，用来介绍主角的身世背景与整个修真世界的宏大格局设定，非常精彩。',
      '',
      '第一章 风起青萍',
      '正文第一段。',
      '正文第二段。',
      '',
      '第二章 少年出山',
      '第二章正文。',
    ].join('\n')
    const chs = splitTxtIntoChapters(withChapters, '测试书')
    assert.equal(chs.length, 3)
    assert.equal(chs[0]!.title, '序 / 前言')
    assert.equal(chs[1]!.title, '第一章 风起青萍')
    assert.equal(chs[2]!.title, '第二章 少年出山')

    const noHeading = ('这是一段没有章节标题的长文段落。'.repeat(150) + '\n\n').repeat(3)
    const chunks = splitTxtIntoChapters(noHeading, '散文集')
    assert.ok(chunks.length >= 2)
    assert.equal(chunks[0]!.title, '第 1 节')
  })

  it('支持导入、列表、按章读取与删除', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pl-books-'))
    const txtPath = join(dir, '剑来节选.txt')
    await writeFile(txtPath, '第一章 惊蛰\n春雷动。\n\n第二章 远游\n少年背剑行。', 'utf8')
    try {
      const book = await importTxtBook(dir, txtPath)
      assert.equal(book.title, '剑来节选')
      assert.equal(book.chapterCount, 2)

      const list = await listImportedBooks(dir)
      assert.equal(list.length, 1)
      assert.equal(list[0]!.id, book.id)

      const c2 = await readImportedChapter(dir, book.id, 2)
      assert.ok(c2.includes('第二章 远游'))
      assert.ok(c2.includes('少年背剑行'))

      const renamed = await renameImportedBook(dir, book.id, '剑来·精校版')
      assert.equal(renamed.title, '剑来·精校版')

      const progressed = await updateBookMeta(dir, book.id, {
        lastChapter: 2,
        lastPara: 1,
        lastReadAt: Date.now() + 1000,
        bookmarks: [{ id: 'bm1', chapter: 2, chapterTitle: '第二章 远游', excerpt: '少年背剑行', createdAt: Date.now() }],
      })
      assert.equal(progressed.lastChapter, 2)
      assert.equal(progressed.bookmarks?.length, 1)

      const hits = await searchImportedBook(dir, book.id, '背剑')
      assert.equal(hits.length, 1)
      assert.equal(hits[0]!.chapter, 2)
      assert.ok(hits[0]!.snippet.includes('少年背剑行'))

      await deleteImportedBook(dir, book.id)
      const after = await listImportedBooks(dir)
      assert.equal(after.length, 0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
