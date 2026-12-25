/** 「摆放」面板：画布交互工具（变换/接地点/四角透视变形）、真实米制距离与身高、自动透视缩放与物理深度遮挡。 */
import { defaultLayerTransform } from '@/algo/geometry'
import type { OcclusionMode } from '@/focus/model'
import { characterHeight, characterMeters } from '@/fusion/placement'
import {
  gridPoints,
  hasGridWarp,
  hasPerspective,
  IDENTITY_WARP,
  isIdentityWarp,
  resampleGrid,
  UNIT_CORNERS,
  WARP_GRID_SIZES,
  type WarpGridSize,
} from '@/fusion/warp'
import { characterHeightMeters } from '@/spatial/character'
import { sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo, useFusion } from '@/state/fusion'
import { useApp } from '@/state/store'
import { useUI, type PlaceTool } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const PLACE_TOOLS: readonly { value: PlaceTool; label: string }[] = [
  { value: 'transform', label: '变换' },
  { value: 'ground', label: '接地点' },
  { value: 'perspective', label: '透视' },
  { value: 'mesh', label: '网格变形' },
]

const GRID_OPTIONS = WARP_GRID_SIZES.map((n) => ({ value: String(n), label: `${n}×${n}` }))

const OCCLUSION_OPTIONS: readonly { value: OcclusionMode; label: string }[] = [
  { value: 'opaque', label: '不透明实景遮挡' },
  { value: 'medium', label: '半透明介质（玻璃/薄雾）' },
  { value: 'water', label: '水体（折射 + 倒影）' },
  { value: 'darken', label: '变暗混合' },
  { value: 'multiply', label: '正片叠底' },
  { value: 'none', label: '仅区域内遮挡' },
]

export function PlacePanel() {
  const doc = useApp((s) => s.doc)
  const setCharTransform = useApp((s) => s.setCharTransform)
  const setCharWarp = useApp((s) => s.setCharWarp)
  const patchFusion = useApp((s) => s.patchFusion)
  const patchFocus = useApp((s) => s.patchFocus)
  const patchOcclusion = useApp((s) => s.patchOcclusion)
  useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)
  useFusion((s) => s.warped)

  const placeTool = useUI((s) => s.placeTool)
  const setPlaceTool = useUI((s) => s.setPlaceTool)
  const showOcclusionMask = useUI((s) => s.showOcclusionMask)
  const setShowOcclusionMask = useUI((s) => s.setShowOcclusionMask)

  const bgDepth = getDepthResult(doc.background?.id)
  const info = characterInfo(doc)
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)
  const zMeters = doc.background && doc.character ? characterMeters(doc, bgDepth, info?.bbox) : 1.5
  const hMeters =
    doc.background && doc.character
      ? characterHeightMeters(characterHeight(doc, info?.bbox), zMeters, doc.background, doc.scene)
      : 0

  const occ = doc.focus.occlusion
  const isMediumOrWater = occ.mode === 'medium' || occ.mode === 'water'

  return (
    <div className="space-y-3">
      {/* 画布工具 */}
      <SectionCard title="画布摆放工具">
        <Segmented value={placeTool} options={PLACE_TOOLS} onChange={setPlaceTool} className="w-full justify-between" />
        <p className="text-[12.5px] m-0" style={{ color: 'var(--on-surface-variant)' }}>
          {placeTool === 'transform' && '直接拖动立绘移动；拖动右下角缩放，拖动顶部圆点旋转。'}
          {placeTool === 'ground' && '点击或拖动立绘脚底接地点，决定采样背景深度与阴影落点。'}
          {placeTool === 'perspective' && '拖动四个角点进行单应透视校正，双击任意角点单独复位。'}
          {placeTool === 'mesh' && '拖动 n×n 曲线网格控制点进行自由形变，双击控制点可单独复位。'}
        </p>

        {placeTool === 'ground' && doc.fusion.ground && (
          <Button variant="outlined" size="sm" onPress={() => patchFusion({ ground: null })}>
            恢复自动接地点（脚底中点）
          </Button>
        )}

        {placeTool === 'perspective' && hasPerspective(doc.charWarp) && (
          <Button
            variant="outlined"
            size="sm"
            onPress={() => setCharWarp({ ...doc.charWarp, corners: UNIT_CORNERS.map((c) => ({ ...c })) })}
          >
            复位四角透视
          </Button>
        )}

        {placeTool === 'mesh' && (
          <div className="space-y-2.5 pt-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                网格密度
              </span>
              <Segmented
                value={String(doc.charWarp.grid)}
                options={GRID_OPTIONS}
                onChange={(v) => setCharWarp(resampleGrid(doc.charWarp, Number(v) as WarpGridSize))}
              />
            </div>
            {hasGridWarp(doc.charWarp) && (
              <Button
                variant="outlined"
                size="sm"
                className="w-full"
                onPress={() => setCharWarp({ ...doc.charWarp, points: gridPoints(doc.charWarp.grid) })}
              >
                复位网格变形
              </Button>
            )}
          </div>
        )}

        {(placeTool === 'perspective' || placeTool === 'mesh') && !isIdentityWarp(doc.charWarp) && (
          <Button variant="text" size="sm" onPress={() => setCharWarp(IDENTITY_WARP)}>
            重置全部变形
          </Button>
        )}
      </SectionCard>

      {/* 立绘物理位置 */}
      <SectionCard
        title="立绘物理空间"
        trailing={
          doc.character && (
            <span className="md-chip mono">
              {zMeters.toFixed(2)} m · 高 {hMeters.toFixed(2)} m
            </span>
          )
        }
      >
        <SwitchRow
          label="自动贴合背景深度"
          description="关闭后可手动调节立绘前后距离（米）"
          checked={doc.fusion.depthMeters === null}
          disabled={!doc.character}
          onChange={(auto) => patchFusion({ depthMeters: auto ? null : Number(zMeters.toFixed(2)) })}
        />

        <SliderField
          label="前后距离（米）"
          value={zMeters}
          min={Math.max(0.2, Number((range.min * 0.7).toFixed(2)))}
          max={Math.min(40, Number((range.max * 1.4).toFixed(2)))}
          step={0.01}
          disabled={!doc.character}
          format={(v) => `${v.toFixed(2)} m`}
          onChange={(v) => patchFusion({ depthMeters: v })}
        />

        <SliderField
          label="立绘缩放"
          value={doc.charTransform.scale}
          min={0.05}
          max={3.5}
          step={0.01}
          defaultValue={1}
          disabled={!doc.character}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(scale) => setCharTransform({ scale })}
        />

        <SliderField
          label="旋转角度"
          value={(doc.charTransform.rotation * 180) / Math.PI}
          min={-60}
          max={60}
          step={0.5}
          defaultValue={0}
          disabled={!doc.character}
          format={(v) => `${v.toFixed(1)}°`}
          onChange={(deg) => setCharTransform({ rotation: (deg * Math.PI) / 180 })}
        />

        <SliderField
          label="立绘立体厚度（相对身高）"
          value={doc.focus.thickness}
          min={0}
          max={0.5}
          step={0.01}
          defaultValue={0.15}
          disabled={!doc.character}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(thickness) => patchFocus({ thickness })}
        />

        <SwitchRow
          label="拖动时按真实深度自动透视缩放"
          checked={doc.fusion.autoDepthScale}
          disabled={!doc.character}
          onChange={(autoDepthScale) => patchFusion({ autoDepthScale })}
        />

        <div className="grid grid-cols-2 gap-2 pt-0.5">
          <label className="space-y-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>水平位置 X (px)</span>
            <input
              type="number"
              step={1}
              disabled={!doc.character}
              value={Math.round(doc.charTransform.x)}
              onChange={(e) => {
                const v = Number(e.target.value)
                if (Number.isFinite(v)) setCharTransform({ x: v })
              }}
              className="w-full h-8 px-2.5 rounded-lg mono text-[13px] outline-none"
              style={{
                background: 'var(--surface-container-high)',
                color: 'var(--on-surface)',
                border: '1px solid var(--outline-variant)',
              }}
            />
          </label>
          <label className="space-y-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>垂直位置 Y (px)</span>
            <input
              type="number"
              step={1}
              disabled={!doc.character}
              value={Math.round(doc.charTransform.y)}
              onChange={(e) => {
                const v = Number(e.target.value)
                if (Number.isFinite(v)) setCharTransform({ y: v })
              }}
              className="w-full h-8 px-2.5 rounded-lg mono text-[13px] outline-none"
              style={{
                background: 'var(--surface-container-high)',
                color: 'var(--on-surface)',
                border: '1px solid var(--outline-variant)',
              }}
            />
          </label>
        </div>

        <div className="flex gap-2 pt-1">
          <Button
            variant="outlined"
            size="sm"
            className="flex-1"
            isDisabled={!doc.character}
            onPress={() => setCharTransform({ flipX: !doc.charTransform.flipX })}
          >
            {doc.charTransform.flipX ? '已水平翻转' : '水平翻转'}
          </Button>
          <Button
            variant="outlined"
            size="sm"
            className="flex-1"
            isDisabled={!doc.background || !doc.character}
            onPress={() => {
              if (!doc.background || !doc.character) return
              setCharTransform(defaultLayerTransform(doc.background, doc.character))
              setCharWarp(IDENTITY_WARP)
              patchFusion({ depthMeters: null, ground: null })
            }}
          >
            复位摆放
          </Button>
        </div>
      </SectionCard>

      {/* 物理前景遮挡 */}
      <SectionCard title="物理深度遮挡">
        <SwitchRow
          label="开启前景遮挡"
          description="比立绘更近的实景物体自动遮挡立绘"
          checked={occ.enabled}
          onChange={(enabled) => patchOcclusion({ enabled })}
        />

        <SelectField
          label="遮挡方式"
          value={occ.mode}
          options={OCCLUSION_OPTIONS}
          disabled={!occ.enabled}
          onChange={(mode) => patchOcclusion({ mode })}
        />

        <SliderField
          label="遮挡容差（米）"
          value={occ.toleranceMeters}
          min={0}
          max={0.5}
          step={0.005}
          defaultValue={0.05}
          disabled={!occ.enabled}
          format={(v) => `${v.toFixed(2)} m`}
          onChange={(toleranceMeters) => patchOcclusion({ toleranceMeters })}
        />

        <SliderField
          label="边缘柔和过渡（米）"
          value={occ.softnessMeters}
          min={0.01}
          max={0.3}
          step={0.005}
          defaultValue={0.04}
          disabled={!occ.enabled}
          format={(v) => `${v.toFixed(2)} m`}
          onChange={(softnessMeters) => patchOcclusion({ softnessMeters })}
        />

        {isMediumOrWater && (
          <div className="space-y-3 pt-2 border-t" style={{ borderColor: 'var(--outline-variant)' }}>
            <SliderField
              label="清澈度"
              value={occ.clarity}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0.6}
              disabled={!occ.enabled}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(clarity) => patchOcclusion({ clarity })}
            />
            <SliderField
              label="浑浊衰减"
              value={occ.density}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0.3}
              disabled={!occ.enabled}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(density) => patchOcclusion({ density })}
            />
            <SliderField
              label="表面纹理细节"
              value={occ.detail}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0.3}
              disabled={!occ.enabled}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={(detail) => patchOcclusion({ detail })}
            />
            {occ.mode === 'water' && (
              <>
                <SliderField
                  label="水线高光"
                  value={occ.highlight}
                  min={0}
                  max={1}
                  step={0.02}
                  defaultValue={0.3}
                  disabled={!occ.enabled}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onChange={(highlight) => patchOcclusion({ highlight })}
                />
                <SliderField
                  label="水面波纹折射"
                  value={occ.ripple}
                  min={0}
                  max={1}
                  step={0.02}
                  defaultValue={0.2}
                  disabled={!occ.enabled}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onChange={(ripple) => patchOcclusion({ ripple })}
                />
                <SliderField
                  label="水面倒影强度"
                  value={occ.reflection}
                  min={0}
                  max={1}
                  step={0.02}
                  defaultValue={0.4}
                  disabled={!occ.enabled}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onChange={(reflection) => patchOcclusion({ reflection })}
                />
                {occ.reflection > 0 && (
                  <>
                    <SliderField
                      label="倒影模糊"
                      value={occ.reflectionBlur}
                      min={0}
                      max={1}
                      step={0.02}
                      defaultValue={0.3}
                      disabled={!occ.enabled}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onChange={(reflectionBlur) => patchOcclusion({ reflectionBlur })}
                    />
                    <SliderField
                      label="倒影波纹扭曲"
                      value={occ.reflectionRipple}
                      min={0}
                      max={1}
                      step={0.02}
                      defaultValue={0.3}
                      disabled={!occ.enabled}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onChange={(reflectionRipple) => patchOcclusion({ reflectionRipple })}
                    />
                    <label className="flex items-center justify-between text-[13px] cursor-pointer">
                      <span style={{ color: 'var(--on-surface-variant)' }}>倒影水体滤色</span>
                      <input
                        type="color"
                        value={occ.waterColor}
                        disabled={!occ.enabled}
                        className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
                        onChange={(e) => patchOcclusion({ waterColor: e.target.value })}
                      />
                    </label>
                  </>
                )}
              </>
            )}
          </div>
        )}

        <SwitchRow
          label="高亮预览遮挡遮罩"
          checked={showOcclusionMask}
          disabled={!occ.enabled}
          onChange={setShowOcclusionMask}
        />
      </SectionCard>
    </div>
  )
}
