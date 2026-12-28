import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { sendCmd } from '../bridge'
import type { Provider, SessionItem } from '../types'

export type ScheduleMode = 'read-only' | 'full' | 'guarded'

export interface ScheduledTaskItem {
  id: string
  name: string
  cron: string
  prompt: string
  cwd: string
  mode?: ScheduleMode
  group?: string
  model?: string
  /** 与 model 配套的供应商 id（同名模型跨供应商时不歧义） */
  providerId?: string
  expiresAt?: number
  sessionId?: string
  enabled: boolean
  lastRunAt?: number
  createdAt: number
}

type RepeatPreset =
  | 'daily'
  | 'weekdays'
  | 'mon'
  | 'tue'
  | 'wed'
  | 'thu'
  | 'fri'
  | 'sat'
  | 'sun'
  | 'monthly1'
  | 'hourly'
  | 'custom'

type ExpiryPreset = 'forever' | '7d' | '30d' | '90d'

interface TaskTemplate {
  id: string
  name: string
  summary: string
  prompt: string
  repeat: RepeatPreset
  time: string
  mode: ScheduleMode
  icon: 'news' | 'lang' | 'code' | 'report'
}

const TEMPLATES: TaskTemplate[] = [
  {
    id: 'ai-news',
    name: '每日 AI 新闻推送',
    summary: '关注当天 AI 领域的重要动态，侧重 AI coding 与具身智能进展…',
    prompt:
      '关注当天 AI 领域的重要动态，侧重 AI coding 与具身智能方向。筛选 3-5 条有价值的信息，简要说明事件内容及值得关注的原因。结合已有记忆里之前推送过的内容，尽量不要重复。',
    repeat: 'daily',
    time: '09:00',
    mode: 'read-only',
    icon: 'news',
  },
  {
    id: 'daily-words',
    name: '每日 5 个英语单词',
    summary: '每天推荐 5 个高频实用英语单词，包含词义、音标、例句与记忆…',
    prompt:
      '每天推荐 5 个高频实用英语单词（偏科技与职场交流场景），每个单词给出音标、核心释义、1 个地道例句和简短记忆技巧，避免与近期推荐重复。',
    repeat: 'daily',
    time: '08:30',
    mode: 'read-only',
    icon: 'lang',
  },
  {
    id: 'repo-inspect',
    name: '工作日代码与日志巡检',
    summary: '检查当前工作区最近改动与运行日志，汇总异常与待处理风险…',
    prompt:
      '检查当前工作区最近 24 小时的 git 提交记录和本地日志（如有），梳理可能存在的报错、未完成 TODO 或潜在回归风险，输出简明巡检清单。',
    repeat: 'weekdays',
    time: '09:00',
    mode: 'read-only',
    icon: 'code',
  },
  {
    id: 'weekly-report',
    name: '每周项目进度周报',
    summary: '汇总本周工作区提交记录与关键变更，生成结构化周报草稿…',
    prompt:
      '统计当前工作区近 7 天的 git 提交记录与关键功能变更，按「本周完成 / 遇到问题 / 下周计划」结构生成一份精炼的项目周报草稿。',
    repeat: 'fri',
    time: '17:30',
    mode: 'read-only',
    icon: 'report',
  },
]

const REPEAT_OPTIONS: Array<{ value: RepeatPreset; label: string }> = [
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '工作日 (周一至周五)' },
  { value: 'mon', label: '每周一' },
  { value: 'tue', label: '每周二' },
  { value: 'wed', label: '每周三' },
  { value: 'thu', label: '每周四' },
  { value: 'fri', label: '每周五' },
  { value: 'sat', label: '每周六' },
  { value: 'sun', label: '每周日' },
  { value: 'monthly1', label: '每月 1 号' },
  { value: 'hourly', label: '每小时整点' },
  { value: 'custom', label: '自定义 Cron' },
]

const EXPIRY_OPTIONS: Array<{ value: ExpiryPreset; label: string }> = [
  { value: 'forever', label: '长期有效' },
  { value: '7d', label: '7 天内有效' },
  { value: '30d', label: '30 天内有效' },
  { value: '90d', label: '90 天内有效' },
]

function buildCron(repeat: RepeatPreset, time: string, customCron: string): string {
  if (repeat === 'custom') return customCron.trim()
  const [hhRaw, mmRaw] = time.split(':')
  const hh = Number.isInteger(Number(hhRaw)) ? Math.max(0, Math.min(23, Number(hhRaw))) : 9
  const mm = Number.isInteger(Number(mmRaw)) ? Math.max(0, Math.min(59, Number(mmRaw))) : 0
  switch (repeat) {
    case 'daily':
      return `${mm} ${hh} * * *`
    case 'weekdays':
      return `${mm} ${hh} * * 1-5`
    case 'mon':
      return `${mm} ${hh} * * 1`
    case 'tue':
      return `${mm} ${hh} * * 2`
    case 'wed':
      return `${mm} ${hh} * * 3`
    case 'thu':
      return `${mm} ${hh} * * 4`
    case 'fri':
      return `${mm} ${hh} * * 5`
    case 'sat':
      return `${mm} ${hh} * * 6`
    case 'sun':
      return `${mm} ${hh} * * 0`
    case 'monthly1':
      return `${mm} ${hh} 1 * *`
    case 'hourly':
      return `${mm} * * * *`
  }
}

function parseCronToForm(cron: string): { repeat: RepeatPreset; time: string; customCron: string } {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return { repeat: 'custom', time: '09:00', customCron: cron }
  const [mmF, hhF, domF, monF, dowF] = parts as [string, string, string, string, string]
  if (/^\d+$/.test(mmF) && hhF === '*' && domF === '*' && monF === '*' && dowF === '*') {
    return { repeat: 'hourly', time: `00:${mmF.padStart(2, '0')}`, customCron: cron }
  }
  if (/^\d+$/.test(mmF) && /^\d+$/.test(hhF) && monF === '*') {
    const time = `${hhF.padStart(2, '0')}:${mmF.padStart(2, '0')}`
    if (domF === '*' && dowF === '*') return { repeat: 'daily', time, customCron: cron }
    if (domF === '*' && dowF === '1-5') return { repeat: 'weekdays', time, customCron: cron }
    if (domF === '1' && dowF === '*') return { repeat: 'monthly1', time, customCron: cron }
    const dowMap: Record<string, RepeatPreset> = {
      '0': 'sun',
      '7': 'sun',
      '1': 'mon',
      '2': 'tue',
      '3': 'wed',
      '4': 'thu',
      '5': 'fri',
      '6': 'sat',
    }
    if (domF === '*' && dowMap[dowF]) return { repeat: dowMap[dowF]!, time, customCron: cron }
  }
  return { repeat: 'custom', time: '09:00', customCron: cron }
}

function describeCron(cron: string): string {
  const parsed = parseCronToForm(cron)
  if (parsed.repeat === 'custom') return `Cron: ${cron}`
  if (parsed.repeat === 'hourly') return `每小时第 ${parsed.time.slice(3)} 分`
  const lbl = REPEAT_OPTIONS.find((o) => o.value === parsed.repeat)?.label ?? ''
  return `${lbl} ${parsed.time}`
}

function expiryToTimestamp(preset: ExpiryPreset): number | null {
  const now = Date.now()
  if (preset === '7d') return now + 7 * 86_400_000
  if (preset === '30d') return now + 30 * 86_400_000
  if (preset === '90d') return now + 90 * 86_400_000
  return null
}

function fmtDate(ts?: number): string {
  if (!ts) return '尚未触发'
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

const TemplateIcon = ({ kind }: { kind: TaskTemplate['icon'] }) => {
  if (kind === 'news') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
        <rect x="2.2" y="2.4" width="11.6" height="11.2" rx="2" stroke="currentColor" strokeWidth="1.35" />
        <path d="M5 6h6M5 8.8h6M5 11.4h3.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      </svg>
    )
  }
  if (kind === 'lang') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
        <path d="M2.5 4.2h6M5.5 2.5v1.7M4 4.2c0 2.4 1.3 4.3 3.4 5.2M7.2 4.2c-.5 2-1.8 3.8-4.2 5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M9.2 13.2 11.4 7l2.2 6.2M10 11.2h2.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (kind === 'code') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
        <path d="M5.6 4.8 2.4 8l3.2 3.2M10.4 4.8 13.6 8l-3.2 3.2M9 3.6 7 12.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M3 13V7.5M8 13V3.5M13 13V5.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

/** 定时任务弹窗里的模型选择菜单：复用底栏模型菜单样式（搜索框 + 按供应商分组 + 选中 ✓） */
function ScheduleModelMenu({
  anchor,
  providers,
  model,
  providerId,
  onPick,
  onClose,
}: {
  anchor: DOMRect
  providers: Provider[]
  model: string
  providerId: string
  onPick: (providerId: string, model: string) => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const groups = useMemo(
    () =>
      providers.map((p) => {
        const list = (p.models?.length ? p.models : p.model ? [p.model] : []).filter(Boolean)
        const name = p.name || p.baseURL || p.id
        const filtered = needle
          ? list.filter((m) => m.toLowerCase().includes(needle) || name.toLowerCase().includes(needle))
          : list
        return { p, name, filtered }
      }),
    [providers, needle],
  )
  const width = 300
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8))
  const spaceUp = anchor.top - 8
  const spaceDown = window.innerHeight - anchor.bottom - 8
  const openUp = spaceUp >= 280 || spaceUp >= spaceDown
  const style: React.CSSProperties = openUp
    ? { left, bottom: Math.max(8, window.innerHeight - anchor.top + 6), width }
    : { left, top: anchor.bottom + 6, width }
  const noMatch = groups.every((g) => g.filtered.length === 0)
  // 任务里记的模型在当前配置里已不存在（供应商被删/模型被下架）时，补一条「当前设置」免得选中态凭空消失
  const currentMissing =
    Boolean(model) &&
    !providers.some((p) => {
      if (providerId && p.id !== providerId) return false
      if (p.model === model) return true
      return p.models?.includes(model) ?? false
    })

  return createPortal(
    <>
      <div
        className="menu-mask sch-model-mask"
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
      />
      <div
        className="menu model-menu sch-model-menu"
        style={style}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="menu-label">搜索模型</div>
        <input
          className="menu-search"
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="按名字过滤…"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onClose()
            }
          }}
        />
        <div className="menu-scroll">
          {!needle && (
            <div className="menu-group">
              <div className="menu-group-name">默认</div>
              <button
                type="button"
                className={`menu-row${model ? '' : ' active'}`}
                onClick={() => {
                  onPick('', '')
                  onClose()
                }}
              >
                <span className="menu-row-text">跟随全局设置</span>
                {!model && <span className="menu-check">✓</span>}
              </button>
            </div>
          )}
          {currentMissing && (
            <div className="menu-group">
              <div className="menu-group-name">当前设置</div>
              <button type="button" className="menu-row active" onClick={onClose}>
                <span className="menu-row-text">{model}</span>
                <span className="menu-check">✓</span>
              </button>
            </div>
          )}
          {noMatch && <div className="menu-empty">没有匹配的模型</div>}
          {groups.map(({ p, name, filtered }) =>
            filtered.length === 0 ? null : (
              <div key={p.id} className="menu-group">
                <div className="menu-group-name">{name}</div>
                {filtered.map((m) => {
                  const active = p.id === providerId && m === model
                  return (
                    <button
                      key={`${p.id}-${m}`}
                      type="button"
                      className={`menu-row${active ? ' active' : ''}`}
                      onClick={() => {
                        onPick(p.id, m)
                        onClose()
                      }}
                    >
                      <span className="menu-row-text">{m}</span>
                      {active && <span className="menu-check">✓</span>}
                    </button>
                  )
                })}
              </div>
            ),
          )}
        </div>
      </div>
    </>,
    document.body,
  )
}

interface EditorState {
  editingId: string | null
  name: string
  prompt: string
  group: string
  mode: ScheduleMode
  model: string
  providerId: string
  repeat: RepeatPreset
  time: string
  customCron: string
  expiry: ExpiryPreset
  cwd: string
}

export function ScheduledTasksView({
  tasks,
  sessions,
  providers,
  currentCwd,
  onBackToChat,
  onOpenSession,
}: {
  tasks: ScheduledTaskItem[]
  sessions: SessionItem[]
  providers: Provider[]
  currentCwd: string
  onBackToChat?: () => void
  onOpenSession?: (sessionId: string) => void
}) {
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  // 模型菜单的锚点矩形（null = 收起）
  const [modelMenuRect, setModelMenuRect] = useState<DOMRect | null>(null)

  const groups = useMemo(() => {
    const set = new Set<string>()
    for (const s of sessions) {
      const g = (s.group ?? '').trim()
      if (g) set.add(g)
    }
    return [...set].sort()
  }, [sessions])

  // 旧任务只存了 model 没存 providerId 时，按模型名反查所属供应商（模型选择菜单本身直接按 providers 分组渲染）
  const providerIdForModel = (model: string): string => {
    if (!model) return ''
    const hit =
      providers.find((p) => p.model === model || (p.models?.length ? p.models.includes(model) : false)) ??
      providers.find((p) => p.models?.includes(model))
    return hit?.id ?? ''
  }

  const openBlankModal = () => {
    setModelMenuRect(null)
    setEditor({
      editingId: null,
      name: '',
      prompt: '',
      group: '',
      mode: 'read-only',
      model: '',
      providerId: '',
      repeat: 'daily',
      time: '09:00',
      customCron: '0 9 * * *',
      expiry: 'forever',
      cwd: currentCwd,
    })
  }

  const openTemplateModal = (tpl: TaskTemplate) => {
    setModelMenuRect(null)
    setEditor({
      editingId: null,
      name: tpl.name,
      prompt: tpl.prompt,
      group: '',
      mode: tpl.mode,
      model: '',
      providerId: '',
      repeat: tpl.repeat,
      time: tpl.time,
      customCron: buildCron(tpl.repeat, tpl.time, '0 9 * * *'),
      expiry: 'forever',
      cwd: currentCwd,
    })
  }

  const openEditModal = (t: ScheduledTaskItem) => {
    setModelMenuRect(null)
    const parsed = parseCronToForm(t.cron)
    let expiry: ExpiryPreset = 'forever'
    if (t.expiresAt) {
      const days = Math.round((t.expiresAt - Date.now()) / 86_400_000)
      if (days <= 10) expiry = '7d'
      else if (days <= 45) expiry = '30d'
      else expiry = '90d'
    }
    setEditor({
      editingId: t.id,
      name: t.name,
      prompt: t.prompt,
      group: t.group ?? '',
      mode: t.mode ?? 'read-only',
      model: t.model ?? '',
      providerId: t.providerId ?? providerIdForModel(t.model ?? ''),
      repeat: parsed.repeat,
      time: parsed.time,
      customCron: parsed.customCron,
      expiry,
      cwd: t.cwd || currentCwd,
    })
  }

  const submitEditor = () => {
    if (!editor) return
    const cron = buildCron(editor.repeat, editor.time, editor.customCron)
    if (!editor.prompt.trim() || cron.split(/\s+/).length !== 5) return
    const expiresAt = expiryToTimestamp(editor.expiry)
    if (editor.editingId) {
      void sendCmd({
        cmd: 'schedule-update',
        id: editor.editingId,
        name: editor.name.trim() || '定时任务',
        cron,
        prompt: editor.prompt.trim(),
        cwd: editor.cwd.trim() || currentCwd,
        mode: editor.mode,
        group: editor.group,
        model: editor.model,
        providerId: editor.model ? editor.providerId : '',
        expiresAt,
      })
    } else {
      void sendCmd({
        cmd: 'schedule-add',
        name: editor.name.trim() || '定时任务',
        cron,
        prompt: editor.prompt.trim(),
        cwd: editor.cwd.trim() || currentCwd,
        mode: editor.mode,
        ...(editor.group ? { group: editor.group } : {}),
        ...(editor.model ? { model: editor.model } : {}),
        ...(editor.model && editor.providerId ? { providerId: editor.providerId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      })
    }
    setEditor(null)
  }

  const compiledCron = editor ? buildCron(editor.repeat, editor.time, editor.customCron) : ''
  const cronValid = compiledCron.trim().split(/\s+/).length === 5
  const modelTriggerText = !editor?.model
    ? '默认模型'
    : editor.model
  const modelTriggerTitle = !editor?.model
    ? '为该定时任务指定模型（当前跟随全局默认）'
    : `当前指定：${editor.model}${editor.providerId ? `（${providers.find((p) => p.id === editor.providerId)?.name || editor.providerId}）` : ''}`

  return (
    <div className="sch-page">
      <div className="sch-header">
        <div className="sch-header-left">
          <h2 className="sch-title">定时任务</h2>
          {tasks.length > 0 && <span className="sch-count">{tasks.filter((t) => t.enabled).length} / {tasks.length} 启用</span>}
        </div>
        <div className="sch-header-right">
          {onBackToChat && (
            <button type="button" className="sch-btn" onClick={onBackToChat}>
              返回对话
            </button>
          )}
          <button type="button" className="sch-btn primary" onClick={openBlankModal}>
            ＋ 新建定时任务
          </button>
        </div>
      </div>

      <div className="sch-body">
        {tasks.length === 0 ? (
          <div className="sch-empty">
            <div className="sch-empty-ico" aria-hidden>
              <svg width="52" height="52" viewBox="0 0 48 48" fill="none">
                <circle cx="24" cy="26" r="15" stroke="currentColor" strokeWidth="2.4" />
                <path d="M19 8h10M24 8v3" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                <path d="M13 14l-2.5-2.5M35 14l2.5-2.5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                <path d="M24 19v7.5l5 3" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <div className="sch-empty-title">暂无定时任务</div>
            <div className="sch-empty-sub">点击右上角新建，或从下方常用任务一键创建自动巡检与定时推送</div>
          </div>
        ) : (
          <div className="sch-list">
            {tasks.map((t) => {
              const expired = Boolean(t.expiresAt && Date.now() > t.expiresAt)
              return (
                <div key={t.id} className={`sch-card${!t.enabled || expired ? ' muted' : ''}`}>
                  <div className="sch-card-main">
                    <div className="sch-card-head">
                      <span className="sch-card-name">{t.name}</span>
                      <span className="sch-pill accent">{describeCron(t.cron)}</span>
                      <span className={`sch-pill ${t.mode === 'full' ? 'danger' : t.mode === 'guarded' ? 'warn' : 'ok'}`}>
                        {t.mode === 'full' ? '允许完全访问' : t.mode === 'guarded' ? '工作区内修改' : '只读巡检'}
                      </span>
                      {t.group && <span className="sch-pill">分组：{t.group}</span>}
                      {t.model && <span className="sch-pill mono">{t.model}</span>}
                      {expired && <span className="sch-pill warn">已过期</span>}
                    </div>
                    <div className="sch-card-prompt" title={t.prompt}>
                      {t.prompt}
                    </div>
                    <div className="sch-card-meta mono">
                      <span>上次运行：{fmtDate(t.lastRunAt)}</span>
                      <span>·</span>
                      <span title={t.cwd}>目录：{t.cwd}</span>
                      {t.expiresAt && (
                        <>
                          <span>·</span>
                          <span>有效期至：{fmtDate(t.expiresAt)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="sch-card-acts">
                    {t.sessionId && onOpenSession && (
                      <button
                        type="button"
                        className="sch-btn"
                        title="打开该定时任务对应的持久对话"
                        onClick={() => onOpenSession(t.sessionId!)}
                      >
                        查看对话
                      </button>
                    )}
                    <button
                      type="button"
                      className="sch-btn"
                      disabled={runningId === t.id}
                      title="立即在专属对话中运行一次该任务"
                      onClick={() => {
                        setRunningId(t.id)
                        void sendCmd({ cmd: 'schedule-run', id: t.id })
                        window.setTimeout(() => setRunningId((cur) => (cur === t.id ? null : cur)), 1500)
                      }}
                    >
                      {runningId === t.id ? '已触发' : '立即运行'}
                    </button>
                    <button
                      type="button"
                      className="sch-btn"
                      onClick={() => openEditModal(t)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={t.enabled}
                      className={`sch-switch${t.enabled ? ' on' : ''}`}
                      title={t.enabled ? '点击停用' : '点击启用'}
                      onClick={() => void sendCmd({ cmd: 'schedule-toggle', id: t.id, enabled: !t.enabled })}
                    >
                      <span className="sch-switch-thumb" />
                    </button>
                    <button
                      type="button"
                      className="sch-btn ghost-danger"
                      onClick={() => void sendCmd({ cmd: 'schedule-remove', id: t.id })}
                    >
                      删除
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div className="sch-tpl-section">
          <div className="sch-tpl-title">试试这些常用任务</div>
          <div className="sch-tpl-grid">
            {TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="sch-tpl-card"
                onClick={() => openTemplateModal(tpl)}
              >
                <div className="sch-tpl-card-head">
                  <span className="sch-tpl-ico">
                    <TemplateIcon kind={tpl.icon} />
                  </span>
                  <span className="sch-tpl-name">{tpl.name}</span>
                </div>
                <div className="sch-tpl-desc">{tpl.summary}</div>
              </button>
            ))}
          </div>
        </div>
      </div>

      {editor && (
        <div className="sch-modal-mask" onClick={() => setEditor(null)}>
          <div className="sch-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sch-modal-head">
              <span className="sch-modal-title">{editor.editingId ? '编辑定时任务' : '新建定时任务'}</span>
              <button type="button" className="sch-modal-x" aria-label="关闭" onClick={() => setEditor(null)}>
                ×
              </button>
            </div>

            <input
              type="text"
              className="sch-name-input"
              placeholder="输入任务名称，例如：每日 AI 新闻推送"
              value={editor.name}
              onChange={(e) => setEditor({ ...editor, name: e.target.value })}
              autoFocus
            />

            <div className="sch-prompt-box">
              <textarea
                className="sch-prompt-ta"
                rows={4}
                placeholder="输入定时触发时要执行的完整指令…"
                value={editor.prompt}
                onChange={(e) => setEditor({ ...editor, prompt: e.target.value })}
              />
              <div className="sch-prompt-bar">
                <div className="sch-prompt-bar-left">
                  <label className="sch-inline-select" title="触发生成的会话自动归属到该分组">
                    <span className="sch-inline-ico" aria-hidden>
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                        <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.2 1.2h4.8A1.5 1.5 0 0 1 14 5.7v5.8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" stroke="currentColor" strokeWidth="1.3" />
                      </svg>
                    </span>
                    <select
                      value={editor.group}
                      onChange={(e) => setEditor({ ...editor, group: e.target.value })}
                    >
                      <option value="">选择分组（默认）</option>
                      {groups.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label
                    className={`sch-inline-select${editor.mode === 'full' ? ' danger' : editor.mode === 'guarded' ? ' warn' : ''}`}
                    title="后台定时任务的执行权限档位"
                  >
                    <span className="sch-inline-ico" aria-hidden>
                      {editor.mode === 'full' ? '⚠' : editor.mode === 'guarded' ? '✎' : '◐'}
                    </span>
                    <select
                      value={editor.mode}
                      onChange={(e) => setEditor({ ...editor, mode: e.target.value as ScheduleMode })}
                    >
                      <option value="read-only">只读巡检（推荐）</option>
                      <option value="full">允许完全访问</option>
                      <option value="guarded">工作区内修改（需审批）</option>
                    </select>
                  </label>
                </div>

                <div className="sch-prompt-bar-right">
                  <button
                    type="button"
                    className="sch-inline-select sch-model-trigger"
                    title={modelTriggerTitle}
                    aria-haspopup="listbox"
                    aria-expanded={Boolean(modelMenuRect)}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect()
                      setModelMenuRect((cur) => (cur ? null : r))
                    }}
                  >
                    <span className="sch-inline-ico" aria-hidden>⚡</span>
                    <span className="sch-model-trigger-name">{modelTriggerText}</span>
                    <span className="sch-model-trigger-chev" aria-hidden>▾</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="sch-schedule-row">
              <label className="sch-field-box">
                <span className="sch-field-lbl">重复：</span>
                <select
                  className="sch-field-ctrl"
                  value={editor.repeat}
                  onChange={(e) => setEditor({ ...editor, repeat: e.target.value as RepeatPreset })}
                >
                  {REPEAT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              {editor.repeat === 'custom' ? (
                <label className="sch-field-box">
                  <span className="sch-field-lbl">Cron：</span>
                  <input
                    type="text"
                    className="sch-field-ctrl mono"
                    placeholder="0 9 1 * 1"
                    value={editor.customCron}
                    onChange={(e) => setEditor({ ...editor, customCron: e.target.value })}
                  />
                </label>
              ) : (
                <label className="sch-field-box">
                  <span className="sch-field-lbl">时间：</span>
                  <input
                    type="time"
                    className="sch-field-ctrl mono"
                    value={editor.time}
                    onChange={(e) => setEditor({ ...editor, time: e.target.value })}
                  />
                </label>
              )}

              <label className="sch-field-box">
                <span className="sch-field-lbl">有效期：</span>
                <select
                  className="sch-field-ctrl"
                  value={editor.expiry}
                  onChange={(e) => setEditor({ ...editor, expiry: e.target.value as ExpiryPreset })}
                >
                  {EXPIRY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="sch-modal-foot">
              <div className="sch-cron-hint mono" title={editor.cwd}>
                {cronValid ? `Cron: ${compiledCron}` : 'Cron 格式应为 5 字段（分 时 日 月 周）'} · 目录：{editor.cwd || currentCwd}
              </div>
              <div className="sch-modal-acts">
                <button type="button" className="sch-btn" onClick={() => setEditor(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="sch-btn primary solid"
                  disabled={!editor.prompt.trim() || !cronValid}
                  onClick={submitEditor}
                >
                  确定
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {editor && modelMenuRect && (
        <ScheduleModelMenu
          anchor={modelMenuRect}
          providers={providers}
          model={editor.model}
          providerId={editor.providerId}
          onPick={(pid, m) => setEditor({ ...editor, providerId: pid, model: m })}
          onClose={() => setModelMenuRect(null)}
        />
      )}
    </div>
  )
}
