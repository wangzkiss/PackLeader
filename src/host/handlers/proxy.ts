/**
 * Host 网络代理插件命令处理器（proxy-*）。
 */

import type { ProxyManager, ProxyMode } from '../../core/proxy-manager.ts'
import type { SendEvent } from '../protocol.ts'

export interface ProxyCommandCtx {
  proxyManager: ProxyManager
  getFeedUrl: () => string | undefined
  send: SendEvent
}

export async function handleProxyCommand(
  cmd: Record<string, unknown>,
  ctx: ProxyCommandCtx,
): Promise<boolean> {
  const { proxyManager, getFeedUrl, send } = ctx

  switch (cmd.cmd) {
    case 'proxy-status': {
      const withTraffic = cmd.withTraffic === true
      send({ type: 'proxy-status', status: await proxyManager.status(withTraffic) })
      return true
    }
    case 'proxy-install-core': {
      const res = await proxyManager.installCore(getFeedUrl(), (progress) => {
        send({ type: 'proxy-core-progress', progress })
      })
      send({ type: 'proxy-core-installed', ok: res.ok, path: res.path ?? '', message: res.message })
      send({ type: 'proxy-status', status: await proxyManager.status() })
      return true
    }
    case 'proxy-start': {
      try {
        const st = await proxyManager.start(getFeedUrl(), (progress) => {
          send({ type: 'proxy-core-progress', progress })
        })
        send({ type: 'proxy-status', status: st })
        send({
          type: 'notice',
          text: `网络代理已启动（127.0.0.1:${st.mixedPort}，模式=${st.mode}${st.tunMode ? '，虚拟网卡 TUN 已开启' : ''}）`,
        })
      } catch (e) {
        send({ type: 'proxy-status', status: await proxyManager.status() })
        send({ type: 'error', message: `启动代理失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-stop': {
      const st = await proxyManager.stop()
      send({ type: 'proxy-status', status: st })
      send({ type: 'notice', text: '网络代理已停止并已还原代理设置' })
      return true
    }
    case 'proxy-settings': {
      try {
        const st = await proxyManager.updateSettings({
          ...(cmd.mode === 'rule' || cmd.mode === 'global' || cmd.mode === 'direct' ? { mode: cmd.mode as ProxyMode } : {}),
          ...(typeof cmd.mixedPort === 'number' ? { mixedPort: cmd.mixedPort } : {}),
          ...(typeof cmd.corePath === 'string' ? { corePath: cmd.corePath } : {}),
          ...(typeof cmd.tunMode === 'boolean' ? { tunMode: cmd.tunMode } : {}),
          ...(typeof cmd.chainEnabled === 'boolean' ? { chainEnabled: cmd.chainEnabled } : {}),
          ...(typeof cmd.chainLandingGroup === 'string' ? { chainLandingGroup: cmd.chainLandingGroup } : {}),
          ...(typeof cmd.proxyPackLeader === 'boolean' ? { proxyPackLeader: cmd.proxyPackLeader } : {}),
          ...(typeof cmd.systemProxy === 'boolean' ? { systemProxy: cmd.systemProxy } : {}),
          ...(typeof cmd.independentTray === 'boolean' ? { independentTray: cmd.independentTray } : {}),
          ...(typeof cmd.noProxy === 'string' ? { noProxy: cmd.noProxy } : {}),
          ...(Array.isArray(cmd.customRules) ? { customRules: cmd.customRules.map(String) } : {}),
        })
        send({ type: 'proxy-status', status: st })
      } catch (e) {
        send({ type: 'error', message: `保存代理配置失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-groups': {
      try {
        const groups = await proxyManager.getProxyGroups()
        send({ type: 'proxy-groups', groups })
      } catch (e) {
        send({ type: 'proxy-groups', groups: [], error: (e as Error).message })
      }
      return true
    }
    case 'proxy-select': {
      const group = String(cmd.group ?? '').trim()
      const node = String(cmd.node ?? '').trim()
      if (!group || !node) return true
      try {
        await proxyManager.selectProxyNode(group, node)
        const groups = await proxyManager.getProxyGroups()
        send({ type: 'proxy-groups', groups })
        send({ type: 'notice', text: `已将代理组「${group}」切换至 ${node}` })
      } catch (e) {
        send({ type: 'error', message: `切换节点失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-delay': {
      const group = String(cmd.group ?? '').trim()
      if (!group) return true
      try {
        const delays = await proxyManager.testGroupDelay(group)
        const groups = await proxyManager.getProxyGroups()
        send({ type: 'proxy-delay', group, delays })
        send({ type: 'proxy-groups', groups })
      } catch (e) {
        send({ type: 'error', message: `节点测速失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-profile-add': {
      const name = String(cmd.name ?? '').trim()
      const url = typeof cmd.url === 'string' ? cmd.url.trim() : ''
      const content = typeof cmd.content === 'string' ? cmd.content : ''
      try {
        const profile = url
          ? await proxyManager.addProfileFromUrl(name, url)
          : await proxyManager.addProfileFromContent(name, content)
        send({ type: 'proxy-status', status: await proxyManager.status() })
        send({ type: 'notice', text: `已导入代理配置「${profile.name}」` })
      } catch (e) {
        send({ type: 'error', message: `导入订阅失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-profile-update': {
      const id = String(cmd.id ?? '').trim()
      if (!id) return true
      try {
        const p = await proxyManager.updateProfile(id)
        send({ type: 'proxy-status', status: await proxyManager.status() })
        send({ type: 'notice', text: `已更新订阅「${p.name}」` })
      } catch (e) {
        send({ type: 'error', message: `更新订阅失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-profile-select': {
      const id = String(cmd.id ?? '').trim()
      if (!id) return true
      try {
        send({ type: 'proxy-status', status: await proxyManager.selectProfile(id) })
      } catch (e) {
        send({ type: 'error', message: `切换订阅失败：${(e as Error).message}` })
      }
      return true
    }
    case 'proxy-profile-remove': {
      const id = String(cmd.id ?? '').trim()
      if (!id) return true
      send({ type: 'proxy-status', status: await proxyManager.removeProfile(id) })
      return true
    }
    case 'proxy-connections': {
      try {
        const data = await proxyManager.getConnections()
        send({ type: 'proxy-connections', ...data })
      } catch (e) {
        send({ type: 'proxy-connections', uploadTotal: 0, downloadTotal: 0, connections: [], error: (e as Error).message })
      }
      return true
    }
    case 'proxy-connections-close': {
      const id = typeof cmd.id === 'string' ? cmd.id.trim() : undefined
      await proxyManager.closeConnections(id)
      const data = await proxyManager.getConnections()
      send({ type: 'proxy-connections', ...data })
      return true
    }
    default:
      return false
  }
}
