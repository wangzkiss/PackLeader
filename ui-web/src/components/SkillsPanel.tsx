/**
 * 技能插件设置面板：独立入口（标题栏插件图标），只含插件内容——
 * 启停、查看 SKILL.md、配置凭据。模型/端点设置仍在齿轮的 SettingsPanel 里。
 * 底部「保存技能配置」按钮占据原「关闭」位置；关闭走右上角 ×、Esc 或点遮罩。
 */
import { useCallback, useRef, useState } from 'react'
import type { SkillItem } from '../types'
import { SkillsSection } from './SkillsSection'

interface Props {
  skills: SkillItem[]
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
  onClose: () => void
}

export function SkillsPanel({ skills, onLoad, onSave, onClose }: Props) {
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

  const toolList = skills.map((s) => s.tool).join(' / ')

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings skills-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>技能插件</span>
          <button type="button" className="settings-close" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings-sub">
          内嵌技能：启用后对应工具{toolList ? `（${toolList}）` : ''}出现在工具清单里；凭据只存本机数据目录，日志与界面都只给掩码。
        </div>
        <div className="settings-scroll">
          <SkillsSection skills={skills} onLoad={onLoad} onSave={onSave} onRegisterSave={registerSave} />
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
            {saveState.saving ? '保存中…' : '保存技能配置'}
          </button>
        </div>
      </div>
    </div>
  )
}