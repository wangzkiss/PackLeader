import { useEffect, useMemo, useRef, useState } from 'react'
import { onHostLine, sendCmd } from '../bridge'
import type { ModelsFetchResult } from '../store'
import type { CodexCliStatus, Provider } from '../types'
import { CliManagerPanel } from './CliManagerPanel'
import { Select } from './Select'

export type ProviderApi = '' | 'openai' | 'openai-responses' | 'anthropic' | 'codex-cli' | 'agy-cli'

export interface SettingsSave {
  mode: 'edit' | 'add'
  id: string
  name: string
  baseURL: string
  api: ProviderApi
  apiKey: string
  /** 显式清空已保存的 Key（Key 输入框留空 = 保持原值，没法表达「清掉」） */
  clearApiKey?: boolean
  model: string
  models: string[]
  modelContextWindows: Record<string, number>
  vision: boolean
  verify: string
  logsDir: string
  silent?: boolean
  requestId?: number
}

export interface PullRequest {
  requestId: number
  timeoutMs: number
  providerId: string
  baseURL: string
  api?: ProviderApi
  apiKey: string
}

interface Props {
  providers: Provider[]
  activeProvider: string
  models: string[]
  modelsOwner: string
  upstreamModels: Record<string, string[]>
  modelsResult: ModelsFetchResult | null
  configLoadedNonce: number
  configSavedNonce: number
  lastConfigRequestId: number | null
  codexStatus: CodexCliStatus
  verify: string
  vision: boolean
  logsDir: string
  version?: string
  nodeVersion?: string
  onSave: (payload: SettingsSave) => void
  onToggleVision: (vision: boolean) => void
  onCheckCodex: () => void
  onInstallCodex: () => void
  onSelect: (id: string) => void
  onRemove: (id: string) => void
  onNeedModels: (req: PullRequest) => void
  onEnableAgy?: (models: string[], defaultModel: string) => void
  onNewAgyChat?: (providerId: string, model?: string) => void
  onResumeAgyConv?: (convId: string, title: string, providerId: string, model?: string) => void
  onClose: () => void
}

interface ModelDraftRow {
  uid: number
  model: string
  k: string
}

type SaveStatus = 'saved' | 'dirty' | 'saving' | 'invalid'

const NEW_ID = '__new__'
const FETCH_TIMEOUT_MS = 10_000
const FETCH_SAFETY_TIMEOUT_MS = 11_500
const AUTOSAVE_TYPING_MS = 500
const AUTOSAVE_DISCRETE_MS = 150

/** 把 token 数折成 k 的干净展示串（200000 -> "200"，262144 -> "262.144"） */
const tokensToK = (tokens: number | undefined): string => {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return ''
  return String(Number((tokens / 1000).toFixed(6)))
}

/** 把用户填的 k 数折成正整数 token；空串返回 0（留空＝默认 200k）；非法返回 -1 */
const parseCtxK = (raw: string): number => {
  const s = raw.trim().replace(/[kK]$/, '')
  if (!s) return 0
  const n = Number(s)
  if (!Number.isFinite(n) || n <= 0 || n > 100_000) return -1
  return Math.round(n * 1000)
}

/** 和后端 settings.ts contextWindowOf 一致：留空统一默认 200k */
const DEFAULT_CTX_PLACEHOLDER = '留空 = 默认 200'

export function SettingsPanel({
  providers,
  activeProvider,
  models,
  modelsOwner,
  upstreamModels,
  modelsResult,
  configLoadedNonce,
  configSavedNonce,
  lastConfigRequestId,
  codexStatus,
  verify,
  vision,
  logsDir,
  version,
  nodeVersion,
  onSave,
  onToggleVision,
  onCheckCodex,
  onInstallCodex,
  onSelect,
  onRemove,
  onNeedModels,
  onEnableAgy,
  onNewAgyChat,
  onResumeAgyConv,
  onClose,
}: Props) {
  const [section, setSection] = useState<'providers' | 'cli'>('providers')
  const [syncBusy, setSyncBusy] = useState<'' | 'upload' | 'pull'>('')
  const [syncMeta, setSyncMeta] = useState<{ exists: boolean; count: number; updatedAt: number; customPass: boolean } | null>(null)
  const [syncPassOpen, setSyncPassOpen] = useState(false)
  const [syncPass, setSyncPass] = useState('')
  const [syncNotice, setSyncNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'sync-providers-status') {
        if (ev.ok) {
          setSyncMeta({
            exists: Boolean(ev.exists),
            count: Number(ev.count ?? 0),
            updatedAt: Number(ev.updatedAt ?? 0),
            customPass: Boolean(ev.customPass),
          })
        }
        return
      }
      if (ev.type === 'sync-providers-upload') {
        setSyncBusy('')
        if (ev.ok) {
          const count = Number(ev.count ?? 0)
          const updatedAt = Number(ev.updatedAt ?? Date.now())
          const customPass = Boolean(ev.customPass)
          setSyncMeta({ exists: true, count, updatedAt, customPass })
          setSyncNotice({ kind: 'ok', text: `✓ 已 AES-256 加密上传 ${count} 家供应商` })
        } else {
          setSyncNotice({ kind: 'err', text: String(ev.error || '上传失败，请检查服务器配置') })
        }
        return
      }
      if (ev.type === 'sync-providers-pull') {
        setSyncBusy('')
        if (ev.ok) {
          const count = Number(ev.count ?? 0)
          const mergedCount = Number(ev.mergedCount ?? count)
          setSyncNotice({ kind: 'ok', text: `✓ 已解密拉取 ${count} 家（本地共 ${mergedCount} 家）` })
          void sendCmd({ cmd: 'load-config' })
        } else {
          const msg = String(ev.error || '拉取失败')
          setSyncNotice({ kind: 'err', text: msg })
          if (msg.includes('口令')) setSyncPassOpen(true)
        }
      }
    })
    void sendCmd({ cmd: 'sync-providers-status' })
    return off
  }, [])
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
  const [api, setApi] = useState<ProviderApi>('')
  const [apiKey, setApiKey] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [model, setModel] = useState('')
  const [mdRows, setMdRows] = useState<ModelDraftRow[]>(() =>
    rowsFromProvider(providers.find((x) => x.id === (activeProvider || providers[0]?.id))),
  )
  const [dirty, setDirty] = useState(false)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved')
  const [err, setErr] = useState('')
  const [upstreamSearch, setUpstreamSearch] = useState('')
  const [fetching, setFetching] = useState(false)
  const [fetchLeftSecs, setFetchLeftSecs] = useState(0)
  const [fetchErr, setFetchErr] = useState('')
  const [fetchNotice, setFetchNotice] = useState('')
  const [openRowUid, setOpenRowUid] = useState<number | null>(null)
  const [defaultMenuOpen, setDefaultMenuOpen] = useState(false)
  const [useVision, setUseVision] = useState(vision)

  const isNew = selected === NEW_ID
  const current = providers.find((x) => x.id === selected)

  // 自动保存与请求匹配追踪
  const saveReqSeqRef = useRef(1)
  const editVersionRef = useRef(0)
  const inFlightSaveRef = useRef<{ reqId: number; editVersion: number } | null>(null)
  const pendingAddReqRef = useRef<number | null>(null)
  const autoSaveTimerRef = useRef<number | null>(null)
  const pendingFlushRef = useRef(false)

  // 「重新获取」请求匹配与超时定时器
  const fetchReqSeqRef = useRef(1)
  const activeFetchReqRef = useRef(0)
  const fetchSafetyTimerRef = useRef<number | null>(null)
  const fetchTickTimerRef = useRef<number | null>(null)

  const clearAutoSaveTimer = () => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
  }

  const clearFetchTimers = () => {
    if (fetchSafetyTimerRef.current !== null) {
      window.clearTimeout(fetchSafetyTimerRef.current)
      fetchSafetyTimerRef.current = null
    }
    if (fetchTickTimerRef.current !== null) {
      window.clearInterval(fetchTickTimerRef.current)
      fetchTickTimerRef.current = null
    }
  }

  // 持有最新草稿快照，供防抖回调 / 切换供应商 / 关闭面板时同步落盘
  const draftRef = useRef({
    selected,
    isNew,
    name,
    baseURL,
    api,
    apiKey,
    clearKey,
    model,
    mdRows,
    useVision,
    verify,
    logsDir,
  })
  draftRef.current = {
    selected,
    isNew,
    name,
    baseURL,
    api,
    apiKey,
    clearKey,
    model,
    mdRows,
    useVision,
    verify,
    logsDir,
  }

  const buildPayloadFrom = (
    draft: typeof draftRef.current,
    opts?: { silent?: boolean; requestId?: number },
  ): { ok: true; payload: SettingsSave } | { ok: false; error: string } => {
    const trimmedUrl = draft.baseURL.trim()
    if (!trimmedUrl) {
      return { ok: false, error: '端点地址不能为空' }
    }
    const tableModels: string[] = []
    const overrides: Record<string, number> = {}
    for (const r of draft.mdRows) {
      const m = r.model.trim()
      if (!m) continue
      if (!tableModels.includes(m)) tableModels.push(m)
      const tokens = parseCtxK(r.k)
      if (tokens < 0) {
        return {
          ok: false,
          error: `模型 ${m} 的上下文窗口填得不对：写 k 数，例如 200 或 262.144（留空 = 按名字推断）。`,
        }
      }
      if (tokens > 0) overrides[m] = tokens
    }
    const defaultModel = draft.model.trim() || tableModels[0] || ''
    if (defaultModel && !tableModels.includes(defaultModel)) {
      tableModels.unshift(defaultModel)
    }
    return {
      ok: true,
      payload: {
        mode: draft.isNew ? 'add' : 'edit',
        id: draft.isNew ? '' : draft.selected,
        name: draft.name,
        baseURL: trimmedUrl,
        api: draft.api,
        apiKey: draft.apiKey,
        ...(draft.clearKey ? { clearApiKey: true } : {}),
        model: defaultModel,
        models: tableModels,
        modelContextWindows: overrides,
        vision: draft.useVision,
        verify: draft.verify,
        logsDir: draft.logsDir,
        ...(opts?.silent ? { silent: true } : {}),
        ...(opts?.requestId !== undefined ? { requestId: opts.requestId } : {}),
      },
    }
  }

  const submitDraft = (silent: boolean): boolean => {
    clearAutoSaveTimer()
    const draft = draftRef.current
    const reqId = ++saveReqSeqRef.current
    const built = buildPayloadFrom(draft, { silent, requestId: reqId })
    if (!built.ok) {
      setErr(built.error)
      setSaveStatus('invalid')
      return false
    }
    setErr('')
    pendingFlushRef.current = false
    setSaveStatus('saving')
    const editVer = editVersionRef.current
    if (draft.isNew) {
      pendingAddReqRef.current = reqId
      inFlightSaveRef.current = null
    } else {
      inFlightSaveRef.current = { reqId, editVersion: editVer }
    }
    onSave(built.payload)
    return true
  }

  const flushPendingSave = () => {
    clearAutoSaveTimer()
    if (!pendingFlushRef.current) return
    const draft = draftRef.current
    if (draft.isNew) return
    const built = buildPayloadFrom(draft, { silent: true, requestId: ++saveReqSeqRef.current })
    pendingFlushRef.current = false
    if (!built.ok) return
    onSave(built.payload)
  }

  const flushPendingSaveRef = useRef(flushPendingSave)
  flushPendingSaveRef.current = flushPendingSave

  const scheduleAutoSave = (delayMs: number) => {
    setDirty(true)
    setErr('')
    editVersionRef.current += 1
    if (draftRef.current.isNew) {
      setSaveStatus('dirty')
      return
    }
    pendingFlushRef.current = true
    setSaveStatus('dirty')
    clearAutoSaveTimer()
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null
      if (!pendingFlushRef.current || draftRef.current.isNew) return
      submitDraft(true)
    }, delayMs)
  }

  const hydrateFromProvider = (p: Provider | undefined, asNew: boolean) => {
    clearAutoSaveTimer()
    clearFetchTimers()
    activeFetchReqRef.current = 0
    inFlightSaveRef.current = null
    pendingFlushRef.current = false
    setClearKey(false)
    setFetching(false)
    setFetchLeftSecs(0)
    setFetchErr('')
    setFetchNotice('')
    setErr('')
    setDirty(false)
    setSaveStatus(asNew ? 'dirty' : 'saved')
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
    setApi(
      p.api === 'openai' || p.api === 'openai-responses' || p.api === 'anthropic' || p.api === 'codex-cli' ? p.api : '',
    )
    setApiKey('')
    setModel(p.model ?? '')
    setMdRows(rowsFromProvider(p))
  }

  useEffect(() => {
    hydrateFromProvider(current, isNew)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  // 打开设置时 host 的 load-config 回来会刷新 providers；未改动草稿且无在途保存时回填磁盘最新值
  useEffect(() => {
    if (configLoadedNonce === 0) return
    if (isNew) {
      // 刚打开面板时若之前还没加载出 providers，且用户尚未输入内容，则自动选中当前供应商
      if (!dirty && !baseURL.trim() && !name.trim() && providers.length > 0) {
        setSelected(activeProvider || providers[0]!.id)
      }
      return
    }
    if (!dirty && !inFlightSaveRef.current && current) {
      hydrateFromProvider(current, false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configLoadedNonce])

  // 监听保存回执：新增供应商成功后自动切到新建项；编辑供应商保存完成后恢复「已自动保存」
  useEffect(() => {
    if (configSavedNonce === 0) return
    if (pendingAddReqRef.current !== null && lastConfigRequestId === pendingAddReqRef.current) {
      pendingAddReqRef.current = null
      setDirty(false)
      setSaveStatus('saved')
      if (activeProvider && providers.some((p) => p.id === activeProvider)) {
        setSelected(activeProvider)
      }
      return
    }
    const inflight = inFlightSaveRef.current
    if (inflight && (lastConfigRequestId === inflight.reqId || (lastConfigRequestId !== null && lastConfigRequestId > inflight.reqId))) {
      inFlightSaveRef.current = null
      if (editVersionRef.current === inflight.editVersion) {
        setDirty(false)
        setSaveStatus('saved')
      } else {
        setSaveStatus('dirty')
      }
    }
  }, [configSavedNonce, lastConfigRequestId, activeProvider, providers])

  // 保存回执到了就复位「清除 Key」标志：否则之后任何自动保存都会重复带 clearApiKey
  useEffect(() => {
    draftRef.current.clearKey = false
    setClearKey(false)
  }, [configSavedNonce])

  useEffect(() => {
    if (saveStatus !== 'saving') return
    const t = window.setTimeout(() => {
      pendingAddReqRef.current = null
      inFlightSaveRef.current = null
      setSaveStatus('dirty')
    }, 8_000)
    return () => window.clearTimeout(t)
  }, [saveStatus])

  useEffect(() => {
    setUseVision(vision)
  }, [vision])

  useEffect(() => {
    if (!isNew && !current && providers.length) setSelected(activeProvider || providers[0]!.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers, selected])

  // 卸载时（如 Esc 关窗）立即把尚未落盘的已有供应商改动冲掉，防止丢配置
  useEffect(() => {
    return () => {
      clearAutoSaveTimer()
      clearFetchTimers()
      flushPendingSaveRef.current()
    }
  }, [])

  // 上游 /models 候选清单
  const ownerKey = isNew ? NEW_ID : selected
  const upstreamList = useMemo(() => {
    const fromMap = upstreamModels[ownerKey]
    if (fromMap && fromMap.length) return fromMap
    if (modelsOwner === ownerKey && models.length) return models
    return []
  }, [upstreamModels, ownerKey, modelsOwner, models])

  // 按 requestId 接收「重新获取」结果：无论成功、空列表、报错还是超时，都立刻结束 loading
  useEffect(() => {
    if (!modelsResult || !activeFetchReqRef.current) return
    if (modelsResult.requestId !== activeFetchReqRef.current) return
    activeFetchReqRef.current = 0
    clearFetchTimers()
    setFetching(false)
    setFetchLeftSecs(0)
    if (modelsResult.error) {
      setFetchErr(modelsResult.error)
      setFetchNotice('')
    } else if (modelsResult.items.length === 0) {
      setFetchErr('')
      setFetchNotice('端点返回了空的模型清单，可以直接在下方手动输入模型名。')
    } else {
      setFetchErr('')
      setFetchNotice(`已获取 ${modelsResult.items.length} 个模型`)
    }
  }, [modelsResult])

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
    if (id === selected) return
    flushPendingSave()
    setSelected(id)
    if (id !== NEW_ID) onSelect(id)
  }

  const startNewProvider = () => {
    if (selected === NEW_ID) return
    flushPendingSave()
    setSelected(NEW_ID)
  }

  const handleRemove = (id: string) => {
    clearAutoSaveTimer()
    pendingFlushRef.current = false
    setDirty(false)
    onRemove(id)
  }

  const handleClose = () => {
    flushPendingSave()
    onClose()
  }

  const triggerFetch = () => {
    if (!baseURL.trim() || fetching) return
    clearFetchTimers()
    const reqId = ++fetchReqSeqRef.current
    activeFetchReqRef.current = reqId
    const deadline = Date.now() + FETCH_TIMEOUT_MS
    setFetching(true)
    setFetchLeftSecs(Math.ceil(FETCH_TIMEOUT_MS / 1000))
    setFetchErr('')
    setFetchNotice('')
    onNeedModels({
      requestId: reqId,
      timeoutMs: FETCH_TIMEOUT_MS,
      providerId: isNew ? '' : selected,
      baseURL,
      api,
      apiKey,
    })
    fetchTickTimerRef.current = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      setFetchLeftSecs(left)
    }, 500)
    fetchSafetyTimerRef.current = window.setTimeout(() => {
      if (activeFetchReqRef.current !== reqId) return
      activeFetchReqRef.current = 0
      clearFetchTimers()
      setFetching(false)
      setFetchLeftSecs(0)
      setFetchErr(`获取模型超时（${Math.round(FETCH_TIMEOUT_MS / 1000)} 秒），请检查端点地址或网络，也可直接手动添加模型`)
      setFetchNotice('')
    }, FETCH_SAFETY_TIMEOUT_MS)
  }

  const addModelFromUpstream = (m: string) => {
    setMdRows((prev) => {
      const last = prev[prev.length - 1]
      const nextRows = last && !last.model.trim() ? [...prev.slice(0, -1), { ...last, model: m }] : [...prev, makeRow(m, '')]
      draftRef.current.mdRows = nextRows
      return nextRows
    })
    if (!model.trim()) {
      draftRef.current.model = m
      setModel(m)
    }
    scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
  }

  const addBlankRow = () => {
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

  const updateRow = (uid: number, patch: Partial<Pick<ModelDraftRow, 'model' | 'k'>>, delay = AUTOSAVE_TYPING_MS) => {
    setMdRows((prev) => {
      const nextRows = prev.map((r) => (r.uid === uid ? { ...r, ...patch } : r))
      draftRef.current.mdRows = nextRows
      return nextRows
    })
    scheduleAutoSave(delay)
  }

  const moveRowUp = (idx: number) => {
    if (idx <= 0) return
    setMdRows((prev) => {
      const next = [...prev]
      const tmp = next[idx - 1]!
      next[idx - 1] = next[idx]!
      next[idx] = tmp
      draftRef.current.mdRows = next
      return next
    })
    scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
  }

  const removeRow = (idx: number) => {
    if (mdRows.length <= 1) return
    setMdRows((prev) => {
      const next = prev.filter((_, i) => i !== idx)
      draftRef.current.mdRows = next
      return next
    })
    scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
  }

  const handleFieldBlur = () => {
    if (!isNew && pendingFlushRef.current) {
      submitDraft(true)
    }
  }

  const saveStatusMeta = (() => {
    if (isNew) {
      if (saveStatus === 'saving') return { cls: 'saving', text: '正在保存…' }
      if (saveStatus === 'invalid') return { cls: 'invalid', text: '请先修正表单' }
      return { cls: 'dirty', text: '未保存' }
    }
    if (saveStatus === 'saving') return { cls: 'saving', text: '保存中…' }
    if (saveStatus === 'invalid') return { cls: 'invalid', text: '未保存（需修正）' }
    if (saveStatus === 'dirty' || dirty) return { cls: 'dirty', text: '待自动保存…' }
    return { cls: 'saved', text: '✓ 已自动保存' }
  })()

  const codexEffective =
    api === 'codex-cli' ||
    (!api && (/^codex:\/\//i.test(baseURL.trim()) || /\/codex(?:\/v\d+)?$/i.test(baseURL.trim().replace(/\/+$/, ''))))
  const isCodexLocal = /^codex:\/\//i.test(baseURL.trim())

  const providerProtoTag = (p: Provider): string => {
    const u = (p.baseURL ?? '').trim().toLowerCase()
    if (p.api === 'agy-cli' || u.startsWith('agy://')) return 'ACP'
    if (p.api === 'codex-cli' || u.startsWith('codex://') || /\/codex(?:\/v\d+)?$/.test(u.replace(/\/+$/, ''))) return 'Codex'
    if (p.api === 'anthropic' || /\/anthropic\b/.test(u)) return 'Anthropic'
    if (p.api === 'openai-responses' || /\/responses\b/.test(u)) return 'Responses'
    return 'OpenAI'
  }

  return (
    <div className="settings-mask" onClick={handleClose}>
      <div className={`settings${section === 'providers' ? ' settings-providers-modal' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="settings-title settings-title-bar">
          <span>模型设置</span>
          <div className="settings-seg" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={section === 'providers'}
              className={`settings-seg-btn${section === 'providers' ? ' active' : ''}`}
              onClick={() => setSection('providers')}
            >
              模型供应商
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={section === 'cli'}
              className={`settings-seg-btn${section === 'cli' ? ' active' : ''}`}
              onClick={() => setSection('cli')}
            >
              CLI 管理
            </button>
          </div>
        </div>
        {section === 'cli' ? (
          <div className="settings-scroll">
            <CliManagerPanel
              providers={providers}
              activeProvider={activeProvider}
              codexStatus={codexStatus}
              onCheckCodex={onCheckCodex}
              onInstallCodex={onInstallCodex}
              onEnableAgy={(ms, defModel) => onEnableAgy?.(ms, defModel)}
              onDisableAgy={(pid) => onRemove(pid)}
              onSelectProvider={onSelect}
              onNewAgyChat={(pid, m) => onNewAgyChat?.(pid, m)}
              onResumeAgyConv={(cid, t, pid, m) => onResumeAgyConv?.(cid, t, pid, m)}
            />
          </div>
        ) : (
        <>
        <div className="settings-sub">
          支持 OpenAI、Anthropic、Antigravity CLI 及本机 Codex CLI（本地 CLI 无需填写 API Key）。已有供应商修改后自动保存并立即生效；新增供应商请点击「保存此供应商」。
        </div>

        <div className="settings-scroll settings-providers-layout">
          <div className="settings-providers-side">
            <div className="settings-label">供应商（点一行就切到这家）</div>
            <div className="provider-list">
              {providers.map((p) => (
                <button key={p.id} type="button" className={`provider-row${p.id === selected ? ' active' : ''}`} onClick={() => pick(p.id)}>
                  <span className="provider-name">
                    <span className="provider-name-text">{p.name || p.baseURL}</span>
                    {p.id === activeProvider && <span className="provider-cur">当前</span>}
                    <span className="provider-proto-tag mono">{providerProtoTag(p)}</span>
                  </span>
                  <span className="provider-endpoint">
                    {p.baseURL} · {p.model}
                  </span>
                </button>
              ))}
              <button type="button" className={`provider-row add${isNew ? ' active' : ''}`} onClick={startNewProvider}>
                ＋ 新增供应商
              </button>
            </div>

            <div className="provider-cloud-box">
              <div className="provider-cloud-head">
                <span className="provider-cloud-title">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                    <path
                      d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .5-5.55A4 4 0 0 0 4.6 5.6 2.7 2.7 0 0 0 4.5 12.5Z"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>云端加密同步</span>
                </span>
                <button
                  type="button"
                  className={`provider-cloud-key-btn${syncPassOpen || syncPass ? ' on' : ''}`}
                  title="可选：设置自定义加密口令（默认复用软件更新服务器密钥自动加解密）"
                  onClick={() => setSyncPassOpen((v) => !v)}
                >
                  {syncPass ? '已设口令' : '口令'}
                </button>
              </div>
              <div className="provider-cloud-meta">
                {syncMeta?.exists
                  ? `云端已加密备份 ${syncMeta.count} 家 · ${new Date(syncMeta.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}${syncMeta.customPass ? ' · 需口令' : ''}`
                  : 'AES-256-GCM 加密存放，与软件更新共用服务器'}
              </div>
              {syncPassOpen && (
                <input
                  type="password"
                  className="settings-input mono provider-cloud-pass"
                  placeholder="可选同步口令（留空用默认服务器密钥）"
                  value={syncPass}
                  onChange={(e) => setSyncPass(e.target.value)}
                />
              )}
              <div className="provider-cloud-btns">
                <button
                  type="button"
                  className="provider-cloud-btn"
                  disabled={syncBusy !== '' || providers.length === 0}
                  onClick={() => {
                    setSyncNotice(null)
                    setSyncBusy('upload')
                    void sendCmd({ cmd: 'sync-providers-upload', ...(syncPass.trim() ? { passphrase: syncPass.trim() } : {}) })
                  }}
                >
                  {syncBusy === 'upload' ? '加密上传中…' : '↑ 上传云端'}
                </button>
                <button
                  type="button"
                  className="provider-cloud-btn primary"
                  disabled={syncBusy !== ''}
                  onClick={() => {
                    setSyncNotice(null)
                    setSyncBusy('pull')
                    void sendCmd({ cmd: 'sync-providers-pull', ...(syncPass.trim() ? { passphrase: syncPass.trim() } : {}) })
                  }}
                >
                  {syncBusy === 'pull' ? '解密拉取中…' : '↓ 云端拉取'}
                </button>
              </div>
              {syncNotice && (
                <div className={`provider-cloud-notice ${syncNotice.kind}`}>{syncNotice.text}</div>
              )}
            </div>
          </div>

          <div className="settings-providers-detail">
          <div className="provider-editor">
            <div className="provider-editor-head">
              <div className="provider-editor-title">
                <span>{isNew ? '新增供应商' : name.trim() || current?.name || current?.baseURL || '编辑供应商'}</span>
                <span className={`provider-save-badge ${saveStatusMeta.cls}`}>{saveStatusMeta.text}</span>
              </div>
              <div className="provider-editor-actions">
                {!isNew && providers.length > 1 && (
                  <button type="button" className="provider-del-btn" onClick={() => handleRemove(selected)}>
                    删除这家
                  </button>
                )}
                <button
                  type="button"
                  className={`provider-save-btn${isNew || dirty ? ' primary' : ''}`}
                  onClick={() => submitDraft(false)}
                  disabled={!baseURL.trim() || saveStatus === 'saving' || (!isNew && !dirty)}
                  title={isNew ? '将这家新供应商保存到 config.json 并立刻生效' : '立即将当前修改写入 config.json'}
                >
                  {saveStatus === 'saving' ? '保存中…' : isNew ? '保存此供应商' : dirty ? '立即保存' : '已保存'}
                </button>
              </div>
            </div>

            <div className="settings-label">名称</div>
            <input
              className="settings-input"
              value={name}
              placeholder="例如：公司网关 / 本地 Ollama"
              onChange={(e) => {
                draftRef.current.name = e.target.value
                setName(e.target.value)
                scheduleAutoSave(AUTOSAVE_TYPING_MS)
              }}
              onBlur={handleFieldBlur}
            />

            <div className="settings-label">端点地址</div>
            <input
              className="settings-input mono"
              value={baseURL}
              placeholder={
                codexEffective
                  ? 'https://.../codex 或 codex://local（复用本机 ~/.codex 配置）'
                  : 'https://api.deepseek.com/v1 或 https://.../apps/anthropic'
              }
              onChange={(e) => {
                draftRef.current.baseURL = e.target.value
                setBaseURL(e.target.value)
                scheduleAutoSave(AUTOSAVE_TYPING_MS)
              }}
              onBlur={handleFieldBlur}
            />

            <div className="settings-label">接口协议</div>
            <Select
              ariaLabel="接口协议"
              value={api}
              options={[
                { value: '', label: '自动识别（/anthropic 走 Anthropic，/responses 走 Responses，codex:// 或 agy:// 走本地 CLI）' },
                { value: 'openai', label: 'OpenAI 兼容（/chat/completions，不兼容时自动回退 /responses）' },
                { value: 'openai-responses', label: 'OpenAI Responses（/responses，支持 GPT 思考+工具）' },
                { value: 'anthropic', label: 'Anthropic 兼容（/v1/messages）' },
                { value: 'agy-cli', label: 'Antigravity CLI（调用本机 agy）' },
                { value: 'codex-cli', label: 'Codex CLI（调用本机 codex）' },
              ]}
              onChange={(val) => {
                const nextApi = val as ProviderApi
                draftRef.current.api = nextApi
                setApi(nextApi)
                if (nextApi === 'codex-cli') {
                  if (!draftRef.current.baseURL.trim()) {
                    draftRef.current.baseURL = 'codex://local'
                    setBaseURL('codex://local')
                  }
                }
                scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
              }}
            />

            {codexEffective && (
              <div className="codex-card">
                <div className="codex-card-head">
                  <div className="codex-card-status">
                    <span
                      className={`codex-dot ${
                        codexStatus.installing ? 'busy' : codexStatus.installed ? 'ok' : codexStatus.checked ? 'miss' : 'busy'
                      }`}
                    />
                    <span className="codex-title">
                      {codexStatus.installing
                        ? '正在下载安装 Codex CLI…'
                        : !codexStatus.checked
                          ? '尚未检测本机 Codex CLI（点右侧「重新检测」）'
                          : codexStatus.installed
                            ? '本机 Codex CLI 已就绪'
                            : '未检测到本机 Codex CLI'}
                    </span>
                    {codexStatus.installed && codexStatus.version && (
                      <span className="codex-chip mono">{codexStatus.version}</span>
                    )}
                    {codexStatus.installed && codexStatus.source && (
                      <span className="codex-chip">{codexStatus.source === 'managed' ? 'PackLeader 托管' : '系统已安装'}</span>
                    )}
                  </div>
                  <div className="codex-card-actions">
                    {!codexStatus.installing && (
                      <button type="button" className="mc-btn" onClick={onCheckCodex} title="重新检测本机是否已安装 codex">
                        重新检测
                      </button>
                    )}
                    <button
                      type="button"
                      className={`provider-save-btn${!codexStatus.installed ? ' primary' : ''}`}
                      onClick={onInstallCodex}
                      disabled={codexStatus.installing}
                      title="通过 npm 自动下载安装最新版 @openai/codex 到 PackLeader 数据目录"
                    >
                      {codexStatus.installing
                        ? '安装中…'
                        : codexStatus.installed
                          ? '一键更新 / 重装'
                          : '一键下载安装 Codex'}
                    </button>
                  </div>
                </div>
                {codexStatus.installing && codexStatus.progress && (
                  <div className="codex-progress mono">{codexStatus.progress}</div>
                )}
                {codexStatus.error && <div className="fetch-feedback err">{codexStatus.error}</div>}
                <div className="codex-card-hint">
                  {isCodexLocal ? (
                    <span>将直接复用本机 ~/.codex/config.toml 与 codex login 登录态；如需走中转端点，在上方「端点地址」填入 https://.../codex。</span>
                  ) : (
                    <>
                      <span>将调用本机 Codex CLI 访问上方端点（API Key 通过环境变量传入，不写入命令行）。</span>
                      <button
                        type="button"
                        className="codex-link-btn"
                        onClick={() => {
                          draftRef.current.baseURL = 'codex://local'
                          setBaseURL('codex://local')
                          scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
                        }}
                      >
                        改用本机 ~/.codex 配置
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            <div className="settings-label">API Key</div>
            <div className="settings-key-row">
              <input
                className="settings-input mono grow"
                type="password"
                value={apiKey}
                placeholder={
                  clearKey
                    ? '保存后将清空已保存的 Key'
                    : isNew
                      ? '端点不校验鉴权时可以留空'
                      : masked
                        ? `已设置（${masked}）；留空表示保持不变`
                        : '还没有设置 Key；留空表示不带鉴权头'
                }
                onChange={(e) => {
                  draftRef.current.apiKey = e.target.value
                  draftRef.current.clearKey = false
                  setApiKey(e.target.value)
                  if (clearKey) setClearKey(false)
                  scheduleAutoSave(AUTOSAVE_TYPING_MS)
                }}
                onBlur={handleFieldBlur}
              />
              {!isNew && masked && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={clearKey}
                  title="清空已保存的 API Key（换成免鉴权端点时用）"
                  onClick={() => {
                    draftRef.current.apiKey = ''
                    draftRef.current.clearKey = true
                    setApiKey('')
                    setClearKey(true)
                    scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
                  }}
                >
                  {clearKey ? '将清除' : '清除'}
                </button>
              )}
            </div>

            <div className="settings-label">默认模型</div>
            <div className="model-combo-wrap" onClick={(e) => e.stopPropagation()}>
              <div className="model-row">
                <input
                  className="settings-input mono grow"
                  value={model}
                  placeholder="例如：deepseek-chat"
                  onChange={(e) => {
                    draftRef.current.model = e.target.value
                    setModel(e.target.value)
                    scheduleAutoSave(AUTOSAVE_TYPING_MS)
                  }}
                  onBlur={handleFieldBlur}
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
                          draftRef.current.model = m
                          setModel(m)
                          setDefaultMenuOpen(false)
                          scheduleAutoSave(AUTOSAVE_DISCRETE_MS)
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
                    className={`mc-sync-dot${dirty || isNew ? ' dirty' : ''}`}
                    title={
                      isNew
                        ? '新增供应商填写完后请点「保存此供应商」落盘'
                        : dirty
                          ? '正在自动同步到 config.json'
                          : '这张表和 config.json 已同步'
                    }
                  >
                    {dirty || isNew ? '•' : '✓'}
                  </span>
                  <span>模型</span>
                </div>
                <div className="model-card-actions">
                  <button
                    type="button"
                    className="mc-btn"
                    onClick={triggerFetch}
                    disabled={!baseURL.trim() || fetching}
                    title={`用上面填的端点地址和 Key 去问一次模型清单（超时 ${Math.round(FETCH_TIMEOUT_MS / 1000)} 秒）`}
                  >
                    <span className={fetching ? 'spin-inline' : ''}>⟳</span>{' '}
                    {fetching ? `获取中… (${fetchLeftSecs}s)` : '重新获取'}
                  </button>
                  <button type="button" className="mc-btn" onClick={addBlankRow}>
                    ＋ 添加模型
                  </button>
                </div>
              </div>

              {fetchErr && <div className="fetch-feedback err">{fetchErr}</div>}
              {!fetchErr && fetchNotice && <div className="fetch-feedback ok">{fetchNotice}</div>}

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
                            onBlur={handleFieldBlur}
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
                                      if (!model.trim()) {
                                        draftRef.current.model = c
                                        setModel(c)
                                      }
                                      updateRow(row.uid, { model: c }, AUTOSAVE_DISCRETE_MS)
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
                        placeholder={DEFAULT_CTX_PLACEHOLDER}
                        title="此模型的上下文窗口，单位 k（例如 200 表示 200k）：留空默认 200k"
                        onChange={(e) => updateRow(row.uid, { k: e.target.value })}
                        onBlur={handleFieldBlur}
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
                {isNew
                  ? '窗口单位是 k（填 200 就是 200k，小数也行如 262.144）；留空按名字推断，推断不出按全局默认 200k。填完后点「保存此供应商」落盘。'
                  : '修改会自动保存到 config.json 并立刻生效。窗口单位是 k（填 200 就是 200k，小数也行如 262.144）；留空按名字推断，推断不出按全局默认 200k。'}
              </div>
            </div>

            {err && <div className="settings-err">{err}</div>}

            {isNew && (
              <div className="provider-editor-foot">
                <span className="provider-editor-foot-hint">保存后将加入上方供应商列表并立即生效</span>
                <button
                  type="button"
                  className="provider-save-btn primary"
                  onClick={() => submitDraft(false)}
                  disabled={!baseURL.trim() || saveStatus === 'saving'}
                >
                  {saveStatus === 'saving' ? '保存中…' : '保存此供应商'}
                </button>
              </div>
            )}
          </div>

          <label className="check-row">
            <input
              type="checkbox"
              checked={useVision}
              onChange={(e) => {
                const checked = e.target.checked
                draftRef.current.useVision = checked
                setUseVision(checked)
                onToggleVision(checked)
              }}
            />
            <span>模型支持看图（图片会作为图片发过去，不是只给路径）</span>
          </label>
          </div>

        </div>
        </>
        )}

        <div className="settings-foot">
          {version && (
            <span className="settings-ver mono" title={nodeVersion ? `运行环境：Node ${nodeVersion}` : undefined}>
              PackLeader v{version}
              {nodeVersion ? ` · Node ${nodeVersion}` : ''}
            </span>
          )}
          <span className="grow" />
          <button type="button" className="ghost" onClick={handleClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
