/**
 * 「后期与调色」面板：
 * 1. 后处理（镜头）：物理 f-stop 景深、米制雾效与尘埃、Bloom/Halation/光束/暗角/色差/颗粒/色调映射；
 * 2. 调色：分为「色轮与风格」「基础」「曲线与 HSL」三个清晰子页，配备真正的交互式 Oklch 色盘（Lift/Gamma/Gain 三向色轮 + 分离色调色轮）、
 *    3D LUT (.cube) 导入、创意混色层、单调样条曲线编辑器与 8 色相段 HSL。
 */
import { useRef, useState } from 'react'
import { linearToHex } from '@/algo/color'
import { lightName } from '@/app/lightName'
import { DUST_FAR_RANGE, DUST_NEAR_RANGE, DUST_SEED_RANGE, FOG_START_RANGE, NOISE_SIZE_RANGE } from '@/atmosphere/model'
import { currentAutoFogColor } from '@/atmosphere/service'
import { focusMeters } from '@/focus/params'
import { focusInputs } from '@/focus/service'
import { hueSwatch } from '@/grade/creative'
import { CubeError, parseCube } from '@/grade/cube'
import { getLut, registerLut } from '@/grade/luts'
import {
  BLEND_MODES,
  CURVE_CHANNELS,
  DEFAULT_ADJUST,
  DEFAULT_CREATIVE,
  HSL_BANDS,
  IDENTITY_CURVE,
  isIdentityCurve,
  MAX_BLEND_LAYERS,
  MAX_GRADIENT_STOPS,
  MIN_GRADIENT_STOPS,
  type BlendKind,
  type BlendLayer,
  type BlendMode,
  type CurveChannel,
  type GradeLevel,
  type ToneKey,
  type WheelKey,
} from '@/grade/model'
import { DEFAULT_POST, raysLight, type ToneMapping } from '@/grade/post'
import { getDepthResult, useDepth } from '@/state/depth'
import { useApp } from '@/state/store'
import { useUI, type GradeSubTab, type PostSubTab } from '@/state/ui'
import { Button } from '@/ui/Button'
import { ColorWheel } from '@/ui/ColorWheel'
import { CurveEditor } from '@/ui/CurveEditor'
import { Disclosure } from '@/ui/Disclosure'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'
import { FlareSection } from './FlareSection'
import { LocalSections } from './LocalSections'
import { PresetSections } from './PresetSections'

const SUB_TABS: readonly { value: PostSubTab; label: string }[] = [
  { value: 'lens', label: '后处理' },
  { value: 'grade', label: '调色' },
]

const GRADE_SUB_TABS: readonly { value: GradeSubTab; label: string }[] = [
  { value: 'style', label: '风格' },
  { value: 'basic', label: '基础' },
  { value: 'local', label: '局部' },
  { value: 'curves', label: '曲线' },
  { value: 'presets', label: '预设' },
]

const GRADE_LEVEL_OPTIONS: readonly { value: GradeLevel; label: string }[] = [
  { value: 'global', label: '全局' },
  { value: 'background', label: '背景' },
  { value: 'character', label: '立绘' },
]

const WHEEL_META: Record<WheelKey, { label: string; short: string }> = {
  lift: { label: '暗部（Lift）', short: '暗部' },
  gamma: { label: '中间调（Gamma）', short: '中间调' },
  gain: { label: '亮部（Gain）', short: '亮部' },
}

const TONE_LABELS: Record<ToneKey, string> = {
  shadow: '暗部色调',
  highlight: '亮部色调',
}

const BLADE_OPTIONS = [
  { value: '0', label: '圆形散景' },
  { value: '5', label: '5 叶片' },
  { value: '6', label: '6 叶片' },
  { value: '8', label: '8 叶片' },
] as const

const TONE_MAP_OPTIONS: readonly { value: ToneMapping; label: string }[] = [
  { value: 'none', label: '无' },
  { value: 'agx', label: 'AgX 胶片' },
  { value: 'neutral', label: '中性映射' },
]

const HALFTONE_MODE_OPTIONS = [
  { value: 'mono', label: '黑白网点' },
  { value: 'color', label: '彩色 CMYK' },
] as const

const AUTO_LIGHT = '__auto__'

const CHANNEL_OPTIONS: readonly { value: CurveChannel; label: string }[] = [
  { value: 'master', label: '主曲线' },
  { value: 'r', label: '红 R' },
  { value: 'g', label: '绿 G' },
  { value: 'b', label: '蓝 B' },
]

const CHANNEL_COLORS: Record<CurveChannel, string> = {
  master: 'currentColor',
  r: '#f87171',
  g: '#4ade80',
  b: '#60a5fa',
}

const BAND_SWATCHES = ['#ff2d2d', '#ff881a', '#f2d91f', '#32d955', '#1fd6e8', '#3375ff', '#9b4dff', '#f542c8']
const BAND_LABELS = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '品红'] as const

const BLEND_MODE_LABELS: Record<BlendMode, string> = {
  normal: '正常',
  multiply: '正片叠底',
  screen: '滤色',
  overlay: '叠加',
  darken: '变暗',
  lighten: '变亮',
  'color-dodge': '颜色减淡',
  'color-burn': '颜色加深',
  'hard-light': '强光',
  'soft-light': '柔光',
  difference: '差值',
  exclusion: '排除',
  hue: '色相',
  saturation: '饱和度',
  color: '颜色',
  luminosity: '明度',
}

const BLEND_MODE_OPTIONS = BLEND_MODES.map((value) => ({ value, label: BLEND_MODE_LABELS[value] }))
const BLEND_KIND_OPTIONS: readonly { value: BlendKind; label: string }[] = [
  { value: 'color', label: '纯色叠色' },
  { value: 'gradient', label: '渐变映射' },
]

function mixHex(a: string, b: string): string {
  const pa = parseInt(a.slice(1), 16)
  const pb = parseInt(b.slice(1), 16)
  const c = [16, 8, 0].map((shift) => Math.round((((pa >> shift) & 255) + ((pb >> shift) & 255)) / 2))
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

export function PostPanel() {
  const postTab = useUI((s) => s.postTab)
  const setPostTab = useUI((s) => s.setPostTab)

  return (
    <div className="space-y-3">
      <Segmented value={postTab} options={SUB_TABS} onChange={setPostTab} className="w-full justify-between" />
      {postTab === 'lens' ? <LensPostTab /> : <GradeTab />}
    </div>
  )
}

function LensPostTab() {
  const doc = useApp((s) => s.doc)
  const patchFocus = useApp((s) => s.patchFocus)
  const patchDof = useApp((s) => s.patchDof)
  const patchAtmosphere = useApp((s) => s.patchAtmosphere)
  const patchPost = useApp((s) => s.patchPost)
  const patchPostSection = useApp((s) => s.patchPostSection)
  useDepth((s) => s.resultsVersion)

  const pickFocusMode = useUI((s) => s.pickFocusMode)
  const setPickFocusMode = useUI((s) => s.setPickFocusMode)
  const viewMode = useUI((s) => s.viewMode)
  const setViewMode = useUI((s) => s.setViewMode)

  const currentFocusM = doc.background ? focusMeters(focusInputs(doc)) : 1.5
  const hasBgDepth = !!getDepthResult(doc.background?.id)
  const targetLabel = !doc.focus.target
    ? '自动锁定立绘'
    : doc.focus.target.kind === 'character'
      ? '立绘上点选'
      : doc.focus.target.kind === 'background'
        ? '背景上点选'
        : '手动米制距离'

  const fog = doc.atmosphere.fog
  const dust = doc.atmosphere.dust
  const post = doc.post
  const hasEnabledLights = doc.lighting.lights.some((l) => l.enabled && l.intensity > 0)

  const autoRays = doc.background ? raysLight(doc.lighting, null, doc.background, doc.scene.fovDeg) : null
  const usedRays = doc.background ? raysLight(doc.lighting, post.rays.light, doc.background, doc.scene.fovDeg) : null
  const raysLightOptions = [
    {
      value: AUTO_LIGHT,
      label: autoRays ? `自动（${lightName(doc.lighting.lights, autoRays.light)}）` : '自动选择光源',
    },
    ...doc.lighting.lights.map((l) => ({ value: l.id, label: lightName(doc.lighting.lights, l) })),
  ]
  const selectedRaysLight =
    post.rays.light !== null && doc.lighting.lights.some((l) => l.id === post.rays.light) ? post.rays.light : AUTO_LIGHT

  const handleToggleAutoFogColor = (auto: boolean) => {
    if (auto) {
      patchAtmosphere('fog', { color: null })
      return
    }
    const autoCol = currentAutoFogColor(doc)
    patchAtmosphere('fog', { color: autoCol ? linearToHex(autoCol) : '#b3b3b3' })
  }

  return (
    <div className="space-y-3">
      <SectionCard
        title="景深与对焦"
        trailing={<span className="md-chip mono">f/{doc.focus.dof.fStop.toFixed(1)}</span>}
      >
        <SwitchRow
          label="开启景深虚化"
          description={`${targetLabel} · ${currentFocusM.toFixed(2)} m`}
          checked={doc.focus.dof.enabled}
          onChange={(enabled) => patchDof({ enabled })}
        />

        <SliderField
          label="物理光圈（f-stop）"
          value={doc.focus.dof.fStop}
          min={1.4}
          max={16}
          step={0.1}
          defaultValue={2.8}
          disabled={!doc.focus.dof.enabled}
          format={(v) => `f/${v.toFixed(1)}`}
          onChange={(fStop) => patchDof({ fStop })}
        />

        <SelectField
          label="光圈散景形状"
          value={String(doc.focus.dof.blades)}
          options={BLADE_OPTIONS}
          disabled={!doc.focus.dof.enabled}
          onChange={(v) => patchDof({ blades: Number(v) })}
        />

        {doc.focus.dof.blades > 0 && (
          <SliderField
            label="散景多边形旋转"
            value={(doc.focus.dof.rotation * 180) / Math.PI}
            min={0}
            max={180}
            step={1}
            defaultValue={0}
            disabled={!doc.focus.dof.enabled}
            format={(v) => `${Math.round(v)}°`}
            onChange={(deg) => patchDof({ rotation: (deg * Math.PI) / 180 })}
          />
        )}

        <div className="flex gap-2">
          <Button
            variant={pickFocusMode ? 'filled' : 'tonal'}
            size="sm"
            className="flex-1"
            isDisabled={!doc.background}
            onPress={() => setPickFocusMode(!pickFocusMode)}
          >
            {pickFocusMode ? '点击画布取焦点…' : '点选画面对焦'}
          </Button>
          <Button
            variant="outlined"
            size="sm"
            isDisabled={doc.focus.target === null}
            onPress={() => {
              setPickFocusMode(false)
              patchFocus({ target: null })
            }}
          >
            锁定立绘
          </Button>
        </div>

        <SwitchRow
          label="对焦调试视图"
          description="直观查看清晰范围与前后景离焦分布"
          checked={viewMode === 'focus'}
          disabled={!doc.background}
          onChange={(on) => setViewMode(on ? 'focus' : 'composite')}
        />
      </SectionCard>

      <SectionCard title="雾效与尘埃">
        <SliderField
          label="雾效浓度"
          value={fog.density}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(density) => patchAtmosphere('fog', { density })}
        />
        <SliderField
          label="起雾距离（米）"
          value={fog.start}
          min={FOG_START_RANGE[0]}
          max={FOG_START_RANGE[1]}
          step={0.5}
          defaultValue={0}
          disabled={fog.density <= 0}
          format={(v) => `${v.toFixed(1)} m`}
          onChange={(start) => patchAtmosphere('fog', { start })}
        />
        <SliderField
          label="雾高度衰减"
          value={fog.falloff}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0}
          disabled={fog.density <= 0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(falloff) => patchAtmosphere('fog', { falloff })}
        />
        <SliderField
          label="光源散射与灯晕"
          value={fog.light}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0.5}
          disabled={fog.density <= 0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(light) => patchAtmosphere('fog', { light })}
        />
        <SwitchRow
          label="自动采样雾色"
          description="按天空或远处景物平均颜色自动取色"
          checked={fog.color === null}
          disabled={fog.density <= 0}
          onChange={handleToggleAutoFogColor}
        />
        {fog.color !== null && (
          <label className="flex items-center justify-between text-[13px] cursor-pointer">
            <span style={{ color: 'var(--on-surface-variant)' }}>自定义雾色</span>
            <input
              type="color"
              value={fog.color}
              className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
              onChange={(e) => patchAtmosphere('fog', { color: e.target.value })}
            />
          </label>
        )}
        <Disclosure label="更多雾效参数">
          <SliderField
            label="雾纹不均匀度"
            value={fog.noise}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0}
            disabled={fog.density <= 0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(noise) => patchAtmosphere('fog', { noise })}
          />
          <SliderField
            label="雾纹尺度（米）"
            value={fog.noiseSize}
            min={NOISE_SIZE_RANGE[0]}
            max={NOISE_SIZE_RANGE[1]}
            step={0.5}
            defaultValue={5}
            disabled={fog.density <= 0 || fog.noise <= 0}
            format={(v) => `${v.toFixed(1)} m`}
            onChange={(noiseSize) => patchAtmosphere('fog', { noiseSize })}
          />
          <SwitchRow
            label="雾覆盖天空"
            checked={fog.sky}
            disabled={fog.density <= 0}
            onChange={(sky) => patchAtmosphere('fog', { sky })}
          />
        </Disclosure>

        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <SliderField
            label="空气尘埃数量"
            value={dust.amount}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(amount) => patchAtmosphere('dust', { amount })}
          />
          {dust.amount > 0 && (
            <>
              {!hasEnabledLights && (
                <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
                  尘埃仅被场景光源照亮，请确保至少启用一盏光源。
                </p>
              )}
              <SliderField
                label="尘埃颗粒大小"
                value={dust.size}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.3}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(size) => patchAtmosphere('dust', { size })}
              />
              <SliderField
                label="尘埃亮度"
                value={dust.brightness}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.5}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(brightness) => patchAtmosphere('dust', { brightness })}
              />
              <Disclosure label="尘埃分布范围与随机种子">
                <SliderField
                  label="最近距离（米）"
                  value={dust.near}
                  min={DUST_NEAR_RANGE[0]}
                  max={DUST_NEAR_RANGE[1]}
                  step={0.1}
                  defaultValue={0.3}
                  format={(v) => `${v.toFixed(1)} m`}
                  onChange={(near) => patchAtmosphere('dust', { near: Math.min(near, dust.far) })}
                />
                <SliderField
                  label="最远距离（米）"
                  value={dust.far}
                  min={DUST_FAR_RANGE[0]}
                  max={DUST_FAR_RANGE[1]}
                  step={1}
                  defaultValue={8}
                  format={(v) => `${v.toFixed(0)} m`}
                  onChange={(far) => patchAtmosphere('dust', { far: Math.max(far, dust.near) })}
                />
                <Button
                  variant="tonal"
                  size="sm"
                  className="w-full"
                  onPress={() =>
                    patchAtmosphere('dust', {
                      seed: dust.seed >= DUST_SEED_RANGE[1] ? DUST_SEED_RANGE[0] : dust.seed + 1,
                    })
                  }
                >
                  随机重排尘埃分布（#{dust.seed}）
                </Button>
              </Disclosure>
            </>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title="后期特效"
        trailing={
          <Button variant="text" size="sm" onPress={() => patchPost({ ...DEFAULT_POST })}>
            复位后期
          </Button>
        }
      >
        {/* Bloom */}
        <SliderField
          label="高光辉光（Bloom）"
          value={post.bloom.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('bloom', { intensity })}
        />
        {post.bloom.intensity > 0 && (
          <Disclosure label="Bloom 阈值与半径">
            <SliderField
              label="高光阈值"
              value={post.bloom.threshold}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.75}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(threshold) => patchPostSection('bloom', { threshold })}
            />
            <SliderField
              label="散射半径"
              value={post.bloom.radius}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.5}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(radius) => patchPostSection('bloom', { radius })}
            />
          </Disclosure>
        )}

        {/* 光学扩散（白柔 / 黑柔） */}
        <SliderField
          label="光学扩散（柔光镜）"
          value={post.diffusion.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('diffusion', { intensity })}
        />
        {post.diffusion.intensity > 0 && (
          <Disclosure label="光学扩散半径与阈值（0%=白柔，提高=黑柔）">
            <SliderField
              label="扩散半径"
              value={post.diffusion.radius}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.6}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(radius) => patchPostSection('diffusion', { radius })}
            />
            <SliderField
              label="亮部阈值"
              value={post.diffusion.threshold}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(threshold) => patchPostSection('diffusion', { threshold })}
            />
          </Disclosure>
        )}

        {/* 柔焦 */}
        <SliderField
          label="柔焦（Soft Focus）"
          value={post.softFocus.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('softFocus', { intensity })}
        />
        {post.softFocus.intensity > 0 && (
          <Disclosure label="柔焦半径与高光提亮">
            <SliderField
              label="柔焦半径"
              value={post.softFocus.radius}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.5}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(radius) => patchPostSection('softFocus', { radius })}
            />
            <SliderField
              label="高光提亮"
              value={post.softFocus.glow}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.3}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(glow) => patchPostSection('softFocus', { glow })}
            />
          </Disclosure>
        )}

        {/* 钝化 */}
        <SliderField
          label="画面钝化（Soften）"
          value={post.soften.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('soften', { intensity })}
        />
        {post.soften.intensity > 0 && (
          <SliderField
            label="钝化半径"
            value={post.soften.radius}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.3}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(radius) => patchPostSection('soften', { radius })}
          />
        )}

        {/* 胶片红晕 */}
        <SliderField
          label="胶片红晕（Halation）"
          value={post.halation.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('halation', { intensity })}
        />
        {post.halation.intensity > 0 && (
          <Disclosure label="胶片红晕阈值、半径与颜色">
            <SliderField
              label="红晕阈值"
              value={post.halation.threshold}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.85}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(threshold) => patchPostSection('halation', { threshold })}
            />
            <SliderField
              label="红晕半径"
              value={post.halation.radius}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.3}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(radius) => patchPostSection('halation', { radius })}
            />
            <label className="flex items-center justify-between text-[13px] cursor-pointer">
              <span style={{ color: 'var(--on-surface-variant)' }}>红晕颜色</span>
              <input
                type="color"
                value={post.halation.color}
                className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
                onChange={(e) => patchPostSection('halation', { color: e.target.value })}
              />
            </label>
          </Disclosure>
        )}

        {/* 丁达尔光束 */}
        <SliderField
          label="丁达尔光束（God Rays）"
          value={post.rays.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPostSection('rays', { intensity })}
        />
        <SliderField
          label="逆光轮廓光束"
          value={post.rays.rim}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(rim) => patchPostSection('rays', { rim })}
        />
        {(post.rays.intensity > 0 || post.rays.rim > 0) && (
          <Disclosure label="光束阈值、长度与光源设置">
            {!usedRays && (
              <p className="text-[11.5px] m-0" style={{ color: 'var(--error)' }}>
                当前没有位于相机前方的可用光源，光束不会生效。
              </p>
            )}
            {post.rays.rim > 0 && doc.fusion.relight.rim === 0 && (
              <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
                融合面板的「立绘轮廓光」为 0%，轮廓光束将不明显。
              </p>
            )}
            <SliderField
              label="光束亮度阈值"
              value={post.rays.threshold}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.8}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(threshold) => patchPostSection('rays', { threshold })}
            />
            <SliderField
              label="光束散射长度"
              value={post.rays.length}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.5}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(length) => patchPostSection('rays', { length })}
            />
            <SelectField
              label="光束来源光源"
              value={selectedRaysLight}
              options={raysLightOptions}
              onChange={(v) => patchPostSection('rays', { light: v === AUTO_LIGHT ? null : v })}
            />
            <SwitchRow
              label="仅天空区域发光"
              description={hasBgDepth ? '避免地面高光产生杂散光束' : '等待背景深度完成后生效'}
              checked={post.rays.skyOnly}
              onChange={(skyOnly) => patchPostSection('rays', { skyOnly })}
            />
          </Disclosure>
        )}

        {/* 镜头光学 */}
        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <SliderField
            label="镜头畸变"
            value={post.lens.distortion}
            min={-1}
            max={1}
            step={0.02}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(distortion) => patchPostSection('lens', { distortion })}
          />
          <SliderField
            label="镜头色差"
            value={post.lens.aberration}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(aberration) => patchPostSection('lens', { aberration })}
          />
          <SliderField
            label="镜头暗角"
            value={post.lens.vignette}
            min={-1}
            max={1}
            step={0.02}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(vignette) => patchPostSection('lens', { vignette })}
          />
          {post.lens.vignette !== 0 && (
            <Disclosure label="暗角中点与羽化">
              <SliderField
                label="暗角中点"
                value={post.lens.midpoint}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(midpoint) => patchPostSection('lens', { midpoint })}
              />
              <SliderField
                label="暗角羽化"
                value={post.lens.feather}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(feather) => patchPostSection('lens', { feather })}
              />
            </Disclosure>
          )}
        </div>

        {/* 胶片颗粒 */}
        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <SliderField
            label="胶片颗粒"
            value={post.grain.amount}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(amount) => patchPostSection('grain', { amount })}
          />
          {post.grain.amount > 0 && (
            <Disclosure label="颗粒尺寸与彩色颗粒度">
              <SliderField
                label="颗粒尺寸"
                value={post.grain.size}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(size) => patchPostSection('grain', { size })}
              />
              <SliderField
                label="彩色颗粒程度"
                value={post.grain.color}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(color) => patchPostSection('grain', { color })}
              />
            </Disclosure>
          )}
        </div>

        {/* 半色调网点 */}
        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <SliderField
            label="半色调网点（Halftone）"
            value={post.halftone.intensity}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(intensity) => patchPostSection('halftone', { intensity })}
          />
          {post.halftone.intensity > 0 && (
            <div className="space-y-2.5 pl-2.5 border-l" style={{ borderColor: 'color-mix(in srgb, var(--outline-variant) 75%, transparent)' }}>
              <Segmented
                value={post.halftone.color ? 'color' : 'mono'}
                options={HALFTONE_MODE_OPTIONS}
                onChange={(v) => patchPostSection('halftone', { color: v === 'color' })}
                className="w-full justify-between"
              />
              <SliderField
                label="网点大小"
                value={post.halftone.size}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.4}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(size) => patchPostSection('halftone', { size })}
              />
              <SliderField
                label="网点角度"
                value={post.halftone.angle * 90}
                min={0}
                max={90}
                step={1}
                defaultValue={0}
                format={(v) => `${Math.round(v)}°`}
                onChange={(deg) => patchPostSection('halftone', { angle: deg / 90 })}
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t" style={{ borderColor: 'var(--outline-variant)' }}>
          <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
            色调映射
          </span>
          <Segmented
            value={post.toneMapping}
            options={TONE_MAP_OPTIONS}
            onChange={(toneMapping) => patchPost({ toneMapping })}
          />
        </div>
      </SectionCard>

      <FlareSection />
    </div>
  )
}

function GradeTab() {
  const gradeTab = useUI((s) => s.gradeTab)
  const setGradeTab = useUI((s) => s.setGradeTab)
  const [level, setLevel] = useState<GradeLevel>('global')

  return (
    <div className="space-y-3">
      <Segmented value={gradeTab} options={GRADE_SUB_TABS} onChange={setGradeTab} className="w-full justify-between" />
      {gradeTab === 'style' && <StyleGradeSubTab />}
      {gradeTab === 'basic' && <BasicGradeSubTab level={level} setLevel={setLevel} />}
      {gradeTab === 'local' && <LocalSections />}
      {gradeTab === 'curves' && <CurvesHslSubTab level={level} setLevel={setLevel} />}
      {gradeTab === 'presets' && <PresetSections />}
    </div>
  )
}

/** 色彩风格子页：真正的 Oklch 三向色轮（Lift/Gamma/Gain）+ 分离色调色轮 + 3D LUT + 创意混色层 */
function StyleGradeSubTab() {
  const [wheelKey, setWheelKey] = useState<WheelKey>('gamma')
  const [toneKey, setToneKey] = useState<ToneKey>('shadow')
  const lutInputRef = useRef<HTMLInputElement>(null)

  const creative = useApp((s) => s.doc.grade.creative)
  const updateGradeWheel = useApp((s) => s.updateGradeWheel)
  const updateGradeSplit = useApp((s) => s.updateGradeSplit)
  const patchGradeCreative = useApp((s) => s.patchGradeCreative)
  const addBlendLayer = useApp((s) => s.addBlendLayer)
  const beginGesture = useApp((s) => s.beginGesture)
  const endGesture = useApp((s) => s.endGesture)
  const notify = useUI((s) => s.notify)

  const activeWheel = creative.wheels[wheelKey]
  const activeSplit = creative.split[toneKey]

  const handleImportLut = async (file: File) => {
    try {
      const ref = registerLut(parseCube(await file.text()), file.name)
      patchGradeCreative({ lut: ref, lutIntensity: 1 })
      notify(`已载入 3D LUT：${file.name}`)
    } catch (e) {
      notify(`无法解析 LUT（${file.name}）：${e instanceof CubeError ? e.message : '格式不支持'}`, 'error')
    }
  }

  return (
    <div className="space-y-3">
      {/* 三向色轮（Lift / Gamma / Gain） */}
      <SectionCard
        title="三向调色盘"
        trailing={
          <Button
            variant="text"
            size="sm"
            onPress={() => updateGradeWheel(wheelKey, { hue: 0, amount: 0, luma: 0 })}
          >
            复位{WHEEL_META[wheelKey].short}
          </Button>
        }
      >
        {/* 三个区段状态卡片（带实时色点） */}
        <div className="grid grid-cols-3 gap-1.5">
          {(['lift', 'gamma', 'gain'] as const).map((k) => {
            const w = creative.wheels[k]
            const active = wheelKey === k
            const changed = w.amount > 0.005 || Math.abs(w.luma) > 0.005
            return (
              <button
                key={k}
                type="button"
                onClick={() => setWheelKey(k)}
                className="flex items-center justify-center gap-1.5 h-9 rounded-xl text-[12.5px] font-medium cursor-pointer border transition-all"
                style={{
                  background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                  color: active ? 'var(--on-primary-container)' : 'var(--on-surface)',
                  borderColor: active ? 'var(--primary)' : 'transparent',
                }}
              >
                <span
                  className="w-2.5 h-2.5 rounded-full border border-white/40 shrink-0"
                  style={{ background: w.amount > 0.005 ? hueSwatch(w.hue) : 'rgb(128 128 128 / 0.55)' }}
                />
                <span>{WHEEL_META[k].short}</span>
                {changed && <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: 'var(--primary)' }} />}
              </button>
            )
          })}
        </div>

        <div className="py-1">
          <ColorWheel
            hue={activeWheel.hue}
            amount={activeWheel.amount}
            size={188}
            onBegin={beginGesture}
            onChange={(hue, amount) => updateGradeWheel(wheelKey, { hue, amount }, false)}
            onEnd={endGesture}
            testId="creative-color-wheel"
          />
        </div>

        <div className="flex items-center justify-between text-[12px] mono px-1" style={{ color: 'var(--on-surface-variant)' }}>
          <span>{WHEEL_META[wheelKey].label}</span>
          <span>
            {activeWheel.amount > 0.005
              ? `色相 ${Math.round(activeWheel.hue)}° · ${Math.round(activeWheel.amount * 100)}%`
              : '中性 · 双击色盘归零'}
          </span>
        </div>

        <SliderField
          label={`${WHEEL_META[wheelKey].short}亮度`}
          value={activeWheel.luma * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateGradeWheel(wheelKey, { luma: v / 100 })}
        />
      </SectionCard>

      {/* 分离色调色盘 */}
      <SectionCard
        title="分离色调"
        trailing={
          <Button
            variant="text"
            size="sm"
            onPress={() =>
              updateGradeSplit({
                shadow: { ...DEFAULT_CREATIVE.split.shadow },
                highlight: { ...DEFAULT_CREATIVE.split.highlight },
                balance: 0,
              })
            }
          >
            复位
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-1.5">
          {(['shadow', 'highlight'] as const).map((k) => {
            const tint = creative.split[k]
            const active = toneKey === k
            return (
              <button
                key={k}
                type="button"
                onClick={() => setToneKey(k)}
                className="flex items-center justify-center gap-2 h-9 rounded-xl text-[12.5px] font-medium cursor-pointer border transition-all"
                style={{
                  background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                  color: active ? 'var(--on-primary-container)' : 'var(--on-surface)',
                  borderColor: active ? 'var(--primary)' : 'transparent',
                }}
              >
                <span
                  className="w-2.5 h-2.5 rounded-full border border-white/40"
                  style={{ background: tint.amount > 0.005 ? hueSwatch(tint.hue) : 'rgb(128 128 128 / 0.55)' }}
                />
                <span>{TONE_LABELS[k]}</span>
              </button>
            )
          })}
        </div>

        <div className="py-1">
          <ColorWheel
            hue={activeSplit.hue}
            amount={activeSplit.amount}
            size={168}
            onBegin={beginGesture}
            onChange={(hue, amount) => updateGradeSplit({ [toneKey]: { hue, amount } }, false)}
            onEnd={endGesture}
            testId="split-color-wheel"
          />
        </div>

        <div className="flex items-center justify-between text-[12px] mono px-1" style={{ color: 'var(--on-surface-variant)' }}>
          <span>{TONE_LABELS[toneKey]}</span>
          <span>
            {activeSplit.amount > 0.005
              ? `色相 ${Math.round(activeSplit.hue)}° · ${Math.round(activeSplit.amount * 100)}%`
              : '未偏色'}
          </span>
        </div>

        <SliderField
          label="明暗平衡"
          value={creative.split.balance * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateGradeSplit({ balance: v / 100 })}
        />
      </SectionCard>

      {/* 3D LUT（.cube） */}
      <SectionCard
        title="3D LUT"
        trailing={
          creative.lut && (
            <Button variant="text" size="sm" onPress={() => patchGradeCreative({ lut: null })}>
              移除
            </Button>
          )
        }
      >
        {creative.lut && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-[13px]">
              <span className="truncate font-medium">{creative.lut.name}</span>
              {!getLut(creative.lut.id) && (
                <span className="text-[11.5px] shrink-0" style={{ color: 'var(--error)' }}>
                  数据缺失，请重导
                </span>
              )}
            </div>
            <SliderField
              label="LUT 强度"
              value={creative.lutIntensity * 100}
              min={0}
              max={100}
              step={1}
              defaultValue={100}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => patchGradeCreative({ lutIntensity: v / 100 })}
            />
          </div>
        )}
        <Button variant="tonal" size="sm" className="w-full" onPress={() => lutInputRef.current?.click()}>
          {creative.lut ? '更换 .cube 3D LUT' : '导入 .cube 3D LUT'}
        </Button>
        <input
          ref={lutInputRef}
          type="file"
          accept=".cube"
          hidden
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file) void handleImportLut(file)
          }}
        />
      </SectionCard>

      {/* 创意混色层 */}
      <SectionCard
        title="混色层"
        trailing={
          <Button
            variant="text"
            size="sm"
            isDisabled={creative.layers.length >= MAX_BLEND_LAYERS}
            onPress={() => addBlendLayer()}
          >
            + 添加图层
          </Button>
        }
      >
        {creative.layers.length === 0 ? (
          <p className="text-[12.5px] m-0" style={{ color: 'var(--on-surface-variant)' }}>
            支持叠加纯色或渐变映射，配合混合模式与亮度蒙版调节色调。
          </p>
        ) : (
          <div className="space-y-2.5">
            {[...creative.layers].reverse().map((layer, revIdx) => (
              <BlendLayerCard
                key={layer.id}
                layer={layer}
                index={creative.layers.length - 1 - revIdx}
                count={creative.layers.length}
              />
            ))}
          </div>
        )}
      </SectionCard>

      <Button
        variant="outlined"
        size="sm"
        className="w-full"
        onPress={() => patchGradeCreative({ ...DEFAULT_CREATIVE, layers: [] })}
      >
        复位全部色彩风格
      </Button>
    </div>
  )
}

function BlendLayerCard({ layer, index, count }: { layer: BlendLayer; index: number; count: number }) {
  const updateBlendLayer = useApp((s) => s.updateBlendLayer)
  const removeBlendLayer = useApp((s) => s.removeBlendLayer)
  const moveBlendLayer = useApp((s) => s.moveBlendLayer)

  const setStop = (k: number, hex: string) =>
    updateBlendLayer(layer.id, { gradient: layer.gradient.map((c, j) => (j === k ? hex : c)) })

  return (
    <div
      className="rounded-xl p-3 space-y-2.5"
      style={{ background: 'var(--surface-container-high)', border: '1px solid var(--outline-variant)' }}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="text-[13px] font-medium">混色层 {index + 1}</span>
        <div className="flex items-center gap-1">
          <Button variant="text" size="sm" isDisabled={index >= count - 1} onPress={() => moveBlendLayer(layer.id, 1)}>
            ↑
          </Button>
          <Button variant="text" size="sm" isDisabled={index <= 0} onPress={() => moveBlendLayer(layer.id, -1)}>
            ↓
          </Button>
          <Button variant="text" size="sm" onPress={() => removeBlendLayer(layer.id)}>
            删除
          </Button>
        </div>
      </div>

      <Segmented
        value={layer.kind}
        options={BLEND_KIND_OPTIONS}
        onChange={(kind) => updateBlendLayer(layer.id, { kind })}
        className="w-full justify-between"
      />

      {layer.kind === 'color' ? (
        <label className="flex items-center justify-between text-[13px] cursor-pointer">
          <span style={{ color: 'var(--on-surface-variant)' }}>叠加颜色</span>
          <input
            type="color"
            value={layer.color}
            className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
            onChange={(e) => updateBlendLayer(layer.id, { color: e.target.value })}
          />
        </label>
      ) : (
        <div className="space-y-2">
          <div
            className="h-3 rounded-full"
            style={{
              background: `linear-gradient(to right, ${layer.gradient.join(', ')})`,
              boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.18)',
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {layer.gradient.map((c, k) => (
                <input
                  key={k}
                  type="color"
                  value={c}
                  className="w-7 h-7 rounded border-0 bg-transparent cursor-pointer"
                  onChange={(e) => setStop(k, e.target.value)}
                />
              ))}
            </div>
            {layer.gradient.length < MAX_GRADIENT_STOPS ? (
              <Button
                variant="text"
                size="sm"
                onPress={() =>
                  updateBlendLayer(layer.id, {
                    gradient: [layer.gradient[0], mixHex(layer.gradient[0], layer.gradient[1]), layer.gradient[1]],
                  })
                }
              >
                + 中间色
              </Button>
            ) : (
              layer.gradient.length > MIN_GRADIENT_STOPS && (
                <Button
                  variant="text"
                  size="sm"
                  onPress={() =>
                    updateBlendLayer(layer.id, {
                      gradient: [layer.gradient[0], layer.gradient[layer.gradient.length - 1]],
                    })
                  }
                >
                  移除中间色
                </Button>
              )
            )}
          </div>
        </div>
      )}

      <SelectField
        label="混合模式"
        value={layer.mode}
        options={BLEND_MODE_OPTIONS}
        onChange={(mode) => updateBlendLayer(layer.id, { mode: mode as BlendMode })}
      />

      <SliderField
        label="不透明度"
        value={layer.opacity * 100}
        min={0}
        max={100}
        step={1}
        defaultValue={50}
        format={(v) => `${Math.round(v)}%`}
        onChange={(v) => updateBlendLayer(layer.id, { opacity: v / 100 })}
      />
      <SliderField
        label="亮度蒙版下限"
        value={layer.maskLow * 100}
        min={0}
        max={100}
        step={1}
        defaultValue={0}
        format={(v) => `${Math.round(v)}%`}
        onChange={(v) => updateBlendLayer(layer.id, { maskLow: Math.min(v / 100, layer.maskHigh) })}
      />
      <SliderField
        label="亮度蒙版上限"
        value={layer.maskHigh * 100}
        min={0}
        max={100}
        step={1}
        defaultValue={100}
        format={(v) => `${Math.round(v)}%`}
        onChange={(v) => updateBlendLayer(layer.id, { maskHigh: Math.max(v / 100, layer.maskLow) })}
      />
    </div>
  )
}

function BasicGradeSubTab({ level, setLevel }: { level: GradeLevel; setLevel: (l: GradeLevel) => void }) {
  const doc = useApp((s) => s.doc)
  const patchGradeLevel = useApp((s) => s.patchGradeLevel)
  const adj = doc.grade.levels[level]

  return (
    <div className="space-y-3">
      <SectionCard
        title="基础调色"
        trailing={
          <Button variant="text" size="sm" onPress={() => patchGradeLevel(level, { ...DEFAULT_ADJUST })}>
            复位此层
          </Button>
        }
      >
        <Segmented value={level} options={GRADE_LEVEL_OPTIONS} onChange={setLevel} className="w-full justify-between" />

        <SliderField
          label="曝光（EV）"
          value={adj.exposure}
          min={-2.5}
          max={2.5}
          step={0.05}
          defaultValue={0}
          format={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`}
          onChange={(exposure) => patchGradeLevel(level, { exposure })}
        />
        <SliderField
          label="对比度"
          value={adj.contrast}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(contrast) => patchGradeLevel(level, { contrast })}
        />
        <SliderField
          label="高光"
          value={adj.highlights}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(highlights) => patchGradeLevel(level, { highlights })}
        />
        <SliderField
          label="阴影"
          value={adj.shadows}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(shadows) => patchGradeLevel(level, { shadows })}
        />
        <SliderField
          label="白色色阶"
          value={adj.whites}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(whites) => patchGradeLevel(level, { whites })}
        />
        <SliderField
          label="黑色色阶"
          value={adj.blacks}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(blacks) => patchGradeLevel(level, { blacks })}
        />
        <SliderField
          label="色温"
          value={adj.temperature}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(temperature) => patchGradeLevel(level, { temperature })}
        />
        <SliderField
          label="色调（绿 / 品红）"
          value={adj.tint}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(tint) => patchGradeLevel(level, { tint })}
        />
        <SliderField
          label="自然饱和度"
          value={adj.vibrance}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(vibrance) => patchGradeLevel(level, { vibrance })}
        />
        <SliderField
          label="饱和度"
          value={adj.saturation}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(saturation) => patchGradeLevel(level, { saturation })}
        />
        <SliderField
          label="清晰度"
          value={adj.clarity}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(clarity) => patchGradeLevel(level, { clarity })}
        />
        <SliderField
          label="锐化"
          value={adj.sharpen}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(sharpen) => patchGradeLevel(level, { sharpen })}
        />
      </SectionCard>
    </div>
  )
}

function CurvesHslSubTab({ level, setLevel }: { level: GradeLevel; setLevel: (l: GradeLevel) => void }) {
  const [channel, setChannel] = useState<CurveChannel>('master')
  const [band, setBand] = useState(0)

  const adj = useApp((s) => s.doc.grade.levels[level])
  const patchGradeLevel = useApp((s) => s.patchGradeLevel)
  const beginGesture = useApp((s) => s.beginGesture)
  const endGesture = useApp((s) => s.endGesture)

  const curves = adj.curves
  const others = CURVE_CHANNELS.filter((c) => c !== channel && !isIdentityCurve(curves[c])).map((c) => ({
    points: curves[c],
    color: CHANNEL_COLORS[c],
  }))

  const setHsl = (key: keyof typeof adj.hsl, val: number) => {
    patchGradeLevel(level, {
      hsl: {
        ...adj.hsl,
        [key]: adj.hsl[key].map((x, i) => (i === band ? val : x)),
      },
    })
  }

  return (
    <div className="space-y-3">
      <Segmented value={level} options={GRADE_LEVEL_OPTIONS} onChange={setLevel} className="w-full justify-between" />

      <SectionCard
        title="曲线"
        trailing={
          !isIdentityCurve(curves[channel]) && (
            <Button
              variant="text"
              size="sm"
              onPress={() => patchGradeLevel(level, { curves: { ...curves, [channel]: IDENTITY_CURVE } })}
            >
              复位通道
            </Button>
          )
        }
      >
        <Segmented value={channel} options={CHANNEL_OPTIONS} onChange={setChannel} className="w-full justify-between" />
        <CurveEditor
          points={curves[channel]}
          color={CHANNEL_COLORS[channel]}
          others={others}
          onBegin={beginGesture}
          onChange={(pts) => patchGradeLevel(level, { curves: { ...curves, [channel]: pts } }, false)}
          onEnd={endGesture}
        />
        <p className="text-[11.5px] m-0" style={{ color: 'var(--on-surface-variant)' }}>
          点击曲线区域添加控制点 · 双击或拖出框外删除控制点
        </p>
      </SectionCard>

      <SectionCard
        title="HSL"
        trailing={
          <Button
            variant="text"
            size="sm"
            onPress={() =>
              patchGradeLevel(level, {
                hsl: {
                  hue: adj.hsl.hue.map((x, i) => (i === band ? 0 : x)),
                  saturation: adj.hsl.saturation.map((x, i) => (i === band ? 0 : x)),
                  luminance: adj.hsl.luminance.map((x, i) => (i === band ? 0 : x)),
                },
              })
            }
          >
            复位{BAND_LABELS[band]}色
          </Button>
        }
      >
        <div className="flex items-center justify-between gap-1 py-0.5">
          {HSL_BANDS.map((b, i) => {
            const changed = adj.hsl.hue[i] !== 0 || adj.hsl.saturation[i] !== 0 || adj.hsl.luminance[i] !== 0
            const active = band === i
            return (
              <button
                key={b}
                type="button"
                title={BAND_LABELS[i]}
                onClick={() => setBand(i)}
                className="relative w-7.5 h-7.5 rounded-full cursor-pointer transition-transform"
                style={{
                  background: BAND_SWATCHES[i],
                  transform: active ? 'scale(1.15)' : 'scale(1)',
                  boxShadow: active ? '0 0 0 2px var(--surface), 0 0 0 4px var(--primary)' : 'inset 0 0 0 1px rgba(0,0,0,0.25)',
                }}
              >
                {changed && (
                  <span className="absolute -right-0.5 -bottom-0.5 w-2.5 h-2.5 rounded-full bg-white ring-2 ring-black/70" />
                )}
              </button>
            )
          })}
        </div>

        <SliderField
          label={`${BAND_LABELS[band]} · 色相偏移`}
          value={adj.hsl.hue[band] * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => setHsl('hue', v / 100)}
        />
        <SliderField
          label={`${BAND_LABELS[band]} · 饱和度`}
          value={adj.hsl.saturation[band] * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => setHsl('saturation', v / 100)}
        />
        <SliderField
          label={`${BAND_LABELS[band]} · 明度`}
          value={adj.hsl.luminance[band] * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => setHsl('luminance', v / 100)}
        />
      </SectionCard>
    </div>
  )
}
