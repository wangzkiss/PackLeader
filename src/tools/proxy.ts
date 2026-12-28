/**
 * 网络代理（Clash / Mihomo）AI 工具：
 * 仅在用户启用 `clash-proxy` 插件后注册进工具集（未启用 0 Token 占位）。
 */

import type { ProxyManager, ProxyMode } from '../core/proxy-manager.ts'
import type { Tool } from '../core/tools.ts'

export function createProxyTools(proxyManager: ProxyManager): Tool[] {
  const tool: Tool = {
    name: 'proxy',
    description:
      '查看与控制 PackLeader 内置网络代理（Clash / Mihomo）：' +
      '只读操作 status / groups / test_delay / connections 免审批；' +
      '修改操作 select / set_mode / add_rule 需用户同意并带 allowMutating=true。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'groups', 'test_delay', 'connections', 'select', 'set_mode', 'add_rule'],
          description: '操作类型',
        },
        group: { type: 'string', description: '策略组名称（test_delay / select 必填）' },
        node: { type: 'string', description: '目标节点名称（select 必填）' },
        mode: { type: 'string', enum: ['rule', 'global', 'direct'], description: '代理模式（set_mode 必填）' },
        rule: { type: 'string', description: 'Clash 规则字符串，如 DOMAIN-SUFFIX,internal.corp,DIRECT（add_rule 必填）' },
        keyword: { type: 'string', description: 'connections 可选域名过滤关键词' },
        allowMutating: { type: 'boolean', description: '执行 select / set_mode / add_rule 时必须设为 true' },
      },
      required: ['action'],
    },
    permission: 'read',
    tier: 'deferred',
    category: 'skill:clash-proxy',
    keywords: ['proxy', 'clash', 'mihomo', 'vpn', '代理', '节点', '测速', '延迟', '分流'],
    async run(_ctx, args) {
      const action = String(args.action ?? '').trim()
      if (action === 'status') {
        const st = await proxyManager.status(true)
        return {
          content: JSON.stringify(
            {
              running: st.running,
              driver: st.driver,
              mode: st.mode,
              proxyUrl: st.proxyUrl,
              proxyPackLeader: st.proxyPackLeader,
              systemProxy: st.systemProxy,
              traffic: st.traffic,
              profilesCount: st.profiles.length,
              activeProfileId: st.activeProfileId,
            },
            null,
            2,
          ),
        }
      }
      if (action === 'groups') {
        const groups = await proxyManager.getProxyGroups()
        if (!groups.length) return { content: '代理未运行或暂无可用策略组。' }
        const lines = groups.map(
          (g) =>
            `- [${g.name}] (${g.type}) 当前=${g.now}，共 ${g.all.length} 节点：` +
            g.all
              .slice(0, 15)
              .map((n) => `${n.name}${n.delay ? `(${n.delay}ms)` : ''}`)
              .join(', '),
        )
        return { content: lines.join('\n') }
      }
      if (action === 'test_delay') {
        const group = String(args.group ?? '').trim()
        if (!group) return { content: 'test_delay 需要提供 group 参数', exitCode: 2 }
        const delays = await proxyManager.testGroupDelay(group)
        const sorted = Object.entries(delays)
          .filter(([, d]) => d > 0)
          .sort((a, b) => a[1] - b[1])
        if (!sorted.length) return { content: `策略组 ${group} 测速无可用结果（代理可能未运行或节点超时）`, exitCode: 1 }
        return {
          content:
            `策略组「${group}」测速结果（按延迟升序，前 15 个）：\n` +
            sorted
              .slice(0, 15)
              .map(([n, d]) => `- ${n}: ${d}ms`)
              .join('\n'),
        }
      }
      if (action === 'connections') {
        const kw = String(args.keyword ?? '').trim().toLowerCase()
        const data = await proxyManager.getConnections()
        const list = kw ? data.connections.filter((c) => c.host.toLowerCase().includes(kw) || c.rule.toLowerCase().includes(kw)) : data.connections
        if (!list.length) return { content: kw ? `未找到匹配 "${kw}" 的活跃连接。` : '当前无活跃连接。' }
        return {
          content:
            `活跃连接（命中 ${list.length} 条）：\n` +
            list
              .slice(0, 30)
              .map((c) => `- ${c.host} [${c.network}] 规则=${c.rule || '-'} 链路=${c.chains.join(' -> ')}`)
              .join('\n'),
        }
      }

      if (args.allowMutating !== true) {
        return {
          content: `[拒绝执行] 操作 ${action} 会修改代理状态或规则，请先征得用户同意后再带 allowMutating=true 调用。`,
          exitCode: 3,
        }
      }

      if (action === 'select') {
        const group = String(args.group ?? '').trim()
        const node = String(args.node ?? '').trim()
        if (!group || !node) return { content: 'select 需要提供 group 与 node 参数', exitCode: 2 }
        await proxyManager.selectProxyNode(group, node)
        return { content: `已将代理组「${group}」切换至节点 ${node}` }
      }
      if (action === 'set_mode') {
        const mode = String(args.mode ?? '').trim() as ProxyMode
        if (mode !== 'rule' && mode !== 'global' && mode !== 'direct') {
          return { content: 'mode 只能是 rule / global / direct', exitCode: 2 }
        }
        await proxyManager.updateSettings({ mode })
        return { content: `已将代理模式切换为 ${mode}` }
      }
      if (action === 'add_rule') {
        const rule = String(args.rule ?? '').trim()
        if (!rule) return { content: 'add_rule 需要提供 rule 参数', exitCode: 2 }
        const st = await proxyManager.status()
        const nextRules = [rule, ...st.customRules.filter((r) => r !== rule)]
        await proxyManager.updateSettings({ customRules: nextRules })
        return { content: `已前置添加自定义分流规则：${rule}` }
      }
      return { content: `未知 action：${action}`, exitCode: 2 }
    },
  }
  return [tool]
}
