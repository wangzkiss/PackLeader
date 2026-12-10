import { memo, useState } from 'react'
import type { QueuedMessage } from '../store'

interface Props {
  items: QueuedMessage[]
  running: boolean
  onSendNow: (id: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}

function QueuedMessagesBarView({ items, running, onSendNow, onEdit, onDelete }: Props) {
  const [collapsed, setCollapsed] = useState(false)
  if (!items.length) return null

  return (
    <div className={`queued-bar${collapsed ? ' collapsed' : ''}`}>
      <button
        type="button"
        className="queued-head"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
      >
        <span className="queued-title">待发送消息</span>
        <span className="queued-count">{items.length}</span>
        <span className="queued-hint">
          {running ? '当前轮完成后自动发送' : '已暂停自动发送 · 点 → 立即发送'}
        </span>
        <span className={`queued-chev${collapsed ? ' closed' : ''}`} aria-hidden>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
            <path
              d="M4 6.2 8 10.2 12 6.2"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </button>
      {!collapsed && (
        <div className="queued-list">
          {items.map((item) => {
            const summary = item.text.trim() || (item.files.length ? `[${item.files.length} 个附件]` : '')
            return (
              <div key={item.id} className="queued-item">
                <div className="queued-text" title={summary}>
                  <span className="queued-text-line">{summary}</span>
                  {item.files.length > 0 && item.text.trim() && (
                    <span className="queued-files-badge" title={item.files.map((f) => f.name).join('、')}>
                      📎 {item.files.length}
                    </span>
                  )}
                </div>
                <div className="queued-actions">
                  <button
                    type="button"
                    className="queued-act send"
                    title={running ? '立即插话发给当前轮' : '立即发送'}
                    aria-label={running ? '立即插话发给当前轮' : '立即发送'}
                    onClick={() => onSendNow(item.id)}
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M3 8h9.5M8.8 4.2 12.8 8l-4 3.8"
                        stroke="currentColor"
                        strokeWidth="1.45"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="queued-act edit"
                    title="编辑"
                    aria-label="编辑"
                    onClick={() => onEdit(item.id)}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1L5.6 12.4 2.5 13.5l1.1-3.1 7.7-7.9Z"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="queued-act del"
                    title="删除"
                    aria-label="删除"
                    onClick={() => onDelete(item.id)}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M2.8 4.4h10.4M6.2 4.4V3.1c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3m1.9 0-.6 8.3c0 .5-.4.9-.9.9H5.8c-.5 0-.9-.4-.9-.9l-.6-8.3M6.7 7.1v4M9.3 7.1v4"
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export const QueuedMessagesBar = memo(QueuedMessagesBarView)
