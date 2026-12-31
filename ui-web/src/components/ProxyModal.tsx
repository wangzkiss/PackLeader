import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { onHostLine, postProxyWindowShellMsg, sendCmd } from '../bridge'

export interface ProxySubscriptionInfo {
  upload: number
  download: number
  total: number
  expire: number
}

export interface ProxyProfileView {
  id: string
  name: string
  type: 'url' | 'file'
  file: string
  updatedAt: number
  info?: ProxySubscriptionInfo
  hasUrl: boolean
  urlMasked?: string
}

export interface ProxyStatusView {
  running: boolean
  mode: 'rule' | 'global' | 'direct'
  coreInstalled: boolean
  corePath: string
  coreVersion?: string
  mixedPort: number
  controllerUrl: string
  proxyUrl: string
  tunMode: boolean
  chainEnabled: boolean
  chainLandingGroup: string
  proxyPackLeader: boolean
  systemProxy: boolean
  independentTray?: boolean
  noProxy: string
  customRules: string[]
  activeProfileId: string
  profiles: ProxyProfileView[]
  traffic?: { up: number; down: number }
  trafficTotals?: { up: number; down: number }
  logs: string[]
  lastError?: string
}

interface ProxyNodeView {
  name: string
  type: string
  delay?: number
}

interface ProxyGroupView {
  name: string
  type: string
  now: string
  all: ProxyNodeView[]
}

interface ProxyConnView {
  id: string
  host: string
  network: string
  rule: string
  chains: string[]
  upload: number
  download: number
}

interface ProxyCoreProgressView {
  phase: 'resolving' | 'downloading' | 'extracting' | 'done' | 'error'
  percent?: number
  received?: number
  total?: number
  speed?: number
  source?: string
  message: string
}

function fmtBytes(b: number): string {
  if (!Number.isFinite(b) || b <= 0) return '0 B'
  if (b < 1024) return `${Math.round(b)} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fmtSpeedParts(bytesPerSec: number): { value: string; unit: string } {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return { value: '0.0', unit: 'KB/s' }
  if (bytesPerSec < 1024) return { value: `${Math.round(bytesPerSec)}`, unit: 'B/s' }
  if (bytesPerSec < 1024 * 1024) return { value: (bytesPerSec / 1024).toFixed(1), unit: 'KB/s' }
  return { value: (bytesPerSec / (1024 * 1024)).toFixed(2), unit: 'MB/s' }
}

function fmtSpeedText(bytesPerSec: number): string {
  const { value, unit } = fmtSpeedParts(bytesPerSec)
  return `${value} ${unit}`
}

const SPARK_LEN = 26

function TrafficSparkline({ samples, gradId }: { samples: number[]; gradId: string }) {
  const w = 180
  const h = 34
  const padTop = 4
  const padBottom = 3
  const list = samples.length >= 2 ? samples : [0, 0]
  const maxVal = Math.max(1024, ...list)
  const pts = list.map((v, i) => {
    const x = (i / (list.length - 1)) * w
    const ratio = Math.max(0, Math.min(1, v / maxVal))
    const y = h - padBottom - ratio * (h - padTop - padBottom)
    return { x, y }
  })
  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const areaPath = `${linePath} L${w},${h} L0,${h} Z`
  return (
    <svg className="px-spark-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke="#60a5fa" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

function fmtExpire(sec: number): string {
  if (!sec) return '长期'
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function delayLevel(ms?: number): 'good' | 'mid' | 'bad' | 'none' {
  if (ms === undefined) return 'none'
  if (ms <= 0) return 'bad'
  if (ms < 150) return 'good'
  if (ms < 400) return 'mid'
  return 'bad'
}

function groupBadgeChar(name: string): string {
  if (name.includes('链式')) return '链'
  if (name.includes('前置')) return '前'
  const clean = name.replace(/[^\p{L}\p{N}]/gu, '')
  return (clean.slice(0, 2) || name.slice(0, 1)).toUpperCase()
}

const LANDING_GROUP_PRESETS = ['US', 'JP', 'SG', 'TW', 'HK']

export function ProxyModal({
  initialStatus,
  detached = false,
  onClose,
}: {
  initialStatus: ProxyStatusView | null
  detached?: boolean
  onClose: () => void
}) {
  const [pinned, setPinned] = useState(false)
  const [tab, setTab] = useState<'overview' | 'nodes' | 'profiles' | 'conns'>('overview')
  const [status, setStatus] = useState<ProxyStatusView | null>(initialStatus)
  const [groups, setGroups] = useState<ProxyGroupView[]>([])
  const [selectedGroup, setSelectedGroup] = useState('')
  const [testingGroup, setTestingGroup] = useState('')
  const [sortByDelay, setSortByDelay] = useState(false)
  const [conns, setConns] = useState<ProxyConnView[]>([])
  const [connFilter, setConnFilter] = useState('')
  const [connTotals, setConnTotals] = useState({ up: 0, down: 0 })
  const [upSamples, setUpSamples] = useState<number[]>(() => new Array<number>(SPARK_LEN).fill(0))
  const [downSamples, setDownSamples] = useState<number[]>(() => new Array<number>(SPARK_LEN).fill(0))
  const [peakSpeed, setPeakSpeed] = useState({ up: 0, down: 0 })
  const [busy, setBusy] = useState(false)
  const [coreInstalling, setCoreInstalling] = useState(false)
  const [coreProgress, setCoreProgress] = useState<ProxyCoreProgressView | null>(null)

  // 订阅导入与配置草稿
  const [importMode, setImportMode] = useState<'url' | 'yaml'>('url')
  const [pfName, setPfName] = useState('')
  const [pfUrl, setPfUrl] = useState('')
  const [pfYaml, setPfYaml] = useState('')
  const [rulesDraft, setRulesDraft] = useState('')
  const [noProxyDraft, setNoProxyDraft] = useState('')
  const [corePathDraft, setCorePathDraft] = useState('')
  const [draftSynced, setDraftSynced] = useState(false)
  const [rulesSaveState, setRulesSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [rulesSaveError, setRulesSaveError] = useState('')
  const rulesSavingRef = useRef(false)
  const rulesSaveTimerRef = useRef<number | null>(null)

  const clearRulesSaveTimer = useCallback(() => {
    if (rulesSaveTimerRef.current !== null) {
      window.clearTimeout(rulesSaveTimerRef.current)
      rulesSaveTimerRef.current = null
    }
  }, [])

  // 独立窗口模式下挂载即通知桌面壳就绪以接收实时 host 推送，并主动拉取一次代理状态
  useEffect(() => {
    if (!detached) return
    postProxyWindowShellMsg({ t: 'proxy-window-ready' })
    void sendCmd({ cmd: 'proxy-status', withTraffic: true })
  }, [detached])

  useEffect(() => () => clearRulesSaveTimer(), [clearRulesSaveTimer])

  const syncDrafts = useCallback((st: ProxyStatusView) => {
    setRulesDraft(st.customRules.join('\n'))
    setNoProxyDraft(st.noProxy)
    setCorePathDraft(st.corePath)
  }, [])

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'proxy-status' && ev.status && typeof ev.status === 'object') {
        const st = ev.status as ProxyStatusView
        setStatus(st)
        setBusy(false)
        setCoreProgress(null)
        if (!st.running) {
          setUpSamples(new Array<number>(SPARK_LEN).fill(0))
          setDownSamples(new Array<number>(SPARK_LEN).fill(0))
          setPeakSpeed({ up: 0, down: 0 })
          setConnTotals({ up: 0, down: 0 })
        } else {
          if (st.traffic) {
            const up = Math.max(0, Number(st.traffic.up || 0))
            const down = Math.max(0, Number(st.traffic.down || 0))
            setUpSamples((prev) => [...prev.slice(-(SPARK_LEN - 1)), up])
            setDownSamples((prev) => [...prev.slice(-(SPARK_LEN - 1)), down])
            setPeakSpeed((prev) => ({ up: Math.max(prev.up, up), down: Math.max(prev.down, down) }))
          }
          if (st.trafficTotals) {
            setConnTotals({
              up: Math.max(0, Number(st.trafficTotals.up || 0)),
              down: Math.max(0, Number(st.trafficTotals.down || 0)),
            })
          }
        }
        if (rulesSavingRef.current) {
          rulesSavingRef.current = false
          setRulesSaveState('saved')
          setRulesSaveError('')
          clearRulesSaveTimer()
          rulesSaveTimerRef.current = window.setTimeout(() => {
            setRulesSaveState('idle')
            rulesSaveTimerRef.current = null
          }, 2500)
        }
        if (!draftSynced) {
          syncDrafts(st)
          setDraftSynced(true)
        }
        return
      }
      if (ev.type === 'proxy-core-progress' && ev.progress && typeof ev.progress === 'object') {
        const p = ev.progress as ProxyCoreProgressView
        if (p.phase === 'error') {
          setCoreProgress(null)
        } else {
          setCoreProgress(p)
        }
        return
      }
      if (ev.type === 'proxy-core-installed') {
        setCoreInstalling(false)
        setCoreProgress(null)
        return
      }
      if (ev.type === 'error' && rulesSavingRef.current) {
        rulesSavingRef.current = false
        clearRulesSaveTimer()
        setRulesSaveState('error')
        setRulesSaveError(typeof ev.message === 'string' && ev.message ? ev.message : '保存失败')
        return
      }
      if (ev.type === 'proxy-groups' && Array.isArray(ev.groups)) {
        const list = ev.groups as ProxyGroupView[]
        setGroups(list)
        setTestingGroup('')
        setSelectedGroup((prev) => (prev && list.some((g) => g.name === prev) ? prev : list[0]?.name ?? ''))
        return
      }
      if (ev.type === 'proxy-connections') {
        setConns(Array.isArray(ev.connections) ? (ev.connections as ProxyConnView[]) : [])
        setConnTotals({ up: Number(ev.uploadTotal ?? 0), down: Number(ev.downloadTotal ?? 0) })
      }
    })
    void sendCmd({ cmd: 'proxy-status', withTraffic: true })
    return off
  }, [clearRulesSaveTimer, draftSynced, syncDrafts])

  useEffect(() => {
    if (!status?.running) return
    if (tab === 'nodes') void sendCmd({ cmd: 'proxy-groups' })
    if (tab === 'conns') void sendCmd({ cmd: 'proxy-connections' })
  }, [tab, status?.running])

  // 概览页运行中时每 1.5s 实时采样上传/下载速率与累计流量，驱动折线图
  useEffect(() => {
    if (!status?.running || tab !== 'overview') return
    const timer = window.setInterval(() => {
      void sendCmd({ cmd: 'proxy-status', withTraffic: true })
    }, 1500)
    return () => window.clearInterval(timer)
  }, [status?.running, tab])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const activeGroupObj = groups.find((g) => g.name === selectedGroup) ?? groups[0]
  const displayedNodes = useMemo(() => {
    if (!activeGroupObj) return []
    const list = [...activeGroupObj.all]
    if (sortByDelay) {
      list.sort((a, b) => {
        const da = a.delay && a.delay > 0 ? a.delay : 99999
        const db = b.delay && b.delay > 0 ? b.delay : 99999
        return da - db
      })
    }
    return list
  }, [activeGroupObj, sortByDelay])

  const filteredConns = connFilter.trim()
    ? conns.filter(
        (c) =>
          c.host.toLowerCase().includes(connFilter.toLowerCase()) ||
          c.rule.toLowerCase().includes(connFilter.toLowerCase()),
      )
    : conns

  const modalInner = (
      <div className={`px-modal${detached ? ' detached' : ''}`} onClick={(e) => e.stopPropagation()}>
        {detached && (
          <>
            <div className="px-resize-edge top" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'top' })} />
            <div className="px-resize-edge bottom" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'bottom' })} />
            <div className="px-resize-edge left" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'left' })} />
            <div className="px-resize-edge right" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'right' })} />
            <div className="px-resize-corner topleft" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'topleft' })} />
            <div className="px-resize-corner topright" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'topright' })} />
            <div className="px-resize-corner bottomleft" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'bottomleft' })} />
            <div className="px-resize-corner bottomright" onMouseDown={() => postProxyWindowShellMsg({ t: 'proxy-window-resize', edge: 'bottomright' })} />
          </>
        )}
        <div
          className={`px-head${detached ? ' draggable' : ''}`}
          onMouseDown={(e) => {
            if (!detached || e.button !== 0) return
            if ((e.target as HTMLElement).closest('button, input, select, a')) return
            postProxyWindowShellMsg({ t: 'proxy-window-drag' })
          }}
        >
          <div className="px-head-left">
            <span className={`px-dot${status?.running ? ' on' : ''}`} />
            <span className="px-title">网络代理</span>
            <span className="px-subtitle mono">
              {status?.coreVersion ? `Mihomo ${status.coreVersion.replace(/^v?/i, 'v')}` : 'Mihomo'}
            </span>
            {status?.running && (
              <span className="px-pill ok mono">127.0.0.1:{status.mixedPort}</span>
            )}
            {status?.running && status?.tunMode && (
              <span className="px-pill blue">TUN</span>
            )}
            {status?.running && status?.chainEnabled && (
              <span className="px-pill violet">链式 · {status.chainLandingGroup}</span>
            )}
          </div>
          <div className="px-head-actions">
            {detached && (
              <button
                type="button"
                className={`px-pin-btn${pinned ? ' active' : ''}`}
                title={pinned ? '取消置顶' : '窗口置顶'}
                aria-label={pinned ? '取消置顶' : '窗口置顶'}
                onClick={() => {
                  const next = !pinned
                  setPinned(next)
                  postProxyWindowShellMsg({ t: 'proxy-window-pin', pinned: next })
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <path
                    d="M9.8 2.2 13.8 6.2 11.4 8.6l-.4 2.8-2.4-2.4-3.8 3.8-.8-.8 3.8-3.8L5.4 5.8l2.8-.4 1.6-3.2Z"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinejoin="round"
                    fill={pinned ? 'currentColor' : 'none'}
                  />
                </svg>
              </button>
            )}
            <button type="button" className="px-close" onClick={onClose} aria-label="关闭">
              ×
            </button>
          </div>
        </div>

        <div className="px-tabs-wrap">
          <div className="px-tabs" role="tablist">
            {(
              [
                ['overview', '概览'],
                ['nodes', `策略与节点${groups.length ? ` · ${groups.length}` : ''}`],
                ['profiles', `订阅与规则${status?.profiles.length ? ` · ${status.profiles.length}` : ''}`],
                ['conns', '连接与日志'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`px-tab${tab === id ? ' active' : ''}`}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="px-body">
          {tab === 'overview' && (() => {
            const upNow = status?.running ? (status.traffic?.up ?? 0) : 0
            const downNow = status?.running ? (status.traffic?.down ?? 0) : 0
            const upParts = fmtSpeedParts(upNow)
            const downParts = fmtSpeedParts(downNow)
            const totalUp = status?.trafficTotals?.up ?? connTotals.up
            const totalDown = status?.trafficTotals?.down ?? connTotals.down
            const toggleStartStop = () => {
              if (busy || coreInstalling) return
              setBusy(true)
              void sendCmd({ cmd: status?.running ? 'proxy-stop' : 'proxy-start' })
            }
            return (
            <div className="px-section-stack">
              {/* 顶部三列 Bento 卡片：状态主控 + 上传速率 + 下载速率 */}
              <div className="px-bento-top">
                <div className={`px-status-card${status?.running ? ' running' : ''}`}>
                  <div className="px-status-main">
                    <div className="px-status-left">
                      <div className="px-status-eyebrow">
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />
                          <path d="M8 8l2.8-2.4M5 10.6h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                        </svg>
                        <span>状态</span>
                        <span className={`px-state-chip${status?.running ? ' on' : ''}`}>
                          {status?.running ? '运行中' : '已停止'}
                        </span>
                      </div>

                      <div className="px-addr-row">
                        <span className="px-addr-val mono">
                          127.0.0.1:{status?.mixedPort ?? 17890}
                        </span>
                        <span className="px-proto-tag mono">http</span>
                        {status?.running && (
                          <button
                            type="button"
                            className="px-outbound-btn"
                            onClick={() => setTab('nodes')}
                            title="查看与切换当前策略组出站节点"
                          >
                            出站详情
                          </button>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      className={`px-power-btn${status?.running ? ' off' : ' on'}${busy || coreInstalling ? ' busy' : ''}`}
                      disabled={busy || coreInstalling}
                      onClick={toggleStartStop}
                      title={
                        busy || coreInstalling
                          ? '正在处理代理状态…'
                          : status?.running
                            ? '点击停止代理'
                            : '点击启动代理'
                      }
                      aria-label={status?.running ? '停止网络代理' : '启动网络代理'}
                    >
                      {status?.running ? (
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
                          <rect x="6.5" y="6.5" width="11" height="11" rx="2.6" fill="currentColor" />
                        </svg>
                      ) : (
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden>
                          <path
                            d="M12 4v7.5M7.2 6.8a7.2 7.2 0 1 0 9.6 0"
                            stroke="currentColor"
                            strokeWidth="2.35"
                            strokeLinecap="round"
                          />
                        </svg>
                      )}
                    </button>
                  </div>

                  <div className="px-status-foot">
                    <div className="px-status-meta">
                      {status?.chainEnabled ? (
                        <div className="px-status-line">
                          前置中转 → 链式落地 [{status.chainLandingGroup || 'US'}]
                        </div>
                      ) : (
                        <div className="px-status-line">
                          {status?.running ? 'Mihomo 本地代理服务已就绪' : '由 PackLeader 内置托管 Mihomo 内核'}
                        </div>
                      )}
                      <div className="px-status-sub">
                        {status?.independentTray !== false
                          ? '独立进程驻留托盘（退出/更新不断流）'
                          : '随主界面退出自动停止并还原网络'}
                      </div>
                    </div>

                    <div className="px-status-acts">
                      <button
                        type="button"
                        className={`px-tray-keep-btn${status?.independentTray !== false ? ' on' : ''}`}
                        title={
                          status?.independentTray !== false
                            ? '已开启独立进程与系统托盘驻留：主界面退出或更新时不关闭网络代理（点击切换）'
                            : '当前跟随主界面退出而关闭；点击开启「独立进程驻留系统托盘」'
                        }
                        onClick={() =>
                          void sendCmd({
                            cmd: 'proxy-settings',
                            independentTray: !(status?.independentTray !== false),
                          })
                        }
                      >
                        <span className="px-tray-keep-dot" />
                        <span>{status?.independentTray !== false ? '独立托盘驻留' : '随主程序退出'}</span>
                      </button>
                    </div>
                  </div>

                  {coreProgress && (
                    <div className="px-dl-box" role="progressbar" aria-valuenow={coreProgress.percent} aria-valuemin={0} aria-valuemax={100}>
                      <div className="px-dl-top">
                        <span className="px-dl-msg">{coreProgress.message}</span>
                        <span className="px-dl-meta mono">
                          {coreProgress.phase === 'downloading' ? (
                            <>
                              {coreProgress.percent !== undefined && <span>{coreProgress.percent}%</span>}
                              {coreProgress.received !== undefined && coreProgress.received > 0 && (
                                <span>
                                  {fmtBytes(coreProgress.received)}
                                  {coreProgress.total ? ` / ${fmtBytes(coreProgress.total)}` : ''}
                                </span>
                              )}
                              {coreProgress.speed !== undefined && coreProgress.speed > 0 && (
                                <span>{fmtBytes(coreProgress.speed)}/s</span>
                              )}
                            </>
                          ) : coreProgress.phase === 'extracting' ? (
                            <span>解压中…</span>
                          ) : coreProgress.phase === 'done' ? (
                            <span>启动中…</span>
                          ) : (
                            <span>连接中…</span>
                          )}
                        </span>
                      </div>
                      <div className="px-dl-track">
                        <div
                          className={`px-dl-fill${
                            coreProgress.phase !== 'downloading' || coreProgress.percent === undefined
                              ? ' indeterminate'
                              : ''
                          }`}
                          style={
                            coreProgress.phase === 'downloading' && coreProgress.percent !== undefined
                              ? { width: `${Math.max(2, coreProgress.percent)}%` }
                              : undefined
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* 上传实时速率卡片 */}
                <div className="px-traffic-card">
                  <div className="px-traffic-head">
                    <span className="px-traffic-title">↑ 上传</span>
                    <span className="px-traffic-peak mono">峰值 {fmtSpeedText(peakSpeed.up)}</span>
                  </div>
                  <div className="px-traffic-val-row mono">
                    <span className="px-traffic-val">{upParts.value}</span>
                    <span className="px-traffic-unit">{upParts.unit}</span>
                  </div>
                  <div className="px-traffic-total mono">累计 {fmtBytes(totalUp)}</div>
                  <div className="px-spark-wrap">
                    <TrafficSparkline samples={upSamples} gradId="pxUpGrad" />
                  </div>
                </div>

                {/* 下载实时速率卡片 */}
                <div className="px-traffic-card">
                  <div className="px-traffic-head">
                    <span className="px-traffic-title">↓ 下载</span>
                    <span className="px-traffic-peak mono">峰值 {fmtSpeedText(peakSpeed.down)}</span>
                  </div>
                  <div className="px-traffic-val-row mono">
                    <span className="px-traffic-val">{downParts.value}</span>
                    <span className="px-traffic-unit">{downParts.unit}</span>
                  </div>
                  <div className="px-traffic-total mono">累计 {fmtBytes(totalDown)}</div>
                  <div className="px-spark-wrap">
                    <TrafficSparkline samples={downSamples} gradId="pxDownGrad" />
                  </div>
                </div>
              </div>

              {/* 独立一行：路由模式 */}
              <div className="px-mode-card">
                <div className="px-mode-left">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
                    <circle cx="4" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                    <circle cx="12" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                    <circle cx="8" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M4 5.1v1.4c0 1.3 1.2 2.2 4 2.2s4-.9 4-2.2V5.1M8 8.7v2.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  </svg>
                  <span className="px-mode-lbl">路由模式</span>
                </div>
                <div className="px-seg">
                  {(
                    [
                      ['rule', '规则分流'],
                      ['global', '全局代理'],
                      ['direct', '全部直连'],
                    ] as const
                  ).map(([m, label]) => {
                    const active = (status?.mode ?? 'rule') === m
                    return (
                      <button
                        key={m}
                        type="button"
                        className={`px-seg-btn${active ? ' active' : ''}`}
                        onClick={() => void sendCmd({ cmd: 'proxy-settings', mode: m })}
                      >
                        {active && (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                            <circle cx="8" cy="8" r="6.2" fill="currentColor" fillOpacity="0.92" />
                            <path d="M5.2 8.2 7.1 10l3.7-4" stroke="#1d4ed8" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        )}
                        <span>{label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {status?.lastError && <div className="px-err">{status.lastError}</div>}

              {/* 2×2 核心能力卡片（参考 FlClash 胶囊卡片风格） */}
              <div className="px-feature-grid">
                <div className={`px-feat-card${status?.tunMode ? ' on' : ''}`}>
                  <div className="px-feat-head">
                    <div className="px-feat-ico blue" aria-hidden>
                      <svg width="17" height="17" viewBox="0 0 16 16" fill="none">
                        <path
                          d="M8 1.6 13.4 3.8v4.1c0 3.2-2.2 5.4-5.4 6.5C4.8 13.3 2.6 11.1 2.6 7.9V3.8L8 1.6Z"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinejoin="round"
                        />
                        <circle cx="8" cy="7.5" r="1.4" fill="currentColor" />
                      </svg>
                    </div>
                    <div className="px-feat-titles">
                      <div className="px-feat-name">虚拟网卡（TUN）</div>
                      <div className="px-feat-state">{status?.tunMode ? '已开启 · Antigravity 推荐' : '已关闭'}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(status?.tunMode)}
                      className={`sch-switch${status?.tunMode ? ' on' : ''}`}
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', tunMode: !status?.tunMode })}
                    >
                      <span className="sch-switch-thumb" />
                    </button>
                  </div>
                  <div className="px-feat-desc">
                    Wintun 接管全局 TCP/UDP/gRPC（首次需管理员授权，内网自动直连）。
                  </div>
                </div>

                <div className={`px-feat-card${status?.chainEnabled ? ' on' : ''}`}>
                  <div className="px-feat-head">
                    <div className="px-feat-ico violet" aria-hidden>
                      <svg width="17" height="17" viewBox="0 0 16 16" fill="none">
                        <path
                          d="M6.4 9.6 9.6 6.4M5.4 11.8 4.2 13a2.2 2.2 0 1 1-3.1-3.1l1.2-1.2M10.6 4.2 11.8 3a2.2 2.2 0 1 1 3.1 3.1l-1.2 1.2"
                          stroke="currentColor"
                          strokeWidth="1.45"
                          strokeLinecap="round"
                        />
                      </svg>
                    </div>
                    <div className="px-feat-titles">
                      <div className="px-feat-name">链式代理</div>
                      <div className="px-feat-state">
                        {status?.chainEnabled ? `🚀 前置中转 → 🔗 ${status.chainLandingGroup} 落地` : '已关闭'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(status?.chainEnabled)}
                      className={`sch-switch${status?.chainEnabled ? ' on' : ''}`}
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', chainEnabled: !status?.chainEnabled })}
                    >
                      <span className="sch-switch-thumb" />
                    </button>
                  </div>
                  <div className="px-feat-foot">
                    <span className="px-hint">落地来源组：</span>
                    <div className="px-mini-pills">
                      {LANDING_GROUP_PRESETS.map((g) => (
                        <button
                          key={g}
                          type="button"
                          className={`px-mini-pill${(status?.chainLandingGroup || 'US').toUpperCase() === g ? ' active' : ''}`}
                          onClick={() => void sendCmd({ cmd: 'proxy-settings', chainLandingGroup: g })}
                        >
                          {g}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className={`px-feat-card${status?.proxyPackLeader !== false ? ' on' : ''}`}>
                  <div className="px-feat-head">
                    <div className="px-feat-ico green" aria-hidden>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.35" />
                        <ellipse cx="8" cy="8" rx="2.6" ry="5.5" stroke="currentColor" strokeWidth="1.2" />
                        <path d="M2.8 8h10.4" stroke="currentColor" strokeWidth="1.2" />
                      </svg>
                    </div>
                    <div className="px-feat-titles">
                      <div className="px-feat-name">代理 PackLeader & CLI</div>
                      <div className="px-feat-state">{status?.proxyPackLeader !== false ? '已开启 · 内网直连' : '已关闭'}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={status?.proxyPackLeader !== false}
                      className={`sch-switch${status?.proxyPackLeader !== false ? ' on' : ''}`}
                      onClick={() =>
                        void sendCmd({ cmd: 'proxy-settings', proxyPackLeader: !(status?.proxyPackLeader !== false) })
                      }
                    >
                      <span className="sch-switch-thumb" />
                    </button>
                  </div>
                  <div className="px-feat-desc">注入环境变量给大模型与 CLI，自动跳过内网白名单，零断网风险。</div>
                </div>

                <div className={`px-feat-card${status?.systemProxy ? ' on' : ''}`}>
                  <div className="px-feat-head">
                    <div className="px-feat-ico amber" aria-hidden>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <rect x="2" y="2.8" width="12" height="8.4" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
                        <path d="M5.5 13.5h5M8 11.2v2.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                      </svg>
                    </div>
                    <div className="px-feat-titles">
                      <div className="px-feat-name">Windows 系统代理</div>
                      <div className="px-feat-state">{status?.systemProxy ? '已开启 · 退出自动还原' : '已关闭'}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(status?.systemProxy)}
                      className={`sch-switch${status?.systemProxy ? ' on' : ''}`}
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', systemProxy: !status?.systemProxy })}
                    >
                      <span className="sch-switch-thumb" />
                    </button>
                  </div>
                  <div className="px-feat-desc">让浏览器等系统应用也走代理；停止或关闭软件时自动恢复原配置。</div>
                </div>
              </div>

              {status && !status.coreInstalled && (
                <div className="px-card compact px-core-card">
                  <div className="px-row">
                    <span className="px-hint px-core-head">
                      <span>内核状态：</span>
                      未下载（点启动自动从更新源或 GitHub 官方拉取）
                    </span>
                    <button
                      type="button"
                      className="px-btn primary"
                      disabled={coreInstalling || busy}
                      onClick={() => {
                        setCoreInstalling(true)
                        void sendCmd({ cmd: 'proxy-install-core' })
                      }}
                    >
                      {coreInstalling
                        ? coreProgress?.phase === 'extracting'
                          ? '解压中…'
                          : coreProgress?.percent !== undefined
                            ? `下载中 ${coreProgress.percent}%`
                            : '下载中…'
                        : '一键下载内核'}
                    </button>
                  </div>
                  <div className="px-inline-form">
                    <div className="px-input-wrap">
                      <svg className="px-input-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                        <path
                          d="M2.2 4.2A1.2 1.2 0 0 1 3.4 3h2.8l1.2 1.4h5.2a1.2 1.2 0 0 1 1.2 1.2v6.2a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.2Z"
                          stroke="currentColor"
                          strokeWidth="1.25"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <input
                        type="text"
                        className="px-input mono with-ico"
                        placeholder="可选：手动指定本机 mihomo.exe 完整路径…"
                        value={corePathDraft}
                        onChange={(e) => setCorePathDraft(e.target.value)}
                      />
                    </div>
                    <button
                      type="button"
                      className="px-btn"
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', corePath: corePathDraft.trim() })}
                    >
                      保存路径
                    </button>
                  </div>
                </div>
              )}
            </div>
            )
          })()}

          {tab === 'nodes' && (
            <div className="px-section-stack">
              {!status?.running ? (
                <div className="px-empty">代理尚未启动，请先在「概览」启动代理后再查看与测速节点。</div>
              ) : groups.length === 0 ? (
                <div className="px-empty">正在加载策略组与节点…</div>
              ) : (
                <>
                  <div className="px-grp-strip">
                    {groups.map((g) => {
                      const active = activeGroupObj?.name === g.name
                      const isChain = g.name.includes('链式') || g.name.includes('前置')
                      return (
                        <button
                          key={g.name}
                          type="button"
                          className={`px-grp-card${active ? ' active' : ''}${isChain ? ' chain' : ''}`}
                          onClick={() => setSelectedGroup(g.name)}
                        >
                          <span className="px-grp-badge">{groupBadgeChar(g.name)}</span>
                          <div className="px-grp-info">
                            <div className="px-grp-name" title={g.name}>
                              {g.name}
                            </div>
                            <div className="px-grp-now" title={g.now}>
                              {g.now || '未选择'}
                            </div>
                          </div>
                          <span className="px-grp-type">{g.type}</span>
                        </button>
                      )
                    })}
                  </div>

                  {activeGroupObj && (
                    <>
                      <div className="px-nodes-toolbar">
                        <div className="px-nodes-title">
                          <span>{activeGroupObj.name}</span>
                          <span className="px-hint">共 {activeGroupObj.all.length} 个节点</span>
                        </div>
                        <div className="px-hero-acts">
                          <button
                            type="button"
                            className={`px-btn${sortByDelay ? ' active-soft' : ''}`}
                            onClick={() => setSortByDelay((v) => !v)}
                          >
                            {sortByDelay ? '✓ 按延迟排序' : '按延迟排序'}
                          </button>
                          <button
                            type="button"
                            className="px-btn primary"
                            disabled={Boolean(testingGroup)}
                            onClick={() => {
                              setTestingGroup(activeGroupObj.name)
                              void sendCmd({ cmd: 'proxy-delay', group: activeGroupObj.name })
                            }}
                          >
                            {testingGroup ? '测速中…' : '一键测速'}
                          </button>
                          <button
                            type="button"
                            className="px-btn"
                            onClick={() => void sendCmd({ cmd: 'proxy-groups' })}
                          >
                            刷新
                          </button>
                        </div>
                      </div>

                      <div className="px-node-grid">
                        {displayedNodes.map((n) => {
                          const isSelected = activeGroupObj.now === n.name
                          const lvl = delayLevel(n.delay)
                          return (
                            <button
                              key={n.name}
                              type="button"
                              className={`px-node-card${isSelected ? ' active' : ''}`}
                              onClick={() =>
                                void sendCmd({ cmd: 'proxy-select', group: activeGroupObj.name, node: n.name })
                              }
                            >
                              <div className="px-node-top">
                                <span className="px-node-name" title={n.name}>
                                  {n.name}
                                </span>
                                {n.delay !== undefined && (
                                  <span className={`px-delay ${lvl} mono`}>
                                    {n.delay > 0 ? `${n.delay}ms` : '超时'}
                                  </span>
                                )}
                              </div>
                              <div className="px-node-meta">
                                <span>{n.type || 'Node'}</span>
                                {isSelected && <span className="px-node-cur">● 当前</span>}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {tab === 'profiles' && (
            <div className="px-section-stack">
              <div className="px-card">
                <div className="px-row">
                  <span className="px-lbl">导入订阅配置</span>
                  <div className="px-seg">
                    <button
                      type="button"
                      className={`px-seg-btn${importMode === 'url' ? ' active' : ''}`}
                      onClick={() => setImportMode('url')}
                    >
                      订阅链接
                    </button>
                    <button
                      type="button"
                      className={`px-seg-btn${importMode === 'yaml' ? ' active' : ''}`}
                      onClick={() => setImportMode('yaml')}
                    >
                      粘贴 YAML
                    </button>
                  </div>
                </div>
                <div className="px-inline-form">
                  <input
                    type="text"
                    className="px-input"
                    style={{ maxWidth: 180 }}
                    placeholder="配置名称（可选）"
                    value={pfName}
                    onChange={(e) => setPfName(e.target.value)}
                  />
                  {importMode === 'url' && (
                    <input
                      type="text"
                      className="px-input mono"
                      placeholder="https://... Clash / Mihomo 订阅链接"
                      value={pfUrl}
                      onChange={(e) => setPfUrl(e.target.value)}
                    />
                  )}
                  <button
                    type="button"
                    className="px-btn primary"
                    disabled={importMode === 'url' ? !pfUrl.trim() : !pfYaml.trim()}
                    onClick={() => {
                      if (importMode === 'url') {
                        void sendCmd({ cmd: 'proxy-profile-add', name: pfName.trim(), url: pfUrl.trim() })
                        setPfName('')
                        setPfUrl('')
                      } else {
                        void sendCmd({ cmd: 'proxy-profile-add', name: pfName.trim() || '本地配置', content: pfYaml })
                        setPfName('')
                        setPfYaml('')
                      }
                    }}
                  >
                    导入
                  </button>
                </div>
                {importMode === 'yaml' && (
                  <textarea
                    className="px-ta mono"
                    rows={4}
                    placeholder="粘贴完整 Clash / Mihomo YAML 配置内容…"
                    value={pfYaml}
                    onChange={(e) => setPfYaml(e.target.value)}
                  />
                )}
              </div>

              {status?.profiles.length ? (
                <div className="px-list">
                  {status.profiles.map((p) => {
                    const active = status.activeProfileId === p.id
                    const used = p.info ? p.info.upload + p.info.download : 0
                    const pct = p.info && p.info.total > 0 ? Math.min(100, Math.round((used / p.info.total) * 100)) : 0
                    return (
                      <div key={p.id} className={`px-pf-card${active ? ' active' : ''}`}>
                        <div className="px-pf-main">
                          <div className="px-pf-title">
                            <span>{p.name}</span>
                            {active && <span className="px-pill ok">当前使用</span>}
                            {p.urlMasked && <span className="px-hint mono">{p.urlMasked}</span>}
                          </div>
                          {p.info && p.info.total > 0 && (
                            <div className="px-pf-usage">
                              <div className="px-pf-bar">
                                <div className="px-pf-bar-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <span className="px-hint mono">
                                {fmtBytes(used)} / {fmtBytes(p.info.total)} · 到期：{fmtExpire(p.info.expire)}
                              </span>
                            </div>
                          )}
                        </div>
                        <div className="px-hero-acts">
                          {!active && (
                            <button
                              type="button"
                              className="px-btn primary"
                              onClick={() => void sendCmd({ cmd: 'proxy-profile-select', id: p.id })}
                            >
                              使用
                            </button>
                          )}
                          {p.hasUrl && (
                            <button
                              type="button"
                              className="px-btn"
                              onClick={() => void sendCmd({ cmd: 'proxy-profile-update', id: p.id })}
                            >
                              更新
                            </button>
                          )}
                          <button
                            type="button"
                            className="px-btn danger-ghost"
                            onClick={() => void sendCmd({ cmd: 'proxy-profile-remove', id: p.id })}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="px-empty">暂无订阅配置，请在上方粘贴 Clash 订阅链接或 YAML 导入。</div>
              )}

              <div className="px-card">
                <div className="px-lbl">自定义前置分流规则（每行一条，优先于订阅原有规则）</div>
                <textarea
                  className="px-ta mono"
                  rows={4}
                  placeholder="PROCESS-NAME,ToDesk.exe,DIRECT&#10;DOMAIN-SUFFIX,everhomes.com,DIRECT"
                  value={rulesDraft}
                  onChange={(e) => {
                    setRulesDraft(e.target.value)
                    if (rulesSaveState === 'saved' || rulesSaveState === 'error') {
                      clearRulesSaveTimer()
                      setRulesSaveState('idle')
                      setRulesSaveError('')
                    }
                  }}
                />
                <div className="px-lbl" style={{ marginTop: 4 }}>
                  内网直连白名单（NO_PROXY，逗号分隔）
                </div>
                <input
                  type="text"
                  className="px-input mono"
                  value={noProxyDraft}
                  onChange={(e) => {
                    setNoProxyDraft(e.target.value)
                    if (rulesSaveState === 'saved' || rulesSaveState === 'error') {
                      clearRulesSaveTimer()
                      setRulesSaveState('idle')
                      setRulesSaveError('')
                    }
                  }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 4 }}>
                  <div>
                    {rulesSaveState === 'saving' && <span className="px-hint">正在保存并应用规则…</span>}
                    {rulesSaveState === 'saved' && (
                      <span className="px-ok">
                        {status?.running ? '✓ 已保存并热重载生效' : '✓ 已保存（启动代理后生效）'}
                      </span>
                    )}
                    {rulesSaveState === 'error' && (
                      <span className="px-err" style={{ margin: 0, padding: '2px 8px', display: 'inline-block' }}>
                        {rulesSaveError}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="px-btn primary"
                    disabled={rulesSaveState === 'saving'}
                    onClick={() => {
                      clearRulesSaveTimer()
                      rulesSavingRef.current = true
                      setRulesSaveState('saving')
                      setRulesSaveError('')
                      void sendCmd({
                        cmd: 'proxy-settings',
                        customRules: rulesDraft.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
                        noProxy: noProxyDraft.trim(),
                      })
                    }}
                  >
                    {rulesSaveState === 'saving'
                      ? '保存中…'
                      : rulesSaveState === 'saved'
                        ? '已保存 ✓'
                        : '保存规则与白名单'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'conns' && (
            <div className="px-section-stack">
              <div className="px-inline-form">
                <input
                  type="text"
                  className="px-input"
                  placeholder="按域名或命中规则过滤活跃连接…"
                  value={connFilter}
                  onChange={(e) => setConnFilter(e.target.value)}
                />
                <span className="px-hint mono">
                  总计 ↑{fmtBytes(connTotals.up)} ↓{fmtBytes(connTotals.down)}
                </span>
                <button
                  type="button"
                  className="px-btn"
                  onClick={() => void sendCmd({ cmd: 'proxy-connections' })}
                >
                  刷新
                </button>
                <button
                  type="button"
                  className="px-btn danger-ghost"
                  onClick={() => void sendCmd({ cmd: 'proxy-connections-close' })}
                >
                  断开全部
                </button>
              </div>

              {filteredConns.length === 0 ? (
                <div className="px-empty">暂无活跃连接</div>
              ) : (
                <div className="px-conn-list">
                  {filteredConns.map((c) => (
                    <div key={c.id} className="px-conn-row">
                      <div className="px-conn-host mono" title={c.host}>
                        {c.host}
                      </div>
                      <div className="px-conn-meta mono">
                        <span className="px-conn-rule">{c.rule || '-'}</span>
                        <span>{c.chains.join(' → ')}</span>
                        <span className="px-conn-bytes">
                          ↑{fmtBytes(c.upload)} ↓{fmtBytes(c.download)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {status?.logs && status.logs.length > 0 && (
                <div className="px-card compact">
                  <div className="px-lbl">内核最近日志</div>
                  <pre className="px-logs mono">{status.logs.slice(-25).join('\n')}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
  )

  if (detached) return modalInner
  return (
    <div className="settings-mask" onClick={onClose}>
      {modalInner}
    </div>
  )
}
