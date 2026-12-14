/**
 * 进程树终止工具：Windows 下 `child.kill()` 只杀直接子进程（cmd / powershell / node），
 * 孙进程仍握着 stdout/stderr 管道会导致 close 事件永远不来；统一按进程树强杀并安全忽略错误。
 */

import { spawn, type ChildProcess } from 'node:child_process'

export interface KillTreeOptions {
  /** POSIX 下 SIGTERM 后延迟强杀 SIGKILL 的毫秒数（0 或不传则不额外安排） */
  sigkillAfterMs?: number
  /** 兜底回调：即便进程树或句柄未释放，也在此毫秒后强行唤醒调用方 */
  onFallback?: () => void
  fallbackMs?: number
}

export function killProcessTree(child: ChildProcess, opts: KillTreeOptions = {}): void {
  const pid = child.pid
  if (process.platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => undefined)
      killer.unref?.()
    } catch {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }

  if (opts.sigkillAfterMs && opts.sigkillAfterMs > 0) {
    setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, opts.sigkillAfterMs).unref?.()
  }

  if (opts.onFallback) {
    setTimeout(opts.onFallback, opts.fallbackMs ?? 4000).unref?.()
  }
}
