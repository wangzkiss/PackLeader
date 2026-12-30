/**
 * Host 自动更新控制器（update-check / update-download / update-install / update-config）。
 */

import { saveSettings, updateSettingsOf, type Settings } from '../../core/settings.ts'
import {
  checkForUpdate,
  downloadUpdate,
  launchInstaller,
  readLocalBuildMeta,
  type DownloadProgress,
  type UpdateManifest,
  type UpdateMode,
} from '../../core/updater.ts'
import { APP_VERSION } from '../../core/version.ts'
import type { SendEvent } from '../protocol.ts'

export interface HostUpdateState {
  currentVersion: string
  currentBuildHash?: string
  currentCommit?: string
  updateReason?: 'version' | 'content'
  feedUrl: string
  mode: UpdateMode
  status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'ready' | 'installing' | 'error'
  latest: UpdateManifest | null
  downloadedPath: string
  progress: DownloadProgress | null
  error: string
  checkedAt: number
}

export interface UpdateController {
  readonly state: HostUpdateState
  pushState(): void
  check(manual?: boolean): Promise<void>
  download(): Promise<void>
  handleCommand(cmd: Record<string, unknown>): Promise<boolean>
}

export function createUpdateController(opts: {
  dataDir: string
  saved: Settings
  send: SendEvent
  isReady: () => boolean
}): UpdateController {
  const { dataDir, saved, send, isReady } = opts
  const initUpd = updateSettingsOf(saved)
  const localBuild = readLocalBuildMeta()
  const state: HostUpdateState = {
    currentVersion: APP_VERSION,
    ...(localBuild.buildHash ? { currentBuildHash: localBuild.buildHash } : {}),
    ...(localBuild.commit ? { currentCommit: localBuild.commit } : {}),
    feedUrl: initUpd.feedUrl,
    mode: initUpd.mode,
    status: 'idle',
    latest: null,
    downloadedPath: '',
    progress: null,
    error: '',
    checkedAt: 0,
  }

  let downloadCtrl: AbortController | null = null

  const pushState = (): void => {
    if (isReady()) send({ type: 'update', update: { ...state } })
  }

  const install = (silent = true): void => {
    if (!state.downloadedPath) {
      send({ type: 'error', message: '安装包尚未下载完成，请先下载更新' })
      return
    }
    try {
      state.status = 'installing'
      pushState()
      launchInstaller(state.downloadedPath, { silent })
      send({ type: 'notice', text: '正在启动更新安装程序，PackLeader 将自动关闭并重启到新版本…' })
    } catch (e) {
      state.status = 'error'
      state.error = `启动安装程序失败：${(e as Error).message}`
      pushState()
      send({ type: 'error', message: state.error })
    }
  }

  const download = async (autoInstall = false): Promise<void> => {
    if (!state.latest) {
      state.status = 'error'
      state.error = '尚未检测到可用版本，请先检查更新'
      pushState()
      return
    }
    if (state.status === 'downloading') return
    downloadCtrl?.abort()
    const ctrl = new AbortController()
    downloadCtrl = ctrl
    state.status = 'downloading'
    state.error = ''
    state.progress = { downloaded: 0, total: state.latest.size ?? 0, percent: 0 }
    pushState()
    try {
      const dl = await downloadUpdate(
        state.latest,
        dataDir,
        (prog) => {
          state.progress = prog
          pushState()
        },
        ctrl.signal,
      )
      state.downloadedPath = dl.path
      state.status = 'ready'
      state.progress = { downloaded: dl.size, total: dl.size, percent: 100 }
      const deltaHint =
        dl.kind === 'delta'
          ? `增量更新（${dl.changedCount ?? 0} 个文件，${(dl.size / 1024).toFixed(1)} KB）`
          : ''
      if (autoInstall) {
        // 用户点了「下载并安装更新」：下载完成后直接静默安装并重启，不再二次确认
        // 不推 ready 状态，避免界面闪一下「立即安装并重启」按钮
        send({
          type: 'notice',
          text: deltaHint
            ? `PackLeader v${state.latest.version} ${deltaHint}已就绪，正在自动应用并重启…`
            : `PackLeader v${state.latest.version} 已下载完成，正在自动安装并重启…`,
        })
        install(true)
        return
      }
      pushState()
      send({
        type: 'notice',
        text: deltaHint
          ? `PackLeader v${state.latest.version} ${deltaHint}已就绪，可在「设置 → 更新与关于」中立即安装`
          : `PackLeader v${state.latest.version} 已下载就绪，可在「设置 → 更新与关于」中立即安装`,
      })
    } catch (e) {
      state.status = 'error'
      state.error = (e as Error).message
      pushState()
    } finally {
      if (downloadCtrl === ctrl) downloadCtrl = null
    }
  }

  const check = async (manual = false): Promise<void> => {
    if (state.status === 'checking' || state.status === 'downloading') return
    state.status = 'checking'
    state.error = ''
    pushState()
    try {
      const r = await checkForUpdate(state.feedUrl, APP_VERSION, undefined, {
        currentBuildHash: localBuild.buildHash,
        isPackaged: localBuild.isPackaged,
      })
      state.latest = r.latest
      state.checkedAt = r.checkedAt
      state.updateReason = r.updateReason
      if (r.hasUpdate) {
        state.status = 'available'
        pushState()
        if (!manual && state.mode === 'auto') {
          void download()
        } else if (!manual && state.mode === 'notify') {
          const kindLabel =
            r.updateReason === 'content' ? `同版本新构建 v${r.latest.version}` : `新版本 v${r.latest.version}`
          const brief = (r.latest.notes || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 2)
            .join('；')
          send({
            type: 'notice',
            text: `发现 PackLeader ${kindLabel}${brief ? `：${brief.slice(0, 120)}` : ''}（可在右上角更新图标中查看并更新）`,
          })
        }
      } else {
        state.status = 'up-to-date'
        pushState()
      }
    } catch (e) {
      state.status = manual ? 'error' : 'idle'
      state.error = manual ? (e as Error).message : ''
      pushState()
    }
  }

  const handleCommand = async (cmd: Record<string, unknown>): Promise<boolean> => {
    switch (cmd.cmd) {
      case 'update-check':
        void check(true)
        return true
      case 'update-download':
        void download(cmd.autoInstall === true)
        return true
      case 'update-install':
        install(cmd.silent !== false)
        return true
      case 'update-config': {
        try {
          const patchUpdate: { feedUrl?: string; mode?: UpdateMode } = {}
          if (typeof cmd.feedUrl === 'string') patchUpdate.feedUrl = cmd.feedUrl
          if (cmd.mode === 'auto' || cmd.mode === 'notify' || cmd.mode === 'manual') patchUpdate.mode = cmd.mode
          const merged = await saveSettings(dataDir, { update: patchUpdate })
          const effUpd = updateSettingsOf(merged)
          state.feedUrl = effUpd.feedUrl
          state.mode = effUpd.mode
          pushState()
          send({ type: 'notice', text: '更新设置已保存' })
        } catch (e) {
          send({ type: 'error', message: `保存更新设置失败：${(e as Error).message}` })
        }
        return true
      }
      default:
        return false
    }
  }

  return { state, pushState, check, download, handleCommand }
}
