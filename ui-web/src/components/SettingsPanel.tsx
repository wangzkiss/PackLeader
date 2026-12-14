import { useEffect, useMemo, useRef, useState } from 'react'
import type { Provider } from '../types'


export interface SettingsSave {
  mode: 'edit' | 'add'
  id: string
  name: string
  baseURL: string
  api: '' | 'openai' | 'anthropic'
  apiKey: string
  model: string
  models: string[]
  modelContextWindows: Record<string, number>
  vision: boolean
  verify: string
  logsDir: string
}

export interface PullRequest {
  providerId: string
  baseURL: string
  api?: '' | 'openai' | 'anthropic'
  apiKey: string
}

interface Props {
  providers: Provider[]
  activeProvider: string
  models: string[]
  modelsOwner: string
  upstreamModels: Record<string, string[]>
  verify: string
  vision: boolean
  logsDir: string
  version?: string
  nodeVersion?: string
  onSave: (payload: SettingsSave) => void
  onSelect: (id: string) => void
  onRemove: (id: string) => void
  onNeedModels: (req: PullRequest) => void
  onClose: () => void
}

interface ModelDraftRow {
  uid: number
  model: string
  k: string
}

const NEW_ID = '__new__'

/** 把 token 数折成 k 的干净展示串（200000 -> "200"，262144 -> "262.144"） */
const tokensToK = (tokens: number | undefined): string => {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return ''
  return String(Number((tokens / 1000).toFixed(6)))
}

/** 把用户填的 k 数折成正整数 token；空串返回 0（留空＝按名字推断/默认 200k）；非法返回 -1 */
const parseCtxK = (raw: string): number => {
  const s = raw.trim().replace(/[kK]$/, '')
  if (!s) return 0
  const n = Number(s)
  if (!Number.isFinite(n) || n <= 0 || n > 100_000) return -1
  return Math.round(n * 1000)
}

/** 和后端 settings.ts inferContextWindow 一致：按模型名推断 k 数，仅作 placeholder 提示 */
const inferKLabel = (model: string): string => {
  const name = (model ?? '').trim().toLowerCase()
  if (!name) return '留空 = 默认 200'
  const unit = /(\d+(?:\.\d+)?)\s*([km])(?![a-z0-9])/g
  let hit: number | undefined
  for (let m = unit.exec(name); m; m = unit.exec(name)) {
    const n = Number(m[1])
    if (!Number.isFinite(n) || n <= 0) continue
    const tokens = Math.round(n * (m[2] === 'm' ? 1_000_000 : 1_000))
    if (tokens >= 4000 && tokens <= 100_000_000) hit = tokens
  }
  return hit ? `留空 = 推断 ${tokensToK(hit)}k` : '留空 = 默认 200'
}

export function SettingsPanel({
  providers,
  activeProvider,
  models,
  modelsOwner,
  upstreamModels,
  verify,
  vision,
  logsDir,
  version,
  nodeVersion,
  onSave,
  onSelect,
  onRemove,
  onNeedModels,
  onClose,
}: Props) {
  const uidRef = useRef(1)
  const makeRow = (m = '', k = ''): ModelDraftRow => ({ uid: uidRef.current++, model: m, k })

  const rowsFromProvider = (p: Provider | undefined): ModelDraftRow[] => {
    if (!p) return [makeRow()]
    const list = [...(p.models ?? [])]
    if (p.model && !list.includes(p.model)) list.unshift(p.model)
    const overrides = p.modelContextWindows ?? {}
    if (!list.length) return [makeRow()]
    return list.map((m) => makeRow(m, tokensToK(overrides[m])))
  }

  const [selected, setSelected] = useState(activeProvider || providers[0]?.id || NEW_ID)
  const [name, setName] = useState('')
  const [baseURL, setBaseURL] = useState('')
  const [api, setApi] = useState<'' | 'openai' | 'anthropic'>('')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [mdRows, setMdRows] = useState<ModelDraftRow[]>(() =>
    rowsFromProvider(providers.find((x) => x.id === (activeProvider || providers[0]?.id))),
  )
  const [dirty, setDirty] = useState(false)
  const [err, setErr] = useState('')
  const [upstreamSearch, setUpstreamSearch] = useState('')
  const [fetching, setFetching] = useState(false)
  const [openRowUid, setOpenRowUid] = useState<number | null>(null)
  const [defaultMenuOpen, setDefaultMenuOpen] = useState(false)
  const [useVision, setUseVision] = useState(vision)

  const isNew = selected === NEW_ID
  const current = providers.find((x) => x.id === selected)

  const hydrateFromProvider = (p: Provider | undefined, asNew: boolean) => {
    setErr('')
    setDirty(false)
    setOpenRowUid(null)
    setDefaultMenuOpen(false)
    setUpstreamSearch('')
    if (asNew || !p) {
      setName('')
      setBaseURL('')
      setApi('')
      setApiKey('')
      setModel('')
      setMdRows([makeRow()])
      return
    }
    setName(p.name ?? '')
    setBaseURL(p.baseURL ?? '')
    setApi(p.api === 'openai' || p.api === 'anthropic' ? p.api : '')
    setApiKey('')
    setModel(p.model ?? '')
    setMdRows(rowsFromProvider(p))
  }

  useEffect(() => {
    hydrateFromProvider(current, isNew)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  // 打开设置时 host 的 load-config 回来会刷新 providers；未改动草稿时自动回填最新模型表与窗口
  const currentSig = current
    ? JSON.stringify({
        n: current.name,
        u: current.baseURL,
        a: current.api ?? '',
        m: current.model,
        ms: current.models ?? [],
        cw: current.modelContextWindows ?? null,
      })
    : ''
  useEffect(() => {
    if (!dirty && !isNew && current) hydrateFromProvider(current, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSig])

  useEffect(() => {
    setUseVision(vision)
  }, [vision])

  useEffect(() => {
    if (!isNew && !current && providers.length) setSelected(activeProvider || providers[0]!.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers, selected])

  // 上游 /models 拉取回包后清掉 fetching 态
  const ownerKey = isNew ? NEW_ID : selected
  const upstreamList = useMemo(() => {
    const fromMap = upstreamModels[ownerKey]
    if (fromMap && fromMap.length) return fromMap
    if (modelsOwner === ownerKey && models.length) return models
    return []
  }, [upstreamModels, ownerKey, modelsOwner, models])

  useEffect(() => {
    if (fetching && upstreamList.length > 0) setFetching(false)
  }, [fetching, upstreamList])

  useEffect(() => {
    if (!fetching) return
    const t = window.setTimeout(() => setFetching(false), 16_000)
    return () => window.clearTimeout(t)
  }, [fetching])

  // 点外部关闭行内下拉菜单
  useEffect(() => {
    if (openRowUid === null && !defaultMenuOpen) return
    const close = () => {
      setOpenRowUid(null)
      setDefaultMenuOpen(false)
    }
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [openRowUid, defaultMenuOpen])

  const existingModelSet = useMemo(() => {
    const s = new Set<string>()
    for (const r of mdRows) {
      const m = r.model.trim()
      if (m) s.add(m)
    }
    return s
  }, [mdRows])

  const remainingUpstream = useMemo(
    () => upstreamList.filter((m) => !existingModelSet.has(m)),
    [upstreamList, existingModelSet],
  )

  const filteredUpstream = useMemo(() => {
    const q = upstreamSearch.trim().toLowerCase()
    if (!q) return remainingUpstream
    return remainingUpstream.filter((m) => m.toLowerCase().includes(q))
  }, [remainingUpstream, upstreamSearch])

  const allCandidates = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const m of [...upstreamList, ...mdRows.map((r) => r.model.trim()), ...(current?.models ?? [])]) {
      if (!m || seen.has(m)) continue
      seen.add(m)
      out.push(m)
    }
    return out
  }, [upstreamList, mdRows, current?.models])

  const masked = current?.apiKeyMasked ?? ''

  const pick = (id: string) => {
    setSelected(id)
    if (id !== NEW_ID) onSelect(id)
  }

  const triggerFetch = () => {
    setFetching(true)
    setErr('')
    onNeedModels({ providerId: isNew ? '' : selected, baseURL, api, apiKey })
  }

  const addModelFromUpstream = (m: string) => {
    setDirty(true)
    setErr('')
    setMdRows((prev) => {
      const last = prev[prev.length - 1]
      if (last && !last.model.trim()) {
        return [...prev.slice(0, -1), { ...last, model: m }]
      }
      return [...prev, makeRow(m, '')]
    })
    if (!model.trim()) setModel(m)
  }

  const addBlankRow = () => {
    setDirty(true)
    setErr('')
    setMdRows((prev) => {
      const last = prev[prev.length - 1]
      if (last && !last.model.trim()) {
        setOpenRowUid(last.uid)
        return prev
      }
      const next = makeRow('', '')
      setOpenRowUid(next.uid)
      return [...prev, next]
    })
  }

  const updateRow = (uid: number, patch: Partial<Pick<ModelDraftRow, 'model' | 'k'>>) => {
    setDirty(true)
    setErr('')
    setMdRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, ...patch } : r)))
  }

  const moveRowUp = (idx: number) => {
    if (idx <= 0) return
    setDirty(true)
    setMdRows((prev) => {
      const next = [...prev]
      const tmp = next[idx - 1]!
      next[idx - 1] = next[idx]!
      next[idx] = tmp
      return next
    })
  }

  const removeRow = (idx: number) => {
    if (mdRows.length <= 1) return
    setDirty(true)
    setMdRows((prev) => prev.filter((_, i) => i !== idx))
  }

  const save = () => {
    setErr('')
    const tableModels: string[] = []
    const overrides: Record<string, number> = {}
    for (const r of mdRows) {
      const m = r.model.trim()
      if (!m) continue
      if (!tableModels.includes(m)) tableModels.push(m)
      const tokens = parseCtxK(r.k)
      if (tokens < 0) {
        setErr(`模型 ${m} 的上下文窗口填得不对：写 k 数，例如 200 或 262.144（留空 = 按名字推断）。`)
        return
      }
      if (tokens > 0) overrides[m] = tokens
    }
    const defaultModel = model.trim() || tableModels[0] || ''
    if (defaultModel && !tableModels.includes(defaultModel)) {
      tableModels.unshift(defaultModel)
    }
    onSave({
      mode: isNew ? 'add' : 'edit',
      id: isNew ? '' : selected,
      name,
      baseURL,
      api,
      apiKey,
      model: defaultModel,
      models: tableModels,
      modelContextWindows: overrides,
      vision: useVision,
      verify,
      logsDir,
    })
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">模型设置</div>
        <div className="settings-sub">
          支持 OpenAI 与 Anthropic 兼容端点（端点不校验鉴权时 Key 可留空），保存后立刻生效，并写进数据目录的 config.json。
        </div>

        <div className="settings-scroll">
          <div className="settings-label">供应商（点一行就切到这家）</div>
          <div className="provider-list">
            {providers.map((p) => (
              <button key={p.id} className={`provider-row${p.id === selected ? ' active' : ''}`} onClick={() => pick(p.id)}>
                <span className="provider-name">
                  {p.name || p.baseURL}
                  {p.id === activeProvider && <span className="provider-cur">当前</span>}
                </span>
                <span className="provider-endpoint">
                  {p.baseURL} · {p.model}
                </span>
              </button>
            ))}
            <button className={`provider-row add${isNew ? ' active' : ''}`} onClick={() => setSelected(NEW_ID)}>
              ＋ 新增供应商
            </button>
          </div>

          <div className="settings-label">名称</div>
          <input
            className="settings-input"
            value={name}
            placeholder="例如：公司网关 / 本地 Ollama"
            onChange={(e) => {
              setDirty(true)
              setName(e.target.value)
            }}
          />

          <div className="settings-label">端点地址</div>
          <input
            className="settings-input mono"
            value={baseURL}
            placeholder="https://api.deepseek.com/v1 或 https://.../apps/anthropic"
            onChange={(e) => {
              setDirty(true)
              setBaseURL(e.target.value)
            }}
          />

          <div className="settings-label">接口协议</div>
          <select
            className="settings-input"
            value={api}
            onChange={(e) => {
              setDirty(true)
              setApi(e.target.value as '' | 'openai' | 'anthropic')
            }}
          >
            <option value="">自动识别（地址含 /anthropic 自动走 Anthropic 协议）</option>
            <option value="openai">OpenAI 兼容（/chat/completions）</option>
            <option value="anthropic">Anthropic 兼容（/v1/messages）</option>
          </select>

          <div className="settings-label">API Key</div>
          <input
            className="settings-input mono"
            type="password"
            value={apiKey}
            placeholder={isNew ? '端点不校验鉴权时可以留空' : masked ? `已设置（${masked}）；留空表示保持不变` : '还没有设置 Key；留空表示不带鉴权头'}
            onChange={(e) => {
              setDirty(true)
              setApiKey(e.target.value)
            }}
          />

          <div className="settings-label">默认模型</div>
          <div className="model-combo-wrap" onClick={(e) => e.stopPropagation()}>
            <div className="model-row">
              <input
                className="settings-input mono grow"
                value={model}
                placeholder="例如：deepseek-chat"
                onChange={(e) => {
                  setDirty(true)
                  setModel(e.target.value)
                }}
              />
              <button
                type="button"
                className="mini-btn"
                title="从模型清单里挑一个当默认模型"
                onClick={() => {
                  setOpenRowUid(null)
                  setDefaultMenuOpen((v) => !v)
                }}
              >
                ▾
              </button>
            </div>
            {defaultMenuOpen && (
              <div className="model-dropdown">
                {allCandidates.length > 0 ? (
                  allCandidates.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`model-dropdown-item${m === model ? ' active' : ''}`}
                      onClick={() => {
                        setDirty(true)
                        setModel(m)
                        setDefaultMenuOpen(false)
                      }}
                    >
                      <span className="mono">{m}</span>
                      {m === model && <span className="model-dd-check">✓</span>}
                    </button>
                  ))
                ) : (
                  <div className="model-dropdown-empty">还没有候选模型，可先点下方「重新获取」</div>
                )}
              </div>
            )}
          </div>
          <div className="settings-hint">这个渠道默认用哪个模型；对话里还能临时换成清单里的别的。</div>

          {/* 模型表卡片：上游点选秒加 + 请求模型 + 上下文窗口（k） */}
          <div className="model-card">
            <div className="model-card-head">
              <div className="model-card-title">
                <svg className="mc-list-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M5.5 4H13.5M5.5 8H13.5M5.5 12H13.5M2.5 4H3M2.5 8H3M2.5 12H3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <span
                  className={`mc-sync-dot${dirty ? ' dirty' : ''}`}
                  title={dirty ? '表格有未保存的本地改动，点「保存」落盘' : '这张表和 config.json 已同步'}
                >
                  {dirty ? '•' : '✓'}
                </span>
                <span>模型</span>
              </div>
              <div className="model-card-actions">
                <button
                  type="button"
                  className="mc-btn"
                  onClick={triggerFetch}
                  disabled={!baseURL.trim() || fetching}
                  title="用上面填的端点地址和 Key 去问一次模型清单"
                >
                  <span className={fetching ? 'spin-inline' : ''}>⟳</span> {fetching ? '获取中…' : '重新获取'}
                </button>
                <button type="button" className="mc-btn" onClick={addBlankRow}>
                  ＋ 添加模型
                </button>
              </div>
            </div>

            {upstreamList.length > 0 && (
              <div className="upstream-box">
                <div className="upstream-head">
                  <span className="upstream-title">
                    {remainingUpstream.length > 0
                      ? `从上游清单点选秒加（剩余 ${remainingUpstream.length} 个可选）`
                      : `上游清单共 ${upstreamList.length} 个模型，已全部加入下方表格`}
                  </span>
                  {remainingUpstream.length > 0 && (
                    <label className="upstream-search">
                      <span className="upstream-search-icon" aria-hidden="true">
                        ⌕
                      </span>
                      <input
                        value={upstreamSearch}
                        placeholder="搜索模型"
                        onChange={(e) => setUpstreamSearch(e.target.value)}
                      />
                    </label>
                  )}
                </div>
                {remainingUpstream.length > 0 && (
                  <div className="upstream-chips">
                    {filteredUpstream.length > 0 ? (
                      filteredUpstream.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="upstream-chip"
                          onClick={() => addModelFromUpstream(m)}
                          title={`添加 ${m} 到下方模型表`}
                        >
                          ＋ {m}
                        </button>
                      ))
                    ) : (
                      <div className="upstream-empty">没有匹配「{upstreamSearch}」的模型</div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="model-table-head">
              <span>请求模型</span>
              <span>上下文窗口（k）</span>
              <span />
            </div>

            <div className="model-table-rows">
              {mdRows.map((row, idx) => {
                const isOpen = openRowUid === row.uid
                const rowFilter = row.model.trim().toLowerCase()
                const rowOptions = isOpen
                  ? allCandidates.filter((c) => !rowFilter || c.toLowerCase().includes(rowFilter) || c === row.model)
                  : []
                const showOptions = rowOptions.length > 0 ? rowOptions : allCandidates
                return (
                  <div key={row.uid} className="model-table-row">
                    <div className="model-combo-wrap" onClick={(e) => e.stopPropagation()}>
                      <div className="model-combo">
                        <input
                          className="model-combo-input mono"
                          value={row.model}
                          placeholder="输入或选择模型名"
                          onChange={(e) => updateRow(row.uid, { model: e.target.value })}
                        />
                        <button
                          type="button"
                          className="model-combo-chev"
                          title="从候选清单选择模型"
                          onClick={() => {
                            setDefaultMenuOpen(false)
                            setOpenRowUid((cur) => (cur === row.uid ? null : row.uid))
                          }}
                        >
                          ▾
                        </button>
                      </div>
                      {isOpen && (
                        <div className="model-dropdown">
                          {showOptions.length > 0 ? (
                            showOptions.map((c) => {
                              const usedElsewhere = existingModelSet.has(c) && c !== row.model.trim()
                              return (
                                <button
                                  key={c}
                                  type="button"
                                  className={`model-dropdown-item${c === row.model ? ' active' : ''}`}
                                  onClick={() => {
                                    updateRow(row.uid, { model: c })
                                    if (!model.trim()) setModel(c)
                                    setOpenRowUid(null)
                                  }}
                                >
                                  <span className="mono">{c}</span>
                                  {c === row.model ? (
                                    <span className="model-dd-check">✓</span>
                                  ) : usedElsewhere ? (
                                    <span className="model-dd-used">已在表内</span>
                                  ) : null}
                                </button>
                              )
                            })
                          ) : (
                            <div className="model-dropdown-empty">还没有候选模型，可手填或点「重新获取」</div>
                          )}
                          <button
                            type="button"
                            className="model-dropdown-fetch"
                            onClick={() => {
                              setOpenRowUid(null)
                              triggerFetch()
                            }}
                          >
                            ⟳ 重新获取模型清单
                          </button>
                        </div>
                      )}
                    </div>

                    <input
                      className="ctx-input mono"
                      value={row.k}
                      placeholder={inferKLabel(row.model)}
                      title="此模型的上下文窗口，单位 k（例如 200 表示 200k）：留空按模型名推断，推断不出按 200k"
                      onChange={(e) => updateRow(row.uid, { k: e.target.value })}
                    />

                    <div className="model-row-acts">
                      <button
                        type="button"
                        className="row-icon-btn"
                        disabled={idx === 0}
                        title="上移一行"
                        onClick={() => moveRowUp(idx)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="row-icon-btn del"
                        disabled={mdRows.length <= 1}
                        title="从清单里去掉这个模型"
                        onClick={() => removeRow(idx)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="model-table-hint">
              表格是草稿——添加/挑模型/改窗口/删行都只动本地，「保存」才落盘。窗口单位是 k（填 200 就是 200k，小数也行如
              262.144）；留空按名字推断，推断不出按全局默认 200k。
            </div>
          </div>

          {err && <div className="settings-err">{err}</div>}

          <label className="check-row">
            <input type="checkbox" checked={useVision} onChange={(e) => setUseVision(e.target.checked)} />
            <span>模型支持看图（图片会作为图片发过去，不是只给路径）</span>
          </label>
        </div>

        <div className="settings-foot">
          {!isNew && providers.length > 1 && (
            <button className="ghost danger" onClick={() => onRemove(selected)}>
              删除这家的配置
            </button>
          )}
          {version && (
            <span className="settings-ver mono" title={nodeVersion ? `运行环境：Node ${nodeVersion}` : undefined}>
              PackLeader v{version}
              {nodeVersion ? ` · Node ${nodeVersion}` : ''}
            </span>
          )}
          <span className="grow" />
          <button className="ghost" onClick={onClose}>
            取消
          </button>
          <button className="save" onClick={save} disabled={!baseURL.trim()}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
