export interface WebPluginItem {
  id: string
  name: string
  url: string
  /** 是否使用移动端 User-Agent 与竖屏默认尺寸 */
  mobile: boolean
  width?: number
  height?: number
}

const STORAGE_KEY = 'packleader.webPlugins.v1'

export const DEFAULT_WEB_PLUGINS: WebPluginItem[] = [
  {
    id: 'stock-board',
    name: '行情看板',
    url: 'https://stock.lgq-vi.com/',
    mobile: true,
    width: 390,
    height: 760,
  },
]

export function normalizePluginUrl(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  return `https://${s}`
}

export function loadWebPlugins(): WebPluginItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_WEB_PLUGINS.map((p) => ({ ...p }))
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return DEFAULT_WEB_PLUGINS.map((p) => ({ ...p }))
    const items: WebPluginItem[] = []
    for (const x of parsed) {
      if (!x || typeof x !== 'object') continue
      const o = x as Record<string, unknown>
      const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : ''
      const url = typeof o.url === 'string' ? normalizePluginUrl(o.url) : ''
      if (!id || !url) continue
      const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : url
      const mobile = o.mobile !== false
      const width = typeof o.width === 'number' && o.width >= 280 && o.width <= 1400 ? Math.round(o.width) : mobile ? 390 : 960
      const height = typeof o.height === 'number' && o.height >= 360 && o.height <= 1200 ? Math.round(o.height) : mobile ? 760 : 680
      items.push({ id, name, url, mobile, width, height })
    }
    return items
  } catch {
    return DEFAULT_WEB_PLUGINS.map((p) => ({ ...p }))
  }
}

export function saveWebPlugins(items: WebPluginItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
  } catch {
    /* ignore quota errors */
  }
}

export function makePluginId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20)
  return `wp-${slug || 'site'}-${Date.now().toString(36)}`
}
