/**
 * 设置面板里的「技能插件」区：每个内嵌技能一张卡——
 * 启停开关、查看 SKILL.md 全文、配置凭据（密码只进本机数据目录，回显只有掩码）。
 * 保存走独立的 skills-save 命令，与端点配置的保存互不干扰。
 */
import { useEffect, useState } from 'react'
import type { SkillItem } from '../types'

interface Props {
  skills: SkillItem[]
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
}

interface Draft {
  enabled: boolean
  config: Record<string, string>
}

export function SkillsSection({ skills, onLoad, onSave }: Props) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [docOpen, setDocOpen] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // 清单到达/保存回传后重建草稿（secret 字段一律空串＝保持不变）
  useEffect(() => {
    const next: Record<string, Draft> = {}
    for (const s of skills) {
      const config: Record<string, string> = {}
      for (const f of s.fields) config[f.key] = f.secret ? '' : (s.values[f.key] ?? '')
      next[s.id] = { enabled: s.enabled, config }
    }
    setDrafts(next)
    setSaving(false)
  }, [skills])

  useEffect(() => {
    onLoad()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!skills.length) {
    return (
      <div className="skills-section">
        <div className="settings-label">技能插件</div>
        <div className="settings-hint">正在读取技能清单…</div>
      </div>
    )
  }

  const setField = (id: string, key: string, value: string) =>
    setDrafts((d) => ({ ...d, [id]: { ...d[id], config: { ...d[id].config, [key]: value } } }))

  const dirty = skills.some((s) => {
    const d = drafts[s.id]
    if (!d) return false
    if (d.enabled !== s.enabled) return true
    return s.fields.some((f) => {
      const v = d.config[f.key] ?? ''
      return f.secret ? v.trim() !== '' : v !== (s.values[f.key] ?? '')
    })
  })

  const save = () => {
    setSaving(true)
    const payload: Record<string, { enabled: boolean; config: Record<string, string> }> = {}
    for (const s of skills) {
      const d = drafts[s.id]
      if (!d) continue
      payload[s.id] = { enabled: d.enabled, config: { ...d.config } }
    }
    onSave(payload)
  }

  return (
    <div className="skills-section">
      <div className="skills-head">
        <div className="settings-label" style={{ margin: 0 }}>技能插件</div>
        <button type="button" className="mc-btn" onClick={save} disabled={!dirty || saving}>
          {saving ? '保存中…' : '保存技能配置'}
        </button>
      </div>
      <div className="settings-hint">
        内嵌技能：启用后对应工具（archery / jumpserver / eo / devops / weekly-report）出现在工具清单里；凭据只存本机数据目录，日志与界面都只给掩码。
      </div>

      {skills.map((s) => {
        const d = drafts[s.id]
        if (!d) return null
        const showDoc = docOpen === s.id
        return (
          <div key={s.id} className={`skill-card${d.enabled ? ' on' : ''}`}>
            <div className="skill-card-head">
              <label className="skill-toggle">
                <input
                  type="checkbox"
                  checked={d.enabled}
                  onChange={(e) => setDrafts((x) => ({ ...x, [s.id]: { ...x[s.id], enabled: e.target.checked } }))}
                />
                <span className="skill-title">{s.title}</span>
                <code className="skill-tool mono">{s.tool}</code>
              </label>
              <button type="button" className="mc-btn" onClick={() => setDocOpen(showDoc ? null : s.id)}>
                {showDoc ? '收起说明' : '查看说明'}
              </button>
            </div>
            <div className="skill-summary">{s.summary}</div>

            {showDoc && (
              <div className="skill-doc">
                <div className="skill-doc-path mono">{s.dir}</div>
                <pre className="skill-doc-body">{s.doc || '（没有 SKILL.md）'}</pre>
              </div>
            )}

            <div className="skill-fields">
              {s.fields.map((f) => (
                <div key={f.key} className="skill-field">
                  <div className="skill-field-label">
                    {f.label}
                    {f.secret && s.secrets[f.key]?.set && (
                      <span className="skill-secret-set mono">已设置（{s.secrets[f.key].masked}）</span>
                    )}
                  </div>
                  <input
                    className="settings-input mono"
                    type={f.secret ? 'password' : 'text'}
                    value={d.config[f.key] ?? ''}
                    placeholder={
                      f.secret && s.secrets[f.key]?.set
                        ? '留空 = 保持不变'
                        : f.placeholder || (f.defaultValue ? `留空 = ${f.defaultValue}` : '')
                    }
                    onChange={(e) => setField(s.id, f.key, e.target.value)}
                  />
                </div>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}