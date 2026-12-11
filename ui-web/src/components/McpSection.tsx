/**
 * 外部 MCP 服务配置区：
 * - 上半区：已配置 MCP 服务的实时连接状态、工具清单预览、单点重连
 * - 下半区：标准 `mcpServers` JSON 配置编辑器（兼容 Claude Desktop / Cursor / Claude Code 格式直接粘贴）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { McpServerStatus } from '../types'

interface Props {
  servers: McpServerStatus[]
  configJson: string
  onLoad: () => void
  onSave: (configJson: string) => void
  onReconnect: (name?: string) => void
  onRegisterSave?: (fn: (() => void) | null, state: { dirty: boolean; saving: boolean; ready: boolean }) => void
}

const EXAMPLE_JSON = JSON.stringify(
  {
    mcpServers: {
      kite: {
        command: 'C:\\Users\\2025\\AppData\\Local\\Kite\\kite-mcp.exe',
        args: ['--client', 'claude-code'],
      },
    },
  },
  null,
  2,
)

function statusLabel(s: McpServerStatus): string {
  if (s.status === 'connected') return `已连接 · ${s.tools.length} 个工具`
  if (s.status === 'connecting') return '连接中…'
  if (s.status === 'disabled') return '已停用'
  return '连接失败'
}

export function McpSection({ servers, configJson, onLoad, onSave, onReconnect, onRegisterSave }: Props) {
  const [draft, setDraft] = useState(configJson)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const lastSavedJson = useRef(configJson)

  useEffect(() => {
    onLoad()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 后端返回最新配置时同步草稿（仅当本地未在编辑或刚保存完成时覆盖）
  useEffect(() => {
    if (saving || configJson !== lastSavedJson.current) {
      setDraft(configJson)
      lastSavedJson.current = configJson
      setSaving(false)
    }
  }, [configJson, saving])

  const validation = useMemo(() => {
    const trimmed = draft.trim()
    if (!trimmed) return { ok: true, error: '' }
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: '根节点必须是 JSON 对象，例如 { "mcpServers": { ... } }' }
      }
      return { ok: true, error: '' }
    } catch (e) {
      return { ok: false, error: `JSON 语法错误：${(e as Error).message}` }
    }
  }, [draft])

  const dirty = draft.trim() !== lastSavedJson.current.trim()

  const saveRef = useRef<() => void>(() => {})
  saveRef.current = () => {
    if (!validation.ok) return
    setSaving(true)
    onSave(draft)
  }

  useEffect(() => {
    onRegisterSave?.(() => saveRef.current(), { dirty, saving, ready: validation.ok })
  }, [onRegisterSave, dirty, saving, validation.ok])

  useEffect(() => {
    return () => onRegisterSave?.(null, { dirty: false, saving: false, ready: false })
  }, [onRegisterSave])

  const formatDraft = () => {
    try {
      const parsed = JSON.parse(draft.trim() || '{"mcpServers":{}}')
      setDraft(JSON.stringify(parsed, null, 2))
    } catch {
      /* 语法错误时下方已有提示 */
    }
  }

  const fillExample = () => {
    setDraft(EXAMPLE_JSON)
  }

  return (
    <div className="mcp-section">
      {servers.length > 0 && (
        <div className="mcp-list">
          {servers.map((s) => {
            const isOpen = expanded === s.name
            const endpoint =
              s.transport === 'http'
                ? s.url || ''
                : [s.command || '', ...(s.args ?? [])].filter(Boolean).join(' ')
            return (
              <div key={s.name} className={`skill-card mcp-card${s.status === 'connected' ? ' on' : ''}`}>
                <div className="skill-card-head">
                  <div className="mcp-card-title">
                    <span className={`mcp-dot ${s.status}`} />
                    <span className="skill-title">{s.name}</span>
                    <code className="skill-tool mono">{s.transport}</code>
                    <span className={`mcp-status-text ${s.status}`}>{statusLabel(s)}</span>
                  </div>
                  <div className="mcp-card-actions">
                    {s.tools.length > 0 && (
                      <button
                        type="button"
                        className="mc-btn"
                        onClick={() => setExpanded(isOpen ? null : s.name)}
                      >
                        {isOpen ? '收起工具' : `工具 (${s.tools.length})`}
                      </button>
                    )}
                    {s.enabled && (
                      <button
                        type="button"
                        className="mc-btn"
                        disabled={s.status === 'connecting'}
                        onClick={() => onReconnect(s.name)}
                      >
                        重连
                      </button>
                    )}
                  </div>
                </div>
                {endpoint && <div className="mcp-endpoint mono" title={endpoint}>{endpoint}</div>}
                {s.error && <div className="mcp-error">{s.error}</div>}
                {isOpen && s.tools.length > 0 && (
                  <div className="mcp-tools">
                    {s.tools.map((t) => (
                      <div key={t.qualifiedName} className="mcp-tool-row">
                        <code className="mono">{t.qualifiedName}</code>
                        {t.description && <span className="mcp-tool-desc">{t.description}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      <div className="mcp-editor-box">
        <div className="mcp-editor-head">
          <span className="mcp-editor-label">MCP 服务配置（mcpServers JSON）</span>
          <div className="mcp-editor-btns">
            <button type="button" className="mc-btn" onClick={formatDraft} disabled={!validation.ok}>
              格式化
            </button>
            <button type="button" className="mc-btn" onClick={fillExample}>
              填入示例
            </button>
            {servers.length > 0 && (
              <button type="button" className="mc-btn" onClick={() => onReconnect()}>
                全部重连
              </button>
            )}
          </div>
        </div>
        <textarea
          className="mcp-json-input mono"
          spellCheck={false}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={EXAMPLE_JSON}
          rows={12}
        />
        {!validation.ok ? (
          <div className="mcp-error">{validation.error}</div>
        ) : (
          <div className="settings-hint">
            支持标准 Claude / Cursor 的 <code>mcpServers</code> JSON（Stdio 命令与 Streamable HTTP URL 均可）；设置 <code>"enabled": false</code> 可临时停用单个服务。
          </div>
        )}
      </div>
    </div>
  )
}
