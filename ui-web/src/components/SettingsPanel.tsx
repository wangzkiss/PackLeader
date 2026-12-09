import { useEffect, useState } from 'react'
import type { Provider } from '../types'

export interface SettingsSave {
  mode: 'edit' | 'add'
  id: string
  name: string
  baseURL: string
  apiKey: string
  model: string
  vision: boolean
  verify: string
  logsDir: string
}

export interface PullRequest {
  providerId: string
  baseURL: string
  apiKey: string
}

interface Props {
  providers: Provider[]
  activeProvider: string
  models: string[]
  modelsOwner: string
  verify: string
  vision: boolean
  logsDir: string
  onSave: (payload: SettingsSave) => void
  onSelect: (id: string) => void
  onRemove: (id: string) => void
  onNeedModels: (req: PullRequest) => void
  onClose: () => void
}

const NEW_ID = '__new__'

export function SettingsPanel({
  providers,
  activeProvider,
  models,
  modelsOwner,
  verify,
  vision,
  logsDir,
  onSave,
  onSelect,
  onRemove,
  onNeedModels,
  onClose,
}: Props) {
  const [selected, setSelected] = useState(activeProvider || providers[0]?.id || NEW_ID)
  const [name, setName] = useState('')
  const [baseURL, setBaseURL] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [useVision, setUseVision] = useState(vision)
  const [verifyCmd, setVerifyCmd] = useState(verify)
  const [logsDirInput, setLogsDirInput] = useState(logsDir)

  const isNew = selected === NEW_ID
  const current = providers.find((x) => x.id === selected)

  useEffect(() => {
    if (isNew) {
      setName('')
      setBaseURL('')
      setApiKey('')
      setModel('')
      setUseVision(vision)
      setVerifyCmd(verify)
      setLogsDirInput(logsDir)
      return
    }
    const p = providers.find((x) => x.id === selected)
    if (!p) return
    setName(p.name ?? '')
    setBaseURL(p.baseURL ?? '')
    setApiKey('')
    setModel(p.model ?? '')
    setUseVision(vision)
    setVerifyCmd(verify)
    setLogsDirInput(logsDir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  // 外部 load-config 回来时同步全局项（不影响正在编辑的供应商字段）
  useEffect(() => {
    setUseVision(vision)
  }, [vision])
  useEffect(() => {
    setVerifyCmd(verify)
  }, [verify])
  useEffect(() => {
    setLogsDirInput(logsDir)
  }, [logsDir])

  // 删掉正在看的那家后，回到当前生效的那家
  useEffect(() => {
    if (!isNew && !current && providers.length) setSelected(activeProvider || providers[0]!.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers, selected])

  // 拉取结果只给「拉的那一家」看（新增供应商也能看拉回来的模型）；没拉过就显示这家已存的模型列表
  const chips = isNew
    ? modelsOwner === '__new__'
      ? models
      : []
    : modelsOwner === selected
      ? models
      : current?.models ?? []
  const masked = current?.apiKeyMasked ?? ''

  const pick = (id: string) => {
    setSelected(id)
    if (id !== NEW_ID) onSelect(id)
  }

  const save = () => {
    onSave({
      mode: isNew ? 'add' : 'edit',
      id: isNew ? '' : selected,
      name,
      baseURL,
      apiKey,
      model,
      vision: useVision,
      verify: verifyCmd,
      logsDir: logsDirInput,
    })
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">模型设置</div>
        <div className="settings-sub">
          填 OpenAI 兼容的端点地址和 Key（端点不校验鉴权时 Key 可留空），保存后立刻生效，并写进数据目录的 config.json。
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
          <input className="settings-input" value={name} placeholder="例如：公司网关 / 本地 Ollama" onChange={(e) => setName(e.target.value)} />

          <div className="settings-label">端点地址</div>
          <input
            className="settings-input mono"
            value={baseURL}
            placeholder="https://api.deepseek.com/v1"
            onChange={(e) => setBaseURL(e.target.value)}
          />

          <div className="settings-label">API Key</div>
          <input
            className="settings-input mono"
            type="password"
            value={apiKey}
            placeholder={isNew ? '端点不校验鉴权时可以留空' : masked ? `已设置（${masked}）；留空表示保持不变` : '还没有设置 Key；留空表示不带鉴权头'}
            onChange={(e) => setApiKey(e.target.value)}
          />

          <div className="settings-label">模型名</div>
          <div className="model-row">
            <input className="settings-input mono grow" value={model} onChange={(e) => setModel(e.target.value)} />
            <button
              className="mini-btn"
              onClick={() => onNeedModels({ providerId: isNew ? '' : selected, baseURL, apiKey })}
              title="从端点 /models 拉取模型列表"
            >
              拉取
            </button>
          </div>
          {chips.length > 0 && (
            <>
              <div className="model-chips">
                {chips.map((m) => (
                  <button key={m} className={`model-chip${m === model ? ' active' : ''}`} onClick={() => setModel(m)}>
                    {m}
                  </button>
                ))}
              </div>
              <div className="settings-hint">共 {chips.length} 个，点一下填进上面的框</div>
            </>
          )}

          <label className="check-row">
            <input type="checkbox" checked={useVision} onChange={(e) => setUseVision(e.target.checked)} />
            <span>模型支持看图（图片会作为图片发过去，不是只给路径）</span>
          </label>

          <div className="settings-label">验证命令（可选）</div>
          <input
            className="settings-input mono"
            value={verifyCmd}
            placeholder="留空 = 自动识别（npm test / cargo test / go test / pytest）"
            onChange={(e) => setVerifyCmd(e.target.value)}
          />
          <div className="settings-hint">改完文件后自动跑它，失败会把输出回灌给模型让它自己修。</div>

          <div className="settings-label">日志目录（留空 = 默认）</div>
          <input
            className="settings-input mono"
            value={logsDirInput}
            placeholder="默认 ~/.packleader/logs"
            onChange={(e) => setLogsDirInput(e.target.value)}
          />
          <div className="settings-hint">性能日志 / 界面日志 / 工具流水都落这里；改完下次启动生效。</div>
        </div>

        <div className="settings-foot">
          {!isNew && providers.length > 1 && (
            <button className="ghost danger" onClick={() => onRemove(selected)}>
              删除这家的配置
            </button>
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