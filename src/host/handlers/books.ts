/**
 * Host TXT 书架与 TTS 语音朗读命令处理器
 * （tts-status / tts-install / tts-speak / book-list / book-import / book-rename / book-progress / book-search / book-chapter / book-delete）。
 */

import type { CloudSyncManager } from '../../core/cloud-sync.ts'
import {
  deleteImportedBook,
  importTxtBook,
  listImportedBooks,
  readImportedChapter,
  renameImportedBook,
  searchImportedBook,
  updateBookMeta,
  type BookBookmark,
} from '../../core/novel-books.ts'
import {
  detectEdgeTtsAsync,
  detectSapiNaturalVoicesAsync,
  detectWin11NaturalVoicePackages,
  installEdgeTts,
  installSapiAdapter,
  synthesizeEdgeTts,
  synthesizeSapiTts,
} from '../../core/tts.ts'
import type { SendEvent } from '../protocol.ts'

export async function handleBookTtsCommand(
  cmd: Record<string, unknown>,
  ctx: { dataDir: string; cloudSync?: CloudSyncManager; send: SendEvent },
): Promise<boolean> {
  const { dataDir, cloudSync, send } = ctx
  const reqId = cmd.requestId ?? null

  switch (cmd.cmd) {
    case 'tts-status': {
      const [edge, sapiVoices] = await Promise.all([detectEdgeTtsAsync(), detectSapiNaturalVoicesAsync()])
      const win11NaturalVoices = detectWin11NaturalVoicePackages()
      const needsSapiBridge = win11NaturalVoices.length > 0 && sapiVoices.length === 0
      send({
        type: 'tts-status',
        requestId: reqId,
        installed: edge.installed,
        detail: edge.detail ?? '',
        edgeInstalled: edge.installed,
        edgeDetail: edge.detail ?? '',
        sapiVoices: sapiVoices.map((v) => ({ id: v.id, label: v.label, lang: v.lang })),
        win11NaturalVoices,
        needsSapiBridge,
      })
      return true
    }
    case 'tts-install': {
      const engine = String(cmd.engine ?? 'edge')
      if (engine === 'sapi-adapter') {
        const res = await installSapiAdapter({
          onProgress: (msg) => {
            send({ type: 'tts-install-progress', requestId: reqId, engine: 'sapi-adapter', message: msg })
          },
        })
        send({
          type: 'tts-install',
          requestId: reqId,
          engine: 'sapi-adapter',
          ok: res.ok,
          message: res.message,
          sapiVoices: res.voices.map((v) => ({ id: v.id, label: v.label, lang: v.lang })),
        })
        return true
      }
      const res = await installEdgeTts()
      send({ type: 'tts-install', requestId: reqId, engine: 'edge', ok: res.ok, message: res.message })
      return true
    }
    case 'tts-speak': {
      const text = String(cmd.text ?? '').replace(/[*＊]+/g, '').trim()
      const voice = String(cmd.voice ?? '').trim()
      const rate = Number(cmd.rate ?? 1)
      if (!text) {
        send({ type: 'tts-audio', requestId: reqId, error: '朗读文本为空' })
        return true
      }
      try {
        const r = voice.startsWith('sapi:')
          ? await synthesizeSapiTts({ text, voice, rate, dataDir })
          : await synthesizeEdgeTts({ text, voice: voice || undefined, rate, dataDir })
        send({
          type: 'tts-audio',
          requestId: reqId,
          mime: r.mime,
          audioBase64: r.audio.toString('base64'),
          cached: r.cached,
        })
      } catch (e) {
        send({ type: 'tts-audio', requestId: reqId, error: (e as Error).message })
      }
      return true
    }
    case 'book-list': {
      try {
        const books = await listImportedBooks(dataDir)
        send({ type: 'book-list', requestId: reqId, books })
      } catch (e) {
        send({ type: 'book-list', requestId: reqId, books: [], error: (e as Error).message })
      }
      return true
    }
    case 'book-import': {
      const rawPaths = Array.isArray(cmd.paths)
        ? cmd.paths.map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      const single = String(cmd.path ?? '').trim()
      const targets = rawPaths.length ? rawPaths : single ? [single] : []
      try {
        if (!targets.length) throw new Error('文件路径不能为空')
        const imported = []
        const errors: string[] = []
        for (const fp of targets) {
          try {
            imported.push(await importTxtBook(dataDir, fp))
          } catch (err) {
            errors.push(`${fp}: ${(err as Error).message}`)
          }
        }
        const books = await listImportedBooks(dataDir)
        if (!imported.length) {
          send({ type: 'book-import', requestId: reqId, ok: false, error: errors.join('；') || '导入失败', books })
        } else {
          send({
            type: 'book-import',
            requestId: reqId,
            ok: true,
            book: imported[0],
            imported,
            books,
            ...(errors.length ? { warning: `部分文件导入失败：${errors.join('；')}` } : {}),
          })
          if (cloudSync?.isAutoSyncActive()) {
            void Promise.all(imported.map((b) => cloudSync.uploadBook(b.id).catch(() => {})))
          }
        }
      } catch (e) {
        send({ type: 'book-import', requestId: reqId, ok: false, error: (e as Error).message })
      }
      return true
    }
    case 'book-rename': {
      const bookId = String(cmd.bookId ?? '').trim()
      const title = String(cmd.title ?? '').trim()
      try {
        const book = await renameImportedBook(dataDir, bookId, title)
        const books = await listImportedBooks(dataDir)
        send({ type: 'book-rename', requestId: reqId, ok: true, book, books })
      } catch (e) {
        send({ type: 'book-rename', requestId: reqId, ok: false, bookId, error: (e as Error).message })
      }
      return true
    }
    case 'book-progress': {
      const bookId = String(cmd.bookId ?? '').trim()
      try {
        const patch: { lastChapter?: number; lastPara?: number; lastReadAt?: number; bookmarks?: BookBookmark[] } = {}
        if (typeof cmd.lastChapter === 'number') patch.lastChapter = cmd.lastChapter
        if (typeof cmd.lastPara === 'number') patch.lastPara = cmd.lastPara
        if (typeof cmd.lastReadAt === 'number') patch.lastReadAt = cmd.lastReadAt
        if (Array.isArray(cmd.bookmarks)) patch.bookmarks = cmd.bookmarks as BookBookmark[]
        const book = await updateBookMeta(dataDir, bookId, patch)
        send({ type: 'book-progress', requestId: reqId, ok: true, book })
        if (cloudSync?.isAutoSyncActive()) {
          void cloudSync.syncBookProgress(bookId).catch(() => {})
        }
      } catch (e) {
        send({ type: 'book-progress', requestId: reqId, ok: false, bookId, error: (e as Error).message })
      }
      return true
    }
    case 'book-search': {
      const bookId = String(cmd.bookId ?? '').trim()
      const query = String(cmd.query ?? '').trim()
      try {
        const hits = await searchImportedBook(dataDir, bookId, query, 60)
        send({ type: 'book-search', requestId: reqId, ok: true, bookId, query, hits })
      } catch (e) {
        send({ type: 'book-search', requestId: reqId, ok: false, bookId, query, hits: [], error: (e as Error).message })
      }
      return true
    }
    case 'book-chapter': {
      const bookId = String(cmd.bookId ?? '').trim()
      const chapter = Number(cmd.chapter ?? 0)
      try {
        const content = await readImportedChapter(dataDir, bookId, chapter)
        send({ type: 'book-chapter', requestId: reqId, bookId, chapter, content })
      } catch (e) {
        send({ type: 'book-chapter', requestId: reqId, bookId, chapter, content: '', error: (e as Error).message })
      }
      return true
    }
    case 'book-delete': {
      const bookId = String(cmd.bookId ?? '').trim()
      try {
        await deleteImportedBook(dataDir, bookId)
        const books = await listImportedBooks(dataDir)
        send({ type: 'book-delete', requestId: reqId, ok: true, bookId, books })
      } catch (e) {
        send({ type: 'book-delete', requestId: reqId, ok: false, bookId, error: (e as Error).message })
      }
      return true
    }
    default:
      return false
  }
}
