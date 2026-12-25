import { memo, useEffect, useState } from 'react'
import type { SubagentSummaryPayload } from '../types'

interface Props {
  subagents: SubagentSummaryPayload[]
  onCancel: (id: string) => void
  onClear?: (ids?: string[]) => void
}

const statusLabel: Record<SubagentSummaryPayload['status'], string> = {
  running: '运行中',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
}

const statusClass = (st: SubagentSummaryPayload['status']): string => {
  if (st === 'running') return 'st-running'
  if (st === 'done') return 'st-exited'
  if (st === 'cancelled') return 'st-killed'
  return 'st-error'
}

const fmtElapsed = (item: SubagentSummaryPayload, now: number): string => {
  const end = item.endedAt ?? now
  const s = Math.max(0, Math.round((end - item.startedAt) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`
}

function SubagentsBarView({ subagents, onCancel, onClear }: Props) {
  const [collapsed, setCollapsed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const running = subagents.filter((s) => s.status === 'running').length

  useEffect(() => {
    if (running <= 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  if (!subagents.length) return null
  const done = subagents.length - running

  return (
    <div className={`jobs-bar subagents-bar${collapsed ? ' collapsed' : ''}`}>
      <div className="jobs-head">
        <button
          type="button"
          className="jobs-head-toggle"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
        >
          <span className="jobs-title">异步子代理</span>
          <span className="jobs-count">{subagents.length}</span>
          <span className="jobs-hint">{running > 0 ? `${running} 个并行中` : '全部已结束'}</span>
        </button>
        {done > 0 && onClear && (
          <button
            type="button"
            className="jobs-clear"
            title="清除已结束的子代理记录"
            onClick={() => onClear()}
          >
            清除
          </button>
        )}
        <button
          type="button"
          className="jobs-chev-btn"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? '展开子代理列表' : '收起子代理列表'}
        >
          <span className={`jobs-chev${collapsed ? ' closed' : ''}`} aria-hidden>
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
      </div>
      {!collapsed && (
        <div className="jobs-list">
          {subagents.map((s) => {
            const cls = statusClass(s.status)
            return (
              <div key={s.id} className={`jobs-item ${cls}`}>
                <span className={`jobs-dot ${cls}`} aria-hidden />
                <div className="jobs-main">
                  <div className="jobs-line">
                    <span className="jobs-name">
                      {s.label}
                      {s.preset ? ` · ${s.preset}` : ''}
                    </span>
                    <span className="jobs-meta">
                      {statusLabel[s.status]}
                      {s.steps != null ? ` · ${s.steps}步` : ''} · {fmtElapsed(s, now)}
                      {s.changedFiles?.length ? ` · 改动 ${s.changedFiles.length} 文件` : ''}
                    </span>
                  </div>
                  {(s.worktreeBranch || s.error) && (
                    <div className="jobs-cmd" title={s.error || s.worktreeBranch}>
                      {s.error ? `错误：${s.error}` : `隔离分支：${s.worktreeBranch}`}
                    </div>
                  )}
                </div>
                {s.status === 'running' ? (
                  <button
                    type="button"
                    className="jobs-kill"
                    title="取消该异步子代理"
                    onClick={() => onCancel(s.id)}
                  >
                    取消
                  </button>
                ) : (
                  onClear && (
                    <button
                      type="button"
                      className="jobs-close"
                      title="从列表里移除"
                      aria-label="从列表里移除"
                      onClick={() => onClear([s.id])}
                    >
                      ×
                    </button>
                  )
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export const SubagentsBar = memo(SubagentsBarView)
