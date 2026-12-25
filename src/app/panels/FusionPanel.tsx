/** 「融合」面板：自动光源分析、太阳/点光源精调、立绘与背景同步重光照、法线混合、色彩匹配、阴影接地与边缘质感。 */
import { inverseDepth, sceneDepth } from '@/algo/camera'
import { hexToLinear, linearToHex } from '@/algo/color'
import { clamp } from '@/algo/geometry'
import { kelvinToRgb, nearestKelvin } from '@/algo/kelvin'
import { reanalyze } from '@/analysis/service'
import type { BackgroundRelightMode, RelightStyle, ShadowMode } from '@/fusion/model'
import { characterBox, characterDepth } from '@/fusion/placement'
import { lampPosition, MAX_LIGHT_DEPTH, newDirectionalLight, newPointLight, pointLightRadius } from '@/lighting/model'
import { sampleDepth } from '@/lighting/sampling'
import { depthScaleFor, sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo } from '@/state/fusion'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { DirectionSphere } from '@/ui/DirectionSphere'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const RELIGHT_OPTIONS: readonly { value: RelightStyle; label: string }[] = [
  { value: 'realistic', label: '写实' },
  { value: 'soft', label: '柔和' },
  { value: 'cel', label: '赛璐璐' },
]

const SHADOW_MODE_OPTIONS: readonly { value: ShadowMode; label: string }[] = [
  { value: 'plane', label: '平面' },
  { value: 'surface', label: '贴合 3D 表面' },
]

const BG_RELIGHT_MODE_OPTIONS: readonly { value: BackgroundRelightMode; label: string }[] = [
  { value: 'replace', label: '取代原光' },
  { value: 'newOnly', label: '仅新光源' },
]

export function FusionPanel() {
  const doc = useApp((s) => s.doc)
  const addLight = useApp((s) => s.addLight)
  const updateLight = useApp((s) => s.updateLight)
  const removeLight = useApp((s) => s.removeLight)
  const setAmbient = useApp((s) => s.setAmbient)
  const patchFusionSection = useApp((s) => s.patchFusionSection)

  const selectedId = useLighting((s) => s.selectedId)
  const select = useLighting((s) => s.select)
  const showBall = useLighting((s) => s.showBall)
  const setShowBall = useLighting((s) => s.setShowBall)
  const analysis = useLighting((s) => (doc.background ? s.analyses[doc.background.id] : undefined))

  const showNormals = useUI((s) => s.showNormals)
  const setShowNormals = useUI((s) => s.setShowNormals)
  useDepth((s) => s.resultsVersion)

  const bgDepth = getDepthResult(doc.background?.id)
  const depthScale = depthScaleFor(bgDepth, doc.scene.scaleFactor)
  const sceneRange = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)

  const lights = doc.lighting.lights
  const activeLight = lights.find((l) => l.id === selectedId) ?? lights[0] ?? null
  const activeColorHex = activeLight ? linearToHex(activeLight.color) : '#ffffff'
  const activeKelvin = activeLight ? (activeLight.kelvin ?? nearestKelvin(activeLight.color)) : 5600
  const activePointMeters =
    activeLight?.type === 'point' ? sceneDepth(activeLight.position.depth, depthScale) : 1.5
  const info = characterInfo(doc)
  const fallbackRadiusMeters = doc.character
    ? sceneDepth(characterDepth(doc, bgDepth, info?.bbox), depthScale)
    : Math.sqrt(sceneRange.min * sceneRange.max)
  const activePointRadiusMeters =
    activeLight?.type === 'point' ? pointLightRadius(activeLight, fallbackRadiusMeters) : 2.0

  const handleAddDirectional = () => {
    const l = newDirectionalLight(0.85)
    addLight(l)
    select(l.id)
  }

  const handleAddPoint = () => {
    if (!doc.background) return
    const pt = lampPosition(doc.character ? characterBox(doc, info?.bbox) : [], doc.background)
    const depth = sampleDepth(getDepthResult(doc.background.id), pt, doc.background).depth
    const zMeters = sceneDepth(depth, depthScale)
    const defaultRadius = Number(clamp(zMeters * 0.45, 0.8, 5).toFixed(2))
    const l = newPointLight({ x: pt.x, y: pt.y, depth }, 1.1, defaultRadius)
    addLight(l)
    select(l.id)
  }

  return (
    <div className="space-y-3">
      {/* 光源与环境光 */}
      <SectionCard
        title="场景光源"
        trailing={
          <Button variant="text" size="sm" isDisabled={!doc.background} onPress={() => reanalyze()}>
            {analysis?.state === 'running' ? '分析中…' : '自动分析'}
          </Button>
        }
      >
        <div className="flex flex-wrap gap-1.5">
          {lights.map((l, idx) => {
            const sel = activeLight?.id === l.id
            const hex = linearToHex(l.color)
            return (
              <button
                key={l.id}
                type="button"
                onClick={() => select(l.id)}
                className="md-chip cursor-pointer border transition-all"
                style={{
                  borderColor: sel ? 'var(--primary)' : 'transparent',
                  background: sel ? 'var(--primary-container)' : 'var(--surface-container-high)',
                  opacity: l.enabled ? 1 : 0.45,
                }}
              >
                <span className="w-2.5 h-2.5 rounded-full border border-white/40" style={{ background: hex }} />
                <span>{l.type === 'directional' ? `太阳 ${idx + 1}` : `点光 ${idx + 1}`}</span>
                {l.origin && (
                  <span
                    className="text-[10.5px] px-1 rounded"
                    style={{ background: 'color-mix(in srgb, var(--on-surface) 10%, transparent)', color: 'var(--on-surface-variant)' }}
                  >
                    原光
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <div className="flex gap-2">
          <Button variant="tonal" size="sm" className="flex-1" onPress={handleAddDirectional}>
            + 太阳 / 方向光
          </Button>
          <Button variant="tonal" size="sm" className="flex-1" isDisabled={!doc.background} onPress={handleAddPoint}>
            + 点光源
          </Button>
        </div>

        {activeLight && (
          <div className="pt-2 border-t space-y-3" style={{ borderColor: 'var(--outline-variant)' }}>
            <div className="flex items-center gap-3.5">
              {activeLight.type === 'directional' && (
                <DirectionSphere
                  direction={activeLight.direction}
                  colorHex={activeColorHex}
                  onChange={(direction) => updateLight(activeLight.id, { direction }, false)}
                />
              )}
              <div className="flex-1 space-y-2.5 min-w-0">
                <SwitchRow
                  label={activeLight.type === 'directional' ? '启用方向光' : '启用点光源'}
                  checked={activeLight.enabled}
                  onChange={(enabled) => updateLight(activeLight.id, { enabled })}
                />
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[13px] flex items-center gap-2 cursor-pointer" style={{ color: 'var(--on-surface-variant)' }}>
                    <span>光色</span>
                    <input
                      type="color"
                      value={activeColorHex}
                      className="w-7 h-7 rounded border-0 bg-transparent cursor-pointer"
                      onChange={(e) => {
                        const linear = hexToLinear(e.target.value)
                        if (linear) updateLight(activeLight.id, { color: linear, kelvin: null })
                      }}
                    />
                  </label>
                  <Button variant="text" size="sm" onPress={() => removeLight(activeLight.id)}>
                    删除
                  </Button>
                </div>
              </div>
            </div>

            <SliderField
              label="色温（Kelvin）"
              value={activeKelvin}
              min={2200}
              max={10000}
              step={100}
              defaultValue={5600}
              format={(v) => `${Math.round(v)} K`}
              onChange={(kelvin) => updateLight(activeLight.id, { color: kelvinToRgb(kelvin), kelvin })}
            />

            {activeLight.type === 'point' && (
              <div className="space-y-2">
                <SliderField
                  label="距相机距离（米）"
                  value={activePointMeters}
                  min={Math.max(0.15, Number((sceneRange.min * 0.5).toFixed(2)))}
                  max={Math.min(40, Number((sceneRange.max * 1.5).toFixed(2)))}
                  step={0.02}
                  format={(v) => `${v.toFixed(2)} m`}
                  onChange={(meters) => {
                    const nextDepth = clamp(inverseDepth(meters, depthScale), 0, MAX_LIGHT_DEPTH)
                    updateLight(activeLight.id, { position: { ...activeLight.position, depth: nextDepth } })
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px]" style={{ color: 'var(--on-surface-variant)' }}>
                    2D 拖动保持深度恒定 · 按住 Alt 推拉距离
                  </span>
                  {doc.background && bgDepth && (
                    <Button
                      variant="text"
                      size="sm"
                      onPress={() => {
                        if (!doc.background) return
                        const s = sampleDepth(bgDepth, activeLight.position, doc.background)
                        updateLight(activeLight.id, { position: { ...activeLight.position, depth: s.depth } })
                      }}
                    >
                      吸附表面
                    </Button>
                  )}
                </div>
                <SliderField
                  label="物理衰减半径（米）"
                  value={activePointRadiusMeters}
                  min={0.2}
                  max={Math.min(25, Math.max(8, Number((sceneRange.max * 1.5).toFixed(1))))}
                  step={0.05}
                  defaultValue={Number(clamp(fallbackRadiusMeters * 0.45, 0.8, 5).toFixed(2))}
                  format={(v) => `${v.toFixed(2)} m`}
                  onChange={(radius) => updateLight(activeLight.id, { radius: Number(radius.toFixed(2)) })}
                />
              </div>
            )}

            <SliderField
              label="光源强度"
              value={activeLight.intensity}
              min={0}
              max={3}
              step={0.02}
              defaultValue={0.8}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(intensity) => updateLight(activeLight.id, { intensity })}
            />

            <SliderField
              label="光线柔和度"
              value={activeLight.softness}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.25}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(softness) => updateLight(activeLight.id, { softness })}
            />
          </div>
        )}

        <SliderField
          label="环境光倍率"
          value={doc.lighting.ambient}
          min={0}
          max={2.5}
          step={0.02}
          defaultValue={1}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(v) => setAmbient(v)}
        />

        <SwitchRow label="叠加灰球光照预览" checked={showBall} onChange={setShowBall} />
      </SectionCard>

      {/* 立绘 + 背景同步重光照 */}
      <SectionCard
        title="同步重光照（立绘 + 背景）"
        trailing={<span className="md-chip primary">MoGe-2 法线</span>}
      >
        <SwitchRow
          label="同步背景重光照"
          description="基于原图光照基准进行退光取代或新增光源补光"
          checked={doc.fusion.backgroundRelight.enabled}
          onChange={(enabled) => patchFusionSection('backgroundRelight', { enabled })}
        />
        {doc.fusion.backgroundRelight.enabled && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
                原图分析光源处理
              </span>
              <Segmented
                value={doc.fusion.backgroundRelight.mode}
                options={BG_RELIGHT_MODE_OPTIONS}
                onChange={(mode) => patchFusionSection('backgroundRelight', { mode })}
              />
            </div>
            <p className="text-[11.5px] leading-snug" style={{ color: 'var(--on-surface-variant)' }}>
              {doc.fusion.backgroundRelight.mode === 'replace'
                ? '未改动分析光源时不叠加；修改/关闭原光将退光取代，新增光源叠加并投射阴影。'
                : '分析光源仅用于照亮立绘（微调误差不改原背景）；仅手动新增光源参与背景重光照。'}
            </p>
          </div>
        )}
        <SliderField
          label="立绘重光照"
          value={doc.fusion.relight.strength}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.6}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(strength) => patchFusionSection('relight', { strength })}
        />
        <SliderField
          label="背景重光照"
          value={doc.fusion.backgroundRelight.strength}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.6}
          disabled={!doc.fusion.backgroundRelight.enabled}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(strength) => patchFusionSection('backgroundRelight', { strength })}
        />
        <SliderField
          label="背景深度阴影"
          value={doc.fusion.backgroundRelight.shadow}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.45}
          disabled={!doc.fusion.backgroundRelight.enabled}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(shadow) => patchFusionSection('backgroundRelight', { shadow })}
        />
        <SliderField
          label="背景表面高光"
          value={doc.fusion.backgroundRelight.specular}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.2}
          disabled={!doc.fusion.backgroundRelight.enabled}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(specular) => patchFusionSection('backgroundRelight', { specular })}
        />
        <SliderField
          label="立绘轮廓光（Rim Light）"
          value={doc.fusion.relight.rim}
          min={0}
          max={1.5}
          step={0.01}
          defaultValue={0.6}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(rim) => patchFusionSection('relight', { rim })}
        />
        <SliderField
          label="立绘高光"
          value={doc.fusion.relight.specular}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(specular) => patchFusionSection('relight', { specular })}
        />
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
            明暗风格
          </span>
          <Segmented
            value={doc.fusion.relight.style}
            options={RELIGHT_OPTIONS}
            onChange={(style) => patchFusionSection('relight', { style })}
          />
        </div>
        {doc.fusion.relight.style === 'cel' && (
          <div className="space-y-3 pt-1">
            <SliderField
              label="赛璐璐明暗阈值"
              value={doc.fusion.relight.celThreshold}
              min={-0.5}
              max={0.8}
              step={0.02}
              defaultValue={0.1}
              onChange={(celThreshold) => patchFusionSection('relight', { celThreshold })}
            />
            <SliderField
              label="赛璐璐过渡宽度"
              value={doc.fusion.relight.celSoftness}
              min={0.01}
              max={0.4}
              step={0.01}
              defaultValue={0.05}
              onChange={(celSoftness) => patchFusionSection('relight', { celSoftness })}
            />
          </div>
        )}
      </SectionCard>

      {/* 立绘法线混合 */}
      <SectionCard title="立绘法线混合">
        <SwitchRow label="预览立绘合成法线" checked={showNormals} onChange={setShowNormals} />
        <SliderField
          label="深度法线权重"
          value={doc.fusion.normals.depth}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0.5}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(depth) => patchFusionSection('normals', { depth })}
        />
        <SliderField
          label="剪影膨胀法线"
          value={doc.fusion.normals.inflate}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0.4}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(inflate) => patchFusionSection('normals', { inflate })}
        />
        <SliderField
          label="明暗细节法线"
          value={doc.fusion.normals.detail}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0.1}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(detail) => patchFusionSection('normals', { detail })}
        />
      </SectionCard>

      {/* 色彩匹配 */}
      <SectionCard title="色彩匹配">
        <SliderField
          label="白平衡适配"
          value={doc.fusion.colorMatch.whiteBalance}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.7}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(whiteBalance) => patchFusionSection('colorMatch', { whiteBalance })}
        />
        <SliderField
          label="影调与曝光匹配"
          value={doc.fusion.colorMatch.tone}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.4}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(tone) => patchFusionSection('colorMatch', { tone })}
        />
        <SliderField
          label="环境色度迁移"
          value={doc.fusion.colorMatch.chroma}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.3}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(chroma) => patchFusionSection('colorMatch', { chroma })}
        />
        <SliderField
          label="饱和度收敛"
          value={doc.fusion.colorMatch.saturation}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.3}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(saturation) => patchFusionSection('colorMatch', { saturation })}
        />
        <SwitchRow
          label="肤色保护"
          checked={doc.fusion.colorMatch.skinProtect}
          onChange={(skinProtect) => patchFusionSection('colorMatch', { skinProtect })}
        />
      </SectionCard>

      {/* 阴影与接地 */}
      <SectionCard title="阴影与接地交互">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
            投影方式
          </span>
          <Segmented
            value={doc.fusion.shadow.mode}
            options={SHADOW_MODE_OPTIONS}
            onChange={(mode) => patchFusionSection('shadow', { mode })}
          />
        </div>
        <SliderField
          label="接触阴影强度"
          value={doc.fusion.shadow.contact}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.5}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(contact) => patchFusionSection('shadow', { contact })}
        />
        <SliderField
          label="投射阴影强度"
          value={doc.fusion.shadow.cast}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.6}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(cast) => patchFusionSection('shadow', { cast })}
        />
        <SliderField
          label="投影柔和度"
          value={doc.fusion.shadow.castSoftness}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.3}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(castSoftness) => patchFusionSection('shadow', { castSoftness })}
        />
        <SliderField
          label="立绘自身投影"
          value={doc.fusion.shadow.self}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(self) => patchFusionSection('shadow', { self })}
        />
        <SliderField
          label="离地环境遮蔽"
          value={doc.fusion.grounding.occlusion}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(occlusion) => patchFusionSection('grounding', { occlusion })}
        />
        <SliderField
          label="地面环境反光"
          value={doc.fusion.grounding.bounce}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(bounce) => patchFusionSection('grounding', { bounce })}
        />
      </SectionCard>

      {/* 边缘质感 */}
      <SectionCard title="边缘与胶片质感">
        <SwitchRow
          label="去除抠图残留底色"
          checked={doc.fusion.edge.decontaminate}
          onChange={(decontaminate) => patchFusionSection('edge', { decontaminate })}
        />
        <SliderField
          label="环境光包裹（Light Wrap）"
          value={doc.fusion.edge.lightWrap}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0.15}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(lightWrap) => patchFusionSection('edge', { lightWrap })}
        />
        <SliderField
          label="边缘羽化（px）"
          value={doc.fusion.edge.feather}
          min={0}
          max={4}
          step={0.1}
          defaultValue={0.5}
          format={(v) => `${v.toFixed(1)} px`}
          onChange={(feather) => patchFusionSection('edge', { feather })}
        />
        <SliderField
          label="边缘收缩（px）"
          value={doc.fusion.edge.shrink}
          min={0}
          max={4}
          step={0.1}
          defaultValue={0}
          format={(v) => `${v.toFixed(1)} px`}
          onChange={(shrink) => patchFusionSection('edge', { shrink })}
        />
        <SliderField
          label="背景噪声匹配"
          value={doc.fusion.edge.noise}
          min={0}
          max={1.5}
          step={0.02}
          defaultValue={1}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(noise) => patchFusionSection('edge', { noise })}
        />
      </SectionCard>
    </div>
  )
}
