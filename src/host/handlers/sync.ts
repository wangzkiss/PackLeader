/**
 * Host S3 / MinIO 云同步命令处理器（sync-*）：
 * 支持配置管理、连通测试、云端书架/创作工程目录查询、单本/全量上传与拉取、独立本地文章导入上传。
 */

import type { CloudSyncManager } from '../../core/cloud-sync.ts'
import { importTxtBook, listImportedBooks } from '../../core/novel-books.ts'
import type { SendEvent } from '../protocol.ts'

export interface SyncCommandCtx {
  cloudSync: CloudSyncManager
  dataDir: string
  getRootDir: () => string
  getNovelSubDir: () => string
  getAllNovelDirs?: () => Promise<string[]>
  onNovelPulled?: (novelDir: string) => Promise<void> | void
  send: SendEvent
}

export async function handleSyncCommand(
  cmd: Record<string, unknown>,
  ctx: SyncCommandCtx,
): Promise<boolean> {
  const { cloudSync, dataDir, getRootDir, getNovelSubDir, send } = ctx
  const reqId = cmd.requestId ?? null

  switch (cmd.cmd) {
    case 'sync-config-get': {
      send({ type: 'sync-config', requestId: reqId, config: cloudSync.getConfigView() })
      return true
    }
    case 'sync-config-save': {
      try {
        const config = await cloudSync.updateConfig({
          ...(typeof cmd.enabled === 'boolean' ? { enabled: cmd.enabled } : {}),
          ...(typeof cmd.endpoint === 'string' ? { endpoint: cmd.endpoint } : {}),
          ...(typeof cmd.bucket === 'string' ? { bucket: cmd.bucket } : {}),
          ...(typeof cmd.prefix === 'string' ? { prefix: cmd.prefix } : {}),
          ...(typeof cmd.region === 'string' ? { region: cmd.region } : {}),
          ...(typeof cmd.accessKey === 'string' ? { accessKey: cmd.accessKey } : {}),
          ...(typeof cmd.secretKey === 'string' ? { secretKey: cmd.secretKey } : {}),
          ...(cmd.clearSecretKey === true ? { clearSecretKey: true } : {}),
          ...(typeof cmd.pathStyle === 'boolean' ? { pathStyle: cmd.pathStyle } : {}),
          ...(typeof cmd.autoSync === 'boolean' ? { autoSync: cmd.autoSync } : {}),
          ...(typeof cmd.defaultNovelRoot === 'string' ? { defaultNovelRoot: cmd.defaultNovelRoot } : {}),
        })
        send({ type: 'sync-config', requestId: reqId, ok: true, config })
      } catch (e) {
        send({ type: 'sync-config', requestId: reqId, ok: false, config: cloudSync.getConfigView(), error: (e as Error).message })
      }
      return true
    }
    case 'sync-test': {
      const res = await cloudSync.testConnection()
      send({ type: 'sync-test', requestId: reqId, ok: res.ok, message: res.message })
      return true
    }
    case 'sync-catalog': {
      try {
        const cat = await cloudSync.listCloudCatalog()
        send({ type: 'sync-catalog', requestId: reqId, ok: true, ...cat })
      } catch (e) {
        send({
          type: 'sync-catalog',
          requestId: reqId,
          ok: false,
          books: [],
          novels: [],
          config: cloudSync.getConfigView(),
          error: (e as Error).message,
        })
      }
      return true
    }
    case 'sync-book-upload': {
      const bookId = String(cmd.bookId ?? '').trim()
      try {
        const r = await cloudSync.uploadBook(bookId, (p) => {
          send({ type: 'sync-progress', requestId: reqId, ...p })
        })
        const [books, cat] = await Promise.all([listImportedBooks(dataDir), cloudSync.listCloudCatalog().catch(() => null)])
        send({
          type: 'sync-book-upload',
          requestId: reqId,
          ok: true,
          book: r.book,
          uploadedBundle: r.uploadedBundle,
          books,
          ...(cat ? { cloudBooks: cat.books, cloudNovels: cat.novels, config: cat.config } : {}),
        })
      } catch (e) {
        send({ type: 'sync-book-upload', requestId: reqId, ok: false, bookId, error: (e as Error).message })
      }
      return true
    }
    case 'sync-book-progress': {
      const bookId = String(cmd.bookId ?? '').trim()
      try {
        const r = await cloudSync.syncBookProgress(bookId)
        send({ type: 'sync-book-progress', requestId: reqId, ok: true, book: r.book, direction: r.direction })
      } catch (e) {
        send({ type: 'sync-book-progress', requestId: reqId, ok: false, bookId, error: (e as Error).message })
      }
      return true
    }
    case 'sync-book-download': {
      const contentHash = String(cmd.contentHash ?? '').trim()
      try {
        const book = await cloudSync.downloadCloudBook(contentHash, (p) => {
          send({ type: 'sync-progress', requestId: reqId, ...p })
        })
        const books = await listImportedBooks(dataDir)
        send({ type: 'sync-book-download', requestId: reqId, ok: true, book, books })
      } catch (e) {
        send({ type: 'sync-book-download', requestId: reqId, ok: false, contentHash, error: (e as Error).message })
      }
      return true
    }
    case 'sync-book-delete': {
      const contentHash = String(cmd.contentHash ?? '').trim()
      try {
        await cloudSync.deleteCloudBook(contentHash)
        const cat = await cloudSync.listCloudCatalog()
        send({ type: 'sync-book-delete', requestId: reqId, ok: true, contentHash, ...cat })
      } catch (e) {
        send({ type: 'sync-book-delete', requestId: reqId, ok: false, contentHash, error: (e as Error).message })
      }
      return true
    }
    case 'sync-article-upload-path': {
      const filePath = String(cmd.path ?? '').trim()
      try {
        const imported = await importTxtBook(dataDir, filePath)
        const r = await cloudSync.uploadBook(imported.id, (p) => {
          send({ type: 'sync-progress', requestId: reqId, ...p })
        })
        const [books, cat] = await Promise.all([listImportedBooks(dataDir), cloudSync.listCloudCatalog().catch(() => null)])
        send({
          type: 'sync-book-upload',
          requestId: reqId,
          ok: true,
          book: r.book,
          uploadedBundle: r.uploadedBundle,
          books,
          ...(cat ? { cloudBooks: cat.books, cloudNovels: cat.novels, config: cat.config } : {}),
        })
      } catch (e) {
        send({ type: 'sync-book-upload', requestId: reqId, ok: false, error: (e as Error).message })
      }
      return true
    }
    case 'sync-novel-upload': {
      const explicitDir = typeof cmd.novelDir === 'string' && cmd.novelDir.trim() ? cmd.novelDir.trim() : ''
      try {
        const r = explicitDir
          ? await cloudSync.uploadNovelProject(explicitDir, '.', (p) => {
              send({ type: 'sync-progress', requestId: reqId, ...p })
            })
          : await cloudSync.uploadNovelProject(getRootDir(), getNovelSubDir(), (p) => {
              send({ type: 'sync-progress', requestId: reqId, ...p })
            })
        const cat = await cloudSync.listCloudCatalog().catch(() => null)
        send({
          type: 'sync-novel-upload',
          requestId: reqId,
          ok: true,
          ...r,
          ...(cat ? { cloudBooks: cat.books, cloudNovels: cat.novels, config: cat.config } : {}),
        })
      } catch (e) {
        send({ type: 'sync-novel-upload', requestId: reqId, ok: false, error: (e as Error).message })
      }
      return true
    }
    case 'sync-novel-pull': {
      const slug = String(cmd.slug ?? '').trim()
      try {
        const knownDirs = ctx.getAllNovelDirs ? await ctx.getAllNovelDirs() : undefined
        const r = await cloudSync.pullNovelProject(
          slug,
          getRootDir(),
          getNovelSubDir(),
          (p) => {
            send({ type: 'sync-progress', requestId: reqId, ...p })
          },
          knownDirs,
        )
        if (r.novelDir) await ctx.onNovelPulled?.(r.novelDir)
        send({ type: 'sync-novel-pull', requestId: reqId, ok: true, ...r })
      } catch (e) {
        send({ type: 'sync-novel-pull', requestId: reqId, ok: false, slug, error: (e as Error).message })
      }
      return true
    }
    case 'sync-all': {
      try {
        const extraDirs = ctx.getAllNovelDirs ? await ctx.getAllNovelDirs() : undefined
        const r = await cloudSync.syncAll(
          getRootDir(),
          getNovelSubDir(),
          (p) => {
            send({ type: 'sync-progress', requestId: reqId, ...p })
          },
          extraDirs,
        )
        send({ type: 'sync-all', requestId: reqId, ok: true, ...r, config: cloudSync.getConfigView() })
      } catch (e) {
        send({ type: 'sync-all', requestId: reqId, ok: false, error: (e as Error).message })
      }
      return true
    }
    default:
      return false
  }
}
