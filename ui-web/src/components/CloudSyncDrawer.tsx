import { useEffect, useMemo, useState } from 'react'
import { sendCmd } from '../bridge'

export interface CloudSyncConfigView {
  enabled: boolean
  configured: boolean
  endpoint: string
  bucket: string
  prefix: string
  region: string
  accessKey: string
  secretKeyMasked: string
  hasSecretKey: boolean
  pathStyle: boolean
  autoSync: boolean
  defaultNovelRoot?: string
  lastSyncAt?: number
  fromEnv?: {
    endpoint?: boolean
    bucket?: boolean
    region?: boolean
    accessKey?: boolean
    secretKey?: boolean
  }
}

export interface CloudBookIndexItem {
  contentHash: string
  bookId: string
  title: string
  kind: 'txt' | 'article'
  chapterCount: number
  totalChars: number
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarkCount: number
  updatedAt: number
}

export interface CloudNovelIndexItem {
  slug: string
  title: string
  chapterCount: number
  totalWords: number
  currentVolume?: string
  currentChapter?: number
  updatedAt: number
}

export interface LocalNovelProjectItem {
  novelDir: string
  relDir: string
  title: string
  chapterCount: number
  totalWords: number
  currentVolume?: string
  currentChapter?: number
  updatedAt: number
}

export interface LocalBookItem {
  id: string
  title: string
  kind?: 'txt' | 'article'
  contentHash?: string
  cloudSyncedAt?: number
  sourcePath: string
  encoding: string
  importedAt: number
  totalChars: number
  chapterCount: number
  chapters: Array<{ num: number; id: string; title: string; chars: number }>
  lastChapter?: number
  lastPara?: number
  lastReadAt?: number
  bookmarks?: Array<{
    id: string
    chapter: number
    chapterTitle: string
    paraIdx?: number
    excerpt: string
    createdAt: number
  }>
}

const fmtWan = (n: number): string => (n >= 10000 ? `${(n / 10000).toFixed(2)}万字` : `${n.toLocaleString()}字`)

export function CloudSyncConfigModal({
  config,
  testing,
  testResult,
  saving,
  onSave,
  onTest,
  onSyncAll,
  syncingAll,
  onClose,
}: {
  config: CloudSyncConfigView
  testing: boolean
  testResult: { ok: boolean; message: string } | null
  saving: boolean
  onSave: (patch: {
    enabled: boolean
    endpoint: string
    bucket: string
    prefix: string
    region: string
    accessKey: string
    secretKey?: string
    pathStyle: boolean
    autoSync: boolean
    defaultNovelRoot?: string
  }) => void
  onTest: () => void
  onSyncAll: () => void
  syncingAll: boolean
  onClose: () => void
}) {
  const [enabled, setEnabled] = useState(config.enabled)
  const [endpoint, setEndpoint] = useState(config.endpoint || 'http://47.119.57.113:9000')
  const [bucket, setBucket] = useState(config.bucket || 'packleader')
  const [prefix, setPrefix] = useState(config.prefix || 'sync/default')
  const [region, setRegion] = useState(config.region || 'us-east-1')
  const [accessKey, setAccessKey] = useState(config.accessKey || '')
  const [secretKey, setSecretKey] = useState('')
  const [pathStyle, setPathStyle] = useState(config.pathStyle)
  const [autoSync, setAutoSync] = useState(config.autoSync)
  const [defaultNovelRoot, setDefaultNovelRoot] = useState(config.defaultNovelRoot || '')

  useEffect(() => {
    setEnabled(config.enabled)
    setEndpoint(config.endpoint || 'http://47.119.57.113:9000')
    setBucket(config.bucket || 'packleader')
    setPrefix(config.prefix || 'sync/default')
    setRegion(config.region || 'us-east-1')
    setAccessKey(config.accessKey || '')
    setPathStyle(config.pathStyle)
    setAutoSync(config.autoSync)
    setDefaultNovelRoot(config.defaultNovelRoot || '')
  }, [config])

  const submitSave = () => {
    onSave({
      enabled,
      endpoint: endpoint.trim(),
      bucket: bucket.trim(),
      prefix: prefix.trim(),
      region: region.trim() || 'us-east-1',
      accessKey: accessKey.trim(),
      ...(secretKey.trim() ? { secretKey: secretKey.trim() } : {}),
      pathStyle,
      autoSync,
      defaultNovelRoot: defaultNovelRoot.trim(),
    })
    setSecretKey('')
  }

  return (
    <div className="cs-modal-mask" onClick={onClose}>
      <div className="cs-modal" onClick={(e) => e.stopPropagation()}>
        <div className="cs-modal-head">
          <div>
            <div className="cs-modal-title">☁️ S3 / MinIO 云端同步设置</div>
            <div className="cs-modal-sub">
              支持 MinIO、阿里云 OSS、腾讯云 COS、Cloudflare R2；创作工程按章增量上传，TXT 正文压缩去重只传一次、阅读进度与书签秒级同步。
            </div>
          </div>
          <button type="button" className="settings-close" onClick={onClose} title="关闭">
            ×
          </button>
        </div>

        <div className="cs-modal-body">
          <div className="cs-switch-row">
            <div>
              <div className="cs-field-label">启用云端同步</div>
              <div className="cs-field-hint">开启后可在创作看板与书架中上传本地文章、拉取云端书籍与工程</div>
            </div>
            <label className="cs-toggle">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              <span>{enabled ? '已开启' : '未开启'}</span>
            </label>
          </div>

          <div className="cs-switch-row">
            <div>
              <div className="cs-field-label">自动静默同步</div>
              <div className="cs-field-hint">导入新书、翻章、增删书签时自动后台同步进度与书签（~1KB 轻量请求）</div>
            </div>
            <label className="cs-toggle">
              <input type="checkbox" checked={autoSync} onChange={(e) => setAutoSync(e.target.checked)} />
              <span>{autoSync ? '自动' : '仅手动'}</span>
            </label>
          </div>

          <div className="cs-grid">
            <label className="cs-field">
              <span>服务器地址（Endpoint）{config.fromEnv?.endpoint ? '（环境变量）' : ''}</span>
              <input
                type="text"
                value={endpoint}
                placeholder="http://47.119.57.113:9000"
                onChange={(e) => setEndpoint(e.target.value)}
              />
            </label>
            <label className="cs-field">
              <span>存储桶（Bucket）{config.fromEnv?.bucket ? '（环境变量）' : ''}</span>
              <input type="text" value={bucket} placeholder="packleader" onChange={(e) => setBucket(e.target.value)} />
            </label>
            <label className="cs-field">
              <span>命名空间前缀（Prefix）</span>
              <input type="text" value={prefix} placeholder="sync/default" onChange={(e) => setPrefix(e.target.value)} />
            </label>
            <label className="cs-field">
              <span>区域（Region）{config.fromEnv?.region ? '（环境变量）' : ''}</span>
              <input type="text" value={region} placeholder="us-east-1" onChange={(e) => setRegion(e.target.value)} />
            </label>
            <label className="cs-field">
              <span>Access Key{config.fromEnv?.accessKey ? '（环境变量）' : ''}</span>
              <input type="text" value={accessKey} placeholder="留空自动读取 PL_RELEASE_ACCESS_KEY" onChange={(e) => setAccessKey(e.target.value)} />
            </label>
            <label className="cs-field">
              <span>
                Secret Key{' '}
                {config.hasSecretKey
                  ? config.fromEnv?.secretKey
                    ? `（环境变量：${config.secretKeyMasked}）`
                    : `（已保存：${config.secretKeyMasked}）`
                  : ''}
              </span>
              <input
                type="password"
                value={secretKey}
                placeholder={
                  config.hasSecretKey
                    ? config.fromEnv?.secretKey
                      ? '留空继续使用环境变量 PL_RELEASE_SECRET_KEY'
                      : '留空保持已保存的密钥'
                    : '留空自动读取 PL_RELEASE_SECRET_KEY'
                }
                onChange={(e) => setSecretKey(e.target.value)}
              />
            </label>
            <label className="cs-field" style={{ gridColumn: '1 / -1' }}>
              <span>默认写作工程目录（拉取云端新工程的保存位置，避免污染代码工程目录）</span>
              <input
                type="text"
                value={defaultNovelRoot}
                placeholder="例如 E:\Desktop\ai\novels（留空则拉取到当前对话目录的 novel/ 下）"
                onChange={(e) => setDefaultNovelRoot(e.target.value)}
              />
            </label>
          </div>

          <label className="cs-check-row">
            <input type="checkbox" checked={pathStyle} onChange={(e) => setPathStyle(e.target.checked)} />
            <span>使用 Path-Style 路径模式（MinIO / 自建 S3 推荐开启；阿里云 OSS / 腾讯云 COS 建议关闭）</span>
          </label>

          {testResult && <div className={`cs-alert ${testResult.ok ? 'ok' : 'err'}`}>{testResult.message}</div>}
        </div>

        <div className="cs-modal-foot">
          <button type="button" className="usage-refresh-btn" disabled={testing || saving} onClick={onTest}>
            {testing ? '测试中…' : '测试连接'}
          </button>
          {config.configured && (
            <button type="button" className="usage-refresh-btn" disabled={syncingAll || saving} onClick={onSyncAll}>
              {syncingAll ? '同步中…' : '立即全量同步'}
            </button>
          )}
          <span className="grow" />
          <button type="button" className="ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="novel-primary-btn" disabled={saving} onClick={submitSave}>
            {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function UnifiedShelfView({
  localProjects,
  activeNovelDir,
  localBooks,
  cloudBooks,
  cloudNovels,
  syncConfig,
  syncBusyId,
  onOpenProject,
  onOpenBook,
  onImportLocal,
  onRenameBook,
  onDeleteLocalBook,
  onUploadNovel,
  onPullNovel,
  onUploadBook,
  onDownloadBook,
  onDeleteCloudBook,
  onSyncAll,
  onOpenSyncConfig,
}: {
  localProjects: LocalNovelProjectItem[]
  activeNovelDir?: string
  localBooks: LocalBookItem[]
  cloudBooks: CloudBookIndexItem[]
  cloudNovels: CloudNovelIndexItem[]
  syncConfig: CloudSyncConfigView
  syncBusyId: string
  onOpenProject: (novelDir: string) => void
  onOpenBook: (bookId: string) => void
  onImportLocal: () => void
  onRenameBook: (bookId: string, nextTitle: string) => void
  onDeleteLocalBook: (bookId: string) => void
  onUploadNovel: (novelDir?: string) => void
  onPullNovel: (slug: string) => void
  onUploadBook: (bookId: string) => void
  onDownloadBook: (contentHash: string) => void
  onDeleteCloudBook: (contentHash: string) => void
  onSyncAll: () => void
  onOpenSyncConfig: () => void
}) {
  const [query, setQuery] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  const localByHash = useMemo(() => {
    const m = new Map<string, LocalBookItem>()
    for (const b of localBooks) {
      if (b.contentHash) m.set(b.contentHash, b)
    }
    return m
  }, [localBooks])

  const cloudByHash = useMemo(() => {
    const m = new Map<string, CloudBookIndexItem>()
    for (const c of cloudBooks) m.set(c.contentHash, c)
    return m
  }, [cloudBooks])

  const q = query.trim().toLowerCase()
  const filteredLocal = useMemo(
    () => (q ? localBooks.filter((b) => b.title.toLowerCase().includes(q)) : localBooks),
    [localBooks, q],
  )
  const cloudOnlyBooks = useMemo(() => {
    const list = cloudBooks.filter((c) => !localByHash.has(c.contentHash))
    return q ? list.filter((c) => c.title.toLowerCase().includes(q)) : list
  }, [cloudBooks, localByHash, q])

  const cloudNovelByTitle = useMemo(() => {
    const m = new Map<string, CloudNovelIndexItem>()
    for (const n of cloudNovels) m.set(n.title.trim().toLowerCase(), n)
    return m
  }, [cloudNovels])

  const localProjectTitles = useMemo(
    () => new Set(localProjects.map((p) => p.title.trim().toLowerCase())),
    [localProjects],
  )

  const filteredLocalProjects = useMemo(
    () =>
      q
        ? localProjects.filter(
            (p) => p.title.toLowerCase().includes(q) || p.relDir.toLowerCase().includes(q),
          )
        : localProjects,
    [localProjects, q],
  )

  const cloudOnlyNovels = useMemo(() => {
    const list = cloudNovels.filter((n) => !localProjectTitles.has(n.title.trim().toLowerCase()))
    return q ? list.filter((n) => n.title.toLowerCase().includes(q)) : list
  }, [cloudNovels, localProjectTitles, q])

  return (
    <div className="us-wrap">
      <div className="us-toolbar">
        <input
          type="text"
          className="us-search"
          value={query}
          placeholder="搜索本地或云端书籍、文章与创作工程…"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="novel-primary-btn" onClick={onImportLocal}>
          ＋ 导入 TXT / 文章
        </button>
        {syncConfig.configured ? (
          <button
            type="button"
            className="usage-refresh-btn"
            disabled={syncBusyId === 'all'}
            onClick={onSyncAll}
          >
            {syncBusyId === 'all' ? '同步中…' : '☁️ 一键全量同步'}
          </button>
        ) : null}
        <button type="button" className="usage-refresh-btn" onClick={onOpenSyncConfig}>
          ⚙️ {syncConfig.configured ? '云同步设置' : '配置云端服务器'}
        </button>
      </div>

      {/* 1. 创作工程区（支持同目录多部并行：本地全部工程 + 仅云端工程） */}
      {(filteredLocalProjects.length > 0 || cloudOnlyNovels.length > 0) && (
        <div className="us-section">
          <div className="us-sec-title">
            ✍️ 创作工程（本地 {filteredLocalProjects.length} · 仅云端 {cloudOnlyNovels.length}）
          </div>
          <div className="us-grid">
            {filteredLocalProjects.map((proj) => {
              const matchedCloud = cloudNovelByTitle.get(proj.title.trim().toLowerCase()) ?? null
              const isCurrent = Boolean(
                activeNovelDir && proj.novelDir.toLowerCase() === activeNovelDir.toLowerCase(),
              )
              const uploadKey = `novel-upload:${proj.novelDir}`
              return (
                <div
                  key={proj.novelDir}
                  className={`us-card project${isCurrent ? ' active' : ''}`}
                  onClick={() => onOpenProject(proj.novelDir)}
                  title={proj.novelDir}
                >
                  <div className="us-card-top">
                    <span className="us-type-pill project">{isCurrent ? '当前工程' : '本地工程'}</span>
                    <span className={`us-sync-pill ${matchedCloud ? 'synced' : 'local'}`}>
                      {matchedCloud ? '☁️ 已同步' : '仅本地'}
                    </span>
                  </div>
                  <div className="us-card-title">《{proj.title || '未命名工程'}》</div>
                  <div className="us-card-meta mono">
                    {proj.chapterCount} 章 · {fmtWan(proj.totalWords)}
                    {proj.currentVolume ? ` · ${proj.currentVolume}` : ''}
                  </div>
                  <div className="us-card-acts" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="us-mini-btn primary"
                      onClick={() => onOpenProject(proj.novelDir)}
                    >
                      进入写作看板
                    </button>
                    <button
                      type="button"
                      className="us-mini-btn"
                      disabled={syncBusyId === uploadKey || syncBusyId === 'novel-upload'}
                      onClick={() => (syncConfig.configured ? onUploadNovel(proj.novelDir) : onOpenSyncConfig())}
                      title={matchedCloud ? '增量上传本地最新修改到云端' : '上传本工程到云端服务器'}
                    >
                      {syncBusyId === uploadKey ? '上传中…' : matchedCloud ? '☁️ 同步' : '☁️ 上传云端'}
                    </button>
                    {matchedCloud && (
                      <button
                        type="button"
                        className="us-mini-btn"
                        disabled={syncBusyId === `novel-pull:${matchedCloud.slug}`}
                        onClick={() => onPullNovel(matchedCloud.slug)}
                        title="从云端拉取最新版本到本地（冲突文件自动保留 .conflict 备份）"
                      >
                        {syncBusyId === `novel-pull:${matchedCloud.slug}` ? '拉取中…' : '↓ 拉取'}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
            {cloudOnlyNovels.map((cn) => (
              <div className="us-card cloud" key={cn.slug}>
                <div className="us-card-top">
                  <span className="us-type-pill project">云端工程</span>
                  <span className="us-sync-pill cloud">↓ 未拉取</span>
                </div>
                <div className="us-card-title">《{cn.title}》</div>
                <div className="us-card-meta mono">
                  {cn.chapterCount} 章 · {fmtWan(cn.totalWords)}
                  {cn.currentVolume ? ` · ${cn.currentVolume}` : ''}
                </div>
                <div className="us-card-acts">
                  <button
                    type="button"
                    className="us-mini-btn primary"
                    disabled={syncBusyId === `novel-pull:${cn.slug}`}
                    onClick={() => onPullNovel(cn.slug)}
                    title={
                      syncConfig.defaultNovelRoot?.trim()
                        ? `将拉取到默认写作工程目录：${syncConfig.defaultNovelRoot.trim()}`
                        : '将拉取到当前对话目录的 novel/ 下（建议在云同步设置中配置默认写作工程目录）'
                    }
                  >
                    {syncBusyId === `novel-pull:${cn.slug}`
                      ? '拉取中…'
                      : syncConfig.defaultNovelRoot?.trim()
                        ? '↓ 拉取到默认目录'
                        : '↓ 拉取到当前目录'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 2. 本地与云端书籍/文章书架 */}
      <div className="us-section">
        <div className="us-sec-title">
          📚 TXT 书籍与独立文章（本地 {filteredLocal.length} · 仅云端 {cloudOnlyBooks.length}）
        </div>
        {filteredLocal.length === 0 && cloudOnlyBooks.length === 0 ? (
          <div className="us-empty">
            <div>书架还是空的，点击上方「＋ 导入 TXT / 文章」添加本地 TXT 小说或 Markdown 文章。</div>
            {!syncConfig.configured && (
              <div className="us-empty-sub">配置 S3 / MinIO 云同步后，可跨电脑同步书籍正文、独立文章、书签与朗读进度。</div>
            )}
          </div>
        ) : (
          <div className="us-grid">
            {filteredLocal.map((b) => {
              const inCloud = Boolean(b.contentHash && cloudByHash.has(b.contentHash)) || Boolean(b.cloudSyncedAt)
              const pct = b.chapterCount > 0 && b.lastChapter ? Math.min(100, Math.round((b.lastChapter / b.chapterCount) * 100)) : 0
              const isRenaming = renamingId === b.id
              return (
                <div className="us-card" key={b.id} onClick={() => !isRenaming && onOpenBook(b.id)}>
                  <div className="us-card-top">
                    <span className={`us-type-pill ${b.kind === 'article' ? 'article' : 'txt'}`}>
                      {b.kind === 'article' ? '文章' : 'TXT'}
                    </span>
                    <span className={`us-sync-pill ${inCloud ? 'synced' : 'local'}`}>
                      {inCloud ? '☁️ 已同步' : '仅本地'}
                    </span>
                  </div>
                  {isRenaming ? (
                    <input
                      type="text"
                      className="us-rename-input"
                      autoFocus
                      value={renameDraft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => {
                        if (renameDraft.trim() && renameDraft.trim() !== b.title) onRenameBook(b.id, renameDraft.trim())
                        setRenamingId(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          if (renameDraft.trim() && renameDraft.trim() !== b.title) onRenameBook(b.id, renameDraft.trim())
                          setRenamingId(null)
                        } else if (e.key === 'Escape') {
                          setRenamingId(null)
                        }
                      }}
                    />
                  ) : (
                    <div className="us-card-title" title={b.title}>
                      《{b.title}》
                    </div>
                  )}
                  <div className="us-card-meta mono">
                    {b.chapterCount} 章 · {fmtWan(b.totalChars)}
                    {b.lastChapter ? ` · 读至第 ${b.lastChapter} 章 (${pct}%)` : ''}
                  </div>
                  {pct > 0 && (
                    <div className="us-progress">
                      <div className="us-progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                  )}
                  <div className="us-card-acts" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="us-mini-btn primary" onClick={() => onOpenBook(b.id)}>
                      阅读
                    </button>
                    <button
                      type="button"
                      className="us-mini-btn"
                      disabled={syncBusyId === `book-up:${b.id}`}
                      onClick={() => (syncConfig.configured ? onUploadBook(b.id) : onOpenSyncConfig())}
                      title={inCloud ? '同步最新进度与书签到服务器' : '上传本书到云端服务器'}
                    >
                      {syncBusyId === `book-up:${b.id}` ? '同步中…' : inCloud ? '☁️ 同步' : '☁️ 上传'}
                    </button>
                    <button
                      type="button"
                      className="us-mini-btn"
                      onClick={() => {
                        setRenamingId(b.id)
                        setRenameDraft(b.title)
                      }}
                    >
                      改名
                    </button>
                    <button
                      type="button"
                      className="us-mini-btn danger"
                      onClick={() => onDeleteLocalBook(b.id)}
                    >
                      移除
                    </button>
                  </div>
                </div>
              )
            })}

            {cloudOnlyBooks.map((c) => (
              <div className="us-card cloud" key={c.contentHash}>
                <div className="us-card-top">
                  <span className={`us-type-pill ${c.kind === 'article' ? 'article' : 'txt'}`}>
                    {c.kind === 'article' ? '云端文章' : '云端 TXT'}
                  </span>
                  <span className="us-sync-pill cloud">↓ 未下载</span>
                </div>
                <div className="us-card-title" title={c.title}>
                  《{c.title}》
                </div>
                <div className="us-card-meta mono">
                  {c.chapterCount} 章 · {fmtWan(c.totalChars)}
                  {c.lastChapter ? ` · 云端进度第 ${c.lastChapter} 章` : ''}
                </div>
                <div className="us-card-acts">
                  <button
                    type="button"
                    className="us-mini-btn primary"
                    disabled={syncBusyId === `book-dl:${c.contentHash}`}
                    onClick={() => onDownloadBook(c.contentHash)}
                  >
                    {syncBusyId === `book-dl:${c.contentHash}` ? '下载中…' : '↓ 下载并阅读'}
                  </button>
                  <button
                    type="button"
                    className="us-mini-btn danger"
                    disabled={syncBusyId === `book-del:${c.contentHash}`}
                    onClick={() => onDeleteCloudBook(c.contentHash)}
                    title="从云服务器删除该文档"
                  >
                    删云端
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function triggerQuickUploadArticle(filePath: string): void {
  void sendCmd({ cmd: 'sync-article-upload-path', path: filePath, requestId: `sync-art-${Date.now()}` })
}
