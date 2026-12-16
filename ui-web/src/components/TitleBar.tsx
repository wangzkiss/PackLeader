import { windowAction } from '../bridge'
import logoUrl from '../assets/logo.png'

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
  onUsage,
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
  onUsage: () => void
}) {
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
