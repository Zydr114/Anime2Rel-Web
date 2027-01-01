/** 「融合」面板：自动光源分析、太阳/点光源精调、立绘与背景同步重光照、法线混合、色彩匹配、阴影接地与边缘质感。 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { fromAngles, inverseDepth, normalize, sceneDepth, toAngles, unproject } from '@/algo/camera'
import { hexToLinear, linearToHex } from '@/algo/color'
import { clamp } from '@/algo/geometry'
import { kelvinToRgb, nearestKelvin } from '@/algo/kelvin'
import type { Vec3 } from '@/algo/sh'
import type { Estimator } from '@/analysis/protocol'
import { reanalyze } from '@/analysis/service'
import { lightName } from '@/app/lightName'
import { waterActive } from '@/focus/model'
import { daylightFor } from '@/fusion/daylight'
import { DEFAULT_FUSION, type BackgroundRelightMode, type RelightStyle, type ShadowMode } from '@/fusion/model'
import { characterBox, characterDepth } from '@/fusion/placement'
import { cutOff, surfaceState } from '@/fusion/shadow'
import {
  hasLightDirection,
  hasLightPosition,
  lampPosition,
  MAX_LIGHT_DEPTH,
  MAX_LIGHTS,
  lightReferenceDistance,
  pointLightRadius,
  resolveActiveLight,
  type LightType,
} from '@/lighting/model'
import { computeBallPreview } from '@/lighting/preview'
import { getLightSpec, LIGHT_TYPE_LIST, lightInspectorFields } from '@/lighting/registry'
import { sampleDepth } from '@/lighting/sampling'
import { fromGround, toGround } from '@/spatial/camera'
import { depthScaleFor, sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo, useFusion } from '@/state/fusion'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { ColorField } from '@/ui/ColorField'
import { DirectionSphere } from '@/ui/DirectionSphere'
import { Disclosure } from '@/ui/Disclosure'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'
import { InfluenceSection } from './InfluenceSection'
import { SunControls } from './SunControls'

const DEG = 180 / Math.PI
const RAD = Math.PI / 180

const ESTIMATOR_LABELS: Record<Estimator, string> = {
  A: '可见光源',
  B: '球谐明暗',
  C: '轮廓分布',
  D: '天空梯度',
  E: '明暗对（方位待调）',
  F: '窗口天光',
}

const formatMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`)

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
  const patchAutomation = useApp((s) => s.patchAutomation)
  const addLight = useApp((s) => s.addLight)
  const updateLight = useApp((s) => s.updateLight)
  const removeLight = useApp((s) => s.removeLight)
  const setAmbient = useApp((s) => s.setAmbient)
  const patchFusionSection = useApp((s) => s.patchFusionSection)
  const resetFusion = useApp((s) => s.resetFusion)

  const selectedId = useLighting((s) => s.selectedId)
  const select = useLighting((s) => s.select)
  const showBall = useLighting((s) => s.showBall)
  const setShowBall = useLighting((s) => s.setShowBall)
  const lightTool = useLighting((s) => s.tool)
  const setLightTool = useLighting((s) => s.setTool)
  const analysis = useLighting((s) => (doc.background ? s.analyses[doc.background.id] : undefined))

  useEffect(() => {
    return () => useLighting.getState().setTool('select')
  }, [])

  const showNormals = useUI((s) => s.showNormals)
  const setShowNormals = useUI((s) => s.setShowNormals)
  const bgNoise = useFusion((s) => s.background?.info.noise)
  const depthVersion = useDepth((s) => s.resultsVersion)
  const azimuthRef = useRef(0)

  const bgDepth = getDepthResult(doc.background?.id)
  const depthScale = depthScaleFor(bgDepth, doc.scene.scaleFactor)
  const sceneRange = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)

  const effective = daylightFor(doc.fusion.backgroundRelight, doc.lighting, doc.scene, analysis?.state === 'done' ? analysis.result : undefined)
  const lights = effective.lighting.lights
  const activeLight = resolveActiveLight(lights, selectedId)
  const autoColor = activeLight && !doc.lighting.lights.includes(activeLight)
  const activeSpec = activeLight ? getLightSpec(activeLight.type) : null
  const activeColorHex = activeLight ? linearToHex(activeLight.color) : '#ffffff'
  const activeKelvin = activeLight ? (activeLight.kelvin ?? nearestKelvin(activeLight.color)) : 5600
  const activePointMeters =
    activeLight && hasLightPosition(activeLight) ? sceneDepth(activeLight.position.depth, depthScale) : 1.5
  const info = characterInfo(doc)
  const ballPreview = useMemo(
    () => computeBallPreview(doc, analysis?.state === 'done' ? analysis.result : undefined, bgDepth, info?.bbox),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, analysis, bgDepth, info?.bbox, depthVersion],
  )
  const handleSphereDirection = useCallback((id: string, direction: Vec3, phase: 'start' | 'move' | 'end') => {
    const s = useApp.getState()
    if (phase === 'start') s.beginGesture()
    else if (phase === 'move') s.updateLight(id, { direction }, false)
    else s.endGesture()
  }, [])
  const fallbackRadiusMeters = lightReferenceDistance(depthScale)
  const activePointRadiusMeters =
    activeLight && hasLightPosition(activeLight) ? pointLightRadius(activeLight, fallbackRadiusMeters) : 2.0
  const activeGroundDir =
    activeLight && hasLightDirection(activeLight) ? toGround(doc.scene, activeLight.direction) : null
  const activeAngles = activeGroundDir ? toAngles(activeGroundDir) : null
  const activeBacklit = activeGroundDir ? activeGroundDir[2] < 0 : false
  const bgNoiseSigma = bgNoise ? ((bgNoise[0] + bgNoise[1] + bgNoise[2]) / 3) * 255 : null
  const shadowWarning = waterActive(doc.focus)
    ? '水体遮挡开启时，接地点视为水线，站立阴影自动隐藏。'
    : cutOff(doc, info)
      ? '检测到半身像立绘且接地点为自动，已跳过站立阴影（可手动指定接地点）。'
      : null
  const shadowSurface = doc.fusion.shadow.mode === 'surface' ? surfaceState(doc, bgDepth) : 'ok'

  const handleAddLightType = (type: LightType) => {
    const spec = getLightSpec(type)
    if (spec.requiresBackground && !doc.background) return
    if (spec.capabilities.hasPosition && doc.background) {
      const pt = lampPosition(doc.character ? characterBox(doc, info?.bbox) : [], doc.background)
      const depth = sampleDepth(getDepthResult(doc.background.id), pt, doc.background).depth
      const zMeters = sceneDepth(depth, depthScale)
      const defaultRadius = Number(clamp(zMeters * 0.45, 0.8, 5).toFixed(2))
      const lightCam = unproject(pt, depth, doc.background, doc.scene.fovDeg, depthScale)
      const targetDoc = doc.character
        ? { x: doc.charTransform.x, y: doc.charTransform.y }
        : { x: doc.background.width * 0.5, y: doc.background.height * 0.5 }
      const targetDepth = doc.character ? characterDepth(doc, bgDepth, info?.bbox) : depth
      const targetCam = unproject(targetDoc, targetDepth, doc.background, doc.scene.fovDeg, depthScale)
      const rawAim: Vec3 = [targetCam[0] - lightCam[0], targetCam[1] - lightCam[1], targetCam[2] - lightCam[2]]
      const aimDirection = Math.hypot(...rawAim) > 1e-4 ? normalize(rawAim) : undefined
      const l = spec.createDefault({ position: { x: pt.x, y: pt.y, depth }, radius: defaultRadius, aimDirection })
      addLight(l)
      select(l.id)
      return
    }
    const l = spec.createDefault()
    addLight(l)
    select(l.id)
  }

  return (
    <div className="space-y-3">
      {analysis?.state === 'done' && <SunControls analysis={analysis.result} />}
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
          {lights.map((l) => {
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
                <span className="text-[11px] opacity-75">{getLightSpec(l.type).icon}</span>
                <span>{lightName(lights, l)}</span>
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

        <div className="grid grid-cols-3 gap-1.5" data-testid="add-light-grid">
          {LIGHT_TYPE_LIST.map((spec) => (
            <Button
              key={spec.type}
              variant="tonal"
              size="sm"
              className="w-full"
              isDisabled={(spec.requiresBackground && !doc.background) || lights.length >= MAX_LIGHTS}
              onPress={() => handleAddLightType(spec.type)}
            >
              + {spec.label}
            </Button>
          ))}
        </div>

        <Button
          variant={lightTool === 'add' ? 'filled' : 'outlined'}
          size="sm"
          className="w-full"
          isDisabled={!doc.background || lights.length >= MAX_LIGHTS}
          onPress={() => setLightTool(lightTool === 'add' ? 'select' : 'add')}
        >
          {lightTool === 'add' ? '点击 2D / 3D 画面放灯（点此取消）' : '在画面上点击添加光源'}
        </Button>
        {lightTool === 'add' && (
          <p className="text-[11.5px] m-0" style={{ color: 'var(--primary)' }}>
            点天空添加太阳方向光，点景物表面按深度放置点光源（3D 视图中也可按住 Ctrl 直接点击放灯）。
          </p>
        )}

        {/* 原版 184px 实时灰球着色方向球（按地面摆正，同屏显示并拖动全部方向光，菱形标记点光源方向） */}
        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>光照方向球（灰球实时预览）</span>
            <span>实心顺光 · 空心背光</span>
          </div>
          <DirectionSphere
            scene={doc.scene}
            lights={lights}
            preview={ballPreview}
            selected={activeLight?.id ?? null}
            onSelect={select}
            onDirection={handleSphereDirection}
          />
        </div>

        {activeLight && activeSpec && (
          <div className="pt-2 border-t space-y-3" style={{ borderColor: 'var(--outline-variant)' }}>
            <div className="space-y-2.5">
              <SwitchRow
                label={`启用${activeSpec.fullLabel}`}
                checked={activeLight.enabled}
                onChange={(enabled) => updateLight(activeLight.id, { enabled })}
              />
              {activeLight.type === 'rim' && (
                <p className="text-[11.5px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                  独立轮廓光仅作用于立绘边缘轮廓与后期轮廓光束，不改变立绘正面漫反射与背景曝光。
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ColorField
                    key={activeLight.id}
                    label={autoColor ? "光色（联动）" : "光色"}
                    layout="inline"
                    value={activeColorHex}
                    onChange={(hex) => {
                      const linear = hexToLinear(hex)
                      if (linear) updateLight(activeLight.id, { color: linear, kelvin: null })
                    }}
                  />
                  <Button
                    variant={lightTool === 'pick' ? 'filled' : 'tonal'}
                    size="sm"
                    isDisabled={!doc.background}
                    onPress={() => setLightTool(lightTool === 'pick' ? 'select' : 'pick')}
                  >
                    {lightTool === 'pick' ? '点画面取色…' : '吸管取色'}
                  </Button>
                </div>
                <Button variant="text" size="sm" onPress={() => removeLight(activeLight.id)}>
                  删除
                </Button>
              </div>
              {lightTool === 'pick' && (
                <p className="text-[11.5px] m-0" style={{ color: 'var(--primary)' }}>
                  点击 2D 或 3D 画面中的亮部/天空即可吸取环境光色。
                </p>
              )}
            </div>

            {hasLightDirection(activeLight) && activeAngles && activeGroundDir && (
              <div className="space-y-2.5">
                <SliderField
                  label={activeSpec.capabilities.hasTarget ? '照射方位角（相对地面）' : '方位角（相对地面）'}
                  value={activeAngles.azimuth * DEG}
                  min={-180}
                  max={180}
                  step={1}
                  defaultValue={0}
                  format={(v) => `${Math.round(v)}°`}
                  onChange={(deg) => {
                    azimuthRef.current = deg * RAD
                    updateLight(activeLight.id, {
                      direction: fromGround(doc.scene, fromAngles(deg * RAD, activeAngles.elevation)),
                    })
                  }}
                />
                <SliderField
                  label={activeSpec.capabilities.hasTarget ? '照射俯仰角（相对地面）' : '仰角（相对地面）'}
                  value={activeAngles.elevation * DEG}
                  min={-90}
                  max={90}
                  step={1}
                  defaultValue={activeSpec.capabilities.hasTarget ? -30 : 35}
                  format={(v) => `${Math.round(v)}°`}
                  onChange={(deg) => {
                    if (Math.hypot(activeGroundDir[0], activeGroundDir[2]) > 1e-4) {
                      azimuthRef.current = Math.atan2(activeGroundDir[0], activeGroundDir[2])
                    }
                    updateLight(activeLight.id, {
                      direction: fromGround(doc.scene, fromAngles(azimuthRef.current, deg * RAD)),
                    })
                  }}
                />
                {activeLight.type === 'directional' && (
                  <SwitchRow
                    label="背光方向"
                    description="在地面水平面内翻转至人物后方，适合逆光轮廓光"
                    checked={activeBacklit}
                    onChange={(checked) => {
                      if (checked !== activeBacklit) {
                        updateLight(activeLight.id, {
                          direction: fromGround(doc.scene, [activeGroundDir[0], activeGroundDir[1], -activeGroundDir[2]]),
                        })
                      }
                    }}
                  />
                )}
              </div>
            )}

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

            {hasLightPosition(activeLight) && (
              <div className="space-y-2">
                {doc.background && (
                  <>
                    <SliderField
                      label="水平位置 X"
                      value={(activeLight.position.x / Math.max(doc.background.width, 1)) * 100}
                      min={0}
                      max={100}
                      step={0.5}
                      format={(v) => `${Math.round(v)}%`}
                      onChange={(pct) => {
                        if (!doc.background) return
                        updateLight(activeLight.id, {
                          position: { ...activeLight.position, x: (pct / 100) * doc.background.width },
                        })
                      }}
                    />
                    <SliderField
                      label="垂直位置 Y"
                      value={(activeLight.position.y / Math.max(doc.background.height, 1)) * 100}
                      min={0}
                      max={100}
                      step={0.5}
                      format={(v) => `${Math.round(v)}%`}
                      onChange={(pct) => {
                        if (!doc.background) return
                        updateLight(activeLight.id, {
                          position: { ...activeLight.position, y: (pct / 100) * doc.background.height },
                        })
                      }}
                    />
                  </>
                )}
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

            {activeSpec.fields.length > 0 && (
              <div className="space-y-2">
                {lightInspectorFields(activeLight).map(({ key, patch, ...slider }) => (
                  <SliderField key={key} {...slider} onChange={(value) => updateLight(activeLight.id, patch(value))} />
                ))}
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

        {/* 自动光源分析详情 */}
        {analysis?.state === 'done' && (
          <div className="space-y-2 pt-1">
            {analysis.result.diffuse && (
              <div
                className="rounded-xl px-3 py-2 text-[12px] leading-relaxed"
                style={{ background: 'color-mix(in srgb, var(--primary) 14%, transparent)', color: 'var(--on-surface)' }}
              >
                <div className="font-medium" style={{ color: 'var(--primary)' }}>
                  检测到阴天 / 均匀漫射光环境
                </div>
                <div style={{ color: 'var(--on-surface-variant)' }}>
                  画面缺乏强烈主方向光，已以柔和环境光为主，可按需手动加灯。
                </div>
              </div>
            )}
            <Disclosure label={`光源分析详情（耗时 ${formatMs(analysis.result.ms)}）`}>
              {(() => {
                const r = analysis.result.report
                const shAngles = r.sh ? toAngles(toGround(doc.scene, r.sh.direction)) : null
                return (
                  <ul className="m-0 pl-4 space-y-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
                    <li>可见高亮光源：{r.visible.count} 处（天空区域 {r.visible.sky} 处）</li>
                    <li>
                      {r.sh && shAngles
                        ? `球谐明暗方向：方位 ${Math.round(shAngles.azimuth * DEG)}° · 仰角 ${Math.round(shAngles.elevation * DEG)}°（置信度 ${Math.round(r.sh.confidence * 100)}%）`
                        : '球谐明暗方向：未检出明显主光'}
                    </li>
                    <li>
                      {r.contour
                        ? `物体轮廓明暗：角度 ${Math.round(r.contour.angle * DEG)}°（置信度 ${Math.round(r.contour.confidence * 100)}%）`
                        : '物体轮廓明暗：有效轮廓不足'}
                    </li>
                    <li>
                      {r.skyGradient
                        ? `天空亮度梯度：角度 ${Math.round(r.skyGradient.angle * DEG)}°（置信度 ${Math.round(r.skyGradient.confidence * 100)}%）`
                        : '天空亮度梯度：未检出显著梯度'}
                    </li>
                    <li>
                      天空占比 {Math.round(r.skyFraction * 100)}% · 天空变化 {r.skyVariation.toFixed(2)} · 画面对比度 {r.contrast.toFixed(1)}
                    </li>
                    {lights.map(
                      (l) =>
                        l.origin && (
                          <li key={l.id}>
                            {lightName(lights, l)}：来源 {l.origin.sources.map((s) => ESTIMATOR_LABELS[s]).join('、')} · 置信度{' '}
                            {Math.round(l.origin.confidence * 100)}%
                          </li>
                        ),
                    )}
                  </ul>
                )
              })()}
            </Disclosure>
          </div>
        )}
        {analysis?.state === 'error' && (
          <p className="text-[12px] m-0" style={{ color: 'var(--error)' }}>
            光源分析失败：{analysis.message}
          </p>
        )}
      </SectionCard>

      {/* 立绘 + 背景同步重光照 */}
      <SectionCard
        title="背景光照"
        trailing={<span className="md-chip primary">MoGe-2 法线</span>}
      >
        <SwitchRow
          label="同步背景重光照"
          description="基于原图光照基准进行退光取代或新增光源补光"
          checked={doc.fusion.backgroundRelight.enabled}
          onChange={(enabled) => patchFusionSection('backgroundRelight', { enabled })}
        />
        {analysis?.state === 'done' && analysis.result.puddles && (
          <SwitchRow
            label="按积水区域反射"
            description="天光联动时更新水中天空，并限制角色倒影的范围。倒影强度可在「角色对环境的影响」中设置。"
            checked={!!doc.fusion.backgroundRelight.puddles}
            onChange={(puddles) => patchFusionSection('backgroundRelight', { puddles })}
          />
        )}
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
                ? '保留未改动的原光。移动或关闭太阳时，先减去旧光，再计算新的光照和投影。'
                : '保留原照片的光照。只有手动添加的灯会改变背景。'}
            </p>
          </div>
        )}
        <SliderField
          label="背景重光照"
          value={doc.fusion.backgroundRelight.strength}
          min={0}
          max={1}
          step={0.01}
          defaultValue={DEFAULT_FUSION.backgroundRelight.strength}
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
          defaultValue={DEFAULT_FUSION.backgroundRelight.shadow}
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
          defaultValue={DEFAULT_FUSION.backgroundRelight.specular}
          disabled={!doc.fusion.backgroundRelight.enabled}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(specular) => patchFusionSection('backgroundRelight', { specular })}
        />
      </SectionCard>

      {doc.character && (
        <>
          <SectionCard title="立绘光照">
            <SwitchRow
              label="跟随场景曝光"
              description="以照片原光为基准，保留换光带来的明暗和冷暖变化"
              checked={doc.fusion.relight.sceneExposure ?? false}
              onChange={(sceneExposure) => patchFusionSection('relight', { sceneExposure })}
            />
            <SwitchRow
              label="空间局部光照"
              description={analysis?.state === 'done'
                ? '让立绘接收附近受光表面反射的颜色和照片中的局部光影'
                : analysis?.state === 'error' ? '背景分析失败，沿用全局光照' : '等待背景光照分析，暂用全局光照'}
              checked={doc.automation.localLight}
              onChange={(localLight) => patchAutomation({ localLight })}
            />
            {doc.automation.localLight && (
              <SliderField
                label="近处表面回光"
                value={doc.fusion.relight.surfaceLight ?? 0}
                min={0}
                max={1}
                step={0.01}
                defaultValue={DEFAULT_FUSION.relight.surfaceLight}
                format={(v) => Math.round(v * 100) + '%'}
                onChange={(surfaceLight) => patchFusionSection('relight', { surfaceLight })}
              />
            )}
            <SwitchRow
              label="接收实景投影"
              description={!bgDepth?.metricScale
                ? '需要米制背景深度，建议使用 MoGe-2'
                : lights.some((l) => l.enabled && l.type !== 'rim' && l.intensity > 0)
                  ? '由主光和画面内的实景遮挡计算，独立于立绘投地阴影'
                  : '请启用至少一盏可照亮立绘的光源'}
              checked={doc.automation.receiveShadow}
              onChange={(receiveShadow) => patchAutomation({ receiveShadow })}
            />
            <SliderField
              label="立绘重光照"
              value={doc.fusion.relight.strength}
              min={0}
              max={1}
              step={0.01}
              defaultValue={DEFAULT_FUSION.relight.strength}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(strength) => patchFusionSection('relight', { strength })}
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

          <InfluenceSection warning={shadowWarning} metric={!!bgDepth?.metricScale} />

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
            <SliderField
              label="剪影膨胀半径"
              value={doc.fusion.normals.inflateRadius * 100}
              min={1}
              max={20}
              step={0.5}
              defaultValue={8}
              format={(v) => `${v.toFixed(1)}%`}
              onChange={(v) => patchFusionSection('normals', { inflateRadius: v / 100 })}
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
          <SectionCard title="阴影与接地">
            {shadowWarning && (
              <p className="text-[12px] m-0 leading-snug" style={{ color: 'var(--tertiary)' }}>
                {shadowWarning}
              </p>
            )}
            {!shadowWarning && shadowSurface !== 'ok' && (
              <p className="text-[12px] m-0 leading-snug" style={{ color: 'var(--tertiary)' }}>
                {shadowSurface === 'noDepth' ? '背景深度未就绪，贴合 3D 表面投影将回退为平面投影。' : '当前为相对深度模型，贴合 3D 表面投影精度受限，将回退为平面投影。'}
              </p>
            )}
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
              defaultValue={DEFAULT_FUSION.shadow.contact}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(contact) => patchFusionSection('shadow', { contact })}
            />
            <SliderField
              label="投射阴影强度"
              value={doc.fusion.shadow.cast}
              min={0}
              max={1}
              step={0.01}
              defaultValue={DEFAULT_FUSION.shadow.cast}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(cast) => patchFusionSection('shadow', { cast })}
            />
            <SliderField
              label="投影柔和度"
              value={doc.fusion.shadow.castSoftness}
              min={0}
              max={1}
              step={0.01}
              defaultValue={DEFAULT_FUSION.shadow.castSoftness}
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
            <Disclosure label="更多阴影与接地参数">
              <SliderField
                label="接触阴影范围"
                value={doc.fusion.shadow.contactSize * 100}
                min={30}
                max={300}
                step={5}
                defaultValue={100}
                format={(v) => `${Math.round(v)}%`}
                onChange={(v) => patchFusionSection('shadow', { contactSize: v / 100 })}
              />
              <SliderField
                label="接触阴影柔和度"
                value={doc.fusion.shadow.contactSoftness}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.6}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(contactSoftness) => patchFusionSection('shadow', { contactSoftness })}
              />
              <SliderField
                label="身体挡光厚度"
                value={doc.fusion.shadow.bodyDepth * 100}
                min={5}
                max={50}
                step={1}
                defaultValue={DEFAULT_FUSION.shadow.bodyDepth * 100}
                format={(v) => `${Math.round(v)}%`}
                onChange={(v) => patchFusionSection('shadow', { bodyDepth: v / 100 })}
              />
              <SliderField
                label="离地遮蔽作用高度"
                value={doc.fusion.grounding.occlusionRange * 100}
                min={5}
                max={100}
                step={1}
                defaultValue={25}
                format={(v) => `${Math.round(v)}%`}
                onChange={(v) => patchFusionSection('grounding', { occlusionRange: v / 100 })}
              />
              <SliderField
                label="地面反光作用高度"
                value={doc.fusion.grounding.bounceRange * 100}
                min={5}
                max={100}
                step={1}
                defaultValue={30}
                format={(v) => `${Math.round(v)}%`}
                onChange={(v) => patchFusionSection('grounding', { bounceRange: v / 100 })}
              />
            </Disclosure>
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
              label="Light Wrap 半径"
              value={doc.fusion.edge.wrapRadius * 100}
              min={0.1}
              max={3}
              step={0.1}
              defaultValue={0.8}
              format={(v) => `${v.toFixed(1)}%`}
              onChange={(v) => patchFusionSection('edge', { wrapRadius: v / 100 })}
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
              max={2}
              step={0.02}
              defaultValue={1}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(noise) => patchFusionSection('edge', { noise })}
            />
            {bgNoiseSigma !== null && (
              <p className="text-[11.5px] m-0 mono" style={{ color: 'var(--on-surface-variant)' }}>
                测得背景噪点标准差：σ ≈ {bgNoiseSigma.toFixed(1)} / 255
              </p>
            )}
          </SectionCard>
        </>
      )}

      <Button variant="outlined" size="sm" className="w-full" onPress={resetFusion}>
        复位全部融合参数
      </Button>
    </div>
  )
}
