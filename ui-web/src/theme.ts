/**
 * 通用外观与主题配置（持久化在 localStorage，启动时同步套用到 :root CSS 变量）：
 *  - 主题模式：跟随系统 / 浅色 / 深色
 *  - 对比度：默认 / 增强
 *  - 字号：12px ~ 18px
 *  - 主题预设与自定义：背景色 / 前景色 / 强调色（自动派生 5 级表面阶梯与边框色）
 */

import { setDeskZoom } from './bridge'

export type ThemeMode = 'system' | 'light' | 'dark'
export type ContrastMode = 'default' | 'strong'
export type UiStyle = 'refined' | 'classic'

export interface ThemePalette {
  preset: string
  background: string
  foreground: string
  accent: string
}

export interface AppearanceConfig {
  theme: ThemeMode
  contrast: ContrastMode
  uiStyle: UiStyle
  fontSize: number
  dark: ThemePalette
  light: ThemePalette
}

export interface ThemePreset {
  id: string
  label: string
  background: string
  foreground: string
  accent: string
}

export const DARK_PRESETS: ThemePreset[] = [
  { id: 'default-dark', label: '默认深曜黑', background: '#070708', foreground: '#F9FAFB', accent: '#3B82F6' },
  { id: 'slate-dark', label: '午夜蓝灰', background: '#141821', foreground: '#F1F5F9', accent: '#3B82F6' },
  { id: 'graphite', label: '石墨灰', background: '#1F2128', foreground: '#FFFFFF', accent: '#2F71E3' },
  { id: 'nord-dark', label: '北欧冷灰', background: '#1B2028', foreground: '#ECEFF4', accent: '#5E81AC' },
  { id: 'forest-dark', label: '护眼墨绿', background: '#0E1715', foreground: '#E8F3EF', accent: '#22C55E' },
]

export const LIGHT_PRESETS: ThemePreset[] = [
  { id: 'default-light', label: '默认浅色', background: '#F6F7F9', foreground: '#111827', accent: '#2563EB' },
  { id: 'warm-paper', label: '暖纸白', background: '#FAF8F5', foreground: '#1F1D1A', accent: '#2563EB' },
  { id: 'cool-slate', label: '冷灰白', background: '#F1F5F9', foreground: '#0F172A', accent: '#2563EB' },
]

export const FONT_SIZE_OPTIONS = [11, 12, 13, 14, 15, 16, 17, 18] as const

/** 字号(px) 与 WebView2 缩放倍率的一一对应表（避免与 CSS 字号双重叠加） */
const FONT_SIZE_ZOOM: Record<number, number> = {
  11: 0.85,
  12: 0.92,
  13: 1.0,
  14: 1.07,
  15: 1.14,
  16: 1.2,
  17: 1.25,
  18: 1.3,
}

export const APPEARANCE_CHANGE_EVENT = 'pl:appearance-change'

export function fontSizeToZoom(fontSize: number): number {
  const clamped = Math.max(11, Math.min(18, Math.round(fontSize)))
  return FONT_SIZE_ZOOM[clamped] ?? 1.2
}

export function zoomToFontSize(zoom: number): number {
  let best: number = FONT_SIZE_OPTIONS[0]
  let bestDiff = Infinity
  for (const px of FONT_SIZE_OPTIONS) {
    const d = Math.abs((FONT_SIZE_ZOOM[px] ?? 1) - zoom)
    if (d < bestDiff) {
      bestDiff = d
      best = px
    }
  }
  return best
}

export const DEFAULT_APPEARANCE: AppearanceConfig = {
  theme: 'dark',
  contrast: 'default',
  uiStyle: 'refined',
  fontSize: 16,
  dark: {
    preset: DARK_PRESETS[0]!.id,
    background: DARK_PRESETS[0]!.background,
    foreground: DARK_PRESETS[0]!.foreground,
    accent: DARK_PRESETS[0]!.accent,
  },
  light: {
    preset: LIGHT_PRESETS[0]!.id,
    background: LIGHT_PRESETS[0]!.background,
    foreground: LIGHT_PRESETS[0]!.foreground,
    accent: LIGHT_PRESETS[0]!.accent,
  },
}

const STORAGE_KEY = 'pl.appearance'

export function normalizeHex(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const s = raw.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toUpperCase()
  }
  if (/^[0-9a-f]{6}$/i.test(s)) {
    return `#${s}`.toUpperCase()
  }
  return fallback
}

function hexToRgb(hex: string): [number, number, number] {
  const n = normalizeHex(hex, '#000000').slice(1)
  return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)]
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  return `#${[clamp(r), clamp(g), clamp(b)].map((x) => x.toString(16).padStart(2, '0')).join('')}`.toUpperCase()
}

function mixHex(a: string, b: string, ratioB: number): string {
  const [ar, ag, ab] = hexToRgb(a)
  const [br, bg, bb] = hexToRgb(b)
  const k = Math.max(0, Math.min(1, ratioB))
  return rgbToHex(ar + (br - ar) * k, ag + (bg - ag) * k, ab + (bb - ab) * k)
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export function resolveThemeKind(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return 'dark'
}

function coercePalette(raw: unknown, def: ThemePalette): ThemePalette {
  if (!raw || typeof raw !== 'object') return { ...def }
  const o = raw as Partial<ThemePalette>
  return {
    preset: typeof o.preset === 'string' && o.preset.trim() ? o.preset.trim() : def.preset,
    background: normalizeHex(o.background, def.background),
    foreground: normalizeHex(o.foreground, def.foreground),
    accent: normalizeHex(o.accent, def.accent),
  }
}

export function loadAppearance(): AppearanceConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const o = JSON.parse(raw) as Partial<AppearanceConfig>
      const theme: ThemeMode = o.theme === 'system' || o.theme === 'light' || o.theme === 'dark' ? o.theme : DEFAULT_APPEARANCE.theme
      const contrast: ContrastMode = o.contrast === 'strong' || o.contrast === 'default' ? o.contrast : DEFAULT_APPEARANCE.contrast
      const uiStyle: UiStyle = o.uiStyle === 'classic' || o.uiStyle === 'refined' ? o.uiStyle : DEFAULT_APPEARANCE.uiStyle
      const fontSize =
        typeof o.fontSize === 'number' && Number.isFinite(o.fontSize)
          ? Math.max(11, Math.min(18, Math.round(o.fontSize)))
          : DEFAULT_APPEARANCE.fontSize
      return {
        theme,
        contrast,
        uiStyle,
        fontSize,
        dark: coercePalette(o.dark, DEFAULT_APPEARANCE.dark),
        light: coercePalette(o.light, DEFAULT_APPEARANCE.light),
      }
    }
  } catch {
    /* 存储损坏时回落默认 */
  }
  // 首次迁移：若用户此前通过 Ctrl+滚轮保存过 pl.zoom，自动映射到对应字号保持手感一致
  let migratedFontSize = DEFAULT_APPEARANCE.fontSize
  try {
    const rawZoom = localStorage.getItem('pl.zoom')
    if (rawZoom && rawZoom.trim() !== '') {
      const z = Number(rawZoom)
      if (Number.isFinite(z)) migratedFontSize = zoomToFontSize(z)
    }
  } catch {
    /* ignore */
  }
  return {
    ...DEFAULT_APPEARANCE,
    fontSize: migratedFontSize,
    dark: { ...DEFAULT_APPEARANCE.dark },
    light: { ...DEFAULT_APPEARANCE.light },
  }
}

export function saveAppearance(cfg: AppearanceConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg))
    localStorage.setItem('pl.zoom', String(fontSizeToZoom(cfg.fontSize)))
  } catch {
    /* ignore */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(APPEARANCE_CHANGE_EVENT, { detail: cfg }))
  }
}

/** 步进调整字号（供 Ctrl+滚轮 / Ctrl+± / Ctrl+0 调用），与通用设置双向实时同步 */
export function stepAppearanceFontSize(deltaSteps: number | 'reset'): AppearanceConfig {
  const cur = loadAppearance()
  let nextSize = DEFAULT_APPEARANCE.fontSize
  if (deltaSteps !== 'reset') {
    const idx = FONT_SIZE_OPTIONS.indexOf(cur.fontSize as (typeof FONT_SIZE_OPTIONS)[number])
    const baseIdx = idx >= 0 ? idx : FONT_SIZE_OPTIONS.indexOf(DEFAULT_APPEARANCE.fontSize as (typeof FONT_SIZE_OPTIONS)[number])
    const nextIdx = Math.max(0, Math.min(FONT_SIZE_OPTIONS.length - 1, baseIdx + deltaSteps))
    nextSize = FONT_SIZE_OPTIONS[nextIdx]!
  }
  const next: AppearanceConfig = { ...cur, fontSize: nextSize }
  saveAppearance(next)
  applyAppearance(next)
  return next
}

export function applyAppearance(cfg: AppearanceConfig): void {
  const root = document.documentElement
  const s = root.style
  const kind = resolveThemeKind(cfg.theme)
  const palette = kind === 'light' ? cfg.light : cfg.dark
  const strong = cfg.contrast === 'strong'

  root.dataset.theme = kind
  root.dataset.contrast = cfg.contrast
  root.dataset.uiStyle = cfg.uiStyle
  s.colorScheme = kind
  // 桌面 WebView2 环境下由 ZoomFactor 统一缩放整个界面，CSS 基准保持 13px 防止双重放大；
  // 浏览器开发模式下回退为直接调整 --user-font-size
  const zoomed = setDeskZoom(fontSizeToZoom(cfg.fontSize))
  s.setProperty('--user-font-size', zoomed ? '13px' : `${cfg.fontSize}px`)
  s.removeProperty('font-size')

  const bg = palette.background
  const fg = palette.foreground
  const acc = palette.accent

  if (kind === 'dark') {
    // 基于背景色自动生成深色 5 级明度阶梯
    const liftTarget = '#FFFFFF'
    s.setProperty('--window', bg)
    s.setProperty('--title', mixHex(bg, liftTarget, 0.03))
    s.setProperty('--side', mixHex(bg, liftTarget, 0.03))
    s.setProperty('--card', mixHex(bg, liftTarget, 0.05))
    s.setProperty('--raised', mixHex(bg, liftTarget, 0.07))
    s.setProperty('--step', mixHex(bg, liftTarget, 0.09))
    s.setProperty('--popover', mixHex(bg, liftTarget, 0.08))
    s.setProperty('--sunken', mixHex(bg, '#000000', 0.25))
    s.setProperty('--panel', mixHex(bg, liftTarget, 0.08))
    s.setProperty('--text', fg)
    s.setProperty('--text-2', mixHex(fg, bg, strong ? 0.14 : 0.24))
    s.setProperty('--dim', mixHex(fg, bg, strong ? 0.3 : 0.44))
    s.setProperty('--muted', mixHex(fg, bg, strong ? 0.3 : 0.44))
    s.setProperty('--faint', mixHex(fg, bg, strong ? 0.42 : 0.56))
    s.setProperty('--fainter', mixHex(fg, bg, strong ? 0.52 : 0.64))
    s.setProperty('--divider', rgba('#FFFFFF', strong ? 0.14 : 0.06))
    s.setProperty('--border', rgba('#FFFFFF', strong ? 0.22 : 0.08))
    s.setProperty('--border-2', rgba('#FFFFFF', strong ? 0.34 : 0.15))
  } else {
    // 浅色主题 5 级表面阶梯
    s.setProperty('--window', bg)
    s.setProperty('--title', mixHex(bg, '#000000', 0.025))
    s.setProperty('--side', mixHex(bg, '#000000', 0.025))
    s.setProperty('--card', '#FFFFFF')
    s.setProperty('--raised', '#FFFFFF')
    s.setProperty('--step', mixHex(bg, '#000000', 0.04))
    s.setProperty('--popover', '#FFFFFF')
    s.setProperty('--sunken', mixHex(bg, '#000000', 0.045))
    s.setProperty('--panel', '#FFFFFF')
    s.setProperty('--text', fg)
    s.setProperty('--text-2', mixHex(fg, bg, strong ? 0.14 : 0.24))
    s.setProperty('--dim', mixHex(fg, bg, strong ? 0.32 : 0.46))
    s.setProperty('--muted', mixHex(fg, bg, strong ? 0.32 : 0.46))
    s.setProperty('--faint', mixHex(fg, bg, strong ? 0.42 : 0.56))
    s.setProperty('--fainter', mixHex(fg, bg, strong ? 0.52 : 0.64))
    s.setProperty('--divider', rgba('#000000', strong ? 0.16 : 0.08))
    s.setProperty('--border', rgba('#000000', strong ? 0.24 : 0.12))
    s.setProperty('--border-2', rgba('#000000', strong ? 0.36 : 0.2))
  }

  const [ar, ag, ab] = hexToRgb(acc)
  const accentLuma = 0.299 * ar + 0.587 * ag + 0.114 * ab
  s.setProperty('--blue', acc)
  s.setProperty('--blue-2', mixHex(acc, '#000000', 0.2))
  s.setProperty('--accent', acc)
  s.setProperty('--accent-fg', accentLuma > 175 ? '#0F172A' : '#FFFFFF')
}

let systemListenerBound = false

/** 启动时调用：读回已保存的外观配置并套用，同时监听系统深浅色切换 */
export function initAppearance(): AppearanceConfig {
  const cfg = loadAppearance()
  applyAppearance(cfg)
  if (!systemListenerBound && typeof window !== 'undefined' && window.matchMedia) {
    systemListenerBound = true
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', () => {
      const latest = loadAppearance()
      if (latest.theme === 'system') applyAppearance(latest)
    })
  }
  return cfg
}
