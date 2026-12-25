import { useCallback, useEffect, useRef, useState } from 'react'
import { onHostLine, sendCmd } from '../bridge'
import { CODEX_CACHE_KEY } from '../store'
import type { CodexCliStatus, Provider } from '../types'

interface AgyModelInfo {
  id: string
  name: string
}

interface AgyQuotaMetric {
  remainingPct: number
  resetAt: string
}

interface AgyUsageGroup {
  group: string
  fiveHour?: AgyQuotaMetric
  weekly?: AgyQuotaMetric
}

interface AgyConversationItem {
  id: string
  size: string
  modified: string
  status: string
  title: string
}

interface AgyStatusState {
  checked: boolean
  loading: boolean
  installed: boolean
  path: string
  agyPath: string
  signedIn: boolean
  account: string
  authMethod: string
  serverRunning: boolean
  serverStatus: string
  serverVersion?: string
  activeTurns?: number
  serverUpdateAvailable?: boolean
  serverUpdateHint?: string
  models: AgyModelInfo[]
  usage: AgyUsageGroup[]
  updatedAt: number
  error?: string
  usageError?: string
}

// 上次检测结果持久化在 localStorage：再次进入 CLI 管理直接展示，不必重新检测
const AGY_CACHE_KEY = 'pl.cli.agy.v1'

const emptyAgy: AgyStatusState = {
  checked: false,
  loading: false,
  installed: false,
  path: '',
  agyPath: '',
  signedIn: false,
  account: '',
  authMethod: '',
  serverRunning: false,
  serverStatus: '',
  models: [],
  usage: [],
  updatedAt: 0,
}

function loadAgyCache(): AgyStatusState {
  try {
    const raw = localStorage.getItem(AGY_CACHE_KEY)
    if (!raw) return emptyAgy
    const v = JSON.parse(raw) as Partial<AgyStatusState> | null
    if (!v || typeof v !== 'object') return emptyAgy
    return {
      checked: true,
      loading: false,
      installed: Boolean(v.installed),
      path: String(v.path ?? ''),
      agyPath: String(v.agyPath ?? ''),
      signedIn: Boolean(v.signedIn),
      account: String(v.account ?? ''),
      authMethod: String(v.authMethod ?? ''),
      serverRunning: Boolean(v.serverRunning),
      serverStatus: String(v.serverStatus ?? ''),
      serverVersion: typeof v.serverVersion === 'string' ? v.serverVersion : undefined,
      activeTurns: typeof v.activeTurns === 'number' ? v.activeTurns : undefined,
      serverUpdateAvailable: Boolean(v.serverUpdateAvailable),
      serverUpdateHint: typeof v.serverUpdateHint === 'string' ? v.serverUpdateHint : undefined,
      models: Array.isArray(v.models) ? (v.models as AgyModelInfo[]) : [],
      usage: Array.isArray(v.usage) ? (v.usage as AgyUsageGroup[]) : [],
      updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
    }
  } catch {
    return emptyAgy
  }
}

const AgyLogoIcon = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M8 2 13.5 13.2a.6.6 0 0 1-.82.78L8 11.4l-4.68 2.58a.6.6 0 0 1-.82-.78L8 2Z"
      stroke="url(#agyGrad)"
      strokeWidth="1.45"
      strokeLinejoin="round"
    />
    <defs>
      <linearGradient id="agyGrad" x1="2.5" y1="2" x2="13.5" y2="14" gradientUnits="userSpaceOnUse">
        <stop stopColor="#60a5fa" />
        <stop offset="0.55" stopColor="#818cf8" />
        <stop offset="1" stopColor="#c084fc" />
      </linearGradient>
    </defs>
  </svg>
)

const CodexLogoIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
    <rect x="2" y="2.5" width="12" height="11" rx="2.2" stroke="currentColor" strokeWidth="1.35" />
    <path d="m5 6.2 2.2 1.8L5 9.8M8.5 9.8h2.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const RefreshIcon = ({ spinning }: { spinning?: boolean }) => (
  <svg className={spinning ? 'spin-inline' : undefined} width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M13.2 8a5.2 5.2 0 1 1-1.4-3.55M13.2 2.6v2.6h-2.6"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const UserIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <circle cx="8" cy="5.5" r="2.6" stroke="currentColor" strokeWidth="1.35" />
    <path d="M3.2 13.2c.6-2.2 2.4-3.4 4.8-3.4s4.2 1.2 4.8 3.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
  </svg>
)

const quotaLevel = (pct: number): 'good' | 'mid' | 'low' => {
  if (pct >= 50) return 'good'
  if (pct >= 20) return 'mid'
  return 'low'
}

const fmtReset = (iso: string): string => {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}/${dd} ${hh}:${mi} 重置`
  } catch {
    return iso
  }
}

const fmtTime = (ts: number): string => {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function CliManagerPanel({
  providers,
  activeProvider,
  codexStatus,
  onCheckCodex,
  onInstallCodex,
  onEnableAgy,
  onDisableAgy,
  onSelectProvider,
  onNewAgyChat,
  onResumeAgyConv,
}: {
  providers: Provider[]
  activeProvider: string
  codexStatus: CodexCliStatus
  onCheckCodex: () => void
  onInstallCodex: () => void
  onEnableAgy: (models: string[], defaultModel: string) => void
  onDisableAgy: (providerId: string) => void
  onSelectProvider: (id: string) => void
  onNewAgyChat: (providerId: string, model?: string) => void
  onResumeAgyConv: (convId: string, title: string, providerId: string, model?: string) => void
}) {
  const [tab, setTab] = useState<'agy' | 'codex'>('agy')
  const [agy, setAgy] = useState<AgyStatusState>(() => loadAgyCache())
  const [usageRefreshing, setUsageRefreshing] = useState(false)
  const [subPanel, setSubPanel] = useState<'none' | 'models' | 'dirs' | 'convs'>('none')
  const [convs, setConvs] = useState<AgyConversationItem[]>([])
  const [convsLoading, setConvsLoading] = useState(false)
  const [compactingId, setCompactingId] = useState<string | null>(null)
  const [serverBusy, setServerBusy] = useState(false)
  const [addDirs, setAddDirs] = useState<string[]>([])
  const [dirDraft, setDirDraft] = useState('')
  const [pathDraft, setPathDraft] = useState('')
  const [pathEditorOpen, setPathEditorOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const noticeTimerRef = useRef<number | null>(null)
  const pendingLoginRef = useRef(false)

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg)
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 4500)
  }, [])

  const agyProvider = providers.find((p) => p.api === 'agy-cli' || /^agy:\/\//i.test(p.baseURL))
  const agyEnabled = Boolean(agyProvider)
  const agyIsDefault = Boolean(agyProvider && agyProvider.id === activeProvider)

  const refreshAgy = useCallback(() => {
    setAgy((prev) => ({ ...prev, loading: true, error: undefined }))
    void sendCmd({ cmd: 'agy-status' })
  }, [])

  const refreshUsage = useCallback(() => {
    setUsageRefreshing(true)
    void sendCmd({ cmd: 'agy-usage' })
  }, [])

  const loadConversations = useCallback(() => {
    setConvsLoading(true)
    void sendCmd({ cmd: 'agy-conversations' })
  }, [])

  // 检测结果落 localStorage：下次进来直接展示上次结果，点「重新检测」再刷新
  useEffect(() => {
    if (!agy.checked || agy.loading) return
    try {
      localStorage.setItem(
        AGY_CACHE_KEY,
        JSON.stringify({
          installed: agy.installed,
          path: agy.path,
          agyPath: agy.agyPath,
          signedIn: agy.signedIn,
          account: agy.account,
          authMethod: agy.authMethod,
          serverRunning: agy.serverRunning,
          serverStatus: agy.serverStatus,
          serverVersion: agy.serverVersion,
          activeTurns: agy.activeTurns,
          serverUpdateAvailable: agy.serverUpdateAvailable,
          serverUpdateHint: agy.serverUpdateHint,
          models: agy.models,
          usage: agy.usage,
          updatedAt: agy.updatedAt,
        }),
      )
    } catch {
      /* localStorage 不可用时忽略 */
    }
  }, [agy])

  useEffect(() => {
    if (!codexStatus.checked || codexStatus.installing) return
    try {
      localStorage.setItem(
        CODEX_CACHE_KEY,
        JSON.stringify({
          installed: codexStatus.installed,
          version: codexStatus.version,
          source: codexStatus.source,
          path: codexStatus.path,
          updatedAt: codexStatus.updatedAt,
        }),
      )
    } catch {
      /* ignore */
    }
  }, [codexStatus])

  // 进入 CLI 管理不自动检测，由用户点右上角「重新检测」手动触发（登录返回时仍自动刷新一次）
  useEffect(() => {
    const onFocus = () => {
      if (pendingLoginRef.current) {
        pendingLoginRef.current = false
        refreshAgy()
      }
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    }
  }, [refreshAgy])

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'agy-status') {
        const savedPath = String(ev.agyPath ?? '')
        setAgy({
          checked: true,
          loading: false,
          installed: Boolean(ev.installed),
          path: String(ev.path ?? ''),
          agyPath: savedPath,
          signedIn: Boolean(ev.signedIn),
          account: String(ev.account ?? ''),
          authMethod: String(ev.authMethod ?? ''),
          serverRunning: Boolean(ev.serverRunning),
          serverStatus: String(ev.serverStatus ?? ''),
          serverVersion: typeof ev.serverVersion === 'string' ? ev.serverVersion : undefined,
          activeTurns: typeof ev.activeTurns === 'number' ? ev.activeTurns : undefined,
          serverUpdateAvailable: Boolean(ev.serverUpdateAvailable),
          serverUpdateHint: typeof ev.serverUpdateHint === 'string' ? ev.serverUpdateHint : undefined,
          models: Array.isArray(ev.models) ? (ev.models as AgyModelInfo[]) : [],
          usage: Array.isArray(ev.usage) ? (ev.usage as AgyUsageGroup[]) : [],
          updatedAt: typeof ev.updatedAt === 'number' ? ev.updatedAt : Date.now(),
          error: typeof ev.error === 'string' ? ev.error : undefined,
          usageError: typeof ev.usageError === 'string' ? ev.usageError : undefined,
        })
        setPathDraft(savedPath)
        if (Array.isArray(ev.addDirs)) {
          setAddDirs((ev.addDirs as unknown[]).map((d) => String(d ?? '').trim()).filter(Boolean))
        }
        return
      }
      if (ev.type === 'agy-path') {
        const nextPath = String(ev.agyPath ?? '')
        setAgy((prev) => ({ ...prev, agyPath: nextPath }))
        setPathDraft(nextPath)
        if (ev.ok === true) {
          setPathEditorOpen(false)
          flashNotice(nextPath ? '已保存自定义 agy 路径，正在重新检测…' : '已恢复自动探测 agy 路径，正在重新检测…')
          refreshAgy()
        } else if (typeof ev.error === 'string') {
          flashNotice(`保存路径失败：${ev.error}`)
        }
        return
      }
      if (ev.type === 'agy-server') {
        setServerBusy(false)
        setAgy((prev) => ({
          ...prev,
          serverRunning: Boolean(ev.serverRunning),
          serverStatus: String(ev.serverStatus ?? prev.serverStatus),
          serverVersion: typeof ev.serverVersion === 'string' ? ev.serverVersion : prev.serverVersion,
          activeTurns: typeof ev.activeTurns === 'number' ? ev.activeTurns : prev.activeTurns,
          serverUpdateAvailable: Boolean(ev.serverUpdateAvailable),
          serverUpdateHint: typeof ev.serverUpdateHint === 'string' ? ev.serverUpdateHint : undefined,
        }))
        if (typeof ev.message === 'string' && ev.message) flashNotice(ev.message)
        return
      }
      if (ev.type === 'agy-add-dirs') {
        if (Array.isArray(ev.addDirs)) {
          setAddDirs((ev.addDirs as unknown[]).map((d) => String(d ?? '').trim()).filter(Boolean))
        }
        if (ev.ok === true) flashNotice('已保存附加工作目录（后续 Antigravity 对话自动透传 --add-dir）')
        else if (typeof ev.error === 'string') flashNotice(`保存失败：${ev.error}`)
        return
      }
      if (ev.type === 'agy-usage') {
        setUsageRefreshing(false)
        if (ev.ok === true) {
          setAgy((prev) => ({
            ...prev,
            usage: Array.isArray(ev.usage) ? (ev.usage as AgyUsageGroup[]) : prev.usage,
            signedIn: typeof ev.signedIn === 'boolean' ? ev.signedIn : prev.signedIn,
            account: typeof ev.account === 'string' ? ev.account : prev.account,
            authMethod: typeof ev.authMethod === 'string' ? ev.authMethod : prev.authMethod,
            updatedAt: typeof ev.updatedAt === 'number' ? ev.updatedAt : Date.now(),
            usageError: undefined,
          }))
        } else if (typeof ev.error === 'string') {
          setAgy((prev) => ({ ...prev, usageError: ev.error as string }))
        }
        return
      }
      if (ev.type === 'agy-login') {
        if (ev.ok === true) pendingLoginRef.current = true
        flashNotice(String(ev.message ?? ''))
        return
      }
      if (ev.type === 'agy-conversations') {
        setConvsLoading(false)
        if (ev.ok === true && Array.isArray(ev.conversations)) {
          setConvs(ev.conversations as AgyConversationItem[])
        }
        return
      }
      if (ev.type === 'agy-compact') {
        setCompactingId(null)
        flashNotice(String(ev.message ?? (ev.ok === true ? '压缩完成' : '压缩失败')))
        if (ev.ok === true) loadConversations()
      }
    })
    return off
  }, [flashNotice, loadConversations, refreshAgy])

  const saveAgyPath = (nextPath: string) => {
    void sendCmd({ cmd: 'agy-path', path: nextPath.trim() })
  }

  const saveAddDirs = (next: string[]) => {
    setAddDirs(next)
    void sendCmd({ cmd: 'agy-add-dirs', dirs: next })
  }

  const runServerAction = (action: 'start' | 'stop' | 'restart') => {
    setServerBusy(true)
    void sendCmd({ cmd: 'agy-server', action })
  }

  const toggleAgyEnabled = () => {
    if (agyEnabled && agyProvider) {
      onDisableAgy(agyProvider.id)
      flashNotice('已停用 Antigravity CLI 供应商')
      return
    }
    const modelIds = agy.models.map((m) => m.id)
    // 默认优先选择性价比更高的 Hydrogen，避免日常轻任务直接跑高倍率 Neon/Claude 消耗额度
    const defaultModel =
      modelIds.find((id) => /hydrogen-medium/i.test(id)) ||
      modelIds.find((id) => /hydrogen-low/i.test(id)) ||
      modelIds.find((id) => /carbon-medium/i.test(id)) ||
      modelIds.find((id) => /neon-medium/i.test(id)) ||
      modelIds[0] ||
      'gemini-4-hydrogen-medium'
    onEnableAgy(modelIds.length ? modelIds : [defaultModel], defaultModel)
    flashNotice(`已启用 Antigravity CLI（默认高性价比模型 ${defaultModel}）并同步模型列表`)
  }

  const toggleSubPanel = (next: 'models' | 'dirs' | 'convs') => {
    setSubPanel((prev) => {
      const target = prev === next ? 'none' : next
      if (target === 'convs' && convs.length === 0) loadConversations()
      return target
    })
  }

  return (
    <div className="cli-mgr">
      <div className="cli-mgr-head">
        <div>
          <div className="cli-mgr-title">Agent 管理</div>
          <div className="cli-mgr-sub">配置第三方 CLI、管理本机账号授权、查看实时额度并无缝衔接对话。</div>
        </div>
        <button
          type="button"
          className="cli-btn cli-icon-text"
          onClick={() => (tab === 'agy' ? refreshAgy() : onCheckCodex())}
        >
          <RefreshIcon spinning={tab === 'agy' && agy.loading} />
          <span>重新检测</span>
        </button>
      </div>

      <div className="cli-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'agy'}
          className={`cli-tab${tab === 'agy' ? ' active' : ''}`}
          onClick={() => setTab('agy')}
        >
          <AgyLogoIcon />
          <span>Antigravity</span>
          {agy.models.length > 0 && <span className="cli-tab-badge">{agy.models.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'codex'}
          className={`cli-tab${tab === 'codex' ? ' active' : ''}`}
          onClick={() => setTab('codex')}
        >
          <CodexLogoIcon />
          <span>Codex</span>
          {codexStatus.installed && <span className="cli-tab-badge ok">✓</span>}
        </button>
      </div>

      {notice && (
        <div className="cli-notice">
          <span>{notice}</span>
          <button type="button" className="cli-notice-x" aria-label="关闭提示" onClick={() => setNotice('')}>
            ×
          </button>
        </div>
      )}

      {tab === 'agy' ? (
        <div className="cli-card">
          <div className="cli-status-row">
            <div className="cli-status-left" title={agy.path || undefined}>
              <span className={`cli-dot${agy.installed ? ' on' : ''}`} />
              <span className="cli-status-text">
                {agy.loading
                  ? '正在检测本机 Antigravity CLI…'
                  : !agy.checked
                    ? '尚未检测（点右上角「重新检测」）'
                    : agy.installed
                      ? '已检测到'
                      : '未检测到 Antigravity CLI (agy)'}
              </span>
              {agy.installed && agy.path && (
                <button
                  type="button"
                  className="cli-path-pill mono cli-path-btn"
                  title={`${agy.path}（点击修改自定义路径）`}
                  onClick={() => setPathEditorOpen((v) => !v)}
                >
                  {agy.agyPath ? '自定义 agy.exe' : 'agy.exe'}
                </button>
              )}
              {agy.checked && agy.updatedAt > 0 && !agy.loading && (
                <span className="cli-tag subtle" title="上次检测时间（点右上角「重新检测」可刷新）">
                  上次检测 {fmtTime(agy.updatedAt)}
                </span>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={agyEnabled}
              disabled={!agy.installed}
              className={`cli-toggle-wrap${agyEnabled ? ' on' : ''}`}
              onClick={toggleAgyEnabled}
            >
              <span>启用此 CLI</span>
              <span className="cli-toggle-track" aria-hidden>
                <span className="cli-toggle-thumb" />
              </span>
            </button>
          </div>

          {(!agy.installed || pathEditorOpen) && (
            <div className="cli-path-editor">
              {!agy.installed && !agy.checked && (
                <div className="cli-empty">
                  尚未检测本机 Antigravity CLI。点击右上角「重新检测」自动探测，或在下方手动指定 <code>agy.exe</code> 完整路径。
                </div>
              )}
              {!agy.installed && agy.checked && (
                <div className="cli-empty">
                  未在 PATH 或 <code>%LOCALAPPDATA%\agy\bin\agy.exe</code> 找到官方 Antigravity CLI。可在此手动指定 <code>agy.exe</code> 完整路径，或安装登录后点击右上角「重新检测」。
                </div>
              )}
              <div className="cli-add-dir-form">
                <input
                  type="text"
                  className="mem-search-input cli-dir-input mono"
                  value={pathDraft}
                  placeholder="输入 agy.exe 绝对路径（留空则自动探测 PATH / %LOCALAPPDATA%）…"
                  onChange={(e) => setPathDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      saveAgyPath(pathDraft)
                    }
                  }}
                />
                <button
                  type="button"
                  className="cli-btn primary"
                  onClick={() => saveAgyPath(pathDraft)}
                >
                  保存并检测
                </button>
                {agy.agyPath && (
                  <button
                    type="button"
                    className="cli-btn"
                    onClick={() => saveAgyPath('')}
                  >
                    恢复自动
                  </button>
                )}
              </div>
            </div>
          )}

          {agy.installed && (
            <div className="cli-account-box">
              <div className="cli-account-head">
                <div className="cli-account-ident">
                  <div className={`cli-avatar${agy.signedIn && agy.account ? ' signed-in' : ''}`} aria-hidden>
                    {agy.signedIn && agy.account ? (
                      <span>{agy.account.trim().charAt(0).toUpperCase()}</span>
                    ) : (
                      <UserIcon />
                    )}
                    {agy.signedIn && agy.account && <span className="cli-avatar-dot" />}
                  </div>
                  <div className="cli-account-meta">
                    <div className="cli-account-info">
                      <span
                        className={`cli-account-name${agy.signedIn && agy.account ? '' : ' muted'}`}
                        title={agy.account || undefined}
                      >
                        {agy.signedIn && agy.account ? agy.account : '未登录 Antigravity 账号'}
                      </span>
                      {agy.signedIn && agy.account ? (
                        <span className="cli-tag ok">已登录</span>
                      ) : (
                        <span className="cli-tag subtle">未登录</span>
                      )}
                      {agyIsDefault && <span className="cli-tag accent">新对话默认</span>}
                    </div>
                    <div className="cli-account-sub">
                      {agy.signedIn && agy.account
                        ? agy.authMethod
                          ? `${agy.authMethod} · 跟随本机 agy 授权`
                          : '跟随本机 agy 授权'
                        : '点击右侧「登录账号」完成官方授权后自动同步'}
                    </div>
                  </div>
                </div>
                <div className="cli-account-acts">
                  <button
                    type="button"
                    className="cli-btn"
                    onClick={() => {
                      pendingLoginRef.current = true
                      void sendCmd({ cmd: 'agy-login' })
                    }}
                  >
                    {agy.signedIn ? '切换账号' : '登录账号'}
                  </button>
                  {agyProvider && !agyIsDefault && (
                    <button
                      type="button"
                      className="cli-btn"
                      onClick={() => onSelectProvider(agyProvider.id)}
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    type="button"
                    className="cli-btn primary"
                    onClick={() => {
                      if (!agyProvider) {
                        toggleAgyEnabled()
                      } else {
                        onNewAgyChat(agyProvider.id, agyProvider.model)
                      }
                    }}
                  >
                    新建对话
                  </button>
                </div>
              </div>

              <div className="cli-quota-head">
                <span className="cli-section-label">实时额度</span>
                <div className="cli-quota-meta">
                  {agy.updatedAt > 0 && <span className="cli-quota-time">上次记录 · {fmtTime(agy.updatedAt)}</span>}
                  <button
                    type="button"
                    className="cli-link-btn cli-icon-text"
                    disabled={usageRefreshing}
                    onClick={refreshUsage}
                  >
                    <RefreshIcon spinning={usageRefreshing} />
                    <span>{usageRefreshing ? '刷新中…' : '刷新额度'}</span>
                  </button>
                </div>
              </div>

              {agy.usageError && <div className="cli-err">{agy.usageError}</div>}

              {agy.usage.length > 0 ? (
                <div className="cli-quota-groups">
                  {agy.usage.map((g) => (
                    <div key={g.group} className="cli-quota-group">
                      <div className="cli-quota-group-title">{g.group}</div>
                      {g.fiveHour && (
                        <div className="cli-quota-row">
                          <span className="cli-quota-lbl">5 小时</span>
                          <div className="cli-bar">
                            <div
                              className={`cli-bar-fill ${quotaLevel(g.fiveHour.remainingPct)}`}
                              style={{ width: `${g.fiveHour.remainingPct}%` }}
                            />
                          </div>
                          <span className="cli-quota-pct">{g.fiveHour.remainingPct}%</span>
                          <span className={`cli-quota-reset${!g.fiveHour.resetAt && g.fiveHour.remainingPct === 100 ? ' full' : ''}`}>
                            {g.fiveHour.resetAt ? fmtReset(g.fiveHour.resetAt) : g.fiveHour.remainingPct === 100 ? '已满额' : ''}
                          </span>
                        </div>
                      )}
                      {g.weekly && (
                        <div className="cli-quota-row">
                          <span className="cli-quota-lbl">每周</span>
                          <div className="cli-bar">
                            <div
                              className={`cli-bar-fill ${quotaLevel(g.weekly.remainingPct)}`}
                              style={{ width: `${g.weekly.remainingPct}%` }}
                            />
                          </div>
                          <span className="cli-quota-pct">{g.weekly.remainingPct}%</span>
                          <span className={`cli-quota-reset${!g.weekly.resetAt && g.weekly.remainingPct === 100 ? ' full' : ''}`}>
                            {g.weekly.resetAt ? fmtReset(g.weekly.resetAt) : g.weekly.remainingPct === 100 ? '已满额' : ''}
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                !agy.loading && <div className="cli-empty">暂无额度数据（点击「登录账号」完成后将自动同步，也可点「重新检测」）</div>
              )}

              <div className="cli-quota-time" style={{ marginTop: 6, lineHeight: 1.5 }}>
                省额度建议：日常优先用 Hydrogen，复杂任务再切 Neon / Carbon；长会话尽量不中途跨模型切换（上下文 ≥120k 将自动压缩）。
              </div>

              <div className={`cli-server-row${agy.serverRunning ? ' running' : ''}`}>
                <div className="cli-server-info">
                  <span className={`cli-dot${agy.serverRunning ? ' on' : ''}`} />
                  <span>
                    共享常驻服务：
                    {agy.serverRunning
                      ? `运行中${agy.serverVersion ? ` · v${agy.serverVersion}` : ''}${
                          agy.activeTurns && agy.activeTurns > 0 ? ` · ${agy.activeTurns} 活跃轮次` : '（已加速）'
                        }`
                      : `未启动（${agy.serverStatus || 'inactive'}）`}
                  </span>
                  {agy.serverUpdateAvailable && (
                    <span className="cli-tag warn" title={agy.serverUpdateHint || '磁盘已安装新版 agy，重启服务后生效'}>
                      有新版本待重启
                    </span>
                  )}
                </div>
                <div className="cli-account-acts">
                  {!agy.serverRunning ? (
                    <button
                      type="button"
                      className="cli-btn"
                      disabled={serverBusy}
                      onClick={() => runServerAction('start')}
                    >
                      {serverBusy ? '启动中…' : '启动加速服务'}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={`cli-btn${agy.serverUpdateAvailable ? ' primary' : ''}`}
                        disabled={serverBusy}
                        onClick={() => runServerAction('restart')}
                      >
                        {serverBusy ? '重启中…' : agy.serverUpdateAvailable ? '重启以应用更新' : '重启'}
                      </button>
                      <button
                        type="button"
                        className="cli-btn"
                        disabled={serverBusy}
                        onClick={() => runServerAction('stop')}
                      >
                        停止
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="cli-fold-row">
                <button
                  type="button"
                  className={`cli-fold-pill${subPanel === 'models' ? ' active' : ''}`}
                  onClick={() => toggleSubPanel('models')}
                >
                  {subPanel === 'models' ? '▾' : '▸'} 查看模型 ({agy.models.length})
                </button>
                <button
                  type="button"
                  className={`cli-fold-pill${subPanel === 'dirs' ? ' active' : ''}`}
                  onClick={() => toggleSubPanel('dirs')}
                >
                  {subPanel === 'dirs' ? '▾' : '▸'} 多目录 ({addDirs.length})
                </button>
                <button
                  type="button"
                  className={`cli-fold-pill${subPanel === 'convs' ? ' active' : ''}`}
                  onClick={() => toggleSubPanel('convs')}
                >
                  {subPanel === 'convs' ? '▾' : '▸'} 续接历史会话
                </button>
              </div>

              {subPanel === 'models' && agy.models.length > 0 && (
                <div className="cli-model-grid">
                  {agy.models.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="cli-model-chip"
                      title={`使用 ${m.name} (${m.id}) 新建对话`}
                      onClick={() => {
                        if (!agyProvider) {
                          onEnableAgy(agy.models.map((x) => x.id), m.id)
                          flashNotice(`已启用 Antigravity 并选择默认模型 ${m.name}`)
                        } else {
                          onNewAgyChat(agyProvider.id, m.id)
                        }
                      }}
                    >
                      <span className="cli-model-name">{m.name}</span>
                      <span className="cli-model-id mono">{m.id}</span>
                    </button>
                  ))}
                </div>
              )}

              {subPanel === 'dirs' && (
                <div className="cli-add-dirs">
                  <div className="cli-add-dir-form">
                    <input
                      type="text"
                      className="mem-search-input cli-dir-input"
                      value={dirDraft}
                      placeholder="输入跨目录绝对路径（如 E:\Desktop\other-repo）按 Enter 添加…"
                      onChange={(e) => setDirDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && dirDraft.trim()) {
                          e.preventDefault()
                          saveAddDirs([...addDirs, dirDraft.trim()])
                          setDirDraft('')
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="cli-btn primary"
                      disabled={!dirDraft.trim()}
                      onClick={() => {
                        if (!dirDraft.trim()) return
                        saveAddDirs([...addDirs, dirDraft.trim()])
                        setDirDraft('')
                      }}
                    >
                      添加
                    </button>
                  </div>
                  {addDirs.length === 0 ? (
                    <div className="cli-empty">未配置额外目录；添加后每次 Antigravity 对话会自动附带 --add-dir</div>
                  ) : (
                    <div className="cli-dir-chips">
                      {addDirs.map((d) => (
                        <span key={d} className="cli-dir-chip mono">
                          <span title={d}>{d}</span>
                          <button
                            type="button"
                            className="cli-dir-del"
                            title="移除"
                            onClick={() => saveAddDirs(addDirs.filter((x) => x !== d))}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {subPanel === 'convs' && (
                <div className="cli-conv-list">
                  <div className="cli-conv-head">
                    <span className="cli-quota-time">本机 Antigravity 历史会话</span>
                    <div className="cli-account-acts">
                      <button
                        type="button"
                        className="cli-link-btn"
                        disabled={Boolean(compactingId) || convs.length === 0}
                        title="调用 agy conversations compact --yes 压缩全部空闲历史会话，节省后续续接额度"
                        onClick={() => {
                          setCompactingId('__all__')
                          void sendCmd({ cmd: 'agy-compact' })
                        }}
                      >
                        {compactingId === '__all__' ? '压缩中…' : '压缩空闲会话'}
                      </button>
                      <button
                        type="button"
                        className="cli-link-btn cli-icon-text"
                        disabled={convsLoading}
                        onClick={loadConversations}
                      >
                        <RefreshIcon spinning={convsLoading} />
                        <span>{convsLoading ? '刷新中…' : '刷新列表'}</span>
                      </button>
                    </div>
                  </div>
                  {convsLoading && convs.length === 0 ? (
                    <div className="cli-empty">正在读取 Antigravity 历史会话…</div>
                  ) : convs.length === 0 ? (
                    <div className="cli-empty">暂无历史会话</div>
                  ) : (
                    convs.map((c) => (
                      <div key={c.id} className="cli-conv-row">
                        <div className="cli-conv-main">
                          <div className="cli-conv-title">{c.title}</div>
                          <div className="cli-conv-meta mono">
                            {c.modified} · {c.size} · {c.id.slice(0, 8)}
                          </div>
                        </div>
                        <div className="cli-account-acts">
                          <button
                            type="button"
                            className="cli-btn"
                            disabled={Boolean(compactingId) || (c.status !== '' && c.status !== 'idle')}
                            title={
                              c.status && c.status !== 'idle'
                                ? `会话状态为 ${c.status}，仅空闲会话可压缩`
                                : '压缩该会话上下文以节省额度'
                            }
                            onClick={() => {
                              setCompactingId(c.id)
                              void sendCmd({ cmd: 'agy-compact', conversationId: c.id })
                            }}
                          >
                            {compactingId === c.id ? '压缩中…' : '压缩'}
                          </button>
                          <button
                            type="button"
                            className="cli-btn"
                            onClick={() => {
                              if (!agyProvider) {
                                toggleAgyEnabled()
                                flashNotice('已启用 Antigravity，请再次点击「继续对话」')
                                return
                              }
                              onResumeAgyConv(c.id, c.title, agyProvider.id, agyProvider.model)
                            }}
                          >
                            继续对话
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="cli-card">
          <div className="cli-status-row">
            <div className="cli-status-left">
              <span className={`cli-dot${codexStatus.installed ? ' on' : ''}`} />
              <span>
                {codexStatus.installing
                  ? '正在安装 Codex CLI…'
                  : codexStatus.installed
                    ? `已检测到 Codex CLI ${codexStatus.version || ''}`
                    : codexStatus.checked
                      ? '未检测到本机 Codex CLI'
                      : '尚未检测本机 Codex CLI（点右上角「重新检测」）'}
              </span>
              {codexStatus.path && <span className="cli-path-pill mono" title={codexStatus.path}>{codexStatus.path}</span>}
              {codexStatus.checked && codexStatus.updatedAt > 0 && !codexStatus.installing && (
                <span className="cli-tag subtle" title="上次检测时间（点右上角「重新检测」可刷新）">
                  上次检测 {fmtTime(codexStatus.updatedAt)}
                </span>
              )}
            </div>
            {!codexStatus.installed && (
              <button
                type="button"
                className="cli-btn primary"
                disabled={codexStatus.installing}
                onClick={onInstallCodex}
              >
                {codexStatus.installing ? '正在安装…' : '一键下载安装 Codex CLI'}
              </button>
            )}
          </div>
          {codexStatus.progress && <div className="cli-empty">{codexStatus.progress}</div>}
          {codexStatus.error && <div className="cli-err">{codexStatus.error}</div>}
        </div>
      )}
    </div>
  )
}
