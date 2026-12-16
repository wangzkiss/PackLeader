import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export interface SelectOption {
  value: string
  label: string
  /** 可选自定义字体或样式（如字体选择器实时预览） */
  fontFamily?: string
}

interface Props {
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  /** input = 表单宽下拉（默认）；pill = 紧凑胶囊下拉 */
  variant?: 'input' | 'pill'
  className?: string
  ariaLabel?: string
  disabled?: boolean
}

export function Select({ value, options, onChange, variant = 'input', className = '', ariaLabel, disabled }: Props) {
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(-1)
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number; up: boolean } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const current = options.find((o) => o.value === value) ?? options[0]

  const reposition = () => {
    const el = btnRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const spaceBelow = window.innerHeight - r.bottom - 12
    const spaceAbove = r.top - 12
    const wantHeight = Math.min(280, options.length * 34 + 12)
    const up = spaceBelow < Math.min(wantHeight, 160) && spaceAbove > spaceBelow
    const maxHeight = Math.max(120, Math.min(280, up ? spaceAbove : spaceBelow))
    const width = Math.max(r.width, variant === 'pill' ? 148 : r.width)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const top = up ? r.top - 6 : r.bottom + 6
    setPos({ left, top, width, maxHeight, up })
  }

  useLayoutEffect(() => {
    if (!open) return
    reposition()
    const idx = options.findIndex((o) => o.value === value)
    setActiveIdx(idx >= 0 ? idx : 0)
  }, [open, value, options.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return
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
  }, [open])

  const commit = (val: string) => {
    setOpen(false)
    if (val !== value) onChange(val)
    btnRef.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        setOpen(true)
      }
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => (i + 1) % Math.max(1, options.length))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => (i - 1 + options.length) % Math.max(1, options.length))
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const picked = options[activeIdx]
      if (picked) commit(picked.value)
    }
  }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        className={`pl-select-trigger ${variant}${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={onKeyDown}
      >
        <span className="pl-select-label" style={current?.fontFamily ? { fontFamily: current.fontFamily } : undefined}>
          {current?.label ?? ''}
        </span>
        <svg className={`pl-select-chev${open ? ' open' : ''}`} width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
          <path d="M2.75 4.5 6 7.75 9.25 4.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className={`pl-select-menu${pos.up ? ' up' : ''}`}
            style={{
              left: pos.left,
              top: pos.top,
              width: pos.width,
              maxHeight: pos.maxHeight,
              transform: pos.up ? 'translateY(-100%)' : undefined,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {options.map((opt, idx) => {
              const selected = opt.value === value
              const active = idx === activeIdx
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`pl-select-opt${selected ? ' selected' : ''}${active ? ' active' : ''}`}
                  style={opt.fontFamily ? { fontFamily: opt.fontFamily } : undefined}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => commit(opt.value)}
                >
                  <span className="pl-select-opt-text">{opt.label}</span>
                  {selected && (
                    <svg className="pl-select-check" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path d="M3.2 8.4 6.4 11.6 12.8 4.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </button>
              )
            })}
          </div>,
          document.body,
        )}
    </>
  )
}
