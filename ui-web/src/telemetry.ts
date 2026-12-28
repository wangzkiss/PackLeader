/**
 * 前端稳定性与卡顿遥测：
 *   1. 全局 JS 运行时错误（window.onerror）与资源加载失败
 *   2. 未捕获的 Promise 拒绝（unhandledrejection）
 *   3. 浏览器长任务（PerformanceObserver longtask >= 150ms）
 *   4. 主线程掉帧 / 界面卡顿（rAF 帧间隔 >= 250ms，过滤切后台/休眠唤醒）
 *
 * 所有事件经 bridge.reportUiLog 落盘到 <logsDir>/ui-YYYYMMDD.jsonl，
 * 内置节流与单条长度裁剪，避免刷盘或影响主线程性能。
 */

import { reportUiLog } from './bridge'

const clip = (s: unknown, max = 1600): string => {
  const str = typeof s === 'string' ? s : s instanceof Error ? (s.stack || s.message) : String(s ?? '')
  return str.length > max ? `${str.slice(0, max)}…` : str
}

function heapMb(): number | undefined {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
  if (!mem || typeof mem.usedJSHeapSize !== 'number') return undefined
  return Math.round(mem.usedJSHeapSize / (1024 * 1024))
}

let initialized = false

export function initUiTelemetry(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true

  // 1) JS 运行时异常 & 资源加载错误
  let lastErrAt = 0
  let lastErrSig = ''
  window.addEventListener(
    'error',
    (ev: Event) => {
      const now = Date.now()
      if (ev instanceof ErrorEvent) {
        // Chromium / WebView2 布局变化时的良性提示，不应作为 JS 运行时异常刷盘
        if (/^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/i.test(ev.message || '')) {
          return
        }
        const sig = `${ev.message}|${ev.filename}|${ev.lineno}`
        if (sig === lastErrSig && now - lastErrAt < 2000) return
        lastErrSig = sig
        lastErrAt = now
        reportUiLog('error', 'ui-error', {
          message: clip(ev.message, 400),
          source: clip(ev.filename, 240),
          line: ev.lineno || 0,
          col: ev.colno || 0,
          stack: clip(ev.error instanceof Error ? ev.error.stack : '', 1500),
          heap_mb: heapMb(),
        })
      } else {
        const target = ev.target as HTMLElement | null
        const tag = target?.tagName?.toLowerCase()
        if (!tag || (tag !== 'script' && tag !== 'link' && tag !== 'img')) return
        const src = (target as HTMLImageElement).src || (target as HTMLLinkElement).href || ''
        if (!src || src.startsWith('data:')) return
        reportUiLog('warn', 'ui-resource-error', { tag, src: clip(src, 300) })
      }
    },
    true,
  )

  // 2) 未捕获 Promise 异常
  let lastRejAt = 0
  let lastRejSig = ''
  window.addEventListener('unhandledrejection', (ev) => {
    const now = Date.now()
    const reason = ev.reason
    const message = reason instanceof Error ? reason.message : clip(reason, 400)
    const stack = reason instanceof Error ? clip(reason.stack, 1500) : ''
    if (message === lastRejSig && now - lastRejAt < 2000) return
    lastRejSig = message
    lastRejAt = now
    reportUiLog('error', 'ui-rejection', {
      message,
      ...(stack ? { stack } : {}),
      heap_mb: heapMb(),
    })
  })

  // 3) 浏览器 LongTask 监控（主线程单次阻塞 >= 150ms）
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      let lastLongAt = 0
      const obs = new PerformanceObserver((list) => {
        if (document.hidden) return
        const now = Date.now()
        for (const entry of list.getEntries()) {
          const dur = Math.round(entry.duration)
          if (dur < 150) continue
          // 普通长任务（150~499ms）最多 1.5s 记一次；严重卡顿（>=500ms）必记
          if (dur < 500 && now - lastLongAt < 1500) continue
          lastLongAt = now
          reportUiLog(dur >= 500 ? 'error' : 'warn', 'ui-longtask', {
            dur_ms: dur,
            entry_name: entry.name,
            heap_mb: heapMb(),
          })
        }
      })
      obs.observe({ entryTypes: ['longtask'] })
    } catch {
      /* 浏览器不支持 longtask 时静默 */
    }
  }

  // 4) rAF 帧间隔卡顿检测（可见状态下 >250ms 视为明显卡顿；切后台/托盘/失焦恢复首帧跳过，避免假阳性）
  let prevFrame = performance.now()
  let lastJankAt = 0
  let skipNextFrame = false
  const resetFrameClock = () => {
    prevFrame = performance.now()
    skipNextFrame = true
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resetFrameClock()
  })
  window.addEventListener('focus', resetFrameClock)
  window.addEventListener('blur', resetFrameClock)
  const tick = (now: number) => {
    const gap = now - prevFrame
    prevFrame = now
    if (skipNextFrame) {
      skipNextFrame = false
    } else if (!document.hidden && document.hasFocus() && gap >= 250 && gap < 15_000) {
      const wall = Date.now()
      if (gap >= 800 || wall - lastJankAt >= 2000) {
        lastJankAt = wall
        reportUiLog(gap >= 800 ? 'error' : 'warn', 'ui-jank', {
          gap_ms: Math.round(gap),
          heap_mb: heapMb(),
        })
      }
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}
