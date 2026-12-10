/**
 * 技能插件设置面板：独立入口（标题栏插件图标），只含插件内容——
 * 启停、查看 SKILL.md、配置凭据。模型/端点设置仍在齿轮的 SettingsPanel 里。
 */
import type { SkillItem } from '../types'
import { SkillsSection } from './SkillsSection'

interface Props {
  skills: SkillItem[]
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
  onClose: () => void
}

export function SkillsPanel({ skills, onLoad, onSave, onClose }: Props) {
  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">技能插件</div>
        <div className="settings-sub">
          内嵌技能：启用后对应工具出现在工具清单里；凭据只存本机数据目录，日志与界面都只给掩码。
        </div>
        <div className="settings-scroll">
          <SkillsSection skills={skills} onLoad={onLoad} onSave={onSave} />
        </div>
        <div className="settings-foot">
          <span className="grow" />
          <button className="ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}