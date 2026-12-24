/**
 * Host 技能插件、知识库与 MCP 命令处理器
 * （skills-list / skills-save / kb-import / kb-remove / mcp-list / mcp-save / mcp-reconnect）。
 */

import {
  cleanMcpServers,
  formatMcpConfigJson,
  registerMcpSecrets,
  type McpManager,
  type McpServersMap,
} from '../../core/mcp.ts'
import { saveSettings } from '../../core/settings.ts'
import {
  importKbFiles,
  publicSkills,
  registerSkillSecrets,
  removeKbDoc,
  type SkillState,
} from '../../core/skills.ts'
import type { SendEvent } from '../protocol.ts'

export interface PluginsCommandCtx {
  dataDir: string
  mcpManager: McpManager
  getSkillStates: () => Record<string, SkillState> | undefined
  setSkillStates: (next: Record<string, SkillState> | undefined) => void
  getMcpServers: () => McpServersMap | undefined
  setMcpServers: (next: McpServersMap | undefined) => void
  rebuildToolsAndAgent: () => Promise<void>
  send: SendEvent
}

export async function handlePluginsCommand(
  cmd: Record<string, unknown>,
  ctx: PluginsCommandCtx,
): Promise<boolean> {
  const { dataDir, mcpManager, getSkillStates, setSkillStates, getMcpServers, setMcpServers, rebuildToolsAndAgent, send } = ctx

  switch (cmd.cmd) {
    case 'skills-list': {
      try {
        send({ type: 'skills', skills: await publicSkills(dataDir, getSkillStates()) })
      } catch (e) {
        send({ type: 'error', message: `读取技能清单失败：${(e as Error).message}` })
      }
      return true
    }
    case 'skills-save': {
      const raw = cmd.skills
      if (!raw || typeof raw !== 'object') {
        send({ type: 'error', message: 'skills-save 需要 skills 对象' })
        return true
      }
      try {
        const merged = await saveSettings(dataDir, {
          skills: raw as Record<string, { enabled?: boolean; config?: Record<string, unknown> }>,
        })
        setSkillStates(merged.skills)
        registerSkillSecrets(merged.skills)
        send({ type: 'skills', skills: await publicSkills(dataDir, merged.skills), saved: true })
      } catch (e) {
        send({ type: 'error', message: `保存技能配置失败：${(e as Error).message}` })
      }
      return true
    }
    case 'kb-import': {
      const paths = Array.isArray(cmd.paths) ? (cmd.paths as unknown[]).map(String).filter(Boolean) : []
      if (!paths.length) {
        send({ type: 'error', message: 'kb-import 需要 paths 数组' })
        return true
      }
      try {
        const r = await importKbFiles(dataDir, paths)
        const parts: string[] = []
        if (r.imported.length) parts.push(`已导入 ${r.imported.length} 份文档（${r.imported.join('、')}）`)
        for (const s of r.skipped) parts.push(`跳过 ${s.path}：${s.reason}`)
        send({ type: 'notice', text: parts.join('；') || '没有可导入的文档' })
        send({ type: 'skills', skills: await publicSkills(dataDir, getSkillStates()) })
      } catch (e) {
        send({ type: 'error', message: `导入知识库失败：${(e as Error).message}` })
      }
      return true
    }
    case 'kb-remove': {
      const name = typeof cmd.name === 'string' ? cmd.name : ''
      if (!name) {
        send({ type: 'error', message: 'kb-remove 需要 name' })
        return true
      }
      try {
        const ok = await removeKbDoc(dataDir, name)
        send({ type: 'notice', text: ok ? `已从知识库移除 ${name}` : `移除失败：${name} 不存在或名字非法` })
        send({ type: 'skills', skills: await publicSkills(dataDir, getSkillStates()) })
      } catch (e) {
        send({ type: 'error', message: `移除知识库文档失败：${(e as Error).message}` })
      }
      return true
    }
    case 'mcp-list': {
      send({
        type: 'mcp',
        servers: mcpManager.statuses(),
        configJson: formatMcpConfigJson(getMcpServers()),
      })
      return true
    }
    case 'mcp-save': {
      try {
        let rawObj: unknown = cmd.mcpServers
        if (typeof cmd.configJson === 'string') {
          const txt = cmd.configJson.trim()
          rawObj = txt ? JSON.parse(txt) : { mcpServers: {} }
        }
        if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
          send({ type: 'error', message: 'MCP 配置必须是 JSON 对象（例如 { "mcpServers": { ... } }）' })
          return true
        }
        const cleaned = cleanMcpServers(rawObj) ?? {}
        const merged = await saveSettings(dataDir, { mcpServers: cleaned })
        setMcpServers(merged.mcpServers)
        registerMcpSecrets(merged.mcpServers)
        await mcpManager.sync(merged.mcpServers)
        await rebuildToolsAndAgent()
        send({
          type: 'mcp',
          servers: mcpManager.statuses(),
          configJson: formatMcpConfigJson(merged.mcpServers),
          saved: true,
        })
      } catch (e) {
        send({ type: 'error', message: `保存 MCP 配置失败：${(e as Error).message}` })
      }
      return true
    }
    case 'mcp-reconnect': {
      try {
        const name = typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim() : undefined
        await mcpManager.reconnect(name)
        await rebuildToolsAndAgent()
        send({
          type: 'mcp',
          servers: mcpManager.statuses(),
          configJson: formatMcpConfigJson(getMcpServers()),
        })
      } catch (e) {
        send({ type: 'error', message: `重连 MCP 服务失败：${(e as Error).message}` })
      }
      return true
    }
    default:
      return false
  }
}
