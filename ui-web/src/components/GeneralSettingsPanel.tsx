import { useEffect, useState } from 'react'
import {
  APPEARANCE_CHANGE_EVENT,
  applyAppearance,
  DARK_PRESETS,
  FONT_SIZE_OPTIONS,
  LIGHT_PRESETS,
  loadAppearance,
  normalizeHex,
  resolveThemeKind,
  saveAppearance,
  type AppearanceConfig,
  type ContrastMode,
  type ThemeMode,
  type ThemePalette,
  type UiStyle,
} from '../theme'
import { hasWebView, onHostLine, onShellMessage, openDefaultAppsSettings, registerFileAssoc, sendCmd } from '../bridge'
import { FontSettings } from './FontSettings'
import { Select } from './Select'
import { ShortcutSettings } from './ShortcutSettings'
import { WebPluginSettings } from './WebPluginSettings'
import type { WebPluginItem } from '../webPlugins'
import type { GovernanceConfigPayload } from '../types'

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (hex: string) => void
}) {
  const [draft, setDraft] = useState(value)
  const display = draft.toUpperCase() === value.toUpperCase() ? value : draft

  const commit = (raw: string) => {
    const clean = normalizeHex(raw, value)
    setDraft(clean)
    if (clean !== value) onChange(clean)
  }

  return (
    <div className="gen-row">
      <span className="gen-row-label">{label}</span>
      <label className="gen-color-pill">
        <span className="gen-color-swatch" style={{ background: value }}>
          <input
            type="color"
            value={value}
            onChange={(e) => {
              const v = e.target.value.toUpperCase()
              setDraft(v)
              onChange(v)
            }}
          />
        </span>
        <input
          type="text"
          className="gen-color-hex mono"
          value={display}
          maxLength={7}
          onChange={(e) => {
            const v = e.target.value
            setDraft(v)
            if (/^#?[0-9a-f]{6}$/i.test(v.trim())) {
              onChange(normalizeHex(v, value))
            }
          }}
          onBlur={(e) => commit(e.target.value)}
        />
      </label>
    </div>
  )
}

export function GeneralSettingsPanel({
  webPlugins,
  webPluginOpenIds,
  onWebPluginsChange,
  onToggleWebPlugin,
  onDestroyWebPlugin,
  governance,
  onSaveGovernance,
}: {
  webPlugins?: WebPluginItem[]
  webPluginOpenIds?: string[]
  onWebPluginsChange?: (next: WebPluginItem[]) => void
  onToggleWebPlugin?: (item: WebPluginItem) => void
  onDestroyWebPlugin?: (id: string) => void
  governance?: GovernanceConfigPayload
  onSaveGovernance?: (next: GovernanceConfigPayload) => void
} = {}) {
  const [cfg, setCfg] = useState<AppearanceConfig>(() => loadAppearance())
  const [codePreviewOpen, setCodePreviewOpen] = useState(false)
  const [assocMsg, setAssocMsg] = useState('')
  const [perTurnRmb, setPerTurnRmb] = useState(() => (governance?.budget?.perTurnRmb ? String(governance.budget.perTurnRmb) : ''))
  const [dailyRmb, setDailyRmb] = useState(() => (governance?.budget?.dailyRmb ? String(governance.budget.dailyRmb) : ''))
  const [budgetAction, setBudgetAction] = useState<'warn' | 'pause'>(() => governance?.budget?.action ?? 'warn')
  const [allowText, setAllowText] = useState(() => (governance?.permissionRules?.allow ?? []).join('\n'))
  const [denyText, setDenyText] = useState(() => (governance?.permissionRules?.deny ?? []).join('\n'))
  const [fastModel, setFastModel] = useState(() => governance?.routes?.fastModel ?? '')
  const [fallbackText, setFallbackText] = useState(() => (governance?.routes?.fallbackProviders ?? []).join(', '))

  // 联网搜索（web_search）配置态（仅展示脱敏 Key，留空保持原值）
  const [wsStatus, setWsStatus] = useState<{
    tavilyMasked: string
    exaMasked: string
    searchUrl: string
    searchApiKeyMasked: string
    envConfigured: boolean
  }>({ tavilyMasked: '', exaMasked: '', searchUrl: '', searchApiKeyMasked: '', envConfigured: false })
  const [wsTavily, setWsTavily] = useState('')
  const [wsExa, setWsExa] = useState('')
  const [wsUrl, setWsUrl] = useState('')
  const [wsUrlKey, setWsUrlKey] = useState('')

  // Cron 定时任务列表与新建表单
  const [schedules, setSchedules] = useState<
    Array<{
      id: string
      name: string
      cron: string
      prompt: string
      cwd: string
      mode?: 'read-only' | 'full' | 'guarded'
      enabled: boolean
      lastRunAt?: number
    }>
  >([])
  const [schName, setSchName] = useState('')
  const [schCron, setSchCron] = useState('0 9 * * 1-5')
  const [schMode, setSchMode] = useState<'read-only' | 'full' | 'guarded'>('read-only')
  const [schPrompt, setSchPrompt] = useState('')

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'web-search-status') {
        const nextUrl = String(ev.searchUrl ?? '')
        setWsStatus({
          tavilyMasked: String(ev.tavilyMasked ?? ''),
          exaMasked: String(ev.exaMasked ?? ''),
          searchUrl: nextUrl,
          searchApiKeyMasked: String(ev.searchApiKeyMasked ?? ''),
          envConfigured: Boolean(ev.envConfigured),
        })
        setWsUrl(nextUrl)
        return
      }
      if (ev.type === 'schedules' && Array.isArray(ev.items)) {
        setSchedules(
          ev.items as Array<{
            id: string
            name: string
            cron: string
            prompt: string
            cwd: string
            mode?: 'read-only' | 'full' | 'guarded'
            enabled: boolean
            lastRunAt?: number
          }>,
        )
      }
    })
    void sendCmd({ cmd: 'web-search-status' })
    void sendCmd({ cmd: 'schedule-list' })
    return off
  }, [])

  useEffect(() => {
    setPerTurnRmb(governance?.budget?.perTurnRmb ? String(governance.budget.perTurnRmb) : '')
    setDailyRmb(governance?.budget?.dailyRmb ? String(governance.budget.dailyRmb) : '')
    setBudgetAction(governance?.budget?.action ?? 'warn')
    setAllowText((governance?.permissionRules?.allow ?? []).join('\n'))
    setDenyText((governance?.permissionRules?.deny ?? []).join('\n'))
    setFastModel(governance?.routes?.fastModel ?? '')
    setFallbackText((governance?.routes?.fallbackProviders ?? []).join(', '))
  }, [governance])

  useEffect(() => {
    return onShellMessage((m) => {
      if (m.t === 'file-assoc-result' && typeof m.message === 'string') {
        setAssocMsg(m.message)
      }
    })
  }, [])

  // Ctrl+滚轮 / Ctrl+± 调整字号时，通用设置面板里的「字号」下拉框实时同步刷新
  useEffect(() => {
    const onSync = (ev: Event) => {
      const next = (ev as CustomEvent<AppearanceConfig>).detail
      if (next && typeof next.fontSize === 'number') setCfg(next)
      else setCfg(loadAppearance())
    }
    window.addEventListener(APPEARANCE_CHANGE_EVENT, onSync)
    return () => window.removeEventListener(APPEARANCE_CHANGE_EVENT, onSync)
  }, [])

  const activeKind = resolveThemeKind(cfg.theme)
  const presets = activeKind === 'light' ? LIGHT_PRESETS : DARK_PRESETS
  const palette: ThemePalette = activeKind === 'light' ? cfg.light : cfg.dark

  const update = (next: AppearanceConfig) => {
    setCfg(next)
    applyAppearance(next)
    saveAppearance(next)
  }

  const updatePalette = (patch: Partial<ThemePalette>) => {
    const nextPalette: ThemePalette = { ...palette, ...patch }
    update(activeKind === 'light' ? { ...cfg, light: nextPalette } : { ...cfg, dark: nextPalette })
  }

  const pickPreset = (presetId: string) => {
    const found = presets.find((p) => p.id === presetId) ?? presets[0]!
    updatePalette({
      preset: found.id,
      background: found.background,
      foreground: found.foreground,
      accent: found.accent,
    })
  }

  const resetCurrentTheme = () => {
    const base = presets.find((p) => p.id === palette.preset) ?? presets[0]!
    updatePalette({
      preset: base.id,
      background: base.background,
      foreground: base.foreground,
      accent: base.accent,
    })
  }

  return (
    <div className="gen-panel">
      {/* 外观 */}
      <div className="gen-group-title">外观</div>
      <div className="gen-card">
        <div className="gen-row">
          <span className="gen-row-label">主题</span>
          <div className="gen-seg" role="radiogroup" aria-label="主题模式">
            {(
              [
                {
                  id: 'system' as ThemeMode,
                  title: '跟随系统',
                  icon: (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <rect x="2" y="2.8" width="12" height="8.4" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
                      <path d="M5.5 13.5h5M8 11.2v2.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                    </svg>
                  ),
                },
                {
                  id: 'light' as ThemeMode,
                  title: '浅色模式',
                  icon: (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <circle cx="8" cy="8" r="2.7" stroke="currentColor" strokeWidth="1.35" />
                      <path
                        d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                      />
                    </svg>
                  ),
                },
                {
                  id: 'dark' as ThemeMode,
                  title: '深色模式',
                  icon: (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M12.8 9.9A5.2 5.2 0 0 1 6.1 3.2a5.4 5.4 0 1 0 6.7 6.7Z"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ),
                },
              ]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`gen-seg-btn icon${cfg.theme === opt.id ? ' active' : ''}`}
                title={opt.title}
                aria-label={opt.title}
                aria-pressed={cfg.theme === opt.id}
                onClick={() => update({ ...cfg, theme: opt.id })}
              >
                {opt.icon}
              </button>
            ))}
          </div>
        </div>

        <div className="gen-row">
          <span className="gen-row-label">界面风格</span>
          <div className="gen-seg" role="radiogroup" aria-label="界面风格">
            {(
              [
                {
                  id: 'refined' as UiStyle,
                  label: '精装版',
                  title: '居中黄金阅读列、深邃微渐变气泡、一体化过程条与光感输入舱',
                },
                {
                  id: 'classic' as UiStyle,
                  label: '经典版',
                  title: '全宽流式工作台、扁平清晰边框与紧凑工程时间轴',
                },
              ]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`gen-seg-btn${cfg.uiStyle === opt.id ? ' active' : ''}`}
                title={opt.title}
                aria-pressed={cfg.uiStyle === opt.id}
                onClick={() => update({ ...cfg, uiStyle: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="gen-row">
          <span className="gen-row-label">对比度</span>
          <div className="gen-seg" role="radiogroup" aria-label="对比度">
            {(
              [
                { id: 'default' as ContrastMode, label: '默认' },
                { id: 'strong' as ContrastMode, label: '增强' },
              ]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`gen-seg-btn${cfg.contrast === opt.id ? ' active' : ''}`}
                aria-pressed={cfg.contrast === opt.id}
                onClick={() => update({ ...cfg, contrast: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="gen-row">
          <span className="gen-row-label">字号</span>
          <Select
            variant="pill"
            className="mono"
            ariaLabel="字号"
            value={String(cfg.fontSize)}
            options={FONT_SIZE_OPTIONS.map((sz) => ({ value: String(sz), label: `${sz}px` }))}
            onChange={(v) => update({ ...cfg, fontSize: Number(v) || 13 })}
          />
        </div>
      </div>

      {/* 深色 / 浅色主题配色 */}
      <div className="gen-group-title">{activeKind === 'light' ? '浅色主题' : '深色主题'}</div>
      <div className="gen-card">
        <div className="gen-row">
          <span className="gen-row-label">预设</span>
          <div className="gen-preset-right">
            <button
              type="button"
              className="gen-icon-reset"
              title="恢复当前预设默认配色"
              aria-label="恢复当前预设默认配色"
              onClick={resetCurrentTheme}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path
                  d="M4.5 6H2V3.5M2.3 5.8A5.5 5.5 0 1 1 3.5 11.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <Select
              variant="pill"
              ariaLabel="主题预设"
              value={presets.some((p) => p.id === palette.preset) ? palette.preset : 'custom'}
              options={[
                ...presets.map((p) => ({ value: p.id, label: p.label })),
                ...(presets.some((p) => p.id === palette.preset) ? [] : [{ value: 'custom', label: '自定义' }]),
              ]}
              onChange={(v) => pickPreset(v)}
            />
          </div>
        </div>

        <ColorRow
          key={`${activeKind}-bg-${palette.preset}`}
          label="背景色"
          value={palette.background}
          onChange={(hex) => updatePalette({ background: hex })}
        />
        <ColorRow
          key={`${activeKind}-fg-${palette.preset}`}
          label="前景色"
          value={palette.foreground}
          onChange={(hex) => updatePalette({ foreground: hex })}
        />
        <ColorRow
          key={`${activeKind}-acc-${palette.preset}`}
          label="强调色"
          value={palette.accent}
          onChange={(hex) => updatePalette({ accent: hex })}
        />

        <button
          type="button"
          className="gen-row gen-preview-toggle"
          onClick={() => setCodePreviewOpen((v) => !v)}
          aria-expanded={codePreviewOpen}
        >
          <span className="gen-row-muted">代码预览 {codePreviewOpen ? '▾' : '›'}</span>
        </button>

        {codePreviewOpen && (
          <div
            className="gen-code-preview mono"
            style={{
              background: palette.background,
              color: palette.foreground,
              fontSize: `${cfg.fontSize}px`,
            }}
          >
            <div>
              <span style={{ color: palette.accent }}>export async function</span> checkUpdate(version: string) {'{'}
            </div>
            <div>
              {'  '}const res = await fetch(<span style={{ color: '#4ade80' }}>'latest.json'</span>)
            </div>
            <div>
              {'  '}return res.ok ? <span style={{ color: palette.accent }}>true</span> : false // v{cfg.fontSize}px
            </div>
            <div>{'}'}</div>
          </div>
        )}
      </div>

      {/* 界面字体（西文 / 中文 / 等宽） */}
      <FontSettings />

      {/* 系统文件关联（.md / .txt） */}
      {hasWebView() && (
        <div className="gen-card">
          <div className="gen-card-head">
            <span>默认打开方式（.md / .txt）</span>
            <span className="gen-row-muted">无需管理员权限</span>
          </div>
          <div className="gen-row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="gen-row-muted" style={{ flex: 1, minWidth: 200 }}>
              注册后可在右键「打开方式」或系统「默认应用」中将 .md / .txt 默认关联到 PackLeader，双击直接打开查看与编辑。
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="tr-btn" onClick={() => registerFileAssoc()}>
                注册打开方式
              </button>
              <button type="button" className="tr-btn" onClick={() => openDefaultAppsSettings()}>
                系统默认应用设置
              </button>
            </div>
          </div>
          {assocMsg && (
            <div className="gen-row" style={{ color: '#60a5fa', fontSize: 12 }}>
              {assocMsg}
            </div>
          )}
        </div>
      )}

      {/* Agent 治理与模型路由（预算熔断 / 权限规则 / 快模型与备用供应商） */}
      {onSaveGovernance && (
        <>
          <div className="gen-group-title">Agent 治理与路由</div>
          <div className="gen-card">
            <div className="gen-row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <span className="gen-row-label">费用预算（元）</span>
              <input
                type="number"
                step="0.5"
                min="0"
                className="gen-color-hex mono"
                style={{ width: 92 }}
                placeholder="单轮上限"
                value={perTurnRmb}
                onChange={(e) => setPerTurnRmb(e.target.value)}
              />
              <input
                type="number"
                step="1"
                min="0"
                className="gen-color-hex mono"
                style={{ width: 92 }}
                placeholder="单日上限"
                value={dailyRmb}
                onChange={(e) => setDailyRmb(e.target.value)}
              />
              <Select
                value={budgetAction}
                options={[
                  { value: 'warn', label: '超额提醒' },
                  { value: 'pause', label: '超额暂停确认' },
                ]}
                onChange={(v) => setBudgetAction(v === 'pause' ? 'pause' : 'warn')}
              />
            </div>
            <div className="gen-row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <span className="gen-row-label">轻量快模型</span>
              <input
                type="text"
                className="gen-color-hex mono"
                style={{ flex: 1, minWidth: 180 }}
                placeholder="留空沿用主模型（如 gemini-2.5-flash / deepseek-chat）"
                value={fastModel}
                onChange={(e) => setFastModel(e.target.value)}
              />
            </div>
            <div className="gen-row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <span className="gen-row-label">备用供应商 ID</span>
              <input
                type="text"
                className="gen-color-hex mono"
                style={{ flex: 1, minWidth: 180 }}
                placeholder="逗号分隔，如 backup-1, backup-2（429/5xx 自动切换）"
                value={fallbackText}
                onChange={(e) => setFallbackText(e.target.value)}
              />
            </div>
            <div className="gen-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <span className="gen-row-label">全局白名单 allow（每行一条，如 shell(git status*)）</span>
              <textarea
                className="mono"
                rows={2}
                style={{ width: '100%', fontSize: 12, padding: 6, background: 'var(--bg-elev)', color: 'var(--fg)', border: '1px solid var(--border)', borderRadius: 6 }}
                value={allowText}
                onChange={(e) => setAllowText(e.target.value)}
                placeholder="shell(git status*)"
              />
            </div>
            <div className="gen-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <span className="gen-row-label">全局黑名单 deny（每行一条，如 read(**/.env*)）</span>
              <textarea
                className="mono"
                rows={2}
                style={{ width: '100%', fontSize: 12, padding: 6, background: 'var(--bg-elev)', color: 'var(--fg)', border: '1px solid var(--border)', borderRadius: 6 }}
                value={denyText}
                onChange={(e) => setDenyText(e.target.value)}
                placeholder="read(**/.env*)"
              />
            </div>
            <div className="gen-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="tr-btn"
                onClick={() => {
                  const splitLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
                  const allow = splitLines(allowText)
                  const deny = splitLines(denyText)
                  const fallbackProviders = fallbackText.split(',').map((x) => x.trim()).filter(Boolean)
                  onSaveGovernance({
                    budget:
                      Number(perTurnRmb) > 0 || Number(dailyRmb) > 0
                        ? {
                            ...(Number(perTurnRmb) > 0 ? { perTurnRmb: Number(perTurnRmb) } : {}),
                            ...(Number(dailyRmb) > 0 ? { dailyRmb: Number(dailyRmb) } : {}),
                            action: budgetAction,
                          }
                        : undefined,
                    permissionRules:
                      allow.length || deny.length
                        ? { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) }
                        : undefined,
                    routes:
                      fastModel.trim() || fallbackProviders.length
                        ? {
                            ...(fastModel.trim() ? { fastModel: fastModel.trim() } : {}),
                            ...(fallbackProviders.length ? { fallbackProviders } : {}),
                          }
                        : undefined,
                  })
                }}
              >
                保存治理与路由配置
              </button>
            </div>
          </div>
        </>
      )}

      {/* 联网搜索（web_search）API Key 与自定义端点 */}
      <div className="gen-group-title">联网搜索（web_search）</div>
      <div className="gen-card">
        <div className="gen-hint" style={{ marginBottom: 8 }}>
          配置后模型可直接调用 <code>web_search</code> 检索公开资料。环境变量（<code>TAVILY_API_KEY</code> /{' '}
          <code>EXA_API_KEY</code> / <code>PL_SEARCH_URL</code>）优先于此处配置。
          {wsStatus.envConfigured && <span style={{ color: 'var(--ok, #4ade80)', marginLeft: 6 }}>（检测到环境变量已配置）</span>}
        </div>
        <div className="gen-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="gen-row-label">Tavily API Key</span>
          <input
            type="password"
            className="gen-color-hex mono"
            style={{ flex: 1, minWidth: 180 }}
            placeholder={wsStatus.tavilyMasked ? `已配置 ${wsStatus.tavilyMasked}（留空保持不变）` : 'tvly-...'}
            value={wsTavily}
            onChange={(e) => setWsTavily(e.target.value)}
          />
          {wsStatus.tavilyMasked && (
            <button
              type="button"
              className="tr-btn"
              onClick={() => {
                setWsTavily('')
                void sendCmd({ cmd: 'web-search-save', tavilyApiKey: '' })
              }}
            >
              清除
            </button>
          )}
        </div>
        <div className="gen-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="gen-row-label">Exa API Key</span>
          <input
            type="password"
            className="gen-color-hex mono"
            style={{ flex: 1, minWidth: 180 }}
            placeholder={wsStatus.exaMasked ? `已配置 ${wsStatus.exaMasked}（留空保持不变）` : 'exa-...'}
            value={wsExa}
            onChange={(e) => setWsExa(e.target.value)}
          />
          {wsStatus.exaMasked && (
            <button
              type="button"
              className="tr-btn"
              onClick={() => {
                setWsExa('')
                void sendCmd({ cmd: 'web-search-save', exaApiKey: '' })
              }}
            >
              清除
            </button>
          )}
        </div>
        <div className="gen-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="gen-row-label">自定义搜索 URL</span>
          <input
            type="text"
            className="gen-color-hex mono"
            style={{ flex: 1, minWidth: 180 }}
            placeholder="自建 SearXNG 或 JSON 搜索接口（如 http://127.0.0.1:8080/search）"
            value={wsUrl}
            onChange={(e) => setWsUrl(e.target.value)}
          />
        </div>
        <div className="gen-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="gen-row-label">自定义端点 Key</span>
          <input
            type="password"
            className="gen-color-hex mono"
            style={{ flex: 1, minWidth: 180 }}
            placeholder={wsStatus.searchApiKeyMasked ? `已配置 ${wsStatus.searchApiKeyMasked}（留空保持不变）` : '可选 Bearer Token'}
            value={wsUrlKey}
            onChange={(e) => setWsUrlKey(e.target.value)}
          />
          {wsStatus.searchApiKeyMasked && (
            <button
              type="button"
              className="tr-btn"
              onClick={() => {
                setWsUrlKey('')
                void sendCmd({ cmd: 'web-search-save', searchApiKey: '' })
              }}
            >
              清除
            </button>
          )}
        </div>
        <div className="gen-row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="tr-btn"
            onClick={() => {
              const payload: {
                cmd: 'web-search-save'
                tavilyApiKey?: string
                exaApiKey?: string
                searchUrl?: string
                searchApiKey?: string
              } = { cmd: 'web-search-save', searchUrl: wsUrl.trim() }
              if (wsTavily.trim()) payload.tavilyApiKey = wsTavily.trim()
              if (wsExa.trim()) payload.exaApiKey = wsExa.trim()
              if (wsUrlKey.trim()) payload.searchApiKey = wsUrlKey.trim()
              void sendCmd(payload)
              setWsTavily('')
              setWsExa('')
              setWsUrlKey('')
            }}
          >
            保存联网搜索配置
          </button>
        </div>
      </div>

      {/* Cron 定时任务管理 */}
      <div className="gen-group-title">定时任务（Cron）</div>
      <div className="gen-card">
        <div className="gen-hint" style={{ marginBottom: 8 }}>
          标准 5 字段 Cron（分 时 日 月 周；当「日」与「周」同时限定时按标准 OR 触发）。默认使用只读模式执行，避免后台任务卡在人工审批。
        </div>
        {schedules.length === 0 ? (
          <div className="gen-hint" style={{ opacity: 0.75, marginBottom: 8 }}>暂无定时任务</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
            {schedules.map((t) => (
              <div
                key={t.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '6px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-elev)',
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span>{t.name}</span>
                    <code style={{ fontSize: 11 }}>{t.cron}</code>
                    <span style={{ fontSize: 11, opacity: 0.7 }}>
                      {t.mode === 'full' ? '完全权限' : t.mode === 'guarded' ? '需审批' : '只读'}
                    </span>
                    {!t.enabled && <span style={{ fontSize: 11, opacity: 0.55 }}>（已停用）</span>}
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.72, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.prompt}>
                    {t.prompt}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="tr-btn"
                    onClick={() => void sendCmd({ cmd: 'schedule-toggle', id: t.id, enabled: !t.enabled })}
                  >
                    {t.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    type="button"
                    className="tr-btn"
                    onClick={() => void sendCmd({ cmd: 'schedule-remove', id: t.id })}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="gen-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            className="gen-color-hex"
            style={{ width: 130 }}
            placeholder="任务名称"
            value={schName}
            onChange={(e) => setSchName(e.target.value)}
          />
          <input
            type="text"
            className="gen-color-hex mono"
            style={{ width: 130 }}
            placeholder="0 9 * * 1-5"
            value={schCron}
            onChange={(e) => setSchCron(e.target.value)}
          />
          <Select
            value={schMode}
            options={[
              { value: 'read-only', label: '只读巡检（推荐）' },
              { value: 'full', label: '完全权限（免审批）' },
              { value: 'guarded', label: '工作区内修改（需审批）' },
            ]}
            onChange={(v) => setSchMode(v === 'full' || v === 'guarded' ? v : 'read-only')}
          />
        </div>
        <div className="gen-row" style={{ gap: 8, marginTop: 6 }}>
          <input
            type="text"
            className="gen-color-hex"
            style={{ flex: 1 }}
            placeholder="定时触发时要执行的指令（如：检查最新日志并汇总异常）"
            value={schPrompt}
            onChange={(e) => setSchPrompt(e.target.value)}
          />
          <button
            type="button"
            className="tr-btn"
            disabled={!schCron.trim() || !schPrompt.trim()}
            onClick={() => {
              if (!schCron.trim() || !schPrompt.trim()) return
              void sendCmd({
                cmd: 'schedule-add',
                name: schName.trim() || '定时任务',
                cron: schCron.trim(),
                prompt: schPrompt.trim(),
                mode: schMode,
              })
              setSchName('')
              setSchPrompt('')
            }}
          >
            添加定时任务
          </button>
        </div>
      </div>

      {/* 通用悬浮网页小插件 */}
      {webPlugins && onWebPluginsChange && onToggleWebPlugin && onDestroyWebPlugin && (
        <WebPluginSettings
          plugins={webPlugins}
          openIds={webPluginOpenIds ?? []}
          onChange={onWebPluginsChange}
          onToggleOpen={onToggleWebPlugin}
          onDestroyPlugin={onDestroyWebPlugin}
        />
      )}

      {/* 全局快捷键设置 */}
      <ShortcutSettings />
    </div>
  )
}
