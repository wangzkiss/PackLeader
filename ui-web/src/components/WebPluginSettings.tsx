import { useState } from 'react'
import {
  DEFAULT_WEB_PLUGINS,
  makePluginId,
  normalizePluginUrl,
  type WebPluginItem,
} from '../webPlugins'

export function WebPluginSettings({
  plugins,
  openIds,
  onChange,
  onToggleOpen,
  onDestroyPlugin,
}: {
  plugins: WebPluginItem[]
  openIds: string[]
  onChange: (next: WebPluginItem[]) => void
  onToggleOpen: (item: WebPluginItem) => void
  onDestroyPlugin: (id: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [mobile, setMobile] = useState(true)
  const [err, setErr] = useState('')

  const startAdd = () => {
    setEditId(null)
    setName('')
    setUrl('')
    setMobile(true)
    setErr('')
    setAdding(true)
  }

  const startEdit = (item: WebPluginItem) => {
    setAdding(false)
    setEditId(item.id)
    setName(item.name)
    setUrl(item.url)
    setMobile(item.mobile)
    setErr('')
  }

  const cancelForm = () => {
    setAdding(false)
    setEditId(null)
    setErr('')
  }

  const saveForm = () => {
    const cleanUrl = normalizePluginUrl(url)
    if (!cleanUrl) {
      setErr('请输入有效的网址（http:// 或 https://）')
      return
    }
    try {
      const u = new URL(cleanUrl)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        setErr('仅支持 http:// 或 https:// 网址')
        return
      }
    } catch {
      setErr('网址格式不正确')
      return
    }
    const cleanName = name.trim() || new URL(cleanUrl).hostname
    if (editId) {
      onChange(
        plugins.map((p) =>
          p.id === editId
            ? { ...p, name: cleanName, url: cleanUrl, mobile, width: mobile ? 390 : 960, height: mobile ? 760 : 680 }
            : p,
        ),
      )
    } else {
      const item: WebPluginItem = {
        id: makePluginId(cleanName),
        name: cleanName,
        url: cleanUrl,
        mobile,
        width: mobile ? 390 : 960,
        height: mobile ? 760 : 680,
      }
      onChange([...plugins, item])
    }
    cancelForm()
  }

  const removeItem = (id: string) => {
    onDestroyPlugin(id)
    onChange(plugins.filter((p) => p.id !== id))
    if (editId === id) cancelForm()
  }

  const resetDefaults = () => {
    for (const p of plugins) onDestroyPlugin(p.id)
    onChange(DEFAULT_WEB_PLUGINS.map((p) => ({ ...p })))
    cancelForm()
  }

  return (
    <div className="wp-settings">
      <div className="wp-head">
        <div>
          <div className="gen-section-title" style={{ margin: 0 }}>
            悬浮网页插件
          </div>
          <div className="wp-sub">
            独立 WebView2 悬浮小窗，支持移动端视图、自由拖拽/缩放、置顶、缩小为悬浮条，并自动保留登录态。
          </div>
        </div>
        <div className="wp-head-acts">
          <button type="button" className="ghost wp-btn-sm" onClick={resetDefaults} title="恢复默认预置网址">
            恢复默认
          </button>
          <button type="button" className="wp-btn-primary" onClick={startAdd}>
            + 添加网页
          </button>
        </div>
      </div>

      <div className="gen-card">
        {plugins.length === 0 && (
          <div className="wp-empty">暂无网页插件，点击右上角「+ 添加网页」新增。</div>
        )}
        {plugins.map((p) => {
          const isOpen = openIds.includes(p.id)
          return (
            <div className="gen-row wp-row" key={p.id}>
              <div className="wp-row-info">
                <div className="wp-row-title">
                  <span className={`wp-dot${isOpen ? ' on' : ''}`} />
                  <span>{p.name}</span>
                  <span className="wp-badge">{p.mobile ? '移动端' : '桌面端'}</span>
                </div>
                <div className="wp-row-url mono" title={p.url}>
                  {p.url}
                </div>
              </div>
              <div className="wp-row-acts">
                <button
                  type="button"
                  className={`wp-btn-sm${isOpen ? ' active' : ''}`}
                  onClick={() => onToggleOpen(p)}
                >
                  {isOpen ? '隐藏' : '打开'}
                </button>
                <button type="button" className="wp-btn-sm" onClick={() => startEdit(p)}>
                  编辑
                </button>
                <button type="button" className="wp-btn-sm danger" onClick={() => removeItem(p.id)}>
                  删除
                </button>
              </div>
            </div>
          )
        })}

        {(adding || editId) && (
          <div className="wp-form">
            <div className="wp-form-grid">
              <label className="wp-field">
                <span>名称</span>
                <input
                  type="text"
                  value={name}
                  placeholder="例如：行情看板"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="wp-field">
                <span>网址（URL）</span>
                <input
                  type="text"
                  value={url}
                  placeholder="https://example.com/"
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') saveForm()
                  }}
                />
              </label>
            </div>
            <div className="wp-form-foot">
              <label className="wp-check">
                <input type="checkbox" checked={mobile} onChange={(e) => setMobile(e.target.checked)} />
                <span>默认以移动端视图打开（390×760 竖屏 + 手机 UA）</span>
              </label>
              <div className="wp-form-btns">
                <button type="button" className="wp-btn-sm" onClick={cancelForm}>
                  取消
                </button>
                <button type="button" className="wp-btn-primary" onClick={saveForm}>
                  保存
                </button>
              </div>
            </div>
            {err && <div className="wp-err">{err}</div>}
          </div>
        )}
      </div>
    </div>
  )
}
