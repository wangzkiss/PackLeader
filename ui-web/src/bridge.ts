/**
 * 与 host 的桥：
 *  - WebView2 里由 C# 壳转发（window.chrome.webview）；
 *  - 浏览器里用 ?bridge=ws://127.0.0.1:4399 连开发桥（ui-web/scripts/bridge.mjs）。
 * 两边协议一样：一行一个 JSON。
 */

type LineHandler = (line: string) => void

interface WebViewHost {
  addEventListener: (type: 'message', cb: (e: { data: unknown }) => void) => void
  postMessage: (msg: string) => void
  postMessageWithAdditionalObjects?: (msg: string, objs: unknown[]) => void
}

const handlers = new Set<LineHandler>()
const shellHandlers = new Set<(m: Record<string, unknown>) => void>()
let sender: ((line: string) => void) | null = null
let ready: Promise<void> = Promise.resolve()

let wsRef: WebSocket | null = null

const wv = (window as unknown as { chrome?: { webview?: WebViewHost } }).chrome?.webview

/** 解析浏览器模式下的 WebSocket 桥地址：优先 ?bridge=，其次 ?token= 自动连同源 /ws（pl serve 独立服务模式） */
function resolveBrowserWsUrl(): string | null {
  const qs = new URLSearchParams(location.search)
  const explicit = qs.get('bridge')
  if (explicit) return explicit
  const token = qs.get('token')
  if (token !== null || (location.protocol === 'http:' || location.protocol === 'https:')) {
    // 仅在存在 token 参数或非 vite dev 端口（或显式托管）时启用同源 /ws；vite 本地开发无 bridge 参数时仍提示连接开发桥
    if (token !== null) {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`
    }
  }
  return null
}

const browserWsUrl = wv ? null : resolveBrowserWsUrl()

if (wv) {
  wv.addEventListener('message', (e) => {
    const d = e.data as { t?: string; line?: string } | string
    if (typeof d === 'string') {
      for (const h of handlers) h(d)
    } else if (d && d.t === 'host' && typeof d.line === 'string') {
      for (const h of handlers) h(d.line)
    } else if (d && typeof d === 'object' && (d as { t?: string }).t !== 'host') {
      for (const h of shellHandlers) h(d as Record<string, unknown>)
    }
  })
  sender = (line) => wv.postMessage(line)
} else if (browserWsUrl) {
  ready = new Promise((resolve, reject) => {
    const ws = new WebSocket(browserWsUrl)
    wsRef = ws
    ws.onopen = () => {
      sender = (line) => ws.send(line)
      resolve()
    }
    ws.onerror = () => reject(new Error(`连不上服务桥 ${browserWsUrl}`))
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data)
      if (text.startsWith('{')) {
        try {
          const obj = JSON.parse(text) as Record<string, unknown>
          if (obj && typeof obj.t === 'string' && obj.cmd === undefined) {
            for (const h of shellHandlers) h(obj)
            return
          }
        } catch {
          /* 不是 JSON，按 host 行处理 */
        }
      }
      for (const h of handlers) h(text)
    }
  })
}

/** 浏览器开发模式下把壳消息发给开发桥（桥会自己处理或回传结果） */
function postShellMessage(msg: Record<string, unknown>): boolean {
  if (wv) {
    wv.postMessage(JSON.stringify(msg))
    return true
  }
  if (wsRef && wsRef.readyState === WebSocket.OPEN) {
    wsRef.send(JSON.stringify(msg))
    return true
  }
  return false
}

export const hasBridge = (): boolean => Boolean(wv) || Boolean(browserWsUrl)
export const hasWebView = (): boolean => Boolean(wv)

export function onHostLine(cb: LineHandler): () => void {
  handlers.add(cb)
  return () => {
    handlers.delete(cb)
  }
}

export async function sendCmd(cmd: Record<string, unknown>): Promise<void> {
  await ready
  if (!sender) {
    console.warn('[bridge] 没有可用通道（不是 WebView2 且没带 ?bridge=）', cmd)
    return
  }
  sender(JSON.stringify(cmd))
}

export function onShellMessage(cb: (m: Record<string, unknown>) => void): () => void {
  shellHandlers.add(cb)
  return () => {
    shellHandlers.delete(cb)
  }
}

/** 窗口控制（无边框壳） */
export function windowAction(action: 'minimize' | 'maximize' | 'close'): void {
  wv?.postMessage(JSON.stringify({ t: 'window', action }))
}

export type ResizeEdge = 'left' | 'right' | 'top' | 'bottom' | 'topleft' | 'topright' | 'bottomleft' | 'bottomright'

/** 触发无边框窗口原生 Win32 边缘拖拽缩放 */
export function windowResize(edge: ResizeEdge): void {
  wv?.postMessage(JSON.stringify({ t: 'window', action: 'resize', edge }))
}

/** 设置桌面壳 WebView2 缩放倍率（范围由壳与前端双重限制在 [0.85, 1.30]） */
export function setDeskZoom(factor: number): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'zoom', factor }))
  return true
}

export interface MiniPlayerPayload {
  visible: boolean
  status?: string
  lyric?: string
  /** 智能断句后的当前段歌词短句列表 */
  lyricLines?: string[]
  /** 当前正在朗读的短句索引（0-based） */
  lyricLineIdx?: number
  /** 当前短句内朗读视觉进度（0 ~ 1，用于桌面歌词卡拉 OK 逐字平滑变色） */
  lyricLineProgress?: number
  /** 当前整段朗读加权进度（0 ~ 1，供桌面歌词按窗口宽度与字号动态排满多行） */
  lyricParaProgress?: number
  playing?: boolean
  loading?: boolean
  canPrev?: boolean
  canNext?: boolean
  progress?: number
  rate?: number
}

/** 同步桌面级原生悬浮迷你播放窗（仅 WebView2 桌面壳生效，可跨屏全桌面任意拖拽） */
export function syncMiniPlayer(state: MiniPlayerPayload): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'mini-player', ...state }))
  return true
}

/** 原生目录选择框；壳会用 {t:'folder', path} 回传 */
export function pickFolder(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-folder' }))
}

/**
 * 让壳读本地图片成 base64（虚拟站点访问不到任意路径）；浏览器开发模式下由 bridge.mjs 代读。
 * 桥还没连上时等 ready 再发，否则首屏的历史图片请求会丢掉且不会被重试。
 */
export function requestFile(path: string, id: string): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'read-file', path, id }))
    return
  }
  void ready
    .then(() => {
      postShellMessage({ t: 'read-file', path, id })
    })
    .catch(() => {
      /* 桥连不上时静默：缩略图保持占位 */
    })
}

/** 打开系统文件选择框（壳实现并把路径用 {t:'files'} 发回来）；可传 dir 指定初始目录 */
export function pickFiles(dir?: string): void {
  wv?.postMessage(JSON.stringify(dir ? { t: 'pick-files', dir } : { t: 'pick-files' }))
}

/** 打开系统图片选择框（只筛图片扩展名，壳用 {t:'files'} 发回来）；可传 dir 指定初始目录 */
export function pickImages(dir?: string): void {
  wv?.postMessage(JSON.stringify(dir ? { t: 'pick-images', dir } : { t: 'pick-images' }))
}

/** 打开知识库文档选择框（只筛 md/markdown/txt，壳用 {t:'kb-files'} 发回来） */
export function pickKnowledge(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-kb' }))
}

/** 打开系统 TXT 小说选择框（壳用 {t:'txt-picked', path} 发回来） */
export function pickTxtBook(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-txt' }))
}

/** 注册每用户 .md / .txt 文件关联（HKCU，无需管理员） */
export function registerFileAssoc(): void {
  wv?.postMessage(JSON.stringify({ t: 'register-file-assoc' }))
}

/** 打开 Windows 系统「默认应用」设置页 */
export function openDefaultAppsSettings(): void {
  wv?.postMessage(JSON.stringify({ t: 'open-default-apps' }))
}

/** 让壳把剪贴板里的图片存成临时文件，再走 {t:'files'} */
export function pasteImage(): void {
  wv?.postMessage(JSON.stringify({ t: 'paste-image' }))
}

/** 把拖进来的 File 交给壳取绝对路径；不支持时返回 false，调用方回退到文件选择框 */
export function sendFiles(files: File[]): boolean {
  if (!wv || typeof wv.postMessageWithAdditionalObjects !== 'function') return false
  try {
    wv.postMessageWithAdditionalObjects(JSON.stringify({ t: 'files' }), files)
    return true
  } catch {
    return false
  }
}

/** 每秒一帧统计：壳用它判断界面是否在持续重绘（空转时 fps 应接近 0） */
export function reportPerf(fps: number, jank: number): void {
  if (wv) wv.postMessage(JSON.stringify({ t: 'perf', fps, jank }))
}

/** 上报前端卡顿、JS 异常、React 渲染崩溃等诊断日志（桌面壳落盘 ui-YYYYMMDD.jsonl，浏览器模式走 host ui-log） */
export function reportUiLog(level: 'warn' | 'error' | 'fatal', name: string, data: Record<string, unknown> = {}): void {
  const payload = { t: 'ui-log', level, name, ts: Date.now(), ...data }
  if (wv) {
    try {
      wv.postMessage(JSON.stringify(payload))
    } catch {
      /* ignore */
    }
    return
  }
  void sendCmd({ cmd: 'ui-log', level, name, data }).catch(() => {})
}

/** 首帧后告诉壳一声：启动时间轴以「React 画出来」为终点（仅 WebView2 有意义） */
export function notifyWebReady(): void {
  if (wv) wv.postMessage(JSON.stringify({ t: 'web-ready' }))
}

export interface WebPluginLaunchSpec {
  id: string
  name: string
  url: string
  mobile: boolean
  width?: number
  height?: number
}

/** 在桌面壳打开或切换独立悬浮 WebView2 网页小插件（非 WebView2 时回退到浏览器小窗） */
export function openWebPlugin(spec: WebPluginLaunchSpec, action: 'toggle' | 'open' = 'toggle'): void {
  if (wv) {
    wv.postMessage(
      JSON.stringify({
        t: 'web-plugin',
        action,
        id: spec.id,
        name: spec.name,
        url: spec.url,
        mobile: spec.mobile,
        width: spec.width ?? (spec.mobile ? 390 : 960),
        height: spec.height ?? (spec.mobile ? 760 : 680),
      }),
    )
    return
  }
  const w = spec.width ?? (spec.mobile ? 390 : 960)
  const h = spec.height ?? (spec.mobile ? 760 : 680)
  window.open(spec.url, `pl_web_plugin_${spec.id}`, `width=${w},height=${h},resizable=yes,scrollbars=yes`)
}

/** 隐藏或销毁指定悬浮网页小插件窗口 */
export function closeWebPlugin(id: string, destroy = false): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'web-plugin', action: 'close', id, destroy }))
  }
}

/** 主动向桌面壳查询当前已展开的网页小插件 id 列表 */
export function queryWebPluginState(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'web-plugin', action: 'query' }))
  }
}

/** 清理悬浮网页插件的 WebView2 缓存（可选是否同时清理登录态 Cookie / 本地存储） */
export function clearWebPluginCache(includeCookies = false): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'web-plugin', action: 'clear-cache', includeCookies }))
  return true
}

export interface DetachedViewerPayload {
  cwd: string
  file: unknown
  highlight?: { start: number; end: number } | null
}

/** 在桌面壳中打开或同步独立可移动文件查看窗口（返回 true 表示已由原生窗口接管） */
export function openDetachedViewer(payload: DetachedViewerPayload): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'detached-viewer', action: 'open', ...payload }))
  return true
}

/** 关闭独立文件查看窗口 */
export function closeDetachedViewer(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'detached-viewer', action: 'close' }))
  }
}

/** 独立文件查看窗口向桌面壳发送控制消息 */
export function postViewerShellMsg(msg: Record<string, unknown>): void {
  if (wv) {
    wv.postMessage(JSON.stringify(msg))
  }
}

/** 在桌面壳中打开或恢复独立可移动的「数据补数预览工作台」窗口（返回 true 表示已由原生窗口接管） */
export function openDetachedDataRepair(): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'data-repair-window', action: 'open' }))
  return true
}

/** 关闭独立「数据补数预览工作台」窗口 */
export function closeDetachedDataRepair(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'data-repair-window', action: 'close' }))
  }
}

/** 独立「数据补数预览工作台」窗口向桌面壳发送控制消息 */
export function postDataRepairShellMsg(msg: Record<string, unknown>): void {
  if (wv) {
    wv.postMessage(JSON.stringify(msg))
  }
}

/** 打开或激活独立「网络代理」可移动窗口（返回 true 表示已由桌面壳独立窗口接管） */
export function openDetachedProxyWindow(): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'proxy-window', action: 'open' }))
  return true
}

/** 关闭/隐藏独立「网络代理」窗口 */
export function closeDetachedProxyWindow(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'proxy-window', action: 'close' }))
  }
}

/** 独立「网络代理」窗口向桌面壳发送控制消息（ready / drag / resize / pin / close） */
export function postProxyWindowShellMsg(msg: Record<string, unknown>): void {
  if (wv) {
    wv.postMessage(JSON.stringify(msg))
  }
}

export interface LastPlaybackRecord {
  kind: 'book' | 'novel'
  bookId?: string
  novelDir?: string
  bookTitle: string
  chapterNum: number
  chapterTitle: string
  paraIdx: number
  totalParas: number
  rate?: number
  voiceId?: string
  playing?: boolean
  paused?: boolean
  loading?: boolean
  autoNext?: boolean
  sleepMode?: 'off' | 'chapter' | '15' | '30' | '60'
  sleepEndAt?: number
  updatedAt: number
}

export interface StandalonePlayerHandoff extends LastPlaybackRecord {
  voiceEngine: 'cloud' | 'edge' | 'sapi'
  paragraphs: string[]
  voiceOptions?: string[]
  autoNext?: boolean
  sleepMode?: 'off' | 'chapter' | '15' | '30' | '60'
  sleepEndAt?: number
  startInTray?: boolean
  showLyric?: boolean
}

/** 持久化上次播放位置到桌面壳本地文件（与独立托盘播放器共享） */
export function saveLastPlaybackShell(rec: LastPlaybackRecord): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'player-progress-save', ...rec }))
  }
}

/** 查询桌面壳本地保存的最新播放位置（含独立播放器在主程序关闭期间推进的进度） */
export function queryLastPlaybackShell(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'player-progress-query' }))
  }
}

/** 把当前朗读会话移交给独立进程 PackLeaderPlayer.exe（隐藏到托盘，主程序关闭仍持续播放） */
export function handoffStandalonePlayer(payload: StandalonePlayerHandoff): boolean {
  if (!wv) return false
  wv.postMessage(JSON.stringify({ t: 'player-handoff', ...payload }))
  return true
}

/** 通知独立播放器停止（主程序重新接管朗读时调用，避免双声道重叠） */
export function stopStandalonePlayer(): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'player-stop' }))
  }
}

/** 向运行中的独立播放器发送即时控制指令（toggle / pause / resume / prev / next / rate:1.2 / hide / show） */
export function sendStandalonePlayerCmd(cmd: string): void {
  if (wv) {
    wv.postMessage(JSON.stringify({ t: 'player-cmd', cmd }))
  }
}