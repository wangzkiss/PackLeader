import type { LiveFile } from '../types'

const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i

export function isImageAttachment(f: { name?: string; mime?: string; path?: string }): boolean {
  if (f.mime && f.mime.toLowerCase().startsWith('image/')) return true
  if (f.name && IMG_EXT.test(f.name)) return true
  if (f.path && IMG_EXT.test(f.path)) return true
  return false
}

/**
 * 去掉后端 attach.ts 为模型自动拼接的「[附件] N 个文件，已保存到 …」说明段，
 * 聊天泡泡里只保留用户自己输入的文字，附件通过缩略图/胶囊展示。
 */
export function stripAttachmentBlock(text: string): string {
  if (!text) return ''
  const idx = text.search(/(?:^|\r?\n\r?\n)\[附件\]\s*\d+\s*个文件，已保存到\s/)
  if (idx !== -1) return text.slice(0, idx).trimEnd()
  const missIdx = text.search(/(?:^|\r?\n\r?\n)\[附件\]\s*指定的\s*\d+\s*个文件都没读到/)
  if (missIdx !== -1) return text.slice(0, missIdx).trimEnd()
  return text
}

export function UserMessageAttachments({
  files,
  fileUrls,
  onPreview,
}: {
  files?: LiveFile[]
  fileUrls?: Record<string, string>
  onPreview?: (path: string) => void
}) {
  if (!files?.length) return null
  const images = files.filter(isImageAttachment)
  const others = files.filter((f) => !isImageAttachment(f))

  return (
    <>
      {images.length > 0 && (
        <div className="user-img-grid">
          {images.map((f, i) => {
            const url = f.path ? fileUrls?.[f.path] : undefined
            return (
              <button
                key={`${f.path || f.name}-${i}`}
                type="button"
                className="user-img-thumb"
                title={f.name ? `${f.name}（点击预览大图）` : '点击预览大图'}
                onClick={() => f.path && onPreview?.(f.path)}
              >
                {url ? (
                  <img src={url} alt={f.name || '图片'} />
                ) : (
                  <span className="user-img-placeholder" aria-hidden>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                      <rect x="3" y="4" width="18" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.6" />
                      <circle cx="8.5" cy="9.5" r="1.5" fill="currentColor" />
                      <path d="m4 17 5-5 4 4 3-3 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
      {others.length > 0 && (
        <div className="user-files">
          {others.map((f, i) => (
            <span key={`${f.path || f.name}-${i}`} className="user-file" title={f.path || f.name}>
              {f.name || '附件'}
            </span>
          ))}
        </div>
      )}
    </>
  )
}
