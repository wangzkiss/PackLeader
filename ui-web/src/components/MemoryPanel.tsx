import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { onHostLine, sendCmd } from '../bridge'

export interface ManagedMemoryItem {
  id: string
  text: string
  at: number
  cwd: string
  scope?: 'project' | 'global'
}

export interface ManagedMemoryBucket {
  key: string
  scope: 'project' | 'global'
  cwd: string
  items: ManagedMemoryItem[]
}

const GlobeIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.3" />
    <ellipse cx="8" cy="8" rx="2.7" ry="6" stroke="currentColor" strokeWidth="1.2" />
    <path d="M2.4 6h11.2M2.4 10h11.2" stroke="currentColor" strokeWidth="1.15" />
  </svg>
)

const FolderIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M2 4.3A1.3 1.3 0 0 1 3.3 3h2.9l1.2 1.2h5.3A1.3 1.3 0 0 1 14 5.5v6.2A1.3 1.3 0 0 1 12.7 13H3.3A1.3 1.3 0 0 1 2 11.7V4.3Z"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
  </svg>
)

const SparkleIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M8 2.2 9.4 6.1 13.3 7.5 9.4 8.9 8 12.8 6.6 8.9 2.7 7.5 6.6 6.1 8 2.2Z"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
  </svg>
)

const folderName = (cwd: string): string => {
  const clean = cwd.trim().replace(/[\\/]+$/, '')
  if (!clean) return '未知目录'
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

const fmtTime = (at: number): string => {
  if (!at) return ''
  try {
    return new Date(at).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

export function MemoryPanel({ onClose }: { onClose: () => void }) {
  const [buckets, setBuckets] = useState<ManagedMemoryBucket[]>([])
  const [currentKey, setCurrentKey] = useState('')
  const [selectedKey, setSelectedKey] = useState('')
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [newText, setNewText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [notice, setNotice] = useState('')
  const reqSeqRef = useRef(1)
  const noticeTimerRef = useRef<number | null>(null)

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg)
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 3200)
  }, [])

  const reqId = (p: string) => `${p}-${Date.now()}-${reqSeqRef.current++}`

  const refresh = useCallback(() => {
    setLoading(true)
    void sendCmd({ cmd: 'memory-list', requestId: reqId('mem-list') })
  }, [])

  useEffect(() => {
    refresh()
    return () => {
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    }
  }, [refresh])

  useEffect(() => {
    const off = onHostLine((line) => {
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (ev.type === 'memory-list') {
        setLoading(false)
        const list = Array.isArray(ev.buckets) ? (ev.buckets as ManagedMemoryBucket[]) : []
        const curK = typeof ev.currentKey === 'string' ? ev.currentKey : ''
        setBuckets(list)
        setCurrentKey(curK)
        setSelectedKey((prev) => {
          if (prev && list.some((b) => b.key === prev)) return prev
          if (curK && list.some((b) => b.key === curK)) return curK
          return list[0]?.key ?? 'global'
        })
        return
      }
      if (ev.type === 'memory-mutated') {
        if (Array.isArray(ev.buckets)) {
          setBuckets(ev.buckets as ManagedMemoryBucket[])
        }
        if (ev.ok === true) {
          const act = String(ev.action ?? '')
          if (act === 'add') {
            setNewText('')
            flashNotice('已保存记忆（重复条目会自动合并）')
          } else if (act === 'update') {
            setEditingId(null)
            flashNotice('已更新记忆')
          } else if (act === 'delete') {
            flashNotice('已删除记忆')
          } else if (act === 'dedupe') {
            const removed = Number(ev.removed ?? 0)
            flashNotice(removed > 0 ? `整理完成：已合并清理 ${removed} 条重复记忆` : '当前分区没有重复记忆')
          }
        } else {
          flashNotice(`操作失败：${String(ev.error ?? '未知错误')}`)
        }
      }
    })
    return off
  }, [flashNotice])

  const activeBucket = useMemo(
    () => buckets.find((b) => b.key === selectedKey) ?? buckets[0] ?? null,
    [buckets, selectedKey],
  )

  const visibleItems = useMemo(() => {
    if (!activeBucket) return []
    const q = query.trim().toLowerCase()
    const list = [...activeBucket.items].reverse()
    if (!q) return list
    return list.filter((it) => it.text.toLowerCase().includes(q))
  }, [activeBucket, query])

  const totalCount = useMemo(() => buckets.reduce((sum, b) => sum + b.items.length, 0), [buckets])

  const addMemory = () => {
    if (!activeBucket || !newText.trim()) return
    void sendCmd({
      cmd: 'memory-add',
      key: activeBucket.key,
      scope: activeBucket.scope,
      cwd: activeBucket.cwd,
      text: newText.trim(),
      requestId: reqId('mem-add'),
    })
  }

  const saveEdit = () => {
    if (!activeBucket || !editingId || !editDraft.trim()) return
    void sendCmd({
      cmd: 'memory-update',
      key: activeBucket.key,
      id: editingId,
      text: editDraft.trim(),
      requestId: reqId('mem-upd'),
    })
  }

  const deleteItem = (id: string) => {
    if (!activeBucket) return
    void sendCmd({
      cmd: 'memory-delete',
      key: activeBucket.key,
      ids: [id],
      requestId: reqId('mem-del'),
    })
  }

  const runDedupe = () => {
    if (!activeBucket) return
    void sendCmd({
      cmd: 'memory-dedupe',
      key: activeBucket.key,
      requestId: reqId('mem-dedup'),
    })
  }

  return (
    <div className="settings-mask" onClick={onClose}>
      <div className="settings mem-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-title">
          <span>
            记忆管理 <span className="mem-total-badge">共 {totalCount} 条</span>
          </span>
          <button type="button" className="settings-close" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="settings-sub">
          全局个人偏好跨所有工作目录自动注入；项目记忆按工作目录隔离，写入时自动去重，也可在此搜索、编辑、删除或一键整理。
        </div>

        <div className="mem-layout">
          <aside className="mem-side">
            {buckets
              .filter((b) => b.scope === 'global')
              .map((b) => {
                const active = activeBucket?.key === b.key
                return (
                  <button
                    key={b.key}
                    type="button"
                    className={`mem-bucket-btn is-global${active ? ' active' : ''}`}
                    title="全局个人偏好（所有目录生效）"
                    onClick={() => {
                      setSelectedKey(b.key)
                      setEditingId(null)
                      setQuery('')
                    }}
                  >
                    <span className="mem-bucket-ico global" aria-hidden>
                      <GlobeIcon />
                    </span>
                    <span className="mem-bucket-main">
                      <span className="mem-bucket-name">全局个人偏好</span>
                    </span>
                    <span className="mem-bucket-count">{b.items.length}</span>
                  </button>
                )
              })}
            {buckets.some((b) => b.scope === 'project') && (
              <div className="mem-side-section">
                项目记忆 · {buckets.filter((b) => b.scope === 'project').length}
              </div>
            )}
            <div className="mem-side-list">
              {buckets
                .filter((b) => b.scope === 'project')
                .map((b) => {
                  const isCur = b.key === currentKey
                  const active = activeBucket?.key === b.key
                  return (
                    <button
                      key={b.key}
                      type="button"
                      className={`mem-bucket-btn${active ? ' active' : ''}`}
                      title={b.cwd || b.key}
                      onClick={() => {
                        setSelectedKey(b.key)
                        setEditingId(null)
                        setQuery('')
                      }}
                    >
                      <span className="mem-bucket-ico" aria-hidden>
                        <FolderIcon />
                      </span>
                      <span className="mem-bucket-main">
                        <span className="mem-bucket-name">
                          <span className="mem-bucket-title">{folderName(b.cwd)}</span>
                          {isCur && <span className="mem-cur-tag">当前</span>}
                        </span>
                        {b.cwd && <span className="mem-bucket-path mono">{b.cwd}</span>}
                      </span>
                      <span className="mem-bucket-count">{b.items.length}</span>
                    </button>
                  )
                })}
            </div>
          </aside>

          <section className="mem-main">
            {activeBucket && (
              <>
                <div className="mem-toolbar">
                  <div className="mem-toolbar-info">
                    <div className="mem-toolbar-title">
                      {activeBucket.scope === 'global' ? '全局个人偏好（跨目录生效）' : folderName(activeBucket.cwd)}
                    </div>
                    {activeBucket.scope === 'project' && activeBucket.cwd && (
                      <div className="mem-toolbar-path mono" title={activeBucket.cwd}>
                        {activeBucket.cwd}
                      </div>
                    )}
                  </div>
                  <div className="mem-toolbar-acts">
                    <input
                      type="text"
                      className="mem-search-input"
                      value={query}
                      placeholder="搜索当前分区…"
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    <button
                      type="button"
                      className="tr-btn mem-dedupe-btn"
                      disabled={activeBucket.items.length < 2}
                      title="合并清理本分区内的重复/高度相似记忆"
                      onClick={runDedupe}
                    >
                      <SparkleIcon />
                      <span>一键去重</span>
                    </button>
                  </div>
                </div>

                <div className="mem-add-row">
                  <input
                    type="text"
                    className="mem-add-input"
                    value={newText}
                    placeholder={
                      activeBucket.scope === 'global'
                        ? '添加全局个人偏好（如：回复保持简洁中文、默认使用 PowerShell 5.1 语法）…'
                        : '添加当前项目记忆（如：构建命令、核心约定、已知坑点）…'
                    }
                    onChange={(e) => setNewText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newText.trim()) addMemory()
                    }}
                  />
                  <button type="button" className="tr-primary-btn small" disabled={!newText.trim()} onClick={addMemory}>
                    添加
                  </button>
                </div>

                {notice && <div className="mem-notice">{notice}</div>}

                <div className="mem-list">
                  {loading && buckets.length === 0 ? (
                    <div className="mem-empty">正在加载记忆…</div>
                  ) : visibleItems.length === 0 ? (
                    <div className="mem-empty">
                      {query.trim()
                        ? '没有匹配的记忆条目'
                        : activeBucket.scope === 'global'
                          ? '暂无全局个人偏好记忆。添加后将在所有工作目录的对话中自动生效。'
                          : '当前项目目录暂无记忆。对话中模型会自动记录重要事实，也可以在上方手动添加。'}
                    </div>
                  ) : (
                    visibleItems.map((it) => {
                      const isEdit = editingId === it.id
                      return (
                        <div key={it.id} className="mem-item">
                          {isEdit ? (
                            <div className="mem-edit-box">
                              <textarea
                                className="mem-edit-textarea"
                                value={editDraft}
                                rows={2}
                                autoFocus
                                onChange={(e) => setEditDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                    e.preventDefault()
                                    saveEdit()
                                  } else if (e.key === 'Escape') {
                                    setEditingId(null)
                                  }
                                }}
                              />
                              <div className="mem-edit-acts">
                                <button type="button" className="tr-btn" onClick={() => setEditingId(null)}>
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="tr-primary-btn small"
                                  disabled={!editDraft.trim()}
                                  onClick={saveEdit}
                                >
                                  保存
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="mem-item-body">
                                <div className="mem-item-text">{it.text}</div>
                                <div className="mem-item-meta">{fmtTime(it.at)}</div>
                              </div>
                              <div className="mem-item-acts">
                                <button
                                  type="button"
                                  className="mem-act-btn"
                                  onClick={() => {
                                    setEditingId(it.id)
                                    setEditDraft(it.text)
                                  }}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="mem-act-btn danger"
                                  onClick={() => deleteItem(it.id)}
                                >
                                  删除
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
