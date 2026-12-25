import { memo, useEffect, useRef, useState } from 'react'
import type { CustomCommandBrief, JobItem, Mode, ReasoningEffort, SubagentSummaryPayload } from '../types'
import type { PendingFile, QueuedMessage } from '../store'
import { BranchPicker } from './BranchPicker'
import { JobsBar } from './JobsBar'
import { SubagentsBar } from './SubagentsBar'
import { QueuedMessagesBar } from './QueuedMessagesBar'

interface Props {
  running: boolean
  mode: Mode
  onMode: (rect: DOMRect) => void
  onSend: (text: string) => void
  onStop: () => void
  model: string
  onModel: (rect: DOMRect) => void
  /** 思考等级：显示在模型名右侧 */
  reasoning: ReasoningEffort
  onReasoning: (rect: DOMRect) => void
  onSettings: () => void
  files: PendingFile[]
  fileUrls: Record<string, string>
  onAttach: () => void
  onRemoveFile: (path: string) => void
  onPreview: (path: string) => void
  cwd: string
  onPickFolder: () => void
  /** 上下文用量百分比（null = 还不知道窗口大小） */
  contextPct: number | null
  onContext: (rect: DOMRect) => void
  queuedMessages: QueuedMessage[]
  onSendQueuedNow: (id: string) => void
  onEditQueued: (id: string) => void
  onDeleteQueued: (id: string) => void
  /** 后台作业快照（进行中/已结束），空数组时不显示作业条 */
  jobs?: JobItem[]
  onKillJob?: (id: string) => void
  onClearJobs?: (ids?: string[]) => void
  /** 异步子代理快照（进行中/已结束），空数组时不显示 */
  subagents?: SubagentSummaryPayload[]
  onCancelSubagent?: (id: string) => void
  onClearSubagents?: (ids?: string[]) => void
  /** 项目/全局自定义斜杠命令 */
  customCommands?: CustomCommandBrief[]
  draft?: { id: number; text: string } | null
  /** 从助手最后一条回复提取的下一步建议：输入框为空时显示，按 Tab 直接填入 */
  suggestion?: string
  /** 当前是否有模态弹窗打开（弹窗打开时不抢全局 Tab 焦点切换） */
  modalOpen?: boolean
}

const MODE_LABEL: Record<Mode, string> = {
  'read-only': '只读',
  plan: '计划模式',
  guarded: '工作区内修改',
  full: '完全权限',
}
const MODE_ICON: Record<Mode, string> = {
  'read-only': '◐',
  plan: '◧',
  guarded: '✎',
  full: '⚠',
}

/**
 * 思考等级在 pill 上的短标签。
 * auto 显示成「思考 自动」而不是把四档等宽展示：多数时候用户不会动它，
 * 但一眼要能看出当前档位，不能只放一个看不出状态的图标。
 */
const REASONING_SHORT: Record<ReasoningEffort, string> = {
  auto: '自动',
  low: '快速',
  medium: '标准',
  high: '深入',
}
const REASONING_ICON: Record<ReasoningEffort, string> = {
  auto: '◇',
  low: '○',
  medium: '◐',
  high: '●',
}

const shorter = (name: string, max = 14): string => {
  if (name.length <= max) return name
  const parts = name.split(/[\\/]/)
  const tail = parts[parts.length - 1] || name
  return tail.length <= max ? tail : `${tail.slice(0, max - 1)}…`
}

const cwdLabel = (cwd: string): string => {
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts.length >= 2 ? `${parts[parts.length - 2]}\\${parts[parts.length - 1]}` : cwd
}

const isImage = (name: string): boolean => /\.(png|jpe?g|gif|webp)$/i.test(name)

const SLASH_COMMANDS: Array<{ cmd: string; hint: string; desc: string; takesArg?: boolean }> = [
  { cmd: '/compact', hint: '/compact', desc: '压缩早期上下文并写入持久摘要' },
  { cmd: '/undo', hint: '/undo [轮次]', desc: '撤销本会话最近一轮文件改动' },
  { cmd: '/new', hint: '/new', desc: '开启新对话' },
  { cmd: '/chapter', hint: '/chapter', desc: '网文插件：在当前对话中按上下文包续写下一章' },
  { cmd: '/cost', hint: '/cost', desc: '查看本会话 token 用量统计' },
  { cmd: '/mode', hint: '/mode read-only|plan|guarded|full', desc: '切换权限档位', takesArg: true },
  { cmd: '/model', hint: '/model <模型名>', desc: '切换当前模型', takesArg: true },
  { cmd: '/help', hint: '/help', desc: '显示可用斜杠命令' },
]

export function ComposerView({
  running,
  mode,
  onMode,
  onSend,
  onStop,
  model,
  onModel,
  reasoning,
  onReasoning,
  onSettings,
  files,
  fileUrls,
  onAttach,
  onRemoveFile,
  onPreview,
  cwd,
  onPickFolder,
  contextPct,
  onContext,
  queuedMessages,
  onSendQueuedNow,
  onEditQueued,
  onDeleteQueued,
  jobs,
  onKillJob,
  onClearJobs,
  subagents,
  onCancelSubagent,
  onClearSubagents,
  customCommands,
  draft,
  suggestion,
  modalOpen,
}: Props) {
  const [text, setText] = useState('')
  const [slashIdx, setSlashIdx] = useState(0)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const lastDraftId = useRef(0)

  useEffect(() => {
    if (!draft || draft.id === lastDraftId.current) return
    lastDraftId.current = draft.id
    setText(draft.text)
    requestAnimationFrame(() => {
      const el = taRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(draft.text.length, draft.text.length)
    })
  }, [draft])

  const allSlashCommands = [
    ...SLASH_COMMANDS,
    ...(customCommands ?? []).map((c) => ({
      cmd: `/${c.name}`,
      hint: `/${c.name}`,
      desc: `[自定义] ${c.description}`,
      takesArg: false,
    })),
  ]
  const slashPrefix = text.startsWith('/') && !text.includes('\n') && !text.includes(' ') ? text.toLowerCase() : ''
  const slashMatches = slashPrefix ? allSlashCommands.filter((c) => c.cmd.startsWith(slashPrefix)) : []

  useEffect(() => {
    setSlashIdx(0)
  }, [slashPrefix])

  useEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`
  }, [text])

  const pickSlash = (c: (typeof SLASH_COMMANDS)[number]) => {
    if (c.takesArg) {
      setText(`${c.cmd} `)
      taRef.current?.focus()
    } else {
      onSend(c.cmd)
      setText('')
    }
  }

  const activeSuggestion = !running && !text && suggestion ? suggestion : ''

  const acceptSuggestion = () => {
    if (!activeSuggestion) return
    setText(activeSuggestion)
    requestAnimationFrame(() => {
      const el = taRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(activeSuggestion.length, activeSuggestion.length)
    })
  }

  // 看完回复后即使没点输入框，直接按一下 Tab 也能把建议写入对话框并自动聚焦
  useEffect(() => {
    if (!activeSuggestion || modalOpen) return
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
      const target = e.target as HTMLElement | null
      if (target && target !== taRef.current) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
      }
      e.preventDefault()
      setText(activeSuggestion)
      requestAnimationFrame(() => {
        const el = taRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(activeSuggestion.length, activeSuggestion.length)
      })
    }
    window.addEventListener('keydown', onWinKey)
    return () => window.removeEventListener('keydown', onWinKey)
  }, [activeSuggestion, modalOpen])

  const submit = () => {
    if (!text.trim() && files.length === 0) return
    onSend(text)
    setText('')
  }

  return (
    <div className="composer-wrap">
      {slashMatches.length > 0 && (
        <div className="slash-menu">
          {slashMatches.map((c, i) => (
            <button
              key={c.cmd}
              className={`slash-row${i === slashIdx ? ' active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault()
                pickSlash(c)
              }}
            >
              <code className="slash-cmd">{c.hint}</code>
              <span className="slash-desc">{c.desc}</span>
            </button>
          ))}
        </div>
      )}
      <SubagentsBar
        subagents={subagents ?? []}
        onCancel={(id) => onCancelSubagent?.(id)}
        onClear={onClearSubagents}
      />
      <JobsBar jobs={jobs ?? []} onKill={(id) => onKillJob?.(id)} onClear={onClearJobs} />
      <QueuedMessagesBar
        items={queuedMessages}
        running={running}
        onSendNow={onSendQueuedNow}
        onEdit={onEditQueued}
        onDelete={onDeleteQueued}
      />
      <div className="composer">
        {files.length > 0 && (
          <div className="attachments">
            {files.map((f) => {
              const url = fileUrls[f.path]
              return (
                <span key={f.path} className={`attach${url ? ' with-thumb' : ''}`} title={f.path}>
                  {url && isImage(f.name) ? (
                    <button className="thumb" onClick={() => onPreview(f.path)}>
                      <img src={url} alt={f.name} />
                    </button>
                  ) : null}
                  <span className="attach-name">{shorter(f.name, 20)}</span>
                  <button className="attach-x" onClick={() => onRemoveFile(f.path)} title="移除">
                    ×
                  </button>
                </span>
              )
            })}
          </div>
        )}
        <div className="composer-input-row">
          <textarea
            ref={taRef}
            value={text}
            placeholder={
              running
                ? '这一轮还在跑：Enter 加入待发送队列（可点 → 立即插话）…'
                : activeSuggestion || '说点什么…（Enter 发送 · Shift+Enter 换行 · 输入 / 用斜杠命令）'
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (slashMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSlashIdx((i) => (i + 1) % slashMatches.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length)
                  return
                }
                if (e.key === 'Tab') {
                  e.preventDefault()
                  const picked = slashMatches[slashIdx] ?? slashMatches[0]
                  if (picked) {
                    setText(picked.takesArg ? `${picked.cmd} ` : picked.cmd)
                  }
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  const picked = slashMatches[slashIdx] ?? slashMatches[0]
                  if (picked && picked.cmd !== text.trim().toLowerCase()) {
                    e.preventDefault()
                    pickSlash(picked)
                    return
                  }
                }
              }
              if (e.key === 'Tab' && !e.shiftKey && activeSuggestion) {
                e.preventDefault()
                acceptSuggestion()
                return
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
            rows={1}
          />
          {activeSuggestion && (
            <button
              type="button"
              className="composer-tab-hint"
              onMouseDown={(e) => {
                e.preventDefault()
                acceptSuggestion()
              }}
              title="按 Tab 键将建议填入输入框"
            >
              <kbd>Tab</kbd>
              <span>填入</span>
            </button>
          )}
        </div>
        <div className="composer-foot">
          <button
            className="icon-btn attach-btn"
            title="添加附件 / 图片（也可 Ctrl+V 贴图 / 拖文件进来）"
            aria-label="添加附件或图片"
            onClick={onAttach}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden>
              <path
                d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button className="pill cwd-pill" title={cwd} onClick={onPickFolder}>
            <span className="cwd-icon">▣</span>
            {cwdLabel(cwd)}
          </button>
          <BranchPicker key={cwd} cwd={cwd} running={running} readOnly={mode === 'read-only' || mode === 'plan'} />
          <span className="grow" />
          <button className="pill ctx-pill" title="上下文窗口用量" onClick={(e) => onContext(e.currentTarget.getBoundingClientRect())}>
            <CtxRing pct={contextPct} />
            {contextPct === null ? '—' : `${contextPct}%`}
          </button>
          <div className="model-pill-wrap">
            <button
              className="pill model-pill"
              aria-label={`${model || '模型'} · 强度 ${REASONING_SHORT[reasoning]} · 只对本对话生效`}
              onClick={(e) => onModel(e.currentTarget.getBoundingClientRect())}
            >
              {model || '模型'}
            </button>
            <span className="model-hover-tip" role="tooltip">
              {model || '模型'} · 强度 {REASONING_SHORT[reasoning]} · 只对本对话生效
            </span>
          </div>
          {/* 思考等级紧跟模型：图标化紧凑展示，悬停提示当前档位 */}
          <div className="pill-tip-wrap">
            <button
              className={`pill pill-icon-only reasoning-pill reasoning-${reasoning}`}
              aria-label={`思考等级：${REASONING_SHORT[reasoning]}`}
              onClick={(e) => onReasoning(e.currentTarget.getBoundingClientRect())}
            >
              <ReasoningSvg level={reasoning} />
            </button>
            <span className="pill-hover-tip" role="tooltip">
              思考等级：{REASONING_SHORT[reasoning]}
            </span>
          </div>
          <div className="pill-tip-wrap">
            <button
              className={`pill pill-icon-only mode-pill mode-${mode}`}
              aria-label={`权限档位：${MODE_LABEL[mode]}`}
              onClick={(e) => onMode(e.currentTarget.getBoundingClientRect())}
            >
              <ModeSvg mode={mode} />
            </button>
            <span className="pill-hover-tip" role="tooltip">
              权限档位：{MODE_LABEL[mode]}
            </span>
          </div>
          {running && (
            <button className="stop-pill" onClick={onStop} title="中断这一轮（Esc）">
              停止
            </button>
          )}
          <button
            className="send-btn"
            onClick={submit}
            disabled={!text.trim() && files.length === 0}
            title={running ? '加入待发送队列（Enter）' : '发送（Enter）'}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M2 8.2 14 2 9.6 14l-1.9-4.1L2 8.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
          </button>
          <button className="hidden-gear" onClick={onSettings} tabIndex={-1} aria-hidden />
        </div>
      </div>
    </div>
  )
}

/** 思考等级图标（auto / low / medium / high） */
function ReasoningSvg({ level }: { level: ReasoningEffort }) {
  if (level === 'low') {
    // 闪电：快速响应
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <path d="M9.2 1.8 3.6 8.8h4.1L6.8 14.2l5.6-7H8.3l.9-5.4Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      </svg>
    )
  }
  if (level === 'medium') {
    // 半实心圆环：标准思考
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.35" />
        <path d="M8 2.5a5.5 5.5 0 0 1 0 11V2.5Z" fill="currentColor" />
      </svg>
    )
  }
  if (level === 'high') {
    // 菱形星芒：深入思考
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <path
          d="M8 1.6 9.7 6.3 14.4 8 9.7 9.7 8 14.4 6.3 9.7 1.6 8 6.3 6.3 8 1.6Z"
          stroke="currentColor"
          strokeWidth="1.3"
          fill="currentColor"
          fillOpacity="0.22"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  // auto：空心圆点（跟随模型）
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.35" strokeDasharray="2.6 2.1" />
      <circle cx="8" cy="8" r="1.7" fill="currentColor" />
    </svg>
  )
}

/** 权限档位图标（read-only / guarded / full） */
function ModeSvg({ mode }: { mode: Mode }) {
  if (mode === 'read-only') {
    // 锁：只读
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
        <path d="M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      </svg>
    )
  }
  if (mode === 'plan') {
    // 蓝图清单：计划模式
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <rect x="2.8" y="2.4" width="10.4" height="11.2" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
        <path d="M5.4 6h5.2M5.4 8.6h5.2M5.4 11.2h3.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      </svg>
    )
  }
  if (mode === 'guarded') {
    // 盾牌对勾：受控审批
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
        <path
          d="M8 1.8 13 3.8v3.9c0 3.1-2.1 5.6-5 6.5-2.9-.9-5-3.4-5-6.5V3.8L8 1.8Z"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
        <path d="M5.7 8.1 7.3 9.7 10.4 6.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  // full：盾牌感叹号（完全权限）
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1.8 13 3.8v3.9c0 3.1-2.1 5.6-5 6.5-2.9-.9-5-3.4-5-6.5V3.8L8 1.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        fill="currentColor"
        fillOpacity="0.14"
        strokeLinejoin="round"
      />
      <path d="M8 5.2v3.3" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
      <circle cx="8" cy="10.8" r="0.85" fill="currentColor" />
    </svg>
  )
}

/** 底栏上下文用量的小进度环（圆环 + 百分比；空数据显示灰环） */
function CtxRing({ pct }: { pct: number | null }) {
  const r = 4.6
  const c = 2 * Math.PI * r
  const filled = pct === null ? 0 : Math.max(0, Math.min(100, pct))
  return (
    <svg className="ctx-ring" width="13" height="13" viewBox="0 0 12 12" aria-hidden>
      <circle cx="6" cy="6" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.4" />
      {filled > 0 && (
        <circle
          cx="6"
          cy="6"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray={`${(c * filled) / 100} ${c}`}
          transform="rotate(-90 6 6)"
        />
      )}
    </svg>
  )
}

export const Composer = memo(ComposerView)