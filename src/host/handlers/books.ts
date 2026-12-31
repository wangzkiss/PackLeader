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
import { loadSettings, saveSettings } from '../../core/settings.ts'
import {
  detectSapiNaturalVoicesAsync,
  detectWin11NaturalVoicePackages,
  installSapiAdapter,
  listCloudTtsVoices,
  resolveCloudTtsConfig,
  synthesizeCloudTts,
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
      const [settings, sapiVoices] = await Promise.all([loadSettings(dataDir), detectSapiNaturalVoicesAsync()])
      const win11NaturalVoices = detectWin11NaturalVoicePackages()
      const needsSapiBridge = win11NaturalVoices.length > 0 && sapiVoices.length === 0
      const cloud = resolveCloudTtsConfig(settings.tts)
      const cloudVoices = listCloudTtsVoices(settings.tts)
      send({
        type: 'tts-status',
        requestId: reqId,
        installed: cloud.view.configured,
        detail: cloud.view.configured ? cloud.view.endpoint : '',
        cloudConfig: cloud.view,
        cloudVoices,
        sapiVoices: sapiVoices.map((v) => ({ id: v.id, label: v.label, lang: v.lang })),
        win11NaturalVoices,
        needsSapiBridge,
      })
      return true
    }
    case 'tts-config': {
      try {
        const patchTts: {
          endpoint?: string
          apiKey?: string
          model?: string
          voices?: string
          protocol?: 'deepseek' | 'doubao' | 'openai'
          providers?: Array<{
            id: string
            name: string
            protocol?: 'deepseek' | 'doubao' | 'openai'
            endpoint: string
            apiKey?: string
            model?: string
            voices?: string
          }>
          activeProvider?: string
        } = {}
        if (Array.isArray(cmd.providers)) {
          patchTts.providers = cmd.providers
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((p) => {
              const proto: 'deepseek' | 'doubao' | 'openai' | undefined =
                p.protocol === 'deepseek' || p.protocol === 'doubao' || p.protocol === 'openai'
                  ? p.protocol
                  : undefined
              return {
                id: String(p.id ?? '').trim(),
                name: String(p.name ?? '').trim(),
                ...(proto ? { protocol: proto } : {}),
                endpoint: String(p.endpoint ?? '').trim(),
                ...(p.clearApiKey === true
                  ? { apiKey: '' }
                  : typeof p.apiKey === 'string' && p.apiKey.trim()
                    ? { apiKey: p.apiKey.trim() }
                    : {}),
                ...(typeof p.model === 'string' ? { model: p.model.trim() } : {}),
                ...(typeof p.voices === 'string' ? { voices: p.voices.trim() } : {}),
              }
            })
            .filter((p) => p.id && p.endpoint)
          if (typeof cmd.activeProvider === 'string' && cmd.activeProvider.trim()) {
            patchTts.activeProvider = cmd.activeProvider.trim()
          }
        } else {
          if (typeof cmd.endpoint === 'string') patchTts.endpoint = cmd.endpoint.trim()
          if (cmd.clearApiKey === true) {
            patchTts.apiKey = ''
          } else if (typeof cmd.apiKey === 'string' && cmd.apiKey.trim()) {
            patchTts.apiKey = cmd.apiKey.trim()
          }
          if (typeof cmd.model === 'string') patchTts.model = cmd.model.trim()
          if (typeof cmd.voices === 'string') patchTts.voices = cmd.voices.trim()
          if (cmd.protocol === 'deepseek' || cmd.protocol === 'doubao' || cmd.protocol === 'openai') {
            patchTts.protocol = cmd.protocol
          }
        }
        const saved = await saveSettings(dataDir, { tts: patchTts })
        const cloud = resolveCloudTtsConfig(saved.tts)
        const cloudVoices = listCloudTtsVoices(saved.tts)
        send({
          type: 'tts-config',
          requestId: reqId,
          ok: true,
          cloudConfig: cloud.view,
          cloudVoices,
        })
      } catch (e) {
        send({
          type: 'tts-config',
          requestId: reqId,
          ok: false,
          error: (e as Error).message,
        })
      }
      return true
    }
    case 'tts-test': {
      try {
        const settings = await loadSettings(dataDir)
        const providerId = typeof cmd.providerId === 'string' ? cmd.providerId.trim() : ''
        const savedProvider = providerId
          ? settings.tts?.providers?.find((p) => p.id === providerId)
          : undefined
        const endpoint =
          typeof cmd.endpoint === 'string' && cmd.endpoint.trim()
            ? cmd.endpoint.trim()
            : savedProvider?.endpoint || settings.tts?.endpoint || ''
        const apiKey =
          typeof cmd.apiKey === 'string' && cmd.apiKey.trim()
            ? cmd.apiKey.trim()
            : savedProvider?.apiKey || (!providerId ? settings.tts?.apiKey : '') || ''
        const model =
          typeof cmd.model === 'string' ? cmd.model.trim() : savedProvider?.model || settings.tts?.model || ''
        const voices =
          typeof cmd.voices === 'string' ? cmd.voices.trim() : savedProvider?.voices || settings.tts?.voices || ''
        const protocol =
          cmd.protocol === 'deepseek' || cmd.protocol === 'doubao' || cmd.protocol === 'openai'
            ? cmd.protocol
            : savedProvider?.protocol
        const testTts = {
          endpoint,
          apiKey,
          model,
          voices,
          ...(protocol ? { protocol } : {}),
        }
        const voiceList = listCloudTtsVoices(testTts)
        const testVoice =
          typeof cmd.voice === 'string' && cmd.voice.trim()
            ? cmd.voice.trim()
            : voiceList[0]?.id || undefined
        const sampleText =
          typeof cmd.text === 'string' && cmd.text.trim()
            ? cmd.text.trim()
            : '你好，这是一段在线语音合成试听测试。'
        const r = await synthesizeCloudTts({
          text: sampleText,
          voice: testVoice,
          rate: 1.0,
          dataDir,
          tts: testTts,
        })
        send({
          type: 'tts-test',
          requestId: reqId,
          ok: true,
          mime: r.mime,
          audioBase64: r.audio.toString('base64'),
          bytes: r.audio.length,
          voice: testVoice ?? '',
        })
      } catch (e) {
        send({
          type: 'tts-test',
          requestId: reqId,
          ok: false,
          error: (e as Error).message,
        })
      }
      return true
    }
    case 'tts-install': {
      const engine = String(cmd.engine ?? 'sapi-adapter')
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
      send({
        type: 'tts-install',
        requestId: reqId,
        engine,
        ok: false,
        message: '已移除免费在线 Edge-TTS，请使用「⚙ 语音服务」配置 DeepSeek 或其他收费 TTS 服务商',
      })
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
        let r: { audio: Buffer; mime: string; cached: boolean }
        if (voice.startsWith('sapi:')) {
          r = await synthesizeSapiTts({ text, voice, rate, dataDir })
        } else {
          const settings = await loadSettings(dataDir)
          r = await synthesizeCloudTts({ text, voice: voice || undefined, rate, dataDir, tts: settings.tts })
        }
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
