import { useEffect, useState } from 'react'
import {
  eventToShortcutCombo,
  formatShortcutKeys,
  loadShortcuts,
  resetAllShortcuts,
  saveShortcuts,
  SHORTCUT_DEFS,
  SHORTCUT_GROUPS,
  SHORTCUTS_CHANGE_EVENT,
  type ShortcutId,
  type ShortcutMap,
} from '../shortcuts'

export function ShortcutSettings() {
  const [map, setMap] = useState<ShortcutMap>(() => loadShortcuts())
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null)
  const [notice, setNotice] = useState<{ kind: 'info' | 'warn'; text: string } | null>(null)

  useEffect(() => {
    const onSync = () => setMap(loadShortcuts())
    window.addEventListener(SHORTCUTS_CHANGE_EVENT, onSync)
    return () => window.removeEventListener(SHORTCUTS_CHANGE_EVENT, onSync)
  }, [])

  // 录制期间在 body 上挂标志位，避免触发 App.tsx 的全局快捷键
  useEffect(() => {
    if (!recordingId) {
      delete document.body.dataset.recordingShortcut
      return
    }
    document.body.dataset.recordingShortcut = '1'

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape') {
        setRecordingId(null)
        return
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const next: ShortcutMap = { ...map, [recordingId]: '' }
        setMap(next)
        saveShortcuts(next)
        const curDef = SHORTCUT_DEFS.find((d) => d.id === recordingId)
        setNotice({ kind: 'info', text: `已清除「${curDef?.label ?? recordingId}」的快捷键` })
        setRecordingId(null)
        return
      }

      const res = eventToShortcutCombo(e)
      if (!res) return
      if ('error' in res) {
        setNotice({ kind: 'warn', text: res.error })
        return
      }

      const next: ShortcutMap = { ...map, [recordingId]: res.combo }
      // 自动检测与其他项的冲突并平滑迁移
      const conflictDef = SHORTCUT_DEFS.find(
        (d) => d.id !== recordingId && (map[d.id] ?? '').toLowerCase() === res.combo.toLowerCase(),
      )
      const curDef = SHORTCUT_DEFS.find((d) => d.id === recordingId)
      if (conflictDef) {
        next[conflictDef.id] = ''
        setNotice({
          kind: 'warn',
          text: `已将 ${res.combo} 绑定至「${curDef?.label ?? ''}」，并自动清空原冲突项「${conflictDef.label}」`,
        })
      } else {
        setNotice({
          kind: 'info',
          text: `已将「${curDef?.label ?? ''}」快捷键更新为 ${res.combo}`,
        })
      }
      setMap(next)
      saveShortcuts(next)
      setRecordingId(null)
    }

    const onBlur = () => setRecordingId(null)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      delete document.body.dataset.recordingShortcut
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [recordingId, map])

  const hasCustom = SHORTCUT_DEFS.some((d) => (map[d.id] ?? '') !== d.defaultCombo)

  const resetOne = (id: ShortcutId) => {
    const def = SHORTCUT_DEFS.find((d) => d.id === id)
    if (!def) return
    const next: ShortcutMap = { ...map, [id]: def.defaultCombo }
    // 若默认键已被其他项占用，一并清空占用项
    const conflict = SHORTCUT_DEFS.find(
      (d) => d.id !== id && (map[d.id] ?? '').toLowerCase() === def.defaultCombo.toLowerCase(),
    )
    if (conflict) next[conflict.id] = ''
    setMap(next)
    saveShortcuts(next)
    setRecordingId(null)
    setNotice({ kind: 'info', text: `已恢复「${def.label}」默认快捷键 ${def.defaultCombo}` })
  }

  const resetAll = () => {
    const defaults = resetAllShortcuts()
    setMap(defaults)
    setRecordingId(null)
    setNotice({ kind: 'info', text: '已恢复全部默认快捷键' })
  }

  return (
    <div className="sc-settings">
      <div className="wp-head">
        <div>
          <div className="gen-section-title" style={{ margin: 0 }}>
            快捷键设置
          </div>
          <div className="wp-sub">
            点击右侧按键胶囊即可录制新组合键（按 Backspace 清空、按 Esc 取消），修改后立即生效并自动保存。
          </div>
        </div>
        <div className="wp-head-acts">
          <button
            type="button"
            className="ghost wp-btn-sm"
            disabled={!hasCustom}
            onClick={resetAll}
            title="将所有快捷键恢复为出厂默认"
          >
            恢复默认
          </button>
        </div>
      </div>

      {notice && <div className={`sc-notice ${notice.kind}`}>{notice.text}</div>}

      <div className="sc-groups">
        {SHORTCUT_GROUPS.map((grp) => {
          const items = SHORTCUT_DEFS.filter((d) => d.group === grp.id)
          return (
            <div className="gen-card sc-group-card" key={grp.id}>
              <div className="sc-group-head">{grp.title}</div>
              {items.map((def) => {
                const combo = map[def.id] ?? ''
                const isRec = recordingId === def.id
                const isModified = combo !== def.defaultCombo
                const keys = formatShortcutKeys(combo)
                return (
                  <div className="gen-row sc-row" key={def.id}>
                    <div className="sc-row-info">
                      <div className="sc-row-title">{def.label}</div>
                      <div className="sc-row-desc">{def.desc}</div>
                    </div>
                    <div className="sc-row-acts">
                      {isModified && !isRec && (
                        <button
                          type="button"
                          className="ghost sc-reset-btn"
                          title={`恢复默认（${def.defaultCombo}）`}
                          onClick={() => resetOne(def.id)}
                        >
                          重置
                        </button>
                      )}
                      <button
                        type="button"
                        className={`sc-key-btn${isRec ? ' recording' : ''}${!combo ? ' empty' : ''}`}
                        onClick={() => {
                          setNotice(null)
                          setRecordingId((cur) => (cur === def.id ? null : def.id))
                        }}
                        title={isRec ? '按下新的组合键（Esc 取消，Backspace 清除）' : '点击录制新快捷键'}
                      >
                        {isRec ? (
                          <span className="sc-rec-hint">请按下组合键…</span>
                        ) : keys.length > 0 ? (
                          <span className="sc-kbd-list">
                            {keys.map((k, idx) => (
                              <kbd className="sc-kbd" key={`${k}-${idx}`}>
                                {k}
                              </kbd>
                            ))}
                          </span>
                        ) : (
                          <span className="sc-empty-hint">未绑定</span>
                        )}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}
