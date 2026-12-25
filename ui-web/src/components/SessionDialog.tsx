import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
  const comboRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(-1)
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number; up: boolean } | null>(null)

  const isGroup = d.kind === 'group'
  // 已存在的分组按输入内容过滤（空输入列出全部），供「移到分组」下拉选择
  const options = useMemo(() => {
    if (!isGroup) return []
    const q = d.value.trim().toLowerCase()
    return q ? groups.filter((g) => g.toLowerCase().includes(q)) : groups
  }, [isGroup, groups, d.value])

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

  const reposition = () => {
    const el = comboRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const spaceBelow = window.innerHeight - r.bottom - 12
    const spaceAbove = r.top - 12
    const wantHeight = Math.min(240, options.length * 34 + 12)
    const up = spaceBelow < Math.min(wantHeight, 120) && spaceAbove > spaceBelow
    const maxHeight = Math.max(100, Math.min(240, up ? spaceAbove : spaceBelow))
    const width = Math.max(r.width, 160)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    setPos({ left, top: up ? r.top - 6 : r.bottom + 6, width, maxHeight, up })
  }

  useLayoutEffect(() => {
    if (!open) return
    reposition()
  }, [open, options.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null
      if (comboRef.current?.contains(t) || menuRef.current?.contains(t)) return
      setOpen(false)
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node | null)) return
      setOpen(false)
    }
    const onResize = () => reposition()
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, options.length])

  const pick = (g: string) => {
    onValue(g)
    setOpen(false)
    inputRef.current?.focus()
  }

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
          {d.kind === 'group' ? (
            <div className="dialog-combo" ref={comboRef}>
              <input
                ref={inputRef}
                role="combobox"
                aria-expanded={open && options.length > 0}
                aria-haspopup="listbox"
                autoComplete="off"
                value={d.value}
                onChange={(e) => {
                  onValue(e.target.value)
                  setActiveIdx(-1)
                  setOpen(true)
                }}
                onFocus={() => {
                  if (groups.length > 0 && !open) {
                    setActiveIdx(-1)
                    setOpen(true)
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    if (options.length === 0) return
                    if (!open) {
                      setOpen(true)
                      setActiveIdx(0)
                    } else setActiveIdx((i) => (i + 1) % Math.max(1, options.length))
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    if (options.length === 0) return
                    if (!open) {
                      setOpen(true)
                      setActiveIdx(options.length - 1)
                    } else setActiveIdx((i) => (i - 1 + options.length) % Math.max(1, options.length))
                  } else if (e.key === 'Enter') {
                    const picked = open ? options[activeIdx] : undefined
                    e.preventDefault()
                    if (picked) pick(picked)
                    else onConfirm()
                  } else if (e.key === 'Escape') {
                    // 下拉开着时先只收起下拉，不关闭整个弹窗
                    if (open) {
                      e.preventDefault()
                      e.stopPropagation()
                      setOpen(false)
                    } else onClose()
                  }
                }}
                placeholder={d.kind === 'group' ? '例如：前端重构' : '给这个会话起个名字'}
              />
              {groups.length > 0 && (
                <button
                  type="button"
                  className={`dialog-combo-chev${open ? ' open' : ''}`}
                  tabIndex={-1}
                  aria-label="选择已有分组"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setActiveIdx(-1)
                    setOpen((v) => !v)
                    inputRef.current?.focus()
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
                    <path d="M2.75 4.5 6 7.75 9.25 4.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
            </div>
          ) : (
            <input
              ref={inputRef}
              value={d.value}
              onChange={(e) => onValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onConfirm()
                if (e.key === 'Escape') onClose()
              }}
              placeholder="给这个会话起个名字"
            />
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
      {isGroup &&
        open &&
        pos &&
        options.length > 0 &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className="pl-select-menu dialog-combo-menu"
            style={{
              left: pos.left,
              top: pos.top,
              width: pos.width,
              maxHeight: pos.maxHeight,
              transform: pos.up ? 'translateY(-100%)' : undefined,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {options.map((g, idx) => {
              const selected = g === d.value.trim()
              return (
                <button
                  key={g}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`pl-select-opt${selected ? ' selected' : ''}${idx === activeIdx ? ' active' : ''}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => pick(g)}
                >
                  <span className="pl-select-opt-text">{g}</span>
                </button>
              )
            })}
          </div>,
          document.body,
        )}
    </div>
  )
}
