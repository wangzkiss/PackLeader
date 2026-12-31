/**
 * 插件与 MCP 设置面板：独立入口（标题栏插头图标），包含两个 Tab：
 *   1. 技能插件：启停、查看 SKILL.md、配置凭据
 *   2. MCP 服务：配置外部 mcpServers JSON、查看连接状态与暴露工具、一键重连
 */
import { useCallback, useRef, useState } from 'react'
import type { McpServerStatus, SkillItem } from '../types'
import { SkillsSection } from './SkillsSection'
import { McpSection } from './McpSection'

interface Props {
  skills: SkillItem[]
  mcpServers: McpServerStatus[]
  mcpConfigJson: string
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
  /** 知识库：打开系统文件选择框导入 md（壳 pick-kb → host kb-import） */
  onImportKb: () => void
  /** 知识库：移除一份文档（host kb-remove） */
  onRemoveKb: (name: string) => void
  onLoadMcp: () => void
  onSaveMcp: (configJson: string) => void
  onReconnectMcp: (name?: string) => void
  onClose: () => void
}

export function SkillsPanel({
  skills,
  mcpServers,
  mcpConfigJson,
  onLoad,
  onSave,
  onImportKb,
  onRemoveKb,
  onLoadMcp,
  onSaveMcp,
  onReconnectMcp,
  onClose,
}: Props) {
  const [tab, setTab] = useState<'skills' | 'mcp'>('skills')
  const saveRef = useRef<(() => void) | null>(null)
  const [saveState, setSaveState] = useState({ dirty: false, saving: false, ready: false })

  const registerSave = useCallback(
    (fn: (() => void) | null, next: { dirty: boolean; saving: boolean; ready: boolean }) => {
      saveRef.current = fn
      setSaveState((prev) =>
        prev.dirty === next.dirty && prev.saving === next.saving && prev.ready === next.ready ? prev : next,
      )
    },
    [],
  )

  const connectedMcp = mcpServers.filter((s) => s.status === 'connected').length
  const enabledSkills = skills.filter((s) => s.enabled).length

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings skills-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <div className="plg-modal-head-left">
            <span>插件与 MCP</span>
            {tab === 'skills' && skills.length > 0 && (
              <span className="plg-count-badge">{skills.length}</span>
            )}
          </div>
          <div className="skills-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'skills'}
              className={`skills-tab${tab === 'skills' ? ' active' : ''}`}
              onClick={() => setTab('skills')}
            >
              内嵌插件
              {skills.length > 0 && (
                <span className={`skills-tab-badge${enabledSkills > 0 ? ' on' : ''}`}>
                  {enabledSkills}/{skills.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'mcp'}
              className={`skills-tab${tab === 'mcp' ? ' active' : ''}`}
              onClick={() => setTab('mcp')}
            >
              MCP 服务
              {mcpServers.length > 0 && (
                <span className={`skills-tab-badge${connectedMcp > 0 ? ' on' : ''}`}>
                  {connectedMcp}/{mcpServers.length}
                </span>
              )}
            </button>
          </div>
          <button type="button" className="settings-close" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        {tab === 'mcp' && (
          <div className="settings-sub">
            外部 MCP 服务：连接后工具会自动注册为 mcp__&lt;服务名&gt;__&lt;工具名&gt; 并提供给对话模型使用。
          </div>
        )}

        <div className="settings-scroll">
          {tab === 'skills' ? (
            <SkillsSection
              skills={skills}
              onLoad={onLoad}
              onSave={onSave}
              onRegisterSave={registerSave}
              onImportKb={onImportKb}
              onRemoveKb={onRemoveKb}
            />
          ) : (
            <McpSection
              servers={mcpServers}
              configJson={mcpConfigJson}
              onLoad={onLoadMcp}
              onSave={onSaveMcp}
              onReconnect={onReconnectMcp}
              onRegisterSave={registerSave}
            />
          )}
        </div>

        <div className="settings-foot">
          <span className={`skills-foot-status${saveState.dirty ? ' dirty' : ''}`}>
            {saveState.dirty ? '有未保存的更改' : '配置已同步'}
          </span>
          <span className="grow" />
          <button
            type="button"
            className="save"
            onClick={() => saveRef.current?.()}
            disabled={!saveState.dirty || saveState.saving || !saveState.ready}
          >
            {saveState.saving
              ? '保存中…'
              : tab === 'skills'
                ? '保存技能配置'
                : '保存并连接 MCP'}
          </button>
        </div>
      </div>
    </div>
  )
}
