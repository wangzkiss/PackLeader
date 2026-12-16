import { useEffect, useState } from 'react'
import { applyFonts, DEFAULT_FONTS, fontStacks, loadFonts, saveFonts, type FontConfig } from '../font'
import { Select } from './Select'

const EN_PRESETS = ['Segoe UI Variable Text', 'Segoe UI', 'Roboto', 'Inter', 'Arial', 'Times New Roman', 'Georgia', 'Calibri']
const ZH_PRESETS = ['Microsoft YaHei UI', 'HarmonyOS Sans SC', 'Noto Sans SC', '等线', 'SimSun']
const MONO_PRESETS = ['Cascadia Mono', 'Cascadia Code', 'Consolas', 'JetBrains Mono', 'Sarasa Mono SC']

const CUSTOM = '__custom__'

interface RowProps {
  label: string
  hint: string
  value: string
  fallback: string
  presets: string[]
  sample: string
  previewFamily: string
  onChange: (v: string) => void
}

function FontRow({ label, hint, value, fallback, presets, sample, previewFamily, onChange }: RowProps) {
  const effective = value.trim() || fallback
  const isPreset = presets.includes(effective)
  const [custom, setCustom] = useState(!isPreset)
  const selectValue = custom ? CUSTOM : effective

  return (
    <div className="font-row">
      <div className="font-row-head">
        <span className="font-row-label">{label}</span>
        <span className="font-row-hint">{hint}</span>
      </div>
      <div className="font-row-controls">
        <Select
          className="font-select"
          value={selectValue}
          ariaLabel={`${label}字体`}
          options={[
            ...presets.map((p) => ({
              value: p,
              label: p === fallback ? `${p}（默认）` : p,
              fontFamily: `"${p}", var(--font-sans)`,
            })),
            { value: CUSTOM, label: '自定义…' },
          ]}
          onChange={(val) => {
            if (val === CUSTOM) {
              setCustom(true)
              return
            }
            setCustom(false)
            onChange(val === fallback ? '' : val)
          }}
        />
        {custom && (
          <input
            className="settings-input font-custom"
            value={value}
            placeholder={`输入字体名，留空 = ${fallback}`}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
      <div className="font-preview" style={{ fontFamily: previewFamily }}>
        {sample}
      </div>
    </div>
  )
}

export function FontSettings() {
  const [cfg, setCfg] = useState<FontConfig>(() => loadFonts())

  useEffect(() => {
    applyFonts(cfg)
    saveFonts(cfg)
  }, [cfg])

  const stacks = fontStacks(cfg)
  const dirty = cfg.en !== DEFAULT_FONTS.en || cfg.zh !== DEFAULT_FONTS.zh || cfg.mono !== DEFAULT_FONTS.mono

  return (
    <div className="font-settings">
      <div className="font-settings-head">
        <div>
          <div className="settings-label" style={{ margin: 0 }}>
            界面字体
          </div>
          <div className="settings-hint" style={{ margin: '4px 0 0' }}>
            只影响本机界面，选完立即生效并记住；留空或「恢复默认」回到内置字体。
          </div>
        </div>
        <button type="button" className="ghost font-reset" disabled={!dirty} onClick={() => setCfg({ ...DEFAULT_FONTS })}>
          恢复默认
        </button>
      </div>
      <FontRow
        label="西文"
        hint="英文、数字"
        value={cfg.en}
        fallback={DEFAULT_FONTS.en}
        presets={EN_PRESETS}
        sample="PackLeader · The quick brown fox jumps over 0123456789"
        previewFamily={stacks.sans}
        onChange={(v) => setCfg((c) => ({ ...c, en: v }))}
      />
      <FontRow
        label="中文"
        hint="汉字与中文标点"
        value={cfg.zh}
        fallback={DEFAULT_FONTS.zh}
        presets={ZH_PRESETS}
        sample="开始对话 · 这个项目的入口在哪里？删除会话后不能恢复。"
        previewFamily={stacks.sans}
        onChange={(v) => setCfg((c) => ({ ...c, zh: v }))}
      />
      <FontRow
        label="等宽"
        hint="代码、路径、命令"
        value={cfg.mono}
        fallback={DEFAULT_FONTS.mono}
        presets={MONO_PRESETS}
        sample="const branch = 'feature/login' // 0O1lI"
        previewFamily={stacks.mono}
        onChange={(v) => setCfg((c) => ({ ...c, mono: v }))}
      />
    </div>
  )
}
