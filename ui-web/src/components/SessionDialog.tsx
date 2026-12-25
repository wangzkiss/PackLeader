import { useEffect, useRef } from 'react'
import type { DialogState } from '../store'

interface Props {
  d: DialogState
  groups: string[]
  onValue: (v: string) => void
  onConfirm: () => void
  onClose: () => void
}

const TITLES: Record<DialogState['kind'], string> = {
  rename: '重命名会话',
  group: '移到分组',
  delete: '删除会话',
}

export function SessionDialog({ d, groups, onValue, onConfirm, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (d.kind !== 'delete') inputRef.current?.focus()
  }, [d.kind])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (d.kind === 'delete') {
    return (
      <div className="settings-mask" onClick={onClose}>
        <div className="dialog dialog-delete" role="alertdialog" aria-modal="true" aria-labelledby="dlg-danger-title" onClick={(e) => e.stopPropagation()}>
          <div className="danger-head">
            <span className="danger-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 6h18" />
                <path d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h5A1.5 1.5 0 0 1 16 4.5V6" />
                <path d="M6 6l1 13.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 6" />
                <path d="M10 10.5v6M14 10.5v6" />
              </svg>
            </span>
            <div className="danger-heading">
              <div className="danger-title" id="dlg-danger-title">
                {TITLES[d.kind]}
              </div>
              <div className="danger-sub">此操作不可恢复</div>
            </div>
            <button className="x" onClick={onClose} aria-label="关闭">
              ×
            </button>
          </div>
          <div className="danger-body">
            <p className="danger-desc">确定删除这个会话吗？会话记录会一起移除，删除后无法恢复。</p>
            <div className="danger-target" title={d.session.title || '新对话'}>
              {d.session.title || '新对话'}
            </div>
          </div>
          <div className="settings-foot danger-foot">
            <button className="ghost" onClick={onClose} autoFocus>
              取消
            </button>
            <button className="save danger" onClick={onConfirm}>
              删除会话
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <span>{TITLES[d.kind]}</span>
          <button className="x" onClick={onClose}>
            ×
          </button>
        </div>
        <label className="dialog-label">
          {d.kind === 'rename' ? '新标题' : '分组名（留空 = 取消分组）'}
          <input
            ref={inputRef}
            list={d.kind === 'group' ? 'session-group-options' : undefined}
            value={d.value}
            onChange={(e) => onValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onConfirm()
              if (e.key === 'Escape') onClose()
            }}
            placeholder={d.kind === 'group' ? '例如：前端重构' : '给这个会话起个名字'}
          />
          {d.kind === 'group' && (
            <datalist id="session-group-options">
              {groups.map((group) => <option key={group} value={group} />)}
            </datalist>
          )}
        </label>
        <div className="settings-foot">
          <button className="ghost" onClick={onClose}>
            取消
          </button>
          <button className="save" onClick={onConfirm}>
            确定
          </button>
        </div>
      </div>
    </div>
  )
}
