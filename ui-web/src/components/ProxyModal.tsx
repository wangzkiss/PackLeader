import { useCallback, useEffect, useState } from 'react'
import { onHostLine, sendCmd } from '../bridge'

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
  driver: 'managed' | 'external'
  mode: 'rule' | 'global' | 'direct'
  coreInstalled: boolean
  corePath: string
  mixedPort: number
  controllerUrl: string
  proxyUrl: string
  proxyPackLeader: boolean
  systemProxy: boolean
  noProxy: string
  customRules: string[]
  externalControllerUrl: string
  externalSecretSet: boolean
  externalProxyUrl: string
  activeProfileId: string
  profiles: ProxyProfileView[]
  traffic?: { up: number; down: number }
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

function fmtBytes(b: number): string {
  if (!Number.isFinite(b) || b <= 0) return '0 B'
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fmtExpire(sec: number): string {
  if (!sec) return '长期/未知'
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

export function ProxyModal({
  initialStatus,
  onClose,
}: {
  initialStatus: ProxyStatusView | null
  onClose: () => void
}) {
  const [tab, setTab] = useState<'overview' | 'nodes' | 'profiles' | 'conns'>('overview')
  const [status, setStatus] = useState<ProxyStatusView | null>(initialStatus)
  const [groups, setGroups] = useState<ProxyGroupView[]>([])
  const [selectedGroup, setSelectedGroup] = useState('')
  const [testingGroup, setTestingGroup] = useState('')
  const [conns, setConns] = useState<ProxyConnView[]>([])
  const [connFilter, setConnFilter] = useState('')
  const [connTotals, setConnTotals] = useState({ up: 0, down: 0 })
  const [busy, setBusy] = useState(false)
  const [coreInstalling, setCoreInstalling] = useState(false)

  // 订阅导入与配置草稿
  const [importMode, setImportMode] = useState<'url' | 'yaml'>('url')
  const [pfName, setPfName] = useState('')
  const [pfUrl, setPfUrl] = useState('')
  const [pfYaml, setPfYaml] = useState('')
  const [rulesDraft, setRulesDraft] = useState('')
  const [noProxyDraft, setNoProxyDraft] = useState('')
  const [corePathDraft, setCorePathDraft] = useState('')
  const [extCtrlDraft, setExtCtrlDraft] = useState('')
  const [extSecretDraft, setExtSecretDraft] = useState('')
  const [extProxyDraft, setExtProxyDraft] = useState('')
  const [draftSynced, setDraftSynced] = useState(false)

  const syncDrafts = useCallback((st: ProxyStatusView) => {
    setRulesDraft(st.customRules.join('\n'))
    setNoProxyDraft(st.noProxy)
    setCorePathDraft(st.corePath)
    setExtCtrlDraft(st.externalControllerUrl || 'http://127.0.0.1:9090')
    setExtProxyDraft(st.externalProxyUrl || 'http://127.0.0.1:7890')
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
        if (!draftSynced) {
          syncDrafts(st)
          setDraftSynced(true)
        }
        return
      }
      if (ev.type === 'proxy-core-installed') {
        setCoreInstalling(false)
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
  }, [draftSynced, syncDrafts])

  useEffect(() => {
    if (!status?.running) return
    if (tab === 'nodes') void sendCmd({ cmd: 'proxy-groups' })
    if (tab === 'conns') void sendCmd({ cmd: 'proxy-connections' })
  }, [tab, status?.running])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const activeGroupObj = groups.find((g) => g.name === selectedGroup) ?? groups[0]
  const filteredConns = connFilter.trim()
    ? conns.filter(
        (c) =>
          c.host.toLowerCase().includes(connFilter.toLowerCase()) ||
          c.rule.toLowerCase().includes(connFilter.toLowerCase()),
      )
    : conns

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="px-modal" onClick={(e) => e.stopPropagation()}>
        <div className="px-head">
          <div className="px-head-left">
            <span className={`px-dot${status?.running ? ' on' : ''}`} />
            <span className="px-title">网络代理（Clash / Mihomo）</span>
            {status?.running && (
              <span className="px-pill ok mono">
                {status.driver === 'external' ? '外部桥接' : `127.0.0.1:${status.mixedPort}`}
              </span>
            )}
          </div>
          <button type="button" className="px-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="px-tabs" role="tablist">
          {(
            [
              ['overview', '概览'],
              ['nodes', `节点${groups.length ? ` (${groups.length})` : ''}`],
              ['profiles', `订阅与规则${status?.profiles.length ? ` (${status.profiles.length})` : ''}`],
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

        <div className="px-body">
          {tab === 'overview' && (
            <div className="px-section-stack">
              <div className="px-hero">
                <div className="px-hero-info">
                  <div className="px-hero-state">
                    {status?.running ? '代理运行中' : '代理未启动'}
                    {status?.traffic && (
                      <span className="px-speed mono">
                        ↑ {fmtBytes(status.traffic.up)}/s · ↓ {fmtBytes(status.traffic.down)}/s
                      </span>
                    )}
                  </div>
                  <div className="px-hero-sub mono">
                    {status?.running
                      ? `代理入口：${status.proxyUrl} · 模式：${status.mode.toUpperCase()}`
                      : status?.driver === 'external'
                        ? '外部桥接模式：直接复用本机已运行的 FlClash / Clash 控制器'
                        : '内置托管模式：Host 独立管理 Mihomo 内核，退出自动清理'}
                  </div>
                </div>
                <div className="px-hero-acts">
                  <button
                    type="button"
                    className={`px-btn${status?.running ? ' danger' : ' primary'}`}
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      void sendCmd({ cmd: status?.running ? 'proxy-stop' : 'proxy-start' })
                    }}
                  >
                    {busy ? '处理中…' : status?.running ? '停止代理' : '启动代理'}
                  </button>
                </div>
              </div>

              {status?.lastError && <div className="px-err">{status.lastError}</div>}

              <div className="px-card">
                <div className="px-row">
                  <span className="px-lbl">路由模式</span>
                  <div className="px-seg">
                    {(
                      [
                        ['rule', '规则分流'],
                        ['global', '全局代理'],
                        ['direct', '全部直连'],
                      ] as const
                    ).map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        className={`px-seg-btn${(status?.mode ?? 'rule') === m ? ' active' : ''}`}
                        onClick={() => void sendCmd({ cmd: 'proxy-settings', mode: m })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="px-row">
                  <div>
                    <div className="px-lbl">代理 PackLeader 与 CLI（推荐）</div>
                    <div className="px-hint">
                      通过环境变量接管海外大模型 / Antigravity / Codex 流量，内网地址走 NO_PROXY 自动直连，零断网风险。
                    </div>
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

                <div className="px-row">
                  <div>
                    <div className="px-lbl">Windows 系统代理（可选）</div>
                    <div className="px-hint">开启后浏览器等系统应用也走此代理；停止代理或退出软件时自动还原原设置。</div>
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
              </div>

              <div className="px-card">
                <div className="px-row">
                  <span className="px-lbl">运行驱动</span>
                  <div className="px-seg">
                    <button
                      type="button"
                      className={`px-seg-btn${(status?.driver ?? 'managed') === 'managed' ? ' active' : ''}`}
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', driver: 'managed' })}
                    >
                      内置 Mihomo 内核
                    </button>
                    <button
                      type="button"
                      className={`px-seg-btn${status?.driver === 'external' ? ' active' : ''}`}
                      onClick={() => void sendCmd({ cmd: 'proxy-settings', driver: 'external' })}
                    >
                      连接外部 Clash / FlClash
                    </button>
                  </div>
                </div>

                {(status?.driver ?? 'managed') === 'managed' ? (
                  <div className="px-col">
                    <div className="px-row">
                      <span className="px-hint">
                        内核状态：
                        {status?.coreInstalled ? (
                          <span className="px-ok mono">已就绪 ({status.corePath})</span>
                        ) : (
                          '未下载（启动时自动下载或手动指定路径）'
                        )}
                      </span>
                      {!status?.coreInstalled && (
                        <button
                          type="button"
                          className="px-btn primary"
                          disabled={coreInstalling}
                          onClick={() => {
                            setCoreInstalling(true)
                            void sendCmd({ cmd: 'proxy-install-core' })
                          }}
                        >
                          {coreInstalling ? '下载中…' : '一键下载 Mihomo 内核'}
                        </button>
                      )}
                    </div>
                    <div className="px-inline-form">
                      <input
                        type="text"
                        className="px-input mono"
                        placeholder="可选：手动指定本机 mihomo.exe 完整路径…"
                        value={corePathDraft}
                        onChange={(e) => setCorePathDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="px-btn"
                        onClick={() => void sendCmd({ cmd: 'proxy-settings', corePath: corePathDraft.trim() })}
                      >
                        保存路径
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="px-col">
                    <div className="px-inline-form">
                      <input
                        type="text"
                        className="px-input mono"
                        placeholder="External Controller 地址（如 http://127.0.0.1:9090）"
                        value={extCtrlDraft}
                        onChange={(e) => setExtCtrlDraft(e.target.value)}
                      />
                      <input
                        type="password"
                        className="px-input mono"
                        placeholder={status?.externalSecretSet ? '已配置 Secret（留空保持不变）' : 'Controller Secret（可选）'}
                        value={extSecretDraft}
                        onChange={(e) => setExtSecretDraft(e.target.value)}
                      />
                    </div>
                    <div className="px-inline-form">
                      <input
                        type="text"
                        className="px-input mono"
                        placeholder="本地混合代理地址（如 http://127.0.0.1:7890）"
                        value={extProxyDraft}
                        onChange={(e) => setExtProxyDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="px-btn primary"
                        onClick={() => {
                          void sendCmd({
                            cmd: 'proxy-settings',
                            externalControllerUrl: extCtrlDraft.trim(),
                            ...(extSecretDraft.trim() ? { externalSecret: extSecretDraft.trim() } : {}),
                            externalProxyUrl: extProxyDraft.trim(),
                          })
                          setExtSecretDraft('')
                        }}
                      >
                        保存外部配置
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'nodes' && (
            <div className="px-section-stack">
              {!status?.running ? (
                <div className="px-empty">代理尚未启动，请先在「概览」启动代理后再查看与测速节点。</div>
              ) : groups.length === 0 ? (
                <div className="px-empty">正在加载策略组与节点…</div>
              ) : (
                <>
                  <div className="px-group-bar">
                    <div className="px-group-pills">
                      {groups.map((g) => (
                        <button
                          key={g.name}
                          type="button"
                          className={`px-group-pill${activeGroupObj?.name === g.name ? ' active' : ''}`}
                          onClick={() => setSelectedGroup(g.name)}
                        >
                          <span>{g.name}</span>
                          <span className="px-group-now">{g.now}</span>
                        </button>
                      ))}
                    </div>
                    <div className="px-hero-acts">
                      <button
                        type="button"
                        className="px-btn primary"
                        disabled={!activeGroupObj || Boolean(testingGroup)}
                        onClick={() => {
                          if (!activeGroupObj) return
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

                  {activeGroupObj && (
                    <div className="px-node-grid">
                      {activeGroupObj.all.map((n) => {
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
                              {isSelected && <span className="px-node-cur">当前使用</span>}
                            </div>
                          </button>
                        )
                      })}
                    </div>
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
                  rows={3}
                  placeholder="DOMAIN-SUFFIX,everhomes.com,DIRECT&#10;DOMAIN-SUFFIX,openai.com,PROXY"
                  value={rulesDraft}
                  onChange={(e) => setRulesDraft(e.target.value)}
                />
                <div className="px-lbl" style={{ marginTop: 8 }}>
                  内网直连白名单（NO_PROXY，逗号分隔）
                </div>
                <input
                  type="text"
                  className="px-input mono"
                  value={noProxyDraft}
                  onChange={(e) => setNoProxyDraft(e.target.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
                  <button
                    type="button"
                    className="px-btn primary"
                    onClick={() =>
                      void sendCmd({
                        cmd: 'proxy-settings',
                        customRules: rulesDraft.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
                        noProxy: noProxyDraft.trim(),
                      })
                    }
                  >
                    保存规则与白名单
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
                        <span>{c.rule || '-'}</span>
                        <span>·</span>
                        <span>{c.chains.join(' → ')}</span>
                        <span>·</span>
                        <span>
                          ↑{fmtBytes(c.upload)} ↓{fmtBytes(c.download)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {status?.logs && status.logs.length > 0 && (
                <div className="px-card">
                  <div className="px-lbl">内核最近日志</div>
                  <pre className="px-logs mono">{status.logs.slice(-25).join('\n')}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
