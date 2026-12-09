import { memo, useEffect, useRef, useState } from 'react'
import type { Mode } from '../types'
import type { PendingFile } from '../store'

interface Props {
  running: boolean
  mode: Mode
  onMode: (rect: DOMRect) => void
  onSend: (text: string) => void
  onStop: () => void
  model: string
  onModel: (rect: DOMRect) => void
  onSettings: () => void
  files: PendingFile[]
  fileUrls: Record<string, string>
  onAttach: () => void
  onRemoveFile: (path: string) => void
  onPreview: (path: string) => void
  cwd: string
  onPickFolder: () => void
  contextLabel: string
  onContext: (rect: DOMRect) => void
  usageText: string
}

const MODE_LABEL: Record<Mode, string> = {
  'read-only': '只读',
  guarded: '工作区内修改',
  full: '完全权限',
}
const MODE_ICON: Record<Mode, string> = {
  'read-only': '◐',
  guarded: '✎',
  full: '⚠',
}

const shorter = (name: string, max = 14): string => {
  if (name.length <= max) return name
  const parts = name.split(/[\\/]/)
  const tail = parts[parts.length - 1] || name
  return tail.length <= max ? tail : `${tail.slice(0, max - 1)}…`
}

const cwdLabel = (cwd: string): string => {
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts.length >= 2 ? `${parts[parts.length - 2]}\\${parts[parts.length - 1]}` : cwd
}

const isImage = (name: string): boolean => /\.(png|jpe?g|gif|webp)$/i.test(name)

export function ComposerView({
  running,
  mode,
  onMode,
  onSend,
  onStop,
  model,
  onModel,
  onSettings,
  files,
  fileUrls,
  onAttach,
  onRemoveFile,
  onPreview,
  cwd,
  onPickFolder,
  contextLabel,
  onContext,
  usageText,
}: Props) {
  const [text, setText] = useState('')
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`
  }, [text])

  const submit = () => {
    if (!text.trim() && files.length === 0) return
    onSend(text)
    setText('')
  }

  return (
    <div className="composer-wrap">
      <div className="composer">
        {files.length > 0 && (
          <div className="attachments">
            {files.map((f) => {
              const url = fileUrls[f.path]
              return (
                <span key={f.path} className={`attach${url ? ' with-thumb' : ''}`} title={f.path}>
                  {url && isImage(f.name) ? (
                    <button className="thumb" onClick={() => onPreview(f.path)}>
                      <img src={url} alt={f.name} />
                    </button>
                  ) : null}
                  <span className="attach-name">{shorter(f.name, 20)}</span>
                  <button className="attach-x" onClick={() => onRemoveFile(f.path)} title="移除">
                    ×
                  </button>
                </span>
              )
            })}
          </div>
        )}
        <textarea
          ref={taRef}
          value={text}
          placeholder={running ? '这一轮还在跑：Enter 发送就是插话…' : '说点什么…（Enter 发送 · Shift+Enter 换行）'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
          rows={1}
        />
        <div className="composer-foot">
          <button className="icon-btn plus" title="添加附件（也可 Ctrl+V 贴图 / 拖文件进来）" onClick={onAttach}>
            ＋
          </button>
          <button className="pill cwd-pill" title={cwd} onClick={onPickFolder}>
            <span className="cwd-icon">▣</span>
            {cwdLabel(cwd)}
          </button>
          <span className="grow" />
          <button className="pill ctx-pill" title="上下文用量" onClick={(e) => onContext(e.currentTarget.getBoundingClientRect())}>
            ◌ {contextLabel}
          </button>
          {usageText && <span className="usage-text">{usageText}</span>}
          <button className="pill model-pill" title="切换模型" onClick={(e) => onModel(e.currentTarget.getBoundingClientRect())}>
            {shorter(model || '模型', 16)}
          </button>
          <button
            className={`pill mode-pill mode-${mode}`}
            title="切换权限档位"
            onClick={(e) => onMode(e.currentTarget.getBoundingClientRect())}
          >
            {MODE_ICON[mode]} {MODE_LABEL[mode]} ⌃
          </button>
          {running && (
            <button className="stop-pill" onClick={onStop} title="中断这一轮（Esc）">
              停止
            </button>
          )}
          <button className="send-btn" onClick={submit} disabled={!text.trim() && files.length === 0} title={running ? '插话（Enter）' : '发送（Enter）'}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M2 8.2 14 2 9.6 14l-1.9-4.1L2 8.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
          </button>
          <button className="hidden-gear" onClick={onSettings} tabIndex={-1} aria-hidden />
        </div>
      </div>
    </div>
  )
}

export const Composer = memo(ComposerView)