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
} from '../theme'
import { hasWebView, onShellMessage, openDefaultAppsSettings, registerFileAssoc } from '../bridge'
import { FontSettings } from './FontSettings'
import { Select } from './Select'
import { WebPluginSettings } from './WebPluginSettings'
import type { WebPluginItem } from '../webPlugins'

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
}: {
  webPlugins?: WebPluginItem[]
  webPluginOpenIds?: string[]
  onWebPluginsChange?: (next: WebPluginItem[]) => void
  onToggleWebPlugin?: (item: WebPluginItem) => void
  onDestroyWebPlugin?: (id: string) => void
} = {}) {
  const [cfg, setCfg] = useState<AppearanceConfig>(() => loadAppearance())
  const [codePreviewOpen, setCodePreviewOpen] = useState(false)
  const [assocMsg, setAssocMsg] = useState('')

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
    </div>
  )
}
