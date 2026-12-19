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
  /** 知识库：导入 md 文档（即时生效，不走底部保存） */
  onImportKb?: () => void
  /** 知识库：移除一份文档（即时生效） */
  onRemoveKb?: (name: string) => void
}

interface Draft {
  enabled: boolean
  config: Record<string, string>
}

export function SkillsSection({ skills, onLoad, onSave, onRegisterSave, onImportKb, onRemoveKb }: Props) {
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
              {s.id === 'knowledge' && (
                <button type="button" className="mc-btn kb-import-btn" onClick={() => onImportKb?.()}>
                  ＋ 导入文档
                </button>
              )}
              <button type="button" className="mc-btn" onClick={() => setDocOpen(showDoc ? null : s.id)}>
                {showDoc ? '收起说明' : '查看说明'}
              </button>
            </div>
            <div className="skill-summary">{s.summary}</div>

            {s.id === 'knowledge' && (
              <div className="kb-docs">
                {(s.kbDocs?.length ?? 0) === 0 ? (
                  <div className="kb-empty">还没有文档：点「＋ 导入文档」选择 .md / .markdown / .txt 文件（同名覆盖，单文件 ≤ 1MB）。</div>
                ) : (
                  <>
                    <div className="kb-docs-head">已导入 {s.kbDocs!.length} 份文档（导入/移除即时生效，无需保存）</div>
                    {s.kbDocs!.map((doc) => (
                      <div key={doc.name} className="kb-doc-row">
                        <span className="kb-doc-name mono" title={doc.name}>{doc.name}</span>
                        <span className="kb-doc-meta mono">
                          {(doc.bytes / 1024).toFixed(1)}KB · {new Date(doc.mtime).toLocaleDateString('zh-CN')}
                        </span>
                        <button
                          type="button"
                          className="kb-doc-remove"
                          title={`从知识库移除 ${doc.name}（不删原文件）`}
                          aria-label={`移除 ${doc.name}`}
                          onClick={() => onRemoveKb?.(doc.name)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}

            {showDoc && (
              <div className="skill-doc">
                <div className="skill-doc-path mono">{s.dir}</div>
                <pre className="skill-doc-body">{s.doc || '（没有 SKILL.md）'}</pre>
              </div>
            )}

            <div className="skill-fields">
              {s.fields.map((f) => {
                if (f.type === 'toggle') {
                  const raw = d.config[f.key] ?? f.defaultValue ?? 'off'
                  const on = raw !== 'off' && raw !== 'false' && raw !== '0' && raw !== ''
                  return (
                    <div key={f.key} className="skill-field skill-field-toggle-row">
                      <label className="skill-field-toggle">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={(e) => setField(s.id, f.key, e.target.checked ? 'on' : 'off')}
                        />
                        <span className="skill-field-label">{f.label}</span>
                        <span className={`skill-toggle-pill${on ? ' on' : ''}`}>{on ? '已开启' : '已关闭'}</span>
                      </label>
                    </div>
                  )
                }
                if (f.type === 'select' && f.options?.length) {
                  return (
                    <div key={f.key} className="skill-field">
                      <div className="skill-field-label">{f.label}</div>
                      <select
                        className="settings-input mono"
                        value={d.config[f.key] || f.defaultValue || f.options[0]!.value}
                        onChange={(e) => setField(s.id, f.key, e.target.value)}
                      >
                        {f.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )
                }
                return (
                  <div key={f.key} className="skill-field">
                    <div className="skill-field-label">
                      {f.label}
                      {f.secret && s.secrets[f.key]?.set && (
                        <span className="skill-secret-set mono">已设置（{s.secrets[f.key].masked}）</span>
                      )}
                    </div>
                    <input
                      className="settings-input mono"
                      type={f.secret ? 'password' : f.type === 'number' ? 'number' : 'text'}
                      value={d.config[f.key] ?? ''}
                      placeholder={
                        f.secret && s.secrets[f.key]?.set
                          ? '留空 = 保持不变'
                          : f.placeholder || (f.defaultValue ? `留空 = ${f.defaultValue}` : '')
                      }
                      onChange={(e) => setField(s.id, f.key, e.target.value)}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}