import { useEffect, useMemo, useState } from 'react'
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

type GeneralSectionId =
  | 'appearance'
  | 'palette'
  | 'fonts'
  | 'web-search'
  | 'governance'
  | 'schedules'
  | 'shortcuts'
  | 'web-plugins'
  | 'file-assoc'

type GeneralCategory = 'all' | 'display' | 'ai' | 'system'

interface GeneralCardDef {
  id: GeneralSectionId
  category: Exclude<GeneralCategory, 'all'>
  categoryLabel: string
  title: string
  desc: string
  bg: string
  metaText: string
  configured?: boolean
  explicitSave?: boolean
}

function SectionGlyph({ id }: { id: GeneralSectionId }) {
  switch (id) {
    case 'appearance':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </svg>
      )
    case 'palette':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="13.5" cy="6.5" r="0.5" fill="currentColor" />
          <circle cx="17.5" cy="10.5" r="0.5" fill="currentColor" />
          <circle cx="8.5" cy="7.5" r="0.5" fill="currentColor" />
          <circle cx="6.5" cy="12.5" r="0.5" fill="currentColor" />
          <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
        </svg>
      )
    case 'fonts':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="4 7 4 4 20 4 20 7" />
          <line x1="9" y1="20" x2="15" y2="20" />
          <line x1="12" y1="4" x2="12" y2="20" />
        </svg>
      )
    case 'web-search':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <line x1="2" y1="12" x2="22" y2="12" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </svg>
      )
    case 'governance':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      )
    case 'schedules':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      )
    case 'shortcuts':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10" />
        </svg>
      )
    case 'web-plugins':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <line x1="3" y1="9" x2="21" y2="9" />
          <line x1="9" y1="21" x2="9" y2="9" />
        </svg>
      )
    case 'file-assoc':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <path d="m9 15 2 2 4-4" />
        </svg>
      )
  }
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
  const [category, setCategory] = useState<GeneralCategory>('all')
  const [expandedId, setExpandedId] = useState<GeneralSectionId | null>(null)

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
  const currentPresetLabel = presets.find((p) => p.id === palette.preset)?.label ?? '自定义'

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

  const saveGovernanceNow = () => {
    if (!onSaveGovernance) return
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
    setExpandedId(null)
  }

  const saveWebSearchNow = () => {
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
    setExpandedId(null)
  }

  const wsConfigured = Boolean(wsStatus.tavilyMasked || wsStatus.exaMasked || wsStatus.searchUrl || wsStatus.envConfigured)
  const govConfigured = Boolean(
    governance?.budget?.perTurnRmb ||
      governance?.budget?.dailyRmb ||
      governance?.routes?.fastModel ||
      governance?.routes?.fallbackProviders?.length ||
      governance?.permissionRules?.allow?.length ||
      governance?.permissionRules?.deny?.length,
  )
  const enabledSchedules = schedules.filter((s) => s.enabled).length
  const showWebPlugins = Boolean(webPlugins && onWebPluginsChange && onToggleWebPlugin && onDestroyWebPlugin)
  const showFileAssoc = hasWebView()

  const themeLabel = cfg.theme === 'system' ? '跟随系统' : cfg.theme === 'light' ? '浅色' : '深色'
  const styleLabel = cfg.uiStyle === 'refined' ? '精装版' : '经典版'

  const allCards = useMemo<GeneralCardDef[]>(() => {
    const list: GeneralCardDef[] = [
      {
        id: 'appearance',
        category: 'display',
        categoryLabel: '外观与显示',
        title: '外观与字号',
        desc: '切换深浅主题模式、精装/经典界面风格、对比度与全局阅读字号。',
        bg: 'linear-gradient(135deg, #6366f1, #4f46e5)',
        metaText: `${themeLabel} · ${styleLabel} · ${cfg.fontSize}px`,
        configured: true,
      },
      {
        id: 'palette',
        category: 'display',
        categoryLabel: '外观与显示',
        title: activeKind === 'light' ? '浅色主题配色' : '深色主题配色',
        desc: '切换内置主题预设，自定义背景色、前景色、强调色并实时预览代码配色。',
        bg: 'linear-gradient(135deg, #a855f7, #7c3aed)',
        metaText: `${currentPresetLabel} · ${palette.accent}`,
        configured: true,
      },
      {
        id: 'fonts',
        category: 'display',
        categoryLabel: '外观与显示',
        title: '界面字体',
        desc: '分别配置西文、中文与等宽代码字体，选完立即生效并自动记住。',
        bg: 'linear-gradient(135deg, #0ea5e9, #0284c7)',
        metaText: '西文 / 中文 / 等宽',
        configured: true,
      },
      {
        id: 'web-search',
        category: 'ai',
        categoryLabel: 'AI 与自动化',
        title: '联网搜索（web_search）',
        desc: '配置 Tavily、Exa API Key 或自建 SearXNG 搜索接口，让模型联网检索资料。',
        bg: 'linear-gradient(135deg, #2563eb, #1d4ed8)',
        metaText: wsConfigured ? '已配置检索服务' : '未配置',
        configured: wsConfigured,
        explicitSave: true,
      },
    ]

    if (onSaveGovernance) {
      list.push({
        id: 'governance',
        category: 'ai',
        categoryLabel: 'AI 与自动化',
        title: 'Agent 治理与路由',
        desc: '设置单轮/单日费用预算熔断、轻量快模型、备用供应商与全局权限黑白名单。',
        bg: 'linear-gradient(135deg, #ea580c, #c2410c)',
        metaText: govConfigured ? '已配置策略' : '默认策略',
        configured: govConfigured,
        explicitSave: true,
      })
    }

    list.push({
      id: 'schedules',
      category: 'ai',
      categoryLabel: 'AI 与自动化',
      title: '定时任务（Cron）',
      desc: '管理后台按 Cron 周期自动执行的 AI 巡检、汇总与监控任务。',
      bg: 'linear-gradient(135deg, #d97706, #b45309)',
      metaText: schedules.length > 0 ? `${enabledSchedules}/${schedules.length} 个运行中` : '暂无任务',
      configured: enabledSchedules > 0,
    })

    list.push({
      id: 'shortcuts',
      category: 'system',
      categoryLabel: '效率与系统',
      title: '全局快捷键',
      desc: '自定义新建对话、快捷切换、搜索、面板呼出等常用键盘快捷键绑定。',
      bg: 'linear-gradient(135deg, #0d9488, #0f766e)',
      metaText: '修改即时生效',
      configured: true,
    })

    if (showWebPlugins) {
      list.push({
        id: 'web-plugins',
        category: 'system',
        categoryLabel: '效率与系统',
        title: '悬浮网页插件',
        desc: '管理独立悬浮 WebView2 网页小窗，随时一键呼出、贴边或常驻。',
        bg: 'linear-gradient(135deg, #16a34a, #15803d)',
        metaText: `${webPlugins?.length ?? 0} 个小插件`,
        configured: (webPlugins?.length ?? 0) > 0,
      })
    }

    if (showFileAssoc) {
      list.push({
        id: 'file-assoc',
        category: 'system',
        categoryLabel: '效率与系统',
        title: '默认打开方式',
        desc: '注册 .md / .txt 文件关联，双击直接用 PackLeader 打开查看与编辑。',
        bg: 'linear-gradient(135deg, #475569, #334155)',
        metaText: '.md / .txt 关联',
      })
    }

    return list
  }, [
    themeLabel,
    styleLabel,
    cfg.fontSize,
    activeKind,
    currentPresetLabel,
    palette.accent,
    wsConfigured,
    onSaveGovernance,
    govConfigured,
    schedules.length,
    enabledSchedules,
    showWebPlugins,
    webPlugins?.length,
    showFileAssoc,
  ])

  const counts = useMemo(() => {
    let display = 0
    let ai = 0
    let system = 0
    for (const c of allCards) {
      if (c.category === 'display') display++
      else if (c.category === 'ai') ai++
      else system++
    }
    return { all: allCards.length, display, ai, system }
  }, [allCards])

  const categories: Array<{ id: GeneralCategory; label: string; count: number }> = (
    [
      { id: 'all' as GeneralCategory, label: '全部设置', count: counts.all },
      { id: 'display' as GeneralCategory, label: '外观与显示', count: counts.display },
      { id: 'ai' as GeneralCategory, label: 'AI 与自动化', count: counts.ai },
      { id: 'system' as GeneralCategory, label: '效率与系统', count: counts.system },
    ]
  ).filter((c) => c.id === 'all' || c.count > 0)

  const visibleCards = useMemo(
    () => (category === 'all' ? allCards : allCards.filter((c) => c.category === category)),
    [allCards, category],
  )

  const renderExpandedBody = (id: GeneralSectionId) => {
    if (id === 'appearance') {
      return (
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
      )
    }

    if (id === 'palette') {
      return (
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
      )
    }

    if (id === 'fonts') {
      return <FontSettings />
    }

    if (id === 'file-assoc') {
      return (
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
      )
    }

    if (id === 'governance') {
      return (
        <div className="gen-sub-panel">
          <div className="gen-form-grid">
            <div className="gen-field">
              <label className="gen-field-label">单轮费用上限（元）</label>
              <input
                type="number"
                step="0.5"
                min="0"
                className="settings-input mono"
                placeholder="留空不限制，如 2.0"
                value={perTurnRmb}
                onChange={(e) => setPerTurnRmb(e.target.value)}
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">单日费用上限（元）</label>
              <input
                type="number"
                step="1"
                min="0"
                className="settings-input mono"
                placeholder="留空不限制，如 20"
                value={dailyRmb}
                onChange={(e) => setDailyRmb(e.target.value)}
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">超额触发动作</label>
              <Select
                value={budgetAction}
                options={[
                  { value: 'warn', label: '超额提醒' },
                  { value: 'pause', label: '超额暂停确认' },
                ]}
                onChange={(v) => setBudgetAction(v === 'pause' ? 'pause' : 'warn')}
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">轻量快模型</label>
              <input
                type="text"
                className="settings-input mono"
                placeholder="留空沿用主模型（如 gemini-2.5-flash）"
                value={fastModel}
                onChange={(e) => setFastModel(e.target.value)}
              />
            </div>
            <div className="gen-field span-2">
              <label className="gen-field-label">备用供应商 ID（429 / 5xx 自动切换）</label>
              <input
                type="text"
                className="settings-input mono"
                placeholder="逗号分隔，如 backup-1, backup-2"
                value={fallbackText}
                onChange={(e) => setFallbackText(e.target.value)}
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">全局白名单 allow（每行一条）</label>
              <textarea
                className="settings-input mono gen-textarea"
                rows={3}
                value={allowText}
                onChange={(e) => setAllowText(e.target.value)}
                placeholder="shell(git status*)"
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">全局黑名单 deny（每行一条）</label>
              <textarea
                className="settings-input mono gen-textarea"
                rows={3}
                value={denyText}
                onChange={(e) => setDenyText(e.target.value)}
                placeholder="read(**/.env*)"
              />
            </div>
          </div>
        </div>
      )
    }

    if (id === 'web-search') {
      return (
        <div className="gen-sub-panel">
          <div className="gen-info-banner">
            <span className="gen-info-dot" />
            <span>
              配置后模型可直接调用 <code>web_search</code> 检索公开资料。环境变量（<code>TAVILY_API_KEY</code> /{' '}
              <code>EXA_API_KEY</code> / <code>PL_SEARCH_URL</code>）优先于此处配置。
              {wsStatus.envConfigured && <strong className="gen-info-ok">（已检测到环境变量）</strong>}
            </span>
          </div>
          <div className="gen-form-grid">
            <div className="gen-field">
              <label className="gen-field-label">Tavily API Key</label>
              <div className="gen-input-group">
                <input
                  type="password"
                  className="settings-input mono"
                  placeholder={wsStatus.tavilyMasked ? `已配置 ${wsStatus.tavilyMasked}（留空保持不变）` : 'tvly-...'}
                  value={wsTavily}
                  onChange={(e) => setWsTavily(e.target.value)}
                />
                {wsStatus.tavilyMasked && (
                  <button
                    type="button"
                    className="gen-mini-btn danger"
                    onClick={() => {
                      setWsTavily('')
                      void sendCmd({ cmd: 'web-search-save', tavilyApiKey: '' })
                    }}
                  >
                    清除
                  </button>
                )}
              </div>
            </div>
            <div className="gen-field">
              <label className="gen-field-label">Exa API Key</label>
              <div className="gen-input-group">
                <input
                  type="password"
                  className="settings-input mono"
                  placeholder={wsStatus.exaMasked ? `已配置 ${wsStatus.exaMasked}（留空保持不变）` : 'exa-...'}
                  value={wsExa}
                  onChange={(e) => setWsExa(e.target.value)}
                />
                {wsStatus.exaMasked && (
                  <button
                    type="button"
                    className="gen-mini-btn danger"
                    onClick={() => {
                      setWsExa('')
                      void sendCmd({ cmd: 'web-search-save', exaApiKey: '' })
                    }}
                  >
                    清除
                  </button>
                )}
              </div>
            </div>
            <div className="gen-field">
              <label className="gen-field-label">自定义搜索 URL</label>
              <input
                type="text"
                className="settings-input mono"
                placeholder="自建 SearXNG 或 JSON 搜索接口（如 http://127.0.0.1:8080/search）"
                value={wsUrl}
                onChange={(e) => setWsUrl(e.target.value)}
              />
            </div>
            <div className="gen-field">
              <label className="gen-field-label">自定义端点 Key</label>
              <div className="gen-input-group">
                <input
                  type="password"
                  className="settings-input mono"
                  placeholder={wsStatus.searchApiKeyMasked ? `已配置 ${wsStatus.searchApiKeyMasked}（留空保持不变）` : '可选 Bearer Token'}
                  value={wsUrlKey}
                  onChange={(e) => setWsUrlKey(e.target.value)}
                />
                {wsStatus.searchApiKeyMasked && (
                  <button
                    type="button"
                    className="gen-mini-btn danger"
                    onClick={() => {
                      setWsUrlKey('')
                      void sendCmd({ cmd: 'web-search-save', searchApiKey: '' })
                    }}
                  >
                    清除
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )
    }

    if (id === 'schedules') {
      return (
        <div className="gen-sub-panel">
          <div className="gen-info-banner">
            <span className="gen-info-dot" />
            <span>
              标准 5 字段 Cron（分 时 日 月 周；当「日」与「周」同时限定时按 OR 触发）。默认使用只读模式执行，避免后台任务卡在人工审批。
            </span>
          </div>

          {schedules.length === 0 ? (
            <div className="gen-cron-empty">暂无定时任务，可在下方快速创建</div>
          ) : (
            <div className="gen-cron-list">
              {schedules.map((t) => {
                const modeKey = t.mode === 'full' ? 'full' : t.mode === 'guarded' ? 'guarded' : 'readonly'
                const modeLabel = t.mode === 'full' ? '完全权限' : t.mode === 'guarded' ? '需审批' : '只读'
                return (
                  <div key={t.id} className={`gen-cron-item${t.enabled ? '' : ' paused'}`}>
                    <div className="gen-cron-main">
                      <div className="gen-cron-title-row">
                        <span className={`gen-cron-dot${t.enabled ? ' on' : ''}`} />
                        <span className="gen-cron-name">{t.name}</span>
                        <code className="gen-cron-expr mono">{t.cron}</code>
                        <span className={`gen-cron-mode ${modeKey}`}>{modeLabel}</span>
                        {!t.enabled && <span className="gen-cron-paused-tag">已停用</span>}
                      </div>
                      <div className="gen-cron-prompt" title={t.prompt}>
                        {t.prompt}
                      </div>
                    </div>
                    <div className="gen-cron-actions">
                      <button
                        type="button"
                        className="gen-mini-btn"
                        onClick={() => void sendCmd({ cmd: 'schedule-toggle', id: t.id, enabled: !t.enabled })}
                      >
                        {t.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="gen-mini-btn danger"
                        onClick={() => void sendCmd({ cmd: 'schedule-remove', id: t.id })}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className="gen-cron-form">
            <div className="gen-cron-form-title">新建定时任务</div>
            <div className="gen-cron-form-row">
              <div className="gen-field">
                <label className="gen-field-label">任务名称</label>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="例如：每日英语单词"
                  value={schName}
                  onChange={(e) => setSchName(e.target.value)}
                />
              </div>
              <div className="gen-field">
                <label className="gen-field-label">Cron 表达式</label>
                <input
                  type="text"
                  className="settings-input mono"
                  placeholder="0 9 * * 1-5"
                  value={schCron}
                  onChange={(e) => setSchCron(e.target.value)}
                />
              </div>
              <div className="gen-field">
                <label className="gen-field-label">执行权限</label>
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
            </div>
            <div className="gen-cron-prompt-row">
              <input
                type="text"
                className="settings-input"
                placeholder="定时触发时要执行的指令（如：检查最新日志并汇总异常）"
                value={schPrompt}
                onChange={(e) => setSchPrompt(e.target.value)}
              />
              <button
                type="button"
                className="plg-btn-save gen-cron-add-btn"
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
                ＋ 添加任务
              </button>
            </div>
          </div>
        </div>
      )
    }

    if (id === 'web-plugins' && showWebPlugins) {
      return (
        <WebPluginSettings
          plugins={webPlugins!}
          openIds={webPluginOpenIds ?? []}
          onChange={onWebPluginsChange!}
          onToggleOpen={onToggleWebPlugin!}
          onDestroyPlugin={onDestroyWebPlugin!}
        />
      )
    }

    if (id === 'shortcuts') {
      return <ShortcutSettings />
    }

    return null
  }

  return (
    <div className="plg-browser gen-browser">
      <div className="plg-toolbar">
        <div className="plg-cats" role="tablist" aria-label="通用设置分类">
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={category === c.id}
              className={`plg-cat-pill${category === c.id ? ' active' : ''}`}
              onClick={() => setCategory(c.id)}
            >
              <span>{c.label}</span>
              <span className="plg-cat-num">{c.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="plg-grid">
        {visibleCards.map((card) => {
          const isExpanded = expandedId === card.id

          if (!isExpanded) {
            return (
              <div
                key={card.id}
                className={`plg-card${card.configured ? ' enabled' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => setExpandedId(card.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setExpandedId(card.id)
                  }
                }}
              >
                <div className="plg-card-top">
                  <div className="plg-icon" style={{ background: card.bg }}>
                    <SectionGlyph id={card.id} />
                  </div>
                  <div className="plg-card-info">
                    <div className="plg-card-title-row">
                      <span className="plg-card-title">{card.title}</span>
                      {card.configured && <span className="plg-enabled-dot" title="已生效" />}
                    </div>
                    <div className="plg-card-desc" title={card.desc}>
                      {card.desc}
                    </div>
                  </div>
                </div>

                <div className="plg-card-foot">
                  <div className="plg-card-meta">
                    <span className="plg-meta-chip">{card.categoryLabel}</span>
                    <span className="plg-meta-text" title={card.metaText}>
                      {card.metaText}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`plg-card-action${card.configured ? ' on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      setExpandedId(card.id)
                    }}
                  >
                    设置
                  </button>
                </div>
              </div>
            )
          }

          return (
            <div key={card.id} className={`plg-card expanded${card.configured ? ' enabled' : ''}`}>
              <div className="plg-exp-head">
                <div className="plg-exp-head-left">
                  <div className="plg-icon lg" style={{ background: card.bg }}>
                    <SectionGlyph id={card.id} />
                  </div>
                  <div className="plg-exp-titles">
                    <div className="plg-card-title-row">
                      <span className="plg-card-title">{card.title}</span>
                      <span className="plg-meta-chip">{card.categoryLabel}</span>
                    </div>
                    <div className="plg-exp-summary">{card.desc}</div>
                  </div>
                </div>
                <div className="plg-exp-head-actions">
                  <button
                    type="button"
                    className="plg-collapse-btn"
                    title="收起"
                    onClick={() => setExpandedId(null)}
                  >
                    收起 ▴
                  </button>
                </div>
              </div>

              <div className="gen-exp-body">{renderExpandedBody(card.id)}</div>

              <div className="plg-exp-foot">
                <span className="plg-exp-hint">
                  {card.explicitSave
                    ? '修改后点击「保存并收起」生效'
                    : '此项配置修改后立即生效并自动记住'}
                </span>
                <div className="plg-exp-foot-btns">
                  {card.explicitSave ? (
                    <>
                      <button type="button" className="plg-btn-cancel" onClick={() => setExpandedId(null)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="plg-btn-save"
                        onClick={() => {
                          if (card.id === 'governance') saveGovernanceNow()
                          else if (card.id === 'web-search') saveWebSearchNow()
                          else setExpandedId(null)
                        }}
                      >
                        保存并收起
                      </button>
                    </>
                  ) : (
                    <button type="button" className="plg-btn-save" onClick={() => setExpandedId(null)}>
                      完成并收起
                    </button>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
