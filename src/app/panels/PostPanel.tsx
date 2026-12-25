/**
 * 「后期与调色」面板：
 * 1. 后处理（镜头）：物理 f-stop 景深、米制雾效与尘埃、Bloom/Halation/光束/暗角/色差/颗粒/色调映射；
 * 2. 调色：分为「色轮与风格」「基础」「曲线与 HSL」三个清晰子页，配备真正的交互式 Oklch 色盘（Lift/Gamma/Gain 三向色轮 + 分离色调色轮）、
 *    3D LUT (.cube) 导入、创意混色层、单调样条曲线编辑器与 8 色相段 HSL。
 */
import { useRef, useState } from 'react'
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
import { DEFAULT_POST, type ToneMapping } from '@/grade/post'
import { useDepth } from '@/state/depth'
import { useApp } from '@/state/store'
import { useUI, type GradeSubTab, type PostSubTab } from '@/state/ui'
import { Button } from '@/ui/Button'
import { ColorWheel } from '@/ui/ColorWheel'
import { CurveEditor } from '@/ui/CurveEditor'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const SUB_TABS: readonly { value: PostSubTab; label: string }[] = [
  { value: 'lens', label: '后处理（镜头）' },
  { value: 'grade', label: '调色' },
]

const GRADE_SUB_TABS: readonly { value: GradeSubTab; label: string }[] = [
  { value: 'style', label: '色轮与风格' },
  { value: 'basic', label: '基础' },
  { value: 'curves', label: '曲线与 HSL' },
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
  useDepth((s) => s.resultsVersion)

  const pickFocusMode = useUI((s) => s.pickFocusMode)
  const setPickFocusMode = useUI((s) => s.setPickFocusMode)
  const currentFocusM = doc.background ? focusMeters(focusInputs(doc)) : 1.5

  return (
    <div className="space-y-3">
      <SectionCard
        title="物理薄透镜景深"
        trailing={<span className="md-chip mono">f/{doc.focus.dof.fStop.toFixed(1)}</span>}
      >
        <SwitchRow
          label="开启景深虚化"
          description={`当前对焦距离：${currentFocusM.toFixed(2)} m`}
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
      </SectionCard>

      <SectionCard title="米制雾效与空气尘埃">
        <SliderField
          label="雾效浓度"
          value={doc.atmosphere.fog.density}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(density) => patchAtmosphere('fog', { density })}
        />
        <SliderField
          label="起雾距离（米）"
          value={doc.atmosphere.fog.start}
          min={0}
          max={30}
          step={0.1}
          defaultValue={0}
          disabled={doc.atmosphere.fog.density <= 0}
          format={(v) => `${v.toFixed(1)} m`}
          onChange={(start) => patchAtmosphere('fog', { start })}
        />
        <SliderField
          label="雾高度衰减"
          value={doc.atmosphere.fog.falloff}
          min={0}
          max={1}
          step={0.02}
          defaultValue={0}
          disabled={doc.atmosphere.fog.density <= 0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(falloff) => patchAtmosphere('fog', { falloff })}
        />
        <SwitchRow
          label="雾覆盖天空"
          checked={doc.atmosphere.fog.sky}
          disabled={doc.atmosphere.fog.density <= 0}
          onChange={(sky) => patchAtmosphere('fog', { sky })}
        />
        <SliderField
          label="空气尘埃数量"
          value={doc.atmosphere.dust.amount}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(amount) => patchAtmosphere('dust', { amount })}
        />
        {doc.atmosphere.dust.amount > 0 && (
          <SliderField
            label="尘埃亮度"
            value={doc.atmosphere.dust.brightness}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0.5}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(brightness) => patchAtmosphere('dust', { brightness })}
          />
        )}
      </SectionCard>

      <SectionCard
        title="光学后期特效"
        trailing={
          <Button variant="text" size="sm" onPress={() => patchPost({ ...DEFAULT_POST })}>
            复位后期
          </Button>
        }
      >
        <SliderField
          label="高光辉光（Bloom）"
          value={doc.post.bloom.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPost({ bloom: { ...doc.post.bloom, intensity } })}
        />
        <SliderField
          label="光学黑柔扩散"
          value={doc.post.diffusion.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPost({ diffusion: { ...doc.post.diffusion, intensity } })}
        />
        <SliderField
          label="柔焦（Soft Focus）"
          value={doc.post.softFocus.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPost({ softFocus: { ...doc.post.softFocus, intensity } })}
        />
        <SliderField
          label="胶片红晕（Halation）"
          value={doc.post.halation.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPost({ halation: { ...doc.post.halation, intensity } })}
        />
        <SliderField
          label="丁达尔光束（God Rays）"
          value={doc.post.rays.intensity}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(intensity) => patchPost({ rays: { ...doc.post.rays, intensity } })}
        />
        <SliderField
          label="镜头色差"
          value={doc.post.lens.aberration}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(aberration) => patchPost({ lens: { ...doc.post.lens, aberration } })}
        />
        <SliderField
          label="镜头暗角"
          value={doc.post.lens.vignette}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(vignette) => patchPost({ lens: { ...doc.post.lens, vignette } })}
        />
        <SliderField
          label="镜头畸变"
          value={doc.post.lens.distortion}
          min={-1}
          max={1}
          step={0.02}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(distortion) => patchPost({ lens: { ...doc.post.lens, distortion } })}
        />
        <SliderField
          label="胶片颗粒"
          value={doc.post.grain.amount}
          min={0}
          max={1}
          step={0.01}
          defaultValue={0}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(amount) => patchPost({ grain: { ...doc.post.grain, amount } })}
        />
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
            色调映射
          </span>
          <Segmented
            value={doc.post.toneMapping}
            options={TONE_MAP_OPTIONS}
            onChange={(toneMapping) => patchPost({ toneMapping })}
          />
        </div>
      </SectionCard>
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
      {gradeTab === 'curves' && <CurvesHslSubTab level={level} setLevel={setLevel} />}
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
        title="分离色调色盘"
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
        title="3D LUT（.cube）"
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
        title="创意混色层"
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
            支持叠加纯色或暗-亮渐变映射，配合 16 种混合模式与亮度蒙版快速塑造电影氛围。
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
        title="三级基础调色"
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
        title="影调与通道曲线"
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
        title="HSL 八色相分区"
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
