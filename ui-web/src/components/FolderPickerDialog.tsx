/**
 * 暗色工作目录选择弹框：与 SettingsPanel / SkillsPanel 共用同一套视觉体系，
 * 替代 .NET Framework 原生老旧白底 FolderBrowserDialog。
 */
import { useEffect, useMemo, useState } from 'react'

export interface DirListing {
  path: string
  parent: string | null
  drives: string[]
  shortcuts: Array<{ label: string; path: string }>
  dirs: Array<{ name: string; path: string }>
  error?: string
}

interface Props {
  currentCwd: string
  listing: DirListing | null
  loading: boolean
  onBrowse: (dir: string) => void
  onPick: (dir: string) => void
  onClose: () => void
}

export function FolderPickerDialog({ currentCwd, listing, loading, onBrowse, onPick, onClose }: Props) {
  const [pathInput, setPathInput] = useState(listing?.path || currentCwd)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)

  useEffect(() => {
    if (listing?.path) {
      setPathInput(listing.path)
      setFilter('')
      setSelected(null)
    }
  }, [listing?.path])

  const visibleDirs = useMemo(() => {
    const list = listing?.dirs ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter((d) => d.name.toLowerCase().includes(q))
  }, [listing?.dirs, filter])

  const targetDir = selected || listing?.path || pathInput.trim()

  const goInput = () => {
    const next = pathInput.trim()
    if (!next) return
    onBrowse(next)
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings folder-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>切换工作目录</span>
          <button type="button" className="settings-close" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings-sub">
          为当前对话选择工作目录；切换后工具的读写范围与项目记忆将同步切到该目录。
        </div>

        <div className="folder-path-bar">
          <button
            type="button"
            className="folder-up-btn"
            title="返回上一级"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && onBrowse(listing.parent)}
          >
            ↑
          </button>
          <input
            type="text"
            className="settings-input mono folder-path-input"
            value={pathInput}
            placeholder="输入或粘贴文件夹路径，按 Enter 打开…"
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                goInput()
              }
            }}
          />
          <button type="button" className="folder-go-btn" onClick={goInput} disabled={!pathInput.trim() || loading}>
            打开
          </button>
        </div>

        {((listing?.shortcuts?.length ?? 0) > 0 || (listing?.drives?.length ?? 0) > 0) && (
          <div className="folder-quick-bar">
            {currentCwd && (
              <button
                type="button"
                className={`folder-chip${listing?.path?.toLowerCase() === currentCwd.toLowerCase() ? ' active' : ''}`}
                title={currentCwd}
                onClick={() => onBrowse(currentCwd)}
              >
                当前目录
              </button>
            )}
            {(listing?.shortcuts ?? []).map((sc) => (
              <button
                key={sc.path}
                type="button"
                className={`folder-chip${listing?.path?.toLowerCase() === sc.path.toLowerCase() ? ' active' : ''}`}
                title={sc.path}
                onClick={() => onBrowse(sc.path)}
              >
                {sc.label}
              </button>
            ))}
            {(listing?.drives ?? []).map((d) => (
              <button
                key={d}
                type="button"
                className={`folder-chip mono${listing?.path?.toLowerCase() === d.toLowerCase() ? ' active' : ''}`}
                onClick={() => onBrowse(d)}
              >
                {d.replace(/\\$/, '')}
              </button>
            ))}
          </div>
        )}

        <div className="folder-filter-wrap">
          <input
            type="text"
            className="settings-input folder-filter-input"
            value={filter}
            placeholder="筛选当前目录下的文件夹…"
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button type="button" className="folder-filter-clear" onClick={() => setFilter('')} title="清空筛选">
              ×
            </button>
          )}
        </div>

        <div className="folder-list" role="listbox" aria-label="子文件夹列表">
          {loading && !listing ? (
            <div className="folder-empty">正在读取目录…</div>
          ) : listing?.error ? (
            <div className="folder-error">{listing.error}</div>
          ) : visibleDirs.length === 0 ? (
            <div className="folder-empty">{filter ? '没有匹配的文件夹' : '当前目录下没有子文件夹'}</div>
          ) : (
            visibleDirs.map((d) => {
              const active = selected === d.path
              return (
                <div
                  key={d.path}
                  role="option"
                  aria-selected={active}
                  className={`folder-row${active ? ' active' : ''}`}
                  onClick={() => setSelected(active ? null : d.path)}
                  onDoubleClick={() => onBrowse(d.path)}
                  title={`${d.path}（双击进入）`}
                >
                  <span className="folder-row-icon" aria-hidden>
                    <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
                      <path
                        d="M2.5 5.2A1.7 1.7 0 0 1 4.2 3.5h3.5c.45 0 .88.18 1.2.5l1.1 1.1h5.8A1.7 1.7 0 0 1 17.5 6.8v7.7a1.7 1.7 0 0 1-1.7 1.7H4.2a1.7 1.7 0 0 1-1.7-1.7V5.2Z"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                  <span className="folder-row-name">{d.name}</span>
                  <button
                    type="button"
                    className="folder-row-enter"
                    title="进入该文件夹"
                    onClick={(e) => {
                      e.stopPropagation()
                      onBrowse(d.path)
                    }}
                  >
                    进入 ›
                  </button>
                </div>
              )
            })
          )}
        </div>

        <div className="settings-foot">
          <span className="folder-chosen mono" title={targetDir}>
            {targetDir}
          </span>
          <button type="button" className="ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="save" disabled={!targetDir} onClick={() => targetDir && onPick(targetDir)}>
            选择此目录
          </button>
        </div>
      </div>
    </div>
  )
}
