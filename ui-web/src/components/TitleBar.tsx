import { useEffect, useRef, useState } from 'react'
import { windowAction } from '../bridge'
import logoUrl from '../assets/logo.png'
import type { WebPluginItem } from '../webPlugins'

const Gear = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Zm6.2 2.8c0 .4-.03.8-.1 1.17l1.3 1.02-1.4 2.42-1.55-.62c-.6.5-1.3.9-2.06 1.13L10 14.8H6l-.4-1.67a5.9 5.9 0 0 1-2.05-1.13l-1.56.62-1.4-2.42 1.3-1.02a6.4 6.4 0 0 1 0-2.34L.6 5.8l1.4-2.42 1.55.62C4.15 3.5 4.84 3.1 5.6 2.87L6 1.2h4l.4 1.67c.75.23 1.44.63 2.05 1.13l1.56-.62 1.4 2.42-1.3 1.02c.06.37.1.76.1 1.18Z"
      fill="currentColor"
    />
  </svg>
)

const Sliders = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M2.5 4.2h11M2.5 8h11M2.5 11.8h11"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    <circle cx="5.5" cy="4.2" r="1.5" fill="var(--bg, #101216)" stroke="currentColor" strokeWidth="1.4" />
    <circle cx="10.5" cy="8" r="1.5" fill="var(--bg, #101216)" stroke="currentColor" strokeWidth="1.4" />
    <circle cx="6.5" cy="11.8" r="1.5" fill="var(--bg, #101216)" stroke="currentColor" strokeWidth="1.4" />
  </svg>
)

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

export function TitleBar({
  title,
  version,
  nodeVersion,
  connected,
  hasUpdate,
  updateVersion,
  updateBusy,
  onSettings,
  onGeneral,
  onUpdate,
  onSkills,
  onMemory,
  onUsage,
  onNovel,
  onTxtReader,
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
  hasUpdate?: boolean
  updateVersion?: string
  updateBusy?: boolean
  onSettings: () => void
  onGeneral: () => void
  onUpdate: () => void
  onSkills: () => void
  onMemory?: () => void
  onUsage: () => void
  onNovel?: () => void
  onTxtReader?: () => void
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
        <button className="win-btn gear-btn" title="模型设置（模型端点 / API Key）" onClick={onSettings}>
          <Gear />
        </button>
        <button className="win-btn gear-btn" title="通用设置（界面字体与外观）" onClick={onGeneral}>
          <Sliders />
        </button>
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
          <button className="win-btn gear-btn" title="长篇网文工程看板" onClick={onNovel}>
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
        {onTxtReader && (
          <button className="win-btn gear-btn" title="TXT 阅读器（多文档 / 语音朗读）" onClick={onTxtReader}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path
                d="M3.2 2.2h8.6a1.2 1.2 0 0 1 1.2 1.2v9.8a.6.6 0 0 1-.6.6H4.2a1.6 1.6 0 0 1-1.6-1.6V3.4a1.2 1.2 0 0 1 .6-1.2Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <path
                d="M5.6 2.2v4.6l1.7-1.2 1.7 1.2V2.2"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
              />
            </svg>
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
        <button className="win-btn gear-btn" title="插件与 MCP 服务" onClick={onSkills}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <path
              d="M6 1.5v3M10 1.5v3M4.5 4.5h7a1 1 0 0 1 1 1v2.5a4.5 4.5 0 0 1-3.5 4.39V14a1 1 0 0 1-2 0v-1.61A4.5 4.5 0 0 1 3.5 8V5.5a1 1 0 0 1 1-1Z"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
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
