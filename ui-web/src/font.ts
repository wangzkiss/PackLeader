/**
 * 界面字体配置（存在 localStorage，按机器生效，和 pl.zoom 一样不写 config.json）。
 * 通过 CSS 变量 --font-sans / --font-mono 作用到整页，见 styles.css :root。
 */
export interface FontConfig {
  /** 西文字体；空串 = 用内置默认 */
  en: string
  /** 中文字体；空串 = 用内置默认 */
  zh: string
  /** 代码/路径等宽字体；空串 = 用内置默认 */
  mono: string
}

export const DEFAULT_FONTS: FontConfig = {
  en: 'Segoe UI Variable Text',
  zh: 'Microsoft YaHei UI',
  mono: 'Cascadia Mono',
}

const KEY = 'pl.fonts'

/** 字体名会被拼进 CSS 栈，去掉可能破坏样式表声明的字符 */
export const cleanFontName = (raw: unknown): string =>
  typeof raw === 'string' ? raw.trim().replace(/["'\\;{}<>]/g, '').slice(0, 80) : ''

const quote = (name: string): string => {
  const clean = cleanFontName(name)
  if (!clean) return ''
  // 通用族（sans-serif 等）不加引号，其余一律带引号
  return /^(sans-serif|serif|monospace|system-ui|ui-monospace|cursive|fantasy)$/i.test(clean) ? clean : `"${clean}"`
}

export function loadFonts(): FontConfig {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const o = JSON.parse(raw) as Partial<FontConfig>
      return { en: cleanFontName(o.en), zh: cleanFontName(o.zh), mono: cleanFontName(o.mono) }
    }
  } catch {
    /* 存储坏了就当没配过 */
  }
  return { ...DEFAULT_FONTS }
}

export function saveFonts(cfg: FontConfig): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ en: cleanFontName(cfg.en), zh: cleanFontName(cfg.zh), mono: cleanFontName(cfg.mono) }))
  } catch {
    /* 存储不可用时只是不持久化 */
  }
}

export function fontStacks(cfg: FontConfig): { sans: string; mono: string } {
  const en = cfg.en.trim() || DEFAULT_FONTS.en
  const zh = cfg.zh.trim() || DEFAULT_FONTS.zh
  const mono = cfg.mono.trim() || DEFAULT_FONTS.mono
  const sansParts = [quote(en), quote(zh), '"Segoe UI"', 'system-ui', '"PingFang SC"', '"Noto Sans SC"', 'sans-serif']
    .filter((x): x is string => Boolean(x) && x !== '""')
    .filter((x, i, arr) => arr.indexOf(x) === i)
  const monoParts = [quote(mono), '"Cascadia Mono"', 'Consolas', '"Courier New"', 'monospace']
    .filter((x): x is string => Boolean(x) && x !== '""')
    .filter((x, i, arr) => arr.indexOf(x) === i)
  return { sans: sansParts.join(', '), mono: monoParts.join(', ') }
}

export function applyFonts(cfg: FontConfig): void {
  const s = document.documentElement.style
  const { sans, mono } = fontStacks(cfg)
  s.setProperty('--font-sans', sans)
  s.setProperty('--font-mono', mono)
}

/** 启动时调用：读回已保存的字体并套用 */
export function initFonts(): FontConfig {
  const cfg = loadFonts()
  applyFonts(cfg)
  return cfg
}
