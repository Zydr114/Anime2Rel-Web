/** 调色与后期预设页签：12 套内置预设 + 当前画面实时缩略图 + 导入/导出 JSON 预设 + 一键清除。 */
import { useMemo, useRef, useState } from 'react'
import { DEFAULT_GRADE } from '@/grade/model'
import { DEFAULT_POST } from '@/grade/post'
import {
  BUILTIN_PRESET_IDS,
  BUILTIN_PRESETS,
  matchesPreset,
  parsePreset,
  PresetError,
  serializePreset,
  type BuiltinPresetId,
} from '@/grade/preset'
import { downloadBlob } from '@/io/encode'
import { usePresets } from '@/state/presets'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { usePresetThumbnails } from './usePresetThumbnails'

const UNSAFE_FILE_CHARS = /[\\/:*?"<>|]/g

const PRESET_NAMES: Record<BuiltinPresetId, string> = {
  'overcast-film': '阴天胶片',
  'golden-backlight': '黄昏逆光',
  'night-neon': '夜景霓虹',
  fresh: '日系清新',
  'teal-orange': '青橙电影',
  'japanese-film': '日系胶片',
  'vintage-fade': '复古褪色',
  'mono-film': '黑白胶片',
  'blue-hour': '蓝调时刻',
  dreamy: '梦幻柔焦',
  'hong-kong': '港风',
  'bleach-bypass': '漂白效果',
}

const PRESET_DESCRIPTIONS: Record<BuiltinPresetId, string> = {
  'overcast-film': '暖褐色调，压暗绿色和黑位，带颗粒和暗角，适合阴天的照片。',
  'golden-backlight': '橙色亮部、紫色暗部，加强泛光和光束，适合有太阳的逆光照片。',
  'night-neon': '青色暗部、品红亮部，强泛光和色差，适合有灯光的夜景。',
  fresh: '提亮、降低对比度，黑位发灰，绿色偏青，画面通透。',
  'teal-orange': '暗部青色、亮部橙色的电影色调，肤色突出，绿色偏青。',
  'japanese-film': '略过曝、低反差，绿色偏青，亮部柔和，带胶片颗粒和红晕。',
  'vintage-fade': '黑位褪色、饱和度低，亮部偏黄、暗部偏蓝，画面略软，像褪色的老照片。',
  'mono-film': '黑白胶片：高反差，天空压暗，粗颗粒。',
  'blue-hour': '日落后的蓝色调，灯光保留暖色，带柔和的泛光。',
  dreamy: '明亮的粉紫色调，强柔焦和薄雾般的扩散，适合梦幻的画面。',
  'hong-kong': '暖色调、高反差，红色浓郁，暗部青绿，带红晕、色差和颗粒的港片质感。',
  'bleach-bypass': '跳漂白工艺：反差高、饱和度低，亮部发银，适合冷峻的画面。',
}

const cardAspect = (bg: { width: number; height: number } | null) =>
  bg ? Math.min(16 / 9, Math.max(3 / 4, bg.width / bg.height)) : 4 / 3

interface PresetCardProps {
  name: string
  description?: string
  thumbnail?: string
  aspect: number
  active: boolean
  onClick: () => void
  onRemove?: () => void
  testId: string
}

function PresetCard({ name, description, thumbnail, aspect, active, onClick, onRemove, testId }: PresetCardProps) {
  return (
    <div
      className="relative group rounded-xl p-1.5 border transition-all"
      style={{
        background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
        borderColor: active ? 'var(--primary)' : 'transparent',
      }}
    >
      <button
        type="button"
        title={description}
        onClick={onClick}
        aria-pressed={active}
        data-testid={testId}
        className="w-full flex flex-col gap-1.5 text-left cursor-pointer"
      >
        <span
          className="block w-full overflow-hidden rounded-lg"
          style={{ aspectRatio: aspect, background: 'rgba(0,0,0,0.22)' }}
        >
          {thumbnail && <img src={thumbnail} alt="" className="w-full h-full object-cover" data-testid={`${testId}-thumbnail`} />}
        </span>
        <span className="flex items-center justify-between gap-1 px-0.5 text-[12.5px] font-medium">
          <span
            className="truncate"
            style={{ color: active ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
          >
            {name}
          </span>
          {active && (
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--primary)' }} />
          )}
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          title={`删除预设「${name}」`}
          onClick={onRemove}
          className="absolute top-2.5 right-2.5 w-6 h-6 rounded-full text-[11px] flex items-center justify-center cursor-pointer opacity-0 group-hover:opacity-100 transition-opacity"
          style={{ background: 'rgba(0,0,0,0.68)', color: '#fff' }}
        >
          ×
        </button>
      )}
    </div>
  )
}

export function PresetSections() {
  const grade = useApp((s) => s.doc.grade)
  const post = useApp((s) => s.doc.post)
  const bg = useApp((s) => s.doc.background)
  const applyPreset = useApp((s) => s.applyPreset)
  const imported = usePresets((s) => s.imported)
  const notify = useUI((s) => s.notify)

  const inputRef = useRef<HTMLInputElement>(null)
  const [exportingName, setExportingName] = useState<string | null>(null)

  const aspect = cardAspect(bg)
  const presets = useMemo(() => [...BUILTIN_PRESET_IDS.map((id) => BUILTIN_PRESETS[id]), ...imported], [imported])
  const thumbnails = usePresetThumbnails(presets)
  const activeBuiltin = BUILTIN_PRESET_IDS.find((id) => matchesPreset(grade, post, BUILTIN_PRESETS[id]))

  const handleImport = async (file: File) => {
    try {
      const preset = parsePreset(await file.text(), file.name.replace(/\.json$/i, ''))
      usePresets.getState().add(preset)
      applyPreset(preset)
      notify(`已套用预设「${preset.name}」`)
    } catch (e) {
      notify(`无法导入预设（${file.name}）：${e instanceof PresetError ? e.message : '文件无法读取'}`, 'error')
    }
  }

  const handleConfirmExport = () => {
    const name = exportingName?.trim()
    if (!name) return
    const { grade: g, post: p } = useApp.getState().doc
    const text = serializePreset({ name, grade: g, post: p })
    downloadBlob(new Blob([text], { type: 'application/json' }), `${name.replace(UNSAFE_FILE_CHARS, '_')}.json`)
    setExportingName(null)
    notify(`已导出预设文件：${name}.json`)
  }

  return (
    <div className="space-y-3">
      <SectionCard
        title="内置风格预设"
        trailing={
          <span className="md-chip">
            {activeBuiltin ? PRESET_NAMES[activeBuiltin] : '自定义'}
          </span>
        }
      >
        <div className="grid grid-cols-2 gap-2">
          {BUILTIN_PRESET_IDS.map((id) => (
            <PresetCard
              key={id}
              name={PRESET_NAMES[id]}
              description={PRESET_DESCRIPTIONS[id]}
              thumbnail={thumbnails.get(BUILTIN_PRESETS[id])}
              aspect={aspect}
              active={matchesPreset(grade, post, BUILTIN_PRESETS[id])}
              onClick={() => applyPreset(BUILTIN_PRESETS[id])}
              testId={`preset-${id}`}
            />
          ))}
        </div>
      </SectionCard>

      {imported.length > 0 && (
        <SectionCard title="已导入预设" trailing={<span className="md-chip mono">{imported.length} 个</span>}>
          <div className="grid grid-cols-2 gap-2">
            {imported.map((p, i) => (
              <PresetCard
                key={p.name}
                name={p.name}
                thumbnail={thumbnails.get(p)}
                aspect={aspect}
                active={matchesPreset(grade, post, p)}
                onClick={() => applyPreset(p)}
                onRemove={() => usePresets.getState().remove(p.name)}
                testId={`preset-imported-${i}`}
              />
            ))}
          </div>
        </SectionCard>
      )}

      <SectionCard title="预设文件">
        <p className="text-[12px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
          包含三级基础调整、色彩风格、内嵌 LUT 与后期特效参数，可单独分享与复用。
        </p>

        {exportingName !== null ? (
          <div className="space-y-2">
            <input
              type="text"
              value={exportingName}
              placeholder="输入预设名称…"
              autoFocus
              onChange={(e) => setExportingName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConfirmExport()
                if (e.key === 'Escape') setExportingName(null)
              }}
              className="w-full h-9 px-3 rounded-xl text-[13px] outline-none"
              style={{
                background: 'var(--surface-container-high)',
                color: 'var(--on-surface)',
                border: '1px solid var(--primary)',
              }}
            />
            <div className="flex gap-2">
              <Button variant="filled" size="sm" className="flex-1" onPress={handleConfirmExport}>
                导出 .json
              </Button>
              <Button variant="outlined" size="sm" onPress={() => setExportingName(null)}>
                取消
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <Button variant="tonal" size="sm" onPress={() => inputRef.current?.click()}>
              导入预设
            </Button>
            <Button variant="outlined" size="sm" onPress={() => setExportingName('自定义预设')}>
              导出当前参数
            </Button>
          </div>
        )}

        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file) void handleImport(file)
          }}
        />
      </SectionCard>

      <Button
        variant="outlined"
        size="sm"
        className="w-full"
        onPress={() => applyPreset({ grade: DEFAULT_GRADE, post: DEFAULT_POST })}
      >
        清除全部调色与后期
      </Button>
    </div>
  )
}
