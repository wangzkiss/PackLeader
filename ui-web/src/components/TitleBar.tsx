import { useEffect, useRef, useState } from 'react'
import { windowAction } from '../bridge'
import logoUrl from '../assets/logo.png'
import type { Toast } from '../store'
import type { WebPluginItem } from '../webPlugins'

const UpdateIcon = ({ spinning }: { spinning?: boolean }) => (
  <svg
    className={spinning ? 'spin-inline' : undefined}
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden
  >
    <path
      d="M13.5 8a5.5 5.5 0 1 1-1.48-3.75M13.5 2.5v2.75h-2.75"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const ToastIcon = ({ kind }: { kind: Toast['kind'] }) => {
  if (kind === 'success') {
    return (
      <span className="tb-toast-icon" aria-hidden>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
          <path
            d="M3.5 8.4 6.6 11.4 12.6 4.8"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    )
  }
  if (kind === 'error') {
    return (
      <span className="tb-toast-icon" aria-hidden>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
          <path
            d="M8 4.2v4.3M8 11.4v.4"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </span>
    )
  }
  return (
    <span className="tb-toast-icon" aria-hidden>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
        <path
          d="M8 7v4.5M8 4.5v.3"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </span>
  )
}

function TitleBarToast({ toast, onDismiss }: { toast: Toast; onDismiss?: (id: number) => void }) {
  const [leaving, setLeaving] = useState(false)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  useEffect(() => {
    setLeaving(false)
    const stayMs = 1600
    const fadeMs = 220
    let removeTimer = 0
    const fadeTimer = window.setTimeout(() => {
      setLeaving(true)
      removeTimer = window.setTimeout(() => {
        onDismissRef.current?.(toast.id)
      }, fadeMs)
    }, stayMs)
    return () => {
      window.clearTimeout(fadeTimer)
      if (removeTimer) window.clearTimeout(removeTimer)
    }
  }, [toast.id])

  return (
    <button
      type="button"
      className={`tb-toast is-${toast.kind}${leaving ? ' is-leaving' : ''}`}
      title={toast.text}
      onClick={() => onDismissRef.current?.(toast.id)}
      role="status"
      aria-live="polite"
    >
      <ToastIcon kind={toast.kind} />
      <span className="tb-toast-text">{toast.text}</span>
    </button>
  )
}

export function TitleBar({
  title,
  version,
  nodeVersion,
  connected,
  toast,
  onDismissToast,
  hasUpdate,
  updateVersion,
  updateBusy,
  onUpdate,
  onMemory,
  onUsage,
  onNovel,
  onDailyReport,
  onDataRepair,
  onProxy,
  proxyRunning,
  webPlugins,
  webPluginOpenIds,
  onToggleWebPlugin,
  onManageWebPlugins,
  viewerOpen,
  onToggleViewer,
}: {
  title: string
  version?: string
  nodeVersion?: string
  connected: boolean
  toast?: Toast | null
  onDismissToast?: (id: number) => void
  hasUpdate?: boolean
  updateVersion?: string
  updateBusy?: boolean
  onUpdate: () => void
  onMemory?: () => void
  onUsage: () => void
  onNovel?: () => void
  onDailyReport?: () => void
  onDataRepair?: () => void
  onProxy?: () => void
  proxyRunning?: boolean
  webPlugins?: WebPluginItem[]
  webPluginOpenIds?: string[]
  onToggleWebPlugin?: (item: WebPluginItem) => void
  onManageWebPlugins?: () => void
  viewerOpen?: boolean
  onToggleViewer?: () => void
}) {
  const [wpMenuOpen, setWpMenuOpen] = useState(false)
  const wpWrapRef = useRef<HTMLDivElement>(null)
  const plugins = webPlugins ?? []
  const openIds = webPluginOpenIds ?? []

  useEffect(() => {
    if (!wpMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (wpWrapRef.current && !wpWrapRef.current.contains(e.target as Node)) {
        setWpMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWpMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [wpMenuOpen])

  const onWebPluginBtnClick = () => {
    if (plugins.length === 1 && onToggleWebPlugin) {
      onToggleWebPlugin(plugins[0]!)
      return
    }
    if (plugins.length === 0 && onManageWebPlugins) {
      onManageWebPlugins()
      return
    }
    setWpMenuOpen((v) => !v)
  }
  return (
    <header className="titlebar">
      <div className="brand">
        <img className="brand-logo-img" src={logoUrl} alt="PackLeader" />
        <span className="brand-name">PackLeader</span>
        {version && (
          <span
            className="brand-ver mono"
            title={nodeVersion ? `PackLeader v${version} · Node ${nodeVersion}` : `PackLeader v${version}`}
          >
            v{version}
          </span>
        )}
        <button
          type="button"
          className={`brand-update-btn${hasUpdate ? ' has-update' : ''}`}
          title={hasUpdate ? `发现新版本 v${updateVersion ?? ''}，点击查看更新与关于` : '更新与关于'}
          aria-label="更新与关于"
          onClick={onUpdate}
        >
          <UpdateIcon spinning={updateBusy} />
          {hasUpdate && <span className="brand-update-dot" aria-hidden />}
        </button>
      </div>
      <div className="title-pill" title={title}>
        <span className={`title-dot${connected ? ' on' : ''}`} />
        <span className="title-text">{title || '新对话'}</span>
      </div>
      <div className="win-actions">
        {toast && (
          <div className="tb-toast-slot">
            <TitleBarToast key={toast.id} toast={toast} onDismiss={onDismissToast} />
          </div>
        )}
        <button className="win-btn gear-btn" title="用量记录查询看板" onClick={onUsage}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <path
              d="M2.5 13.5h11M4.2 11.2V7.8M8 11.2V3.5M11.8 11.2V5.8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
        {onMemory && (
          <button className="win-btn gear-btn" title="记忆管理（全局偏好 / 各目录项目记忆）" onClick={onMemory}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M8 2.2c-2.6 0-4.6 1.8-4.6 4.1 0 1.4.7 2.5 1.8 3.3.3.2.5.6.5 1v1.1c0 .6.5 1.1 1.1 1.1h2.4c.6 0 1.1-.5 1.1-1.1v-1.1c0-.4.2-.8.5-1 1.1-.8 1.8-1.9 1.8-3.3 0-2.3-2-4.1-4.6-4.1Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <path d="M6.4 14.1h3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {onNovel && (
          <button
            className="win-btn gear-btn"
            title="创作与阅读中心（写作看板 · TXT/文章书架 · 语音朗读 · 云同步）"
            onClick={onNovel}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M2.5 3.2A1.2 1.2 0 0 1 3.7 2h3.1c.7 0 1.2.4 1.2 1.1V13c0-.6-.5-1-1.2-1H3.7a1.2 1.2 0 0 1-1.2-1.2V3.2Zm11 0A1.2 1.2 0 0 0 12.3 2H9.2C8.5 2 8 2.4 8 3.1V13c0-.6.5-1 1.2-1h3.1a1.2 1.2 0 0 0 1.2-1.2V3.2Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        {onDailyReport && (
          <button
            className="win-btn gear-btn"
            title="每日工作日报（汇总当天历史对话记录）"
            onClick={onDailyReport}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="1.8" stroke="currentColor" strokeWidth="1.3" />
              <path d="M5.2 5.6h5.6M5.2 8.2h5.6M5.2 10.8h3.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {onDataRepair && (
          <button
            className="win-btn gear-btn"
            title="数据补数预览工作台（R01 掉零修复）"
            onClick={onDataRepair}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M2.4 11.4 5.8 7.6l2.8 2.4L13.6 4.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              <circle cx="5.8" cy="7.6" r="1.15" fill="currentColor" />
              <circle cx="8.6" cy="10" r="1.15" fill="currentColor" />
            </svg>
          </button>
        )}
        {onProxy && (
          <button
            className="win-btn gear-btn tb-proxy-btn"
            title={proxyRunning ? '网络代理运行中（点击打开 Clash / Mihomo 控制台）' : '网络代理（Clash / Mihomo）'}
            onClick={onProxy}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <circle cx="8" cy="8" r="5.6" stroke="currentColor" strokeWidth="1.35" />
              <ellipse cx="8" cy="8" rx="2.7" ry="5.6" stroke="currentColor" strokeWidth="1.2" />
              <path d="M2.6 8h10.8" stroke="currentColor" strokeWidth="1.2" />
            </svg>
            {proxyRunning && <span className="tb-proxy-dot" aria-hidden />}
          </button>
        )}
        <div className="wp-trigger-wrap" ref={wpWrapRef}>
          <button
            className={`win-btn gear-btn wp-trigger-btn${openIds.length > 0 ? ' active' : ''}`}
            title={
              plugins.length === 1
                ? `${plugins[0]!.name}（点击打开/隐藏，右键管理网页插件）`
                : '悬浮网页小插件（点击选择或管理）'
            }
            onClick={onWebPluginBtnClick}
            onContextMenu={(e) => {
              e.preventDefault()
              setWpMenuOpen((v) => !v)
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <rect x="4" y="1.75" width="8" height="12.5" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
              <path d="M6.8 11.8h2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            {openIds.length > 0 && <span className="wp-trigger-dot" aria-hidden />}
          </button>
          {wpMenuOpen && (
            <div className="wp-popover" role="menu">
              <div className="wp-popover-head">悬浮网页插件</div>
              {plugins.map((p) => {
                const isOpen = openIds.includes(p.id)
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`wp-popover-item${isOpen ? ' open' : ''}`}
                    onClick={() => {
                      setWpMenuOpen(false)
                      onToggleWebPlugin?.(p)
                    }}
                  >
                    <span className={`wp-dot${isOpen ? ' on' : ''}`} />
                    <span className="wp-popover-name">{p.name}</span>
                    <span className="wp-popover-tag">{p.mobile ? '移动' : '桌面'}</span>
                  </button>
                )
              })}
              <div className="wp-popover-sep" />
              <button
                type="button"
                className="wp-popover-item manage"
                onClick={() => {
                  setWpMenuOpen(false)
                  onManageWebPlugins?.()
                }}
              >
                管理网页插件…
              </button>
            </div>
          )}
        </div>
        <button
          className={`win-btn gear-btn${viewerOpen ? ' active' : ''}`}
          title={viewerOpen ? '收起右侧代码/Markdown查看器' : '打开右侧代码/Markdown查看器'}
          onClick={onToggleViewer}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.8" stroke="currentColor" strokeWidth="1.35" />
            <path d="M9.5 2.5v11" stroke="currentColor" strokeWidth="1.35" />
            <path d="M4.2 6.2 5.8 8 4.2 9.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="win-actions-sep" aria-hidden />
        <button className="win-btn" title="最小化" onClick={() => windowAction('minimize')}>
          <span className="glyph">&#xE921;</span>
        </button>
        <button className="win-btn" title="最大化（双击标题栏也行）" onClick={() => windowAction('maximize')}>
          <span className="glyph">&#xE922;</span>
        </button>
        <button className="win-btn close-btn" title="关闭（收进托盘）" onClick={() => windowAction('close')}>
          <span className="glyph">&#xE8BB;</span>
        </button>
      </div>
    </header>
  )
}
