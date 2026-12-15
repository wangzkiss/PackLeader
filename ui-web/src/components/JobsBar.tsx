import { memo, useEffect, useState } from 'react'
import type { JobItem } from '../types'

interface Props {
  jobs: JobItem[]
  onKill: (id: string) => void
  /** 清除已结束的作业：给 ids 只清这几条，不给清除所有已结束的 */
  onClear?: (ids?: string[]) => void
}

const statusLabel: Record<JobItem['status'], string> = {
  running: '运行中',
  exited: '已结束',
  killed: '已终止',
  error: '启动失败',
}

const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

const fmtElapsed = (job: JobItem, now: number): string => {
  const end = job.endedAt ?? now
  const s = Math.max(0, Math.round((end - job.startedAt) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`
}

function JobsBarView({ jobs, onKill, onClear }: Props) {
  const [collapsed, setCollapsed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const running = jobs.filter((j) => j.status === 'running').length
  useEffect(() => {
    if (running <= 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  if (!jobs.length) return null
  const done = jobs.length - running

  return (
    <div className={`jobs-bar${collapsed ? ' collapsed' : ''}`}>
      <div className="jobs-head">
        <button
          type="button"
          className="jobs-head-toggle"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
        >
          <span className="jobs-title">后台作业</span>
          <span className="jobs-count">{jobs.length}</span>
          <span className="jobs-hint">{running > 0 ? `${running} 个在运行` : '全部已结束'}</span>
        </button>
        {done > 0 && onClear && (
          <button
            type="button"
            className="jobs-clear"
            title="清除已结束的作业（从列表里摘掉，日志文件一并删除）"
            onClick={() => onClear()}
          >
            清除
          </button>
        )}
        <button
          type="button"
          className="jobs-chev-btn"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? '展开作业列表' : '收起作业列表'}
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
          {jobs.map((j) => (
            <div key={j.id} className={`jobs-item st-${j.status}`}>
              <span className={`jobs-dot st-${j.status}`} aria-hidden />
              <div className="jobs-main">
                <div className="jobs-line">
                  <span className="jobs-name">{j.description || j.id}</span>
                  <span className="jobs-meta">
                    {statusLabel[j.status]}
                    {j.exitCode != null ? ` · exit ${j.exitCode}` : ''} · {fmtElapsed(j, now)} ·{' '}
                    {fmtBytes(j.bytes)}
                  </span>
                </div>
                <div className="jobs-cmd" title={j.command}>
                  {j.command}
                </div>
              </div>
              {j.status === 'running' ? (
                <button
                  type="button"
                  className="jobs-kill"
                  title="终止这个后台作业（杀整棵进程树）"
                  onClick={() => onKill(j.id)}
                >
                  终止
                </button>
              ) : (
                onClear && (
                  <button
                    type="button"
                    className="jobs-close"
                    title="从列表里移除这条作业"
                    aria-label="移除这条作业"
                    onClick={() => onClear([j.id])}
                  >
                    ×
                  </button>
                )
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const JobsBar = memo(JobsBarView)
