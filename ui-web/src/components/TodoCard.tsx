import type { TodoItem } from '../types'

export function TodoCard({ items, tail }: { items: TodoItem[]; tail?: { text: string; color?: string } }) {
  if (!items.length) return null
  const done = items.filter((i) => i.done).length
  return (
    <div className="todo-card">
      <div className="todo-head">
        <span>执行方案</span>
        <span className="todo-count">
          {done}/{items.length}
        </span>
      </div>
      <div className="todo-body">
        {items.map((it, i) => (
          <div key={`${i}-${it.text}`} className="todo-row">
            <span className={`todo-mark${it.done ? ' done' : ''}`}>{it.done ? '✓' : '○'}</span>
            <span className={`todo-text${it.done ? ' done' : ''}`}>{it.text}</span>
          </div>
        ))}
      </div>
      {tail && tail.text && (
        <div className="todo-tail" style={{ color: tail.color ?? '#F0B860' }}>
          {tail.text}
        </div>
      )}
    </div>
  )
}