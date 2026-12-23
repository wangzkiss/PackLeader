import { useState } from 'react'
import type { TodoItem } from '../types'

export function TodoCard({ items, tail }: { items: TodoItem[]; tail?: { text: string; color?: string } }) {
  const [collapsed, setCollapsed] = useState(false)
  if (!items.length) return null
  const done = items.filter((i) => i.done).length
  const total = items.length
  const pct = Math.round((done / total) * 100)
  const allDone = done === total

  return (
    <div className={`todo-card${allDone ? ' all-done' : ''}`}>
      <button
        type="button"
        className="todo-head"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        title={collapsed ? '点击展开执行方案' : '点击收起执行方案'}
      >
        <span className="todo-head-left">
          <svg className="todo-head-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <rect x="2" y="2" width="12" height="12" rx="3" stroke="currentColor" strokeWidth="1.35" />
            <path d="M5.2 8.1 7.1 10l3.7-3.9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="todo-title">执行方案</span>
        </span>
        <span className="todo-head-right">
          <span className="todo-prog-track" aria-hidden>
            <span className={`todo-prog-fill${allDone ? ' done' : ''}`} style={{ width: `${pct}%` }} />
          </span>
          <span className={`todo-count${allDone ? ' done' : ''}`}>
            {done} / {total}
          </span>
          <span className="todo-chev" aria-hidden>
            {collapsed ? '▸' : '▾'}
          </span>
        </span>
      </button>

      {!collapsed && (
        <div className="todo-body">
          {items.map((it, i) => (
            <div key={`${i}-${it.text}`} className={`todo-row${it.done ? ' done' : ''}`}>
              <span className={`todo-mark${it.done ? ' done' : ''}`} aria-hidden>
                {it.done ? (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <circle cx="8" cy="8" r="6.5" fill="rgba(52, 211, 153, 0.16)" stroke="#34d399" strokeWidth="1.2" />
                    <path d="M5.2 8.1 7.1 10l3.8-4" stroke="#34d399" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.25" strokeDasharray="2.4 2" />
                  </svg>
                )}
              </span>
              <span className={`todo-text${it.done ? ' done' : ''}`}>{it.text}</span>
            </div>
          ))}
        </div>
      )}

      {tail && tail.text && (
        <div className="todo-tail" style={{ color: tail.color ?? '#F0B860' }}>
          {tail.text}
        </div>
      )}
    </div>
  )
}
