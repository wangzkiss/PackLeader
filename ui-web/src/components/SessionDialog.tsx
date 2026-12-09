import { useEffect, useRef } from 'react'
import type { DialogState } from '../store'

interface Props {
  d: DialogState
  onValue: (v: string) => void
  onConfirm: () => void
  onClose: () => void
}

const TITLES: Record<DialogState['kind'], string> = {
  rename: '重命名会话',
  group: '移到分组',
  delete: '删除会话',
}

export function SessionDialog({ d, onValue, onConfirm, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (d.kind !== 'delete') inputRef.current?.focus()
  }, [d.kind])

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <span>{TITLES[d.kind]}</span>
          <button className="x" onClick={onClose}>
            ×
          </button>
        </div>
        {d.kind === 'delete' ? (
          <div className="dialog-text">
            删除「{d.session.title || '新对话'}」？会话记录会一起删掉，不能恢复。
          </div>
        ) : (
          <label className="dialog-label">
            {d.kind === 'rename' ? '新标题' : '分组名（留空 = 取消分组）'}
            <input
              ref={inputRef}
              value={d.value}
              onChange={(e) => onValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onConfirm()
                if (e.key === 'Escape') onClose()
              }}
              placeholder={d.kind === 'group' ? '例如：前端重构' : '给这个会话起个名字'}
            />
          </label>
        )}
        <div className="settings-foot">
          <button className="ghost" onClick={onClose}>
            取消
          </button>
          <button className={`save${d.kind === 'delete' ? ' danger' : ''}`} onClick={onConfirm}>
            {d.kind === 'delete' ? '删除' : '确定'}
          </button>
        </div>
      </div>
    </div>
  )
}