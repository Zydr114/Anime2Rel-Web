/** 调色「局部」页签：最多 8 组局部调整，支持全画面/椭圆/线性渐变/画笔蒙版、范围限定、基础调整与叠色、红色蒙版高亮预览。 */
import {
  hasBrush,
  MASK_RANGES,
  MASK_SHAPES,
  MAX_MASKS,
  type LocalMask,
  type MaskRangeKind,
  type MaskShape,
} from '@/grade/mask'
import { BLEND_MODES, type BlendMode } from '@/grade/model'
import { getDepthResult, useDepth } from '@/state/depth'
import type { BrushTool } from '@/state/regions'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const SHAPE_LABELS: Record<MaskShape, string> = {
  full: '全画面',
  ellipse: '椭圆',
  linear: '线性渐变',
  brush: '画笔',
}

const SHAPE_HINTS: Record<MaskShape, string> = {
  full: '不限形状，仅按下方限定范围选取作用区域。',
  ellipse: '拖动中心移动，拖动四向轴端调半径，拖动外侧圆点旋转，虚线内圈为完全作用区。',
  linear: '实线一侧完全作用，到虚线处渐变淡出；拖动端点移动边线，拖动中点整体平移。',
  brush: '直接在画布上涂抹或擦除局部调整蒙版。',
}

const RANGE_LABELS: Record<MaskRangeKind, string> = {
  all: '全部画面',
  character: '仅作用于立绘',
  background: '仅作用于背景',
  sky: '仅作用于天空',
  depth: '按深度（近 / 远）',
  luminance: '按亮度区间',
}

const DEPTH_SIDE_OPTIONS = [
  { value: 'near', label: '近处' },
  { value: 'far', label: '远处' },
] as const

const BRUSH_TOOL_OPTIONS: readonly { value: BrushTool; label: string }[] = [
  { value: 'brush', label: '画笔' },
  { value: 'eraser', label: '橡皮擦' },
]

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

export function LocalSections() {
  const masks = useApp((s) => s.doc.masks)
  const hasBackground = useApp((s) => !!s.doc.background)
  const addMask = useApp((s) => s.addMask)
  const updateMask = useApp((s) => s.updateMask)

  const selectedId = useUI((s) => s.selectedMaskId)
  const setSelectedMaskId = useUI((s) => s.setSelectedMaskId)

  const selectedIdx = masks.findIndex((m) => m.id === selectedId)
  const selected = selectedIdx >= 0 ? masks[selectedIdx] : null

  return (
    <div className="space-y-3">
      <SectionCard
        title="局部调整蒙版"
        trailing={
          <span className="md-chip mono">
            {masks.length}/{MAX_MASKS}
          </span>
        }
      >
        {masks.length === 0 ? (
          <p className="text-[12.5px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
            叠加在全局基础调整之后，可用椭圆、线性渐变或画笔结合立绘/背景/天空/深度/亮度范围局部调色。
          </p>
        ) : (
          <div className="space-y-1.5">
            {masks.map((m, i) => {
              const active = m.id === selected?.id
              return (
                <div
                  key={m.id}
                  className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 border transition-all"
                  style={{
                    background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                    borderColor: active ? 'var(--primary)' : 'transparent',
                    opacity: m.enabled ? 1 : 0.55,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedMaskId(active ? null : m.id)}
                    className="flex-1 flex items-center justify-between gap-2 text-left text-[13px] cursor-pointer min-w-0"
                  >
                    <span
                      className={`font-medium truncate ${m.enabled ? '' : 'line-through'}`}
                      style={{ color: active ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
                    >
                      局部 {i + 1}
                    </span>
                    <span className="text-[11.5px] shrink-0" style={{ color: 'var(--on-surface-variant)' }}>
                      {m.enabled ? `${SHAPE_LABELS[m.shape]} · ${RANGE_LABELS[m.range.kind]}` : '已停用'}
                    </span>
                  </button>
                  <Button
                    variant="text"
                    size="sm"
                    onPress={() => updateMask(m.id, { enabled: !m.enabled })}
                  >
                    {m.enabled ? '停用' : '启用'}
                  </Button>
                </div>
              )
            })}
          </div>
        )}

        <Button
          variant="tonal"
          size="sm"
          className="w-full"
          isDisabled={!hasBackground || masks.length >= MAX_MASKS}
          onPress={() => {
            const id = addMask()
            if (id) setSelectedMaskId(id)
          }}
        >
          + 添加局部调整
        </Button>
      </SectionCard>

      {selected && <MaskEditor key={selected.id} mask={selected} index={selectedIdx} />}
    </div>
  )
}

function MaskEditor({ mask, index }: { mask: LocalMask; index: number }) {
  const doc = useApp((s) => s.doc)
  const updateMask = useApp((s) => s.updateMask)
  const updateMaskPart = useApp((s) => s.updateMaskPart)
  const clearMaskStrokes = useApp((s) => s.clearMaskStrokes)
  const removeMask = useApp((s) => s.removeMask)
  useDepth((s) => s.resultsVersion)

  const showMaskOverlay = useUI((s) => s.showMaskOverlay)
  const setShowMaskOverlay = useUI((s) => s.setShowMaskOverlay)
  const maskBrushTool = useUI((s) => s.maskBrushTool)
  const setMaskBrushTool = useUI((s) => s.setMaskBrushTool)
  const maskBrushSize = useUI((s) => s.maskBrushSize)
  const setMaskBrushSize = useUI((s) => s.setMaskBrushSize)
  const setSelectedMaskId = useUI((s) => s.setSelectedMaskId)

  const hasBgDepth = !!getDepthResult(doc.background?.id)
  const hasChar = !!doc.character
  const rangeEmpty =
    ((mask.range.kind === 'sky' || mask.range.kind === 'depth') && !hasBgDepth) ||
    (mask.range.kind === 'character' && !hasChar)

  return (
    <div className="space-y-3">
      {/* 形状 */}
      <SectionCard
        title={`局部 ${index + 1} · 形状`}
        trailing={
          <Button
            variant="text"
            size="sm"
            onPress={() => {
              removeMask(mask.id)
              setSelectedMaskId(null)
            }}
          >
            删除
          </Button>
        }
      >
        <Segmented
          value={mask.shape}
          options={MASK_SHAPES.map((s) => ({ value: s, label: SHAPE_LABELS[s] }))}
          onChange={(shape) => updateMask(mask.id, { shape })}
          className="w-full justify-between"
        />
        <p className="text-[12px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
          {SHAPE_HINTS[mask.shape]}
        </p>

        {mask.shape === 'ellipse' && (
          <SliderField
            label="椭圆边缘羽化"
            value={mask.ellipse.feather * 100}
            min={0}
            max={100}
            step={1}
            defaultValue={50}
            format={(v) => `${Math.round(v)}%`}
            onChange={(v) => updateMaskPart(mask.id, 'ellipse', { feather: v / 100 })}
          />
        )}

        {mask.shape === 'brush' && (
          <div className="space-y-2.5">
            <Segmented
              value={maskBrushTool}
              options={BRUSH_TOOL_OPTIONS}
              onChange={setMaskBrushTool}
              className="w-full justify-between"
            />
            <SliderField
              label="画笔直径"
              value={maskBrushSize}
              min={4}
              max={400}
              step={2}
              defaultValue={80}
              format={(v) => `${Math.round(v)} px`}
              onChange={setMaskBrushSize}
            />
            <SwitchRow
              label="吸附背景物体边缘"
              checked={mask.snap}
              onChange={(snap) => updateMask(mask.id, { snap })}
            />
            {!hasBrush(mask) && (
              <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
                还没有涂抹笔画，请在画布上绘制作用区域。
              </p>
            )}
            {mask.strokes.length > 0 && (
              <Button variant="outlined" size="sm" className="w-full" onPress={() => clearMaskStrokes(mask.id)}>
                清空画笔笔画（{mask.strokes.length} 笔）
              </Button>
            )}
          </div>
        )}

        {mask.shape !== 'full' && (
          <SwitchRow
            label="反相蒙版"
            checked={mask.invert}
            onChange={(invert) => updateMask(mask.id, { invert })}
          />
        )}

        <SwitchRow
          label="红色高亮预览蒙版范围"
          description="叠加显示当前形状与范围限定共同作用的有效区域"
          checked={showMaskOverlay}
          onChange={setShowMaskOverlay}
        />
      </SectionCard>

      {/* 限定范围 */}
      <SectionCard title="限定范围">
        <SelectField
          label="作用目标范围"
          value={mask.range.kind}
          options={MASK_RANGES.map((k) => ({ value: k, label: RANGE_LABELS[k] }))}
          onChange={(kind) => updateMaskPart(mask.id, 'range', { kind })}
        />

        {rangeEmpty && (
          <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
            {mask.range.kind === 'character' ? '当前尚未导入立绘。' : '背景深度尚未完成，完成后自动生效。'}
          </p>
        )}

        {mask.range.kind === 'depth' && (
          <div className="space-y-2.5">
            <Segmented
              value={mask.range.near ? 'near' : 'far'}
              options={DEPTH_SIDE_OPTIONS}
              onChange={(v) => updateMaskPart(mask.id, 'range', { near: v === 'near' })}
              className="w-full justify-between"
            />
            <SliderField
              label="深度分界位置"
              value={mask.range.depth * 100}
              min={0}
              max={100}
              step={1}
              defaultValue={50}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateMaskPart(mask.id, 'range', { depth: v / 100 })}
            />
            <SliderField
              label="深度过渡宽度"
              value={mask.range.softness * 100}
              min={0}
              max={50}
              step={1}
              defaultValue={10}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateMaskPart(mask.id, 'range', { softness: v / 100 })}
            />
          </div>
        )}

        {mask.range.kind === 'luminance' && (
          <div className="space-y-2.5">
            <SliderField
              label="亮度下限"
              value={mask.range.low * 100}
              min={0}
              max={100}
              step={1}
              defaultValue={0}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateMaskPart(mask.id, 'range', { low: Math.min(v / 100, mask.range.high) })}
            />
            <SliderField
              label="亮度上限"
              value={mask.range.high * 100}
              min={0}
              max={100}
              step={1}
              defaultValue={100}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => updateMaskPart(mask.id, 'range', { high: Math.max(v / 100, mask.range.low) })}
            />
          </div>
        )}
      </SectionCard>

      {/* 局部参数调整 */}
      <SectionCard
        title="局部调色与叠色"
        trailing={
          <Button
            variant="text"
            size="sm"
            onPress={() =>
              updateMaskPart(mask.id, 'adjust', {
                exposure: 0,
                contrast: 0,
                temperature: 0,
                tint: 0,
                saturation: 0,
                opacity: 0,
              })
            }
          >
            复位调整
          </Button>
        }
      >
        <SliderField
          label="曝光（EV）"
          value={mask.adjust.exposure}
          min={-5}
          max={5}
          step={0.05}
          defaultValue={0}
          format={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} EV`}
          onChange={(exposure) => updateMaskPart(mask.id, 'adjust', { exposure })}
        />
        <SliderField
          label="对比度"
          value={mask.adjust.contrast * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateMaskPart(mask.id, 'adjust', { contrast: v / 100 })}
        />
        <SliderField
          label="色温"
          value={mask.adjust.temperature * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateMaskPart(mask.id, 'adjust', { temperature: v / 100 })}
        />
        <SliderField
          label="色调"
          value={mask.adjust.tint * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateMaskPart(mask.id, 'adjust', { tint: v / 100 })}
        />
        <SliderField
          label="饱和度"
          value={mask.adjust.saturation * 100}
          min={-100}
          max={100}
          step={1}
          defaultValue={0}
          format={(v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}`}
          onChange={(v) => updateMaskPart(mask.id, 'adjust', { saturation: v / 100 })}
        />

        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <label className="flex items-center justify-between text-[13px] cursor-pointer">
            <span style={{ color: 'var(--on-surface-variant)' }}>局部叠色</span>
            <input
              type="color"
              value={mask.adjust.color}
              className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
              onChange={(e) => updateMaskPart(mask.id, 'adjust', { color: e.target.value })}
            />
          </label>
          <SelectField
            label="叠色混合模式"
            value={mask.adjust.mode}
            options={BLEND_MODE_OPTIONS}
            onChange={(mode) => updateMaskPart(mask.id, 'adjust', { mode: mode as BlendMode })}
          />
          <SliderField
            label="叠色不透明度"
            value={mask.adjust.opacity * 100}
            min={0}
            max={100}
            step={1}
            defaultValue={0}
            format={(v) => `${Math.round(v)}%`}
            onChange={(v) => updateMaskPart(mask.id, 'adjust', { opacity: v / 100 })}
          />
        </div>
      </SectionCard>
    </div>
  )
}
