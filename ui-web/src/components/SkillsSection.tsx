/**
 * 技能插件列表区：每个内嵌技能一张卡——
 * 启停开关、查看 SKILL.md 全文、配置凭据（密码只进本机数据目录，回显只有掩码）。
 * 保存走独立的 skills-save 命令，与端点配置的保存互不干扰。
 */
import { useEffect, useRef, useState } from 'react'
import type { SkillItem } from '../types'

interface Props {
  skills: SkillItem[]
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
  /** 注册保存动作给面板底部按钮（保存按钮在 SkillsPanel 的 foot 里，替代原「关闭」位置） */
  onRegisterSave?: (fn: (() => void) | null, state: { dirty: boolean; saving: boolean; ready: boolean }) => void
}

interface Draft {
  enabled: boolean
  config: Record<string, string>
}

export function SkillsSection({ skills, onLoad, onSave, onRegisterSave }: Props) {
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

  const dirty = skills.some((s) => {
    const d = drafts[s.id]
    if (!d) return false
    if (d.enabled !== s.enabled) return true
    return s.fields.some((f) => {
      const v = d.config[f.key] ?? ''
      return f.secret ? v.trim() !== '' : v !== (s.values[f.key] ?? '')
    })
  })

  const saveRef = useRef<() => void>(() => {})
  saveRef.current = () => {
    setSaving(true)
    const payload: Record<string, { enabled: boolean; config: Record<string, string> }> = {}
    for (const s of skills) {
      const d = drafts[s.id]
      if (!d) continue
      payload[s.id] = { enabled: d.enabled, config: { ...d.config } }
    }
    onSave(payload)
  }

  // 把保存动作与脏状态同步给面板底部按钮；所有 Hook 必须在条件 return 之前调用
  const ready = skills.length > 0
  useEffect(() => {
    onRegisterSave?.(() => saveRef.current(), { dirty, saving, ready })
  }, [onRegisterSave, dirty, saving, ready])

  useEffect(() => {
    return () => onRegisterSave?.(null, { dirty: false, saving: false, ready: false })
  }, [onRegisterSave])

  if (!skills.length) {
    return (
      <div className="skills-section">
        <div className="settings-hint">正在读取技能清单…</div>
      </div>
    )
  }

  const setField = (id: string, key: string, value: string) =>
    setDrafts((d) => ({ ...d, [id]: { ...d[id], config: { ...d[id].config, [key]: value } } }))

  return (
    <div className="skills-section">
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