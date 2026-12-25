/** 镜头光晕（Lens Flare）：开关、整体强度/大小、绑定光源、5 套内置预设、自定义光晕保存与逐元素编辑器。 */
import { useState } from 'react'
import { lightName } from '@/app/lightName'
import {
  FLARE_ELEMENT_TYPES,
  FLARE_PRESET_IDS,
  FOLLOW_APERTURE,
  GHOST_SIDES,
  MAX_FLARE_ELEMENTS,
  flarePreset,
  flareScale,
  sameFlareElements,
  type FlareElement,
  type FlareElementType,
  type FlarePresetId,
} from '@/grade/flare'
import { flareFade, raysLight } from '@/grade/post'
import { useFlares } from '@/state/flares'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { Disclosure } from '@/ui/Disclosure'
import { SectionCard } from '@/ui/SectionCard'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const AUTO_LIGHT = '__auto__'

const BUILTIN = Object.fromEntries(FLARE_PRESET_IDS.map((id) => [id, flarePreset(id)])) as Record<
  FlarePresetId,
  FlareElement[]
>

const PRESET_NAMES: Record<FlarePresetId, string> = {
  'soft-sun': '柔和太阳',
  'blue-anamorphic': '蓝色拉丝',
  'vintage-ghosts': '复古鬼影',
  star: '强星芒',
  'rainbow-halo': '彩虹光环',
}

const PRESET_DESCRIPTIONS: Record<FlarePresetId, string> = {
  'soft-sun': '暖白光辉 + 淡彩虹环与小鬼影，适合大多数晴天',
  'blue-anamorphic': '贯穿画面的蓝色水平拉丝，电影变形宽银幕感',
  'vintage-ghosts': '一串彩色多边形鬼影，边数跟随景深光圈叶片',
  star: '锐利星芒与闪点，像小光圈逆光拍摄太阳',
  'rainbow-halo': '太阳周围一圈明显的彩虹光环',
}

const ELEMENT_TYPE_LABELS: Record<FlareElementType, string> = {
  glow: '光辉',
  ring: '光环',
  streaks: '星芒',
  anamorphic: '横向拉丝',
  ghost: '鬼影',
  rainbow: '彩虹环',
  sparkles: '闪点',
}

const SIDES_OPTIONS = GHOST_SIDES.map((n) => ({
  value: String(n),
  label: n === FOLLOW_APERTURE ? '跟随景深光圈' : n === 0 ? '圆形' : `${n} 边形`,
}))

const rotates = (e: FlareElement) =>
  e.type === 'streaks' || e.type === 'anamorphic' || e.type === 'sparkles' || (e.type === 'ghost' && e.sides !== 0)

export function FlareSection() {
  const flare = useApp((s) => s.doc.post.flare)
  const lighting = useApp((s) => s.doc.lighting)
  const fovDeg = useApp((s) => s.doc.scene.fovDeg)
  const background = useApp((s) => s.doc.background)
  const patchPostSection = useApp((s) => s.patchPostSection)
  const setFlareElements = useApp((s) => s.setFlareElements)
  const addFlareElement = useApp((s) => s.addFlareElement)
  const duplicateFlareElement = useApp((s) => s.duplicateFlareElement)
  const moveFlareElement = useApp((s) => s.moveFlareElement)
  const removeFlareElement = useApp((s) => s.removeFlareElement)

  const custom = useFlares((s) => s.custom)
  const notify = useUI((s) => s.notify)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [addType, setAddType] = useState<FlareElementType>('ghost')
  const [savingName, setSavingName] = useState<string | null>(null)

  const used = background ? raysLight(lighting, flare.light, background, fovDeg) : null
  const auto = background ? raysLight(lighting, null, background, fovDeg) : null
  const lightOptions = [
    { value: AUTO_LIGHT, label: auto ? `自动（${lightName(lighting.lights, auto.light)}）` : '自动选择光源' },
    ...lighting.lights.map((l) => ({ value: l.id, label: lightName(lighting.lights, l) })),
  ]
  const selectedLight = flare.light !== null && lighting.lights.some((l) => l.id === flare.light) ? flare.light : AUTO_LIGHT

  const { elements } = flare
  const element = elements.find((e) => e.id === selectedId) ?? elements[0] ?? null
  const index = element ? elements.indexOf(element) : -1
  const full = elements.length >= MAX_FLARE_ELEMENTS

  const activeBuiltin = FLARE_PRESET_IDS.find((id) => sameFlareElements(elements, BUILTIN[id]))
  const activeCustom = custom.find((c) => sameFlareElements(elements, c.elements))

  const handleSaveCustom = () => {
    const name = savingName?.trim()
    if (!name) return
    useFlares.getState().add({ name, elements: useApp.getState().doc.post.flare.elements })
    setSavingName(null)
    notify(`已保存自定义光晕「${name}」`)
  }

  return (
    <SectionCard
      title="镜头光晕（Lens Flare）"
      trailing={
        <span className="md-chip">
          {flare.enabled ? (activeBuiltin ? PRESET_NAMES[activeBuiltin] : (activeCustom?.name ?? '自定义')) : '关'}
        </span>
      }
    >
      <SwitchRow
        label="开启镜头光晕"
        description="随画面内光源位置自动移动，被前景或立绘遮挡时自然衰减"
        checked={flare.enabled}
        onChange={(enabled) => patchPostSection('flare', { enabled })}
      />

      {flare.enabled && !used && (
        <p className="text-[11.5px] m-0" style={{ color: 'var(--error)' }}>
          当前没有位于相机前方的可用光源，光晕不会生效。
        </p>
      )}
      {flare.enabled && used && background && flareFade(used.uv, background) === 0 && (
        <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
          当前光源距离画面太远，光晕已完全淡出。
        </p>
      )}

      {flare.enabled && (
        <>
          <SliderField
            label="整体强度"
            value={flare.intensity * 100}
            min={0}
            max={100}
            step={1}
            defaultValue={50}
            format={(v) => `${Math.round(v)}%`}
            onChange={(v) => patchPostSection('flare', { intensity: v / 100 })}
          />
          <SliderField
            label="整体大小"
            value={flare.size * 100}
            min={0}
            max={100}
            step={1}
            defaultValue={50}
            format={(v) => `${Math.round(flareScale(v / 100) * 100)}%`}
            onChange={(v) => patchPostSection('flare', { size: v / 100 })}
          />
          <SelectField
            label="光晕来源光源"
            value={selectedLight}
            options={lightOptions}
            onChange={(v) => patchPostSection('flare', { light: v === AUTO_LIGHT ? null : v })}
          />

          {/* 内置光晕预设 */}
          <div className="space-y-1.5 pt-1">
            <div className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>
              内置光晕预设
            </div>
            <div className="space-y-1.5">
              {FLARE_PRESET_IDS.map((id) => {
                const active = sameFlareElements(elements, BUILTIN[id])
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setFlareElements(BUILTIN[id])}
                    className="w-full rounded-xl px-3 py-2 text-left border cursor-pointer transition-all"
                    style={{
                      background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                      borderColor: active ? 'var(--primary)' : 'transparent',
                    }}
                  >
                    <div
                      className="text-[13px] font-medium"
                      style={{ color: active ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
                    >
                      {PRESET_NAMES[id]}
                    </div>
                    <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
                      {PRESET_DESCRIPTIONS[id]}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 自定义光晕预设 */}
          {custom.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <div className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>
                自定义光晕
              </div>
              <div className="space-y-1.5">
                {custom.map((c) => {
                  const active = sameFlareElements(elements, c.elements)
                  return (
                    <div
                      key={c.name}
                      className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 border"
                      style={{
                        background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                        borderColor: active ? 'var(--primary)' : 'transparent',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setFlareElements(c.elements)}
                        className="flex-1 text-left text-[13px] font-medium cursor-pointer truncate"
                        style={{ color: active ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
                      >
                        {c.name}
                      </button>
                      <Button variant="text" size="sm" onPress={() => useFlares.getState().remove(c.name)}>
                        删除
                      </Button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* 元素编辑器 */}
          <Disclosure label={`自定义光晕元素（${elements.length}/${MAX_FLARE_ELEMENTS}）`}>
            {savingName !== null ? (
              <div className="space-y-2">
                <input
                  type="text"
                  value={savingName}
                  placeholder="输入自定义光晕名称…"
                  autoFocus
                  onChange={(e) => setSavingName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveCustom()
                    if (e.key === 'Escape') setSavingName(null)
                  }}
                  className="w-full h-8 px-2.5 rounded-lg text-[12.5px] outline-none"
                  style={{
                    background: 'var(--surface-container-high)',
                    color: 'var(--on-surface)',
                    border: '1px solid var(--primary)',
                  }}
                />
                <div className="flex gap-1.5">
                  <Button variant="filled" size="sm" className="flex-1" onPress={handleSaveCustom}>
                    保存
                  </Button>
                  <Button variant="outlined" size="sm" onPress={() => setSavingName(null)}>
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="tonal"
                size="sm"
                className="w-full"
                isDisabled={elements.length === 0}
                onPress={() => setSavingName('我的光晕')}
              >
                存为自定义光晕
              </Button>
            )}

            {/* 添加元素行 */}
            <div className="flex items-end gap-2">
              <div className="flex-1 min-w-0">
                <SelectField
                  label="新元素类型"
                  value={addType}
                  options={FLARE_ELEMENT_TYPES.map((t) => ({ value: t, label: ELEMENT_TYPE_LABELS[t] }))}
                  onChange={setAddType}
                />
              </div>
              <Button
                variant="tonal"
                size="sm"
                isDisabled={full}
                onPress={() => {
                  const id = addFlareElement(addType)
                  if (id) setSelectedId(id)
                }}
              >
                + 添加
              </Button>
            </div>

            {/* 元素列表与排序操作 */}
            {elements.length === 0 ? (
              <p className="text-[12px] m-0" style={{ color: 'var(--on-surface-variant)' }}>
                还没有光晕元素，可从上方预设载入或直接添加元素。
              </p>
            ) : (
              <>
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                    元素列表
                  </span>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="text"
                      size="sm"
                      isDisabled={!element || full}
                      onPress={() => {
                        if (!element) return
                        const id = duplicateFlareElement(element.id)
                        if (id) setSelectedId(id)
                      }}
                    >
                      复制
                    </Button>
                    <Button
                      variant="text"
                      size="sm"
                      isDisabled={index <= 0}
                      onPress={() => element && moveFlareElement(element.id, -1)}
                    >
                      ↑
                    </Button>
                    <Button
                      variant="text"
                      size="sm"
                      isDisabled={index < 0 || index >= elements.length - 1}
                      onPress={() => element && moveFlareElement(element.id, 1)}
                    >
                      ↓
                    </Button>
                    <Button
                      variant="text"
                      size="sm"
                      isDisabled={!element}
                      onPress={() => {
                        if (!element) return
                        setSelectedId((elements[index + 1] ?? elements[index - 1])?.id ?? null)
                        removeFlareElement(element.id)
                      }}
                    >
                      删
                    </Button>
                  </div>
                </div>

                <div className="space-y-1 max-h-48 overflow-y-auto pr-0.5">
                  {elements.map((e) => {
                    const active = e.id === element?.id
                    return (
                      <button
                        key={e.id}
                        type="button"
                        onClick={() => setSelectedId(e.id)}
                        className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] cursor-pointer border transition-all"
                        style={{
                          background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                          borderColor: active ? 'var(--primary)' : 'transparent',
                        }}
                      >
                        <span
                          className="w-3 h-3 rounded-full shrink-0 border border-white/30"
                          style={{
                            background:
                              e.type === 'rainbow'
                                ? 'conic-gradient(#f44, #fd4, #4f4, #4ff, #44f, #f4f, #f44)'
                                : e.color,
                          }}
                        />
                        <span
                          className="flex-1 truncate font-medium"
                          style={{ color: active ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
                        >
                          {ELEMENT_TYPE_LABELS[e.type]}
                        </span>
                        <span className="mono text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
                          k={e.position.toFixed(2)} · {Math.round(e.size * 100)}%
                        </span>
                      </button>
                    )
                  })}
                </div>
              </>
            )}

            {element && <FlareElementEditor key={element.id} element={element} />}
          </Disclosure>
        </>
      )}
    </SectionCard>
  )
}

function FlareElementEditor({ element }: { element: FlareElement }) {
  const updateFlareElement = useApp((s) => s.updateFlareElement)
  const update = (patch: Partial<Omit<FlareElement, 'id'>>) => updateFlareElement(element.id, patch)

  return (
    <div
      className="rounded-xl p-2.5 space-y-2.5 border"
      style={{ background: 'var(--surface-container-high)', borderColor: 'var(--outline-variant)' }}
    >
      <div className="text-[12.5px] font-medium" style={{ color: 'var(--primary)' }}>
        编辑：{ELEMENT_TYPE_LABELS[element.type]}
      </div>

      <SliderField
        label="连线位置（0=光源，1=中心）"
        value={element.position}
        min={-1}
        max={3}
        step={0.02}
        defaultValue={0}
        format={(v) => v.toFixed(2)}
        onChange={(position) => update({ position })}
      />
      <SliderField
        label="元素大小"
        value={element.size * 100}
        min={0}
        max={100}
        step={0.5}
        defaultValue={20}
        format={(v) => `${v.toFixed(1)}%`}
        onChange={(v) => update({ size: v / 100 })}
      />
      <SliderField
        label="元素强度"
        value={element.intensity * 100}
        min={0}
        max={100}
        step={0.5}
        defaultValue={30}
        format={(v) => `${v.toFixed(1)}%`}
        onChange={(v) => update({ intensity: v / 100 })}
      />
      <SliderField
        label="边缘柔和度"
        value={element.softness * 100}
        min={0}
        max={100}
        step={1}
        defaultValue={50}
        format={(v) => `${Math.round(v)}%`}
        onChange={(v) => update({ softness: v / 100 })}
      />
      <label className="flex items-center justify-between text-[12.5px] cursor-pointer">
        <span style={{ color: 'var(--on-surface-variant)' }}>元素颜色</span>
        <input
          type="color"
          value={element.color}
          className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
          onChange={(e) => update({ color: e.target.value })}
        />
      </label>

      {element.type === 'ghost' && (
        <SelectField
          label="鬼影边数"
          value={String(element.sides)}
          options={SIDES_OPTIONS}
          onChange={(v) => update({ sides: Number(v) })}
        />
      )}

      {rotates(element) && (
        <SliderField
          label="旋转角度"
          value={element.rotation}
          min={0}
          max={359}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v)}°`}
          onChange={(rotation) => update({ rotation })}
        />
      )}

      {element.type === 'rainbow' && (
        <SliderField
          label="色散程度"
          value={element.dispersion * 100}
          min={0}
          max={100}
          step={1}
          defaultValue={50}
          format={(v) => `${Math.round(v)}%`}
          onChange={(v) => update({ dispersion: v / 100 })}
        />
      )}

      {(element.type === 'streaks' || element.type === 'sparkles') && (
        <>
          <SliderField
            label={element.type === 'streaks' ? '射线数量' : '闪点数量'}
            value={element.count}
            min={2}
            max={32}
            step={1}
            defaultValue={6}
            format={(v) => `${Math.round(v)}`}
            onChange={(count) => update({ count })}
          />
          <Button
            variant="outlined"
            size="sm"
            className="w-full"
            onPress={() => update({ seed: Math.floor(Math.random() * 10000) })}
          >
            随机分布（#{element.seed}）
          </Button>
        </>
      )}
    </div>
  )
}
