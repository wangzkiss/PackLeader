/**
 * 技能插件列表区（卡片网格 + 选中展开配置 + 保存后自动收缩）：
 *   - 默认收缩为 3 列高颜值插件卡片，支持顶部分类筛选与「仅看已启用」过滤
 *   - 点击任意插件卡片或「配置」按钮后，在原位全宽展开配置表单（启停、凭据、SKILL.md、知识库文档）
 *   - 点击「保存并收起」或底部保存按钮后，提交配置并在同步完成后自动收缩回卡片网格
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SkillItem } from '../types'

interface Props {
  skills: SkillItem[]
  onLoad: () => void
  onSave: (payload: Record<string, { enabled: boolean; config: Record<string, string> }>) => void
  /** 注册保存动作给面板底部按钮 */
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

interface PluginMeta {
  category: 'devops' | 'docs' | 'system'
  categoryLabel: string
  bg: string
  glyph: 'code' | 'server' | 'db' | 'book' | 'doc' | 'clean' | 'rocket' | 'shield' | 'wrench'
}

const PLUGIN_META: Record<string, PluginMeta> = {
  devops: { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #2563eb, #1d4ed8)', glyph: 'code' },
  'eo-deploy': { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #0ea5e9, #0284c7)', glyph: 'rocket' },
  'server-ops': { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #0284c7, #0369a1)', glyph: 'server' },
  jumpserver: { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #ea580c, #c2410c)', glyph: 'shield' },
  archery: { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #dc2626, #b91c1c)', glyph: 'db' },
  'dbx-mcp': { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #4f46e5, #4338ca)', glyph: 'db' },
  'data-repair': { category: 'devops', categoryLabel: '开发与运维', bg: 'linear-gradient(135deg, #d97706, #b45309)', glyph: 'wrench' },
  knowledge: { category: 'docs', categoryLabel: '文档与效率', bg: 'linear-gradient(135deg, #0d9488, #0f766e)', glyph: 'doc' },
  novel: { category: 'docs', categoryLabel: '文档与效率', bg: 'linear-gradient(135deg, #7c3aed, #6d28d9)', glyph: 'book' },
  'txt-reader': { category: 'docs', categoryLabel: '文档与效率', bg: 'linear-gradient(135deg, #6366f1, #4f46e5)', glyph: 'book' },
  'pc-cleanup': { category: 'system', categoryLabel: '系统与工具', bg: 'linear-gradient(135deg, #16a34a, #15803d)', glyph: 'clean' },
}

function getPluginMeta(id: string): PluginMeta {
  return (
    PLUGIN_META[id] ?? {
      category: 'system',
      categoryLabel: '系统与工具',
      bg: 'linear-gradient(135deg, #3b82f6, #2563eb)',
      glyph: 'code',
    }
  )
}

function PluginGlyph({ glyph }: { glyph: PluginMeta['glyph'] }) {
  switch (glyph) {
    case 'code':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      )
    case 'server':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="3" width="20" height="7" rx="2" />
          <rect x="2" y="14" width="20" height="7" rx="2" />
          <line x1="6" y1="6.5" x2="6.01" y2="6.5" />
          <line x1="6" y1="17.5" x2="6.01" y2="17.5" />
        </svg>
      )
    case 'db':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
          <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
        </svg>
      )
    case 'book':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      )
    case 'doc':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
        </svg>
      )
    case 'clean':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2v4" />
          <path d="m16.2 7.8 2.9-2.9" />
          <path d="M18 12h4" />
          <path d="m16.2 16.2 2.9 2.9" />
          <path d="M12 18v4" />
          <path d="m4.9 19.1 2.9-2.9" />
          <path d="M2 12h4" />
          <path d="m4.9 4.9 2.9 2.9" />
        </svg>
      )
    case 'rocket':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
          <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
        </svg>
      )
    case 'shield':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
      )
    case 'wrench':
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      )
  }
}

type CategoryFilter = 'all' | 'devops' | 'docs' | 'system'

export function SkillsSection({ skills, onLoad, onSave, onRegisterSave, onImportKb, onRemoveKb }: Props) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [docOpen, setDocOpen] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const collapseAfterSaveRef = useRef(false)

  // 清单到达/保存回传后重建草稿（secret 字段一律空串＝保持不变）；若刚触发了保存，自动收缩展开卡片
  useEffect(() => {
    const next: Record<string, Draft> = {}
    for (const s of skills) {
      const config: Record<string, string> = {}
      for (const f of s.fields) config[f.key] = f.secret ? '' : (s.values[f.key] ?? '')
      next[s.id] = { enabled: s.enabled, config }
    }
    setDrafts(next)
    setSaving(false)
    if (collapseAfterSaveRef.current) {
      collapseAfterSaveRef.current = false
      setExpandedId(null)
      setDocOpen(null)
    }
  }, [skills])

  useEffect(() => {
    onLoad()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const isSkillDirty = (s: SkillItem): boolean => {
    const d = drafts[s.id]
    if (!d) return false
    if (d.enabled !== s.enabled) return true
    return s.fields.some((f) => {
      const v = d.config[f.key] ?? ''
      return f.secret ? v.trim() !== '' : v !== (s.values[f.key] ?? '')
    })
  }

  const dirty = skills.some(isSkillDirty)

  const saveRef = useRef<() => void>(() => {})
  saveRef.current = () => {
    setSaving(true)
    collapseAfterSaveRef.current = true
    const payload: Record<string, { enabled: boolean; config: Record<string, string> }> = {}
    for (const s of skills) {
      const d = drafts[s.id]
      if (!d) continue
      payload[s.id] = { enabled: d.enabled, config: { ...d.config } }
    }
    onSave(payload)
  }

  const ready = skills.length > 0
  useEffect(() => {
    onRegisterSave?.(() => saveRef.current(), { dirty, saving, ready })
  }, [onRegisterSave, dirty, saving, ready])

  useEffect(() => {
    return () => onRegisterSave?.(null, { dirty: false, saving: false, ready: false })
  }, [onRegisterSave])

  const counts = useMemo(() => {
    let devops = 0
    let docs = 0
    let system = 0
    let enabled = 0
    for (const s of skills) {
      const m = getPluginMeta(s.id)
      if (m.category === 'devops') devops++
      else if (m.category === 'docs') docs++
      else system++
      if (drafts[s.id]?.enabled ?? s.enabled) enabled++
    }
    return { all: skills.length, devops, docs, system, enabled }
  }, [skills, drafts])

  const visibleSkills = useMemo(() => {
    return skills.filter((s) => {
      const m = getPluginMeta(s.id)
      if (category !== 'all' && m.category !== category) return false
      if (onlyEnabled && !(drafts[s.id]?.enabled ?? s.enabled)) return false
      return true
    })
  }, [skills, category, onlyEnabled, drafts])

  if (!skills.length) {
    return (
      <div className="skills-section">
        <div className="settings-hint">正在读取插件清单…</div>
      </div>
    )
  }

  const setField = (id: string, key: string, value: string) =>
    setDrafts((d) => ({ ...d, [id]: { ...d[id], config: { ...d[id].config, [key]: value } } }))

  const resetSkillDraft = (s: SkillItem) => {
    const config: Record<string, string> = {}
    for (const f of s.fields) config[f.key] = f.secret ? '' : (s.values[f.key] ?? '')
    setDrafts((prev) => ({ ...prev, [s.id]: { enabled: s.enabled, config } }))
  }

  const handleCollapse = (s: SkillItem) => {
    resetSkillDraft(s)
    setExpandedId(null)
    if (docOpen === s.id) setDocOpen(null)
  }

  const handleSaveAndCollapse = () => {
    if (!dirty) {
      setExpandedId(null)
      setDocOpen(null)
      return
    }
    saveRef.current()
  }

  const allCategories: Array<{ id: CategoryFilter; label: string; count: number }> = [
    { id: 'all', label: '全部分类', count: counts.all },
    { id: 'devops', label: '开发与运维', count: counts.devops },
    { id: 'docs', label: '文档与效率', count: counts.docs },
    { id: 'system', label: '系统与工具', count: counts.system },
  ]
  const categories = allCategories.filter((c) => c.id === 'all' || c.count > 0)

  return (
    <div className="skills-section plg-browser">
      <div className="plg-toolbar">
        <div className="plg-cats" role="tablist" aria-label="插件分类">
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={category === c.id}
              className={`plg-cat-pill${category === c.id ? ' active' : ''}`}
              onClick={() => setCategory(c.id)}
            >
              <span>{c.label}</span>
              <span className="plg-cat-num">{c.count}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`plg-filter-btn${onlyEnabled ? ' active' : ''}`}
          onClick={() => setOnlyEnabled((v) => !v)}
        >
          <span className={`plg-filter-dot${onlyEnabled ? ' on' : ''}`} />
          <span>仅看已启用 ({counts.enabled})</span>
        </button>
      </div>

      {visibleSkills.length === 0 ? (
        <div className="plg-empty">当前筛选条件下暂无插件</div>
      ) : (
        <div className="plg-grid">
          {visibleSkills.map((s) => {
            const d = drafts[s.id]
            if (!d) return null
            const meta = getPluginMeta(s.id)
            const isExpanded = expandedId === s.id
            const showDoc = docOpen === s.id
            const skillDirty = isSkillDirty(s)
            const fieldCount = s.fields.length

            if (!isExpanded) {
              return (
                <div
                  key={s.id}
                  className={`plg-card${d.enabled ? ' enabled' : ''}${skillDirty ? ' dirty' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => setExpandedId(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setExpandedId(s.id)
                    }
                  }}
                >
                  <div className="plg-card-top">
                    <div className="plg-icon" style={{ background: meta.bg }}>
                      <PluginGlyph glyph={meta.glyph} />
                    </div>
                    <div className="plg-card-info">
                      <div className="plg-card-title-row">
                        <span className="plg-card-title">{s.title}</span>
                        {d.enabled && <span className="plg-enabled-dot" title="已启用" />}
                      </div>
                      <div className="plg-card-desc" title={s.summary}>
                        {s.summary}
                      </div>
                    </div>
                  </div>

                  <div className="plg-card-foot">
                    <div className="plg-card-meta">
                      <span className="plg-meta-chip">{meta.categoryLabel}</span>
                      <span className="plg-meta-text">
                        {fieldCount > 0 ? `${fieldCount} 项配置` : s.id === 'knowledge' ? `${s.kbDocs?.length ?? 0} 份文档` : '即开即用'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`plg-card-action${d.enabled ? ' on' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        setExpandedId(s.id)
                      }}
                    >
                      {d.enabled ? '已启用 · 配置' : '配置'}
                    </button>
                  </div>
                </div>
              )
            }

            return (
              <div key={s.id} className={`plg-card expanded${d.enabled ? ' enabled' : ''}`}>
                <div className="plg-exp-head">
                  <div className="plg-exp-head-left">
                    <div className="plg-icon lg" style={{ background: meta.bg }}>
                      <PluginGlyph glyph={meta.glyph} />
                    </div>
                    <div className="plg-exp-titles">
                      <div className="plg-card-title-row">
                        <span className="plg-card-title">{s.title}</span>
                        <code className="skill-tool mono">{s.tool}</code>
                        <span className="plg-meta-chip">{meta.categoryLabel}</span>
                      </div>
                      <div className="plg-exp-summary">{s.summary}</div>
                    </div>
                  </div>

                  <div className="plg-exp-head-actions">
                    <label className="plg-switch" title={d.enabled ? '点击停用插件' : '点击启用插件'}>
                      <input
                        type="checkbox"
                        checked={d.enabled}
                        onChange={(e) =>
                          setDrafts((x) => ({ ...x, [s.id]: { ...x[s.id], enabled: e.target.checked } }))
                        }
                      />
                      <span className="plg-switch-track" />
                      <span className="plg-switch-label">{d.enabled ? '已启用' : '已停用'}</span>
                    </label>
                    {s.id === 'knowledge' && (
                      <button type="button" className="mc-btn kb-import-btn" onClick={() => onImportKb?.()}>
                        ＋ 导入文档
                      </button>
                    )}
                    <button type="button" className="mc-btn" onClick={() => setDocOpen(showDoc ? null : s.id)}>
                      {showDoc ? '收起说明' : '查看说明'}
                    </button>
                    <button
                      type="button"
                      className="plg-collapse-btn"
                      title="取消并收起"
                      onClick={() => handleCollapse(s)}
                    >
                      收起 ▴
                    </button>
                  </div>
                </div>

                {s.id === 'knowledge' && (
                  <div className="kb-docs">
                    {(s.kbDocs?.length ?? 0) === 0 ? (
                      <div className="kb-empty">
                        还没有文档：点「＋ 导入文档」选择 .md / .markdown / .txt 文件（同名覆盖，单文件 ≤ 1MB）。
                      </div>
                    ) : (
                      <>
                        <div className="kb-docs-head">已导入 {s.kbDocs!.length} 份文档（导入/移除即时生效，无需保存）</div>
                        {s.kbDocs!.map((doc) => (
                          <div key={doc.name} className="kb-doc-row">
                            <span className="kb-doc-name mono" title={doc.name}>
                              {doc.name}
                            </span>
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

                {s.fields.length > 0 && (
                  <div className="plg-exp-fields">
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
                )}

                <div className="plg-exp-foot">
                  <span className="plg-exp-hint">
                    {skillDirty ? '配置已修改，点击「保存并收起」生效' : '凭据仅保存在本机数据目录，界面仅显示掩码'}
                  </span>
                  <div className="plg-exp-foot-btns">
                    <button type="button" className="plg-btn-cancel" onClick={() => handleCollapse(s)}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="plg-btn-save"
                      disabled={saving}
                      onClick={handleSaveAndCollapse}
                    >
                      {saving ? '保存中…' : skillDirty ? '保存并收起' : '完成并收起'}
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
