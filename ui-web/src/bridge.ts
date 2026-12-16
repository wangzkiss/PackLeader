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

const wv = (window as unknown as { chrome?: { webview?: WebViewHost } }).chrome?.webview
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
} else {
  const url = new URLSearchParams(location.search).get('bridge')
  if (url) {
    ready = new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      ws.onopen = () => {
        sender = (line) => ws.send(line)
        resolve()
      }
      ws.onerror = () => reject(new Error(`连不上开发桥 ${url}`))
      ws.onmessage = (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : String(ev.data)
        for (const h of handlers) h(text)
      }
    })
  }
}

export const hasBridge = (): boolean => Boolean(wv) || Boolean(new URLSearchParams(location.search).get('bridge'))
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

/** 原生目录选择框；壳会用 {t:'folder', path} 回传 */
export function pickFolder(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-folder' }))
}

/** 让壳读本地图片成 base64（虚拟站点访问不到任意路径） */
export function requestFile(path: string, id: string): void {
  wv?.postMessage(JSON.stringify({ t: 'read-file', path, id }))
}

/** 打开系统文件选择框（壳实现并把路径用 {t:'files'} 发回来） */
export function pickFiles(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-files' }))
}

/** 打开系统图片选择框（只筛图片扩展名，壳用 {t:'files'} 发回来） */
export function pickImages(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-images' }))
}

/** 打开知识库文档选择框（只筛 md/markdown/txt，壳用 {t:'kb-files'} 发回来） */
export function pickKnowledge(): void {
  wv?.postMessage(JSON.stringify({ t: 'pick-kb' }))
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

/** 首帧后告诉壳一声：启动时间轴以「React 画出来」为终点（仅 WebView2 有意义） */
export function notifyWebReady(): void {
  if (wv) wv.postMessage(JSON.stringify({ t: 'web-ready' }))
}