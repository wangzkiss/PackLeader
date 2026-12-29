/**
 * PackLeader 全局快捷键配置模型：
 *   - 统一定义所有可自定义快捷键（对话、界面面板、阅读与字号）
 *   - 仅持久化用户修改/禁用的覆盖项到 localStorage，升级新增默认项不丢失
 *   - 通过 `pl:shortcuts-changed` 事件与 App.tsx 实时双向同步
 */

export type ShortcutId =
  | 'new-chat'
  | 'focus-composer'
  | 'search-sessions'
  | 'stop-run'
  | 'toggle-viewer'
  | 'open-settings'
  | 'open-general'
  | 'open-skills'
  | 'open-proxy'
  | 'open-memory'
  | 'open-usage'
  | 'open-schedules'
  | 'open-txt-reader'
  | 'open-novel'
  | 'font-increase'
  | 'font-decrease'
  | 'font-reset'

export type ShortcutGroup = 'chat' | 'panel' | 'view'

export interface ShortcutDef {
  id: ShortcutId
  group: ShortcutGroup
  label: string
  desc: string
  defaultCombo: string
}

export const SHORTCUT_GROUPS: Array<{ id: ShortcutGroup; title: string }> = [
  { id: 'chat', title: '对话与输入' },
  { id: 'panel', title: '界面与功能面板' },
  { id: 'view', title: '阅读与界面字号' },
]

export const SHORTCUT_DEFS: ShortcutDef[] = [
  {
    id: 'new-chat',
    group: 'chat',
    label: '新建对话',
    desc: '立即开启一个全新会话',
    defaultCombo: 'Ctrl+N',
  },
  {
    id: 'focus-composer',
    group: 'chat',
    label: '聚焦输入框',
    desc: '快速将光标定位到底部对话输入框',
    defaultCombo: 'Ctrl+L',
  },
  {
    id: 'search-sessions',
    group: 'chat',
    label: '搜索历史会话',
    desc: '聚焦左侧会话列表搜索框',
    defaultCombo: 'Ctrl+Shift+F',
  },
  {
    id: 'stop-run',
    group: 'chat',
    label: '中止当前生成',
    desc: '停止正在执行的回答或工具调用（Esc 同样可用）',
    defaultCombo: 'Ctrl+Shift+X',
  },
  {
    id: 'toggle-viewer',
    group: 'panel',
    label: '开关右侧文件目录',
    desc: '展开或收起右侧文件目录与代码/Markdown 查看器',
    defaultCombo: 'Ctrl+B',
  },
  {
    id: 'open-settings',
    group: 'panel',
    label: '模型与供应商设置',
    desc: '打开或关闭模型、API Key 与 CLI 配置面板',
    defaultCombo: 'Ctrl+,',
  },
  {
    id: 'open-general',
    group: 'panel',
    label: '通用设置',
    desc: '打开或关闭外观主题、字体、悬浮插件与快捷键设置',
    defaultCombo: 'Ctrl+Shift+,',
  },
  {
    id: 'open-skills',
    group: 'panel',
    label: '技能插件与 MCP',
    desc: '打开或关闭内置技能插件、知识库与 MCP 服务器面板',
    defaultCombo: 'Ctrl+Shift+K',
  },
  {
    id: 'open-proxy',
    group: 'panel',
    label: '网络代理面板',
    desc: '打开或关闭 Mihomo 网络代理管理面板',
    defaultCombo: 'Ctrl+Shift+P',
  },
  {
    id: 'open-memory',
    group: 'panel',
    label: '长期记忆面板',
    desc: '打开或关闭项目与全局偏好记忆管理面板',
    defaultCombo: 'Ctrl+Shift+M',
  },
  {
    id: 'open-usage',
    group: 'panel',
    label: '用量统计面板',
    desc: '打开或关闭 Token 消耗与费用统计面板',
    defaultCombo: 'Ctrl+Shift+U',
  },
  {
    id: 'open-schedules',
    group: 'panel',
    label: '定时任务视图',
    desc: '切换定时自动化任务管理界面',
    defaultCombo: 'Ctrl+Shift+T',
  },
  {
    id: 'open-novel',
    group: 'view',
    label: '创作与阅读中心',
    desc: '打开或关闭写作看板、TXT/文章书架、语音朗读与云同步面板',
    defaultCombo: 'Ctrl+Shift+O',
  },
  {
    id: 'open-txt-reader',
    group: 'view',
    label: '创作与阅读中心（备用键）',
    desc: '已与创作与阅读中心合并，按下同样打开统一阅读与写作面板',
    defaultCombo: 'Ctrl+Shift+R',
  },
  {
    id: 'font-increase',
    group: 'view',
    label: '放大界面字号',
    desc: '增大全局界面字号（同时支持 Ctrl + 滚轮上滚）',
    defaultCombo: 'Ctrl+=',
  },
  {
    id: 'font-decrease',
    group: 'view',
    label: '缩小界面字号',
    desc: '减小全局界面字号（同时支持 Ctrl + 滚轮下滚）',
    defaultCombo: 'Ctrl+-',
  },
  {
    id: 'font-reset',
    group: 'view',
    label: '重置界面字号',
    desc: '恢复默认 100% 界面字号',
    defaultCombo: 'Ctrl+0',
  },
]

export type ShortcutMap = Record<ShortcutId, string>

export const SHORTCUTS_CHANGE_EVENT = 'pl:shortcuts-changed'
const STORAGE_KEY = 'pl.shortcuts.v1'

export function getDefaultShortcuts(): ShortcutMap {
  const out = {} as ShortcutMap
  for (const def of SHORTCUT_DEFS) {
    out[def.id] = def.defaultCombo
  }
  return out
}

export function loadShortcuts(): ShortcutMap {
  const map = getDefaultShortcuts()
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return map
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return map
    for (const def of SHORTCUT_DEFS) {
      const v = parsed[def.id]
      if (typeof v === 'string') {
        map[def.id] = v.trim()
      }
    }
  } catch {
    /* ignore */
  }
  return map
}

export function saveShortcuts(next: ShortcutMap): void {
  const overrides: Record<string, string> = {}
  for (const def of SHORTCUT_DEFS) {
    const val = (next[def.id] ?? def.defaultCombo).trim()
    if (val !== def.defaultCombo) {
      overrides[def.id] = val
    }
  }
  try {
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(STORAGE_KEY)
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides))
    }
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGE_EVENT, { detail: next }))
}

export function resetAllShortcuts(): ShortcutMap {
  const defaults = getDefaultShortcuts()
  saveShortcuts(defaults)
  return defaults
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS'])

/** 从 KeyboardEvent 提取规范化的主按键名（屏蔽 Shift 对标点符号的影响） */
function normalizeEventKey(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null
  const code = e.code || ''
  if (/^Key([A-Z])$/.test(code)) return code.slice(3)
  if (/^Digit([0-9])$/.test(code)) return code.slice(5)
  if (/^Numpad([0-9])$/.test(code)) return code.slice(6)
  if (/^F([1-9]|1[0-2])$/.test(code)) return code
  if (code === 'Comma') return ','
  if (code === 'Period') return '.'
  if (code === 'Slash') return '/'
  if (code === 'Backslash') return '\\'
  if (code === 'Semicolon') return ';'
  if (code === 'Quote') return "'"
  if (code === 'BracketLeft') return '['
  if (code === 'BracketRight') return ']'
  if (code === 'Minus' || code === 'NumpadSubtract') return '-'
  if (code === 'Equal' || code === 'NumpadAdd') return '='
  if (code === 'Backquote') return '`'
  if (code === 'Space') return 'Space'
  if (code === 'Enter' || code === 'NumpadEnter') return 'Enter'
  if (code === 'Tab') return 'Tab'
  if (code === 'ArrowUp') return 'Up'
  if (code === 'ArrowDown') return 'Down'
  if (code === 'ArrowLeft') return 'Left'
  if (code === 'ArrowRight') return 'Right'
  if (e.key === '+' || e.key === '=') return '='
  if (e.key === '-' || e.key === '_') return '-'
  if (e.key.length === 1 && !/\s/.test(e.key)) return e.key.toUpperCase()
  return null
}

/**
 * 将用户按下的键盘事件转换为标准快捷键字符串（如 `Ctrl+Shift+P`）。
 * 要求：非功能键（F1~F12）必须包含 Ctrl 或 Alt 修饰键，防止误绑单键影响正常打字。
 */
export function eventToShortcutCombo(e: KeyboardEvent): { combo: string } | { error: string } | null {
  if (MODIFIER_KEYS.has(e.key)) return null
  const mainKey = normalizeEventKey(e)
  if (!mainKey) return { error: '暂不支持将该按键设为快捷键' }

  const isFnKey = /^F([1-9]|1[0-2])$/.test(mainKey)
  const hasCtrl = e.ctrlKey || e.metaKey
  const hasAlt = e.altKey
  const hasShift = e.shiftKey

  if (!isFnKey && !hasCtrl && !hasAlt) {
    return { error: '请搭配 Ctrl 或 Alt 组合键使用（功能键 F1~F12 可单独绑定）' }
  }

  const parts: string[] = []
  if (hasCtrl) parts.push('Ctrl')
  if (hasAlt) parts.push('Alt')
  if (hasShift) parts.push('Shift')
  parts.push(mainKey)
  return { combo: parts.join('+') }
}

/** 判断 KeyboardEvent 是否匹配指定快捷键组合 */
export function matchesShortcut(e: KeyboardEvent, combo: string): boolean {
  const clean = combo.trim()
  if (!clean) return false
  const parts = clean.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return false

  let wantCtrl = false
  let wantAlt = false
  let wantShift = false
  let wantKey = ''

  for (const p of parts) {
    const low = p.toLowerCase()
    if (low === 'ctrl' || low === 'cmd' || low === 'meta') wantCtrl = true
    else if (low === 'alt') wantAlt = true
    else if (low === 'shift') wantShift = true
    else wantKey = p
  }
  if (!wantKey) return false

  const hasCtrl = e.ctrlKey || e.metaKey
  if (hasCtrl !== wantCtrl || e.altKey !== wantAlt || e.shiftKey !== wantShift) return false

  const actualKey = normalizeEventKey(e)
  if (!actualKey) return false
  return actualKey.toLowerCase() === wantKey.toLowerCase()
}

/** 将 `Ctrl+Shift+P` 拆分为用于渲染 `<kbd>` 的键帽数组 */
export function formatShortcutKeys(combo: string): string[] {
  const clean = combo.trim()
  if (!clean) return []
  return clean.split('+').map((p) => {
    const t = p.trim()
    if (t === '=') return '+'
    return t
  })
}
