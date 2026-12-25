import { useEffect, useState } from 'react'
import type { UpdateMode, UpdateState } from '../types'

interface Props {
  update: UpdateState
  version?: string
  nodeVersion?: string
  onCheck: () => void
  onDownload: () => void
  onInstall: () => void
  onSaveConfig: (cfg: { feedUrl: string; mode: UpdateMode }) => void
}

const DEFAULT_FEED = 'http://47.119.57.113:9000/packleader/latest.json'

const fmtSize = (n?: number): string => {
  if (!n || n <= 0) return ''
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const fmtTime = (ts: number): string => {
  if (!ts) return ''
  const d = new Date(ts)
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

export function UpdatePanel({ update, version, nodeVersion, onCheck, onDownload, onInstall, onSaveConfig }: Props) {
  const [feedUrl, setFeedUrl] = useState(update.feedUrl || DEFAULT_FEED)
  const [mode, setMode] = useState<UpdateMode>(update.mode || 'notify')

  useEffect(() => {
    setFeedUrl(update.feedUrl || DEFAULT_FEED)
    setMode(update.mode || 'notify')
  }, [update.feedUrl, update.mode])

  const curVer = version || update.currentVersion || '—'
  const busy = update.status === 'checking' || update.status === 'downloading' || update.status === 'installing'
  const dirty = feedUrl.trim() !== (update.feedUrl || DEFAULT_FEED) || mode !== (update.mode || 'notify')

  const statusText = (() => {
    switch (update.status) {
      case 'checking':
        return '正在检查更新…'
      case 'available':
        return update.updateReason === 'content'
          ? `发现同版本新构建 v${update.latest?.version ?? ''}`
          : `发现新版本 v${update.latest?.version ?? ''}`
      case 'up-to-date':
        return '已是最新版本'
      case 'downloading':
        return `正在下载 v${update.latest?.version ?? ''}（${update.progress?.percent ?? 0}%）· 完成后自动安装重启`
      case 'ready':
        return `v${update.latest?.version ?? ''} 已下载就绪（点「立即安装并重启」生效）`
      case 'installing':
        return '正在安装并重启…'
      case 'error':
        return '检查或下载失败'
      default:
        return '尚未检查'
    }
  })()

  return (
    <div className="update-panel">
      <div className="update-hero">
        <div className="update-hero-title">更新与关于</div>
        <div className="update-hero-sub">检查版本更新，管理组件下载和更新方式。</div>
      </div>

      <div className="update-card">
        <div className="update-card-head">
          <div>
            <div className="update-app-name">
              PackLeader <span className="mono">v{curVer}</span>
              {(update.currentCommit || update.currentBuildHash) && (
                <span className="update-release-date mono" style={{ marginLeft: 8, fontSize: 11.5 }}>
                  ({update.currentCommit || update.currentBuildHash?.slice(0, 7)})
                </span>
              )}
            </div>
            <div className="update-app-meta">
              {nodeVersion ? `运行环境 Node ${nodeVersion}` : '轻量单机 Agent'}
              {update.checkedAt > 0 ? ` · 上次检查 ${fmtTime(update.checkedAt)}` : ''}
            </div>
          </div>
          <span className={`update-badge st-${update.status}`}>{statusText}</span>
        </div>

        {update.status === 'downloading' && update.progress && (
          <div className="update-progress-wrap">
            <div className="update-progress-bar">
              <div className="update-progress-fill" style={{ width: `${update.progress.percent}%` }} />
            </div>
            <div className="update-progress-meta mono">
              {fmtSize(update.progress.downloaded)}
              {update.progress.total > 0 ? ` / ${fmtSize(update.progress.total)}` : ''} · {update.progress.percent}%
            </div>
          </div>
        )}

        {update.latest && (update.status === 'available' || update.status === 'downloading' || update.status === 'ready' || update.status === 'installing') && (
          <div className="update-release-box">
            <div className="update-release-head">
              <span className="mono">
                v{update.latest.version}
                {update.updateReason === 'content' ? ' · 同版本内容更新' : ''}
                {update.latest.commit ? ` (${update.latest.commit})` : update.latest.buildHash ? ` (${update.latest.buildHash.slice(0, 7)})` : ''}
              </span>
              {update.latest.size ? <span className="update-release-size">{fmtSize(update.latest.size)}</span> : null}
              {update.latest.publishedAt ? (
                <span className="update-release-date">{update.latest.publishedAt.slice(0, 16).replace('T', ' ')}</span>
              ) : null}
            </div>
            <div className="update-release-notes" style={{ whiteSpace: 'pre-wrap' }}>
              {update.latest.notes?.trim() ? update.latest.notes.trim() : '本次发版包含文件改动，建议更新以获取最新修复与优化。'}
            </div>
          </div>
        )}

        {update.error && <div className="settings-err">{update.error}</div>}

        <div className="update-actions">
          <button type="button" className="provider-save-btn" onClick={onCheck} disabled={busy}>
            {update.status === 'checking' ? '检查中…' : '检查更新'}
          </button>
          {update.status === 'available' && (
            <button type="button" className="provider-save-btn primary" onClick={onDownload} title="下载完成后自动安装并重启，无需再点一次">
              下载并安装更新
            </button>
          )}
          {update.status === 'ready' && (
            <button type="button" className="provider-save-btn primary" onClick={onInstall}>
              立即安装并重启
            </button>
          )}
        </div>
      </div>

      <div className="update-card">
        <div className="settings-label">更新方式</div>
        <div className="update-mode-list">
          {(
            [
              { id: 'notify', title: '自动检查并提醒（推荐）', desc: '启动时自动检查新版本并提示，由你决定何时下载安装' },
              { id: 'auto', title: '自动下载更新', desc: '发现新版本后后台静默下载并校验，就绪后在更新面板点「立即安装并重启」' },
              { id: 'manual', title: '仅手动检查', desc: '启动时不自动联网检查，只在点击「检查更新」时拉取' },
            ] as const
          ).map((item) => (
            <label key={item.id} className={`update-mode-item${mode === item.id ? ' active' : ''}`}>
              <input
                type="radio"
                name="pl-update-mode"
                checked={mode === item.id}
                onChange={() => {
                  setMode(item.id)
                  onSaveConfig({ feedUrl: feedUrl.trim() || DEFAULT_FEED, mode: item.id })
                }}
              />
              <div>
                <div className="update-mode-title">{item.title}</div>
                <div className="update-mode-desc">{item.desc}</div>
              </div>
            </label>
          ))}
        </div>

        <div className="settings-label" style={{ marginTop: 14 }}>
          更新源地址（latest.json）
        </div>
        <div className="update-feed-row">
          <input
            className="settings-input mono"
            value={feedUrl}
            placeholder={DEFAULT_FEED}
            onChange={(e) => setFeedUrl(e.target.value)}
          />
          <button
            type="button"
            className={`provider-save-btn${dirty ? ' primary' : ''}`}
            disabled={!dirty}
            onClick={() => onSaveConfig({ feedUrl: feedUrl.trim() || DEFAULT_FEED, mode })}
          >
            保存
          </button>
          {feedUrl.trim() !== DEFAULT_FEED && (
            <button
              type="button"
              className="provider-save-btn"
              onClick={() => {
                setFeedUrl(DEFAULT_FEED)
                onSaveConfig({ feedUrl: DEFAULT_FEED, mode })
              }}
            >
              恢复默认
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
