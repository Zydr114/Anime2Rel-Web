import { useEffect, useRef, useState } from 'react'
import { sunDiagnostic, type SunDiagnostic } from '@/analysis/diagnostics'
import type { AnalysisResult } from '@/analysis/protocol'
import { daylightFor, sunPatch, type SunPreset } from '@/fusion/daylight'
import { DEFAULT_FUSION } from '@/fusion/model'
import { originalSun } from '@/fusion/sun'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { Button } from '@/ui/Button'
import { Disclosure } from '@/ui/Disclosure'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SliderField } from '@/ui/SliderField'
import { SampleButton } from './SunSamplesDialog'

const PRESETS: [SunPreset, string][] = [['original', '原光'], ['off', '关太阳'], ['noon', '正午'], ['sunset', '黄昏']]
const LABELS: Record<SunDiagnostic, string> = {
  visibility: '直射', confidence: '置信度', occlusion: '遮蔽', bounce: '回光', window: '开口', puddles: '积水',
}
const HINTS: Record<SunDiagnostic, string> = {
  visibility: '白色为日照，黑色为阴影。深蓝处缺少同材质明暗参照。',
  confidence: '越亮越有把握分离直射光。材质被误判时，可调低退光。',
  occlusion: '越暗的地方，被周围可见表面挡住的环境光越多。',
  bounce: '邻近表面能反射的颜色和相对强度，实际亮度随光向变化。',
  window: '越亮的位置越有可能是窗外。合成时还会按原图亮度保护窗框。',
  puddles: '浅蓝色为天空倒影，绿色为其他倒影。黑色区域保留为粗糙地面。',
}
const percent = (v: number) => Math.round(100 * v) + '%'

function Diagnostics({ analysis }: { analysis: AnalysisResult }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const modes: SunDiagnostic[] = []
  if (analysis.sunField) modes.push('visibility', 'confidence')
  if (analysis.candidates.some((l) => l.sources.includes('F'))) modes.push('window')
  if (analysis.puddles) modes.push('puddles')
  modes.push('occlusion', 'bounce')
  const [selected, setMode] = useState<SunDiagnostic>(modes[0])
  const mode = modes.includes(selected) ? selected : modes[0]
  const views = modes.map((value) => ({ value, label: LABELS[value] }))
  useEffect(() => {
    const canvas = ref.current
    const raster = sunDiagnostic(analysis, mode)
    if (!raster || !canvas) return
    canvas.width = raster.width
    canvas.height = raster.height
    canvas.getContext('2d')?.putImageData(new ImageData(raster.data, raster.width, raster.height), 0, 0)
  }, [analysis, mode])
  return (
    <>
      <Segmented value={mode} options={views} onChange={setMode} />
      <canvas ref={ref} className="block rounded-lg w-full max-h-52 object-contain" aria-label={HINTS[mode]} />
      <p className="text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>{HINTS[mode]}</p>
    </>
  )
}

export function SunControls({ analysis }: { analysis: AnalysisResult }) {
  const doc = useApp((s) => s.doc)
  const patch = useApp((s) => s.patchFusionSection)
  const br = doc.fusion.backgroundRelight
  const field = analysis.sunField
  const source = analysis.candidates.find((l) => l.type === 'directional')
  if (!br.enabled || br.mode !== 'replace') return null
  const light = source && originalSun(source, doc.lighting.lights)
  if (!source || source.direction[1] < -0.1 || !light) {
    return (
      <SectionCard title="照片日照" trailing={<SampleButton />}>
        <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
          没有可用的照片太阳。如果照片有清晰的投影，可以在同一材质上标记光照和阴影。
        </p>
        {analysis.transport && <Disclosure label="环境分析图"><Diagnostics analysis={analysis} /></Disclosure>}
      </SectionCard>
    )
  }
  const daylight = daylightFor(br, doc.lighting, doc.scene, analysis)
  const apply = (key: SunPreset) => {
    useApp.getState().updateLight(light.id, sunPatch(key, light, source, doc.scene))
    useLighting.getState().select(light.id)
  }
  return (
    <SectionCard title="照片日照" trailing={<SampleButton />}>
      <div className="grid grid-cols-4 gap-1">
        {PRESETS.map(([key, label]) => (
          <Button key={key} size="sm" variant={key === 'off' && !light.enabled ? 'tonal' : 'outlined'} onPress={() => apply(key)}>{label}</Button>
        ))}
      </div>
      <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
        {field && <strong>{field.sampled ? '取样' : '估计'}明暗差 {(field.sampleStops ?? field.stops).toFixed(1)} 档。 </strong>}
        {analysis.diffuse
          ? '照片以漫射光为主。预设会把天光改成定向日照，有清晰投影时也可手动取样。'
          : source.sources.includes('F')
          ? '按窗口估计宽天光，无法确定太阳位置。正午和黄昏会加入直射，可转动光源球调整。'
          : source.sources.includes('E') && !field?.posts?.length
          ? '能分离直射，但照片缺少光向线索。启用的是参考方向，可转动光源球校准。'
          : !field
          ? '未找到可靠的同材质明暗对。按表面朝向换光，原有投影可能保留。'
          : daylight.state?.dusk
            ? '日落天光已联动。手动设置的颜色或色温优先。'
            : '正午和黄昏保留当前方位。转动下方光源球，可改变投影方向。'}
      </p>
      <Disclosure label={analysis.transport ? '分解图和日照参数' : '日照参数'}>
        {analysis.transport && <Diagnostics analysis={analysis} />}
        {field && (
          <>
            <SliderField label="实测退光" min={0} max={1} step={0.01} value={br.recovery ?? 0}
              defaultValue={DEFAULT_FUSION.backgroundRelight.recovery} format={percent}
              onChange={(recovery) => patch('backgroundRelight', { recovery })} />
            <SliderField label="画外遮挡距离" min={0} max={2} step={0.02} value={br.parallax ?? 0}
              defaultValue={DEFAULT_FUSION.backgroundRelight.parallax} format={(v) => v === 0 ? '关闭' : v.toFixed(2) + '×'}
              onChange={(parallax) => patch('backgroundRelight', { parallax })} />
            <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
              小幅转动太阳时，距离越远，树影等随光移动得越多。大角度换光由可见几何投影。
            </p>
          </>
        )}
        <SliderField label="天光联动" min={0} max={1} step={0.01} value={br.daylight ?? 0}
          defaultValue={DEFAULT_FUSION.backgroundRelight.daylight} format={percent}
          onChange={(daylight) => patch('backgroundRelight', { daylight })} />
      </Disclosure>
    </SectionCard>
  )
}
