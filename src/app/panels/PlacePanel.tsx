/** 「摆放」面板：画布交互工具（变换/接地点/透视/网格变形/深度画笔/遮挡区域）、真实米制空间、立绘深度编辑与物理前景遮挡。 */
import { defaultLayerTransform } from '@/algo/geometry'
import { MAX_REGIONS, type OcclusionMode, type OcclusionStyle } from '@/focus/model'
import { DEPTH_BRUSH_MODES, type DepthBrushMode } from '@/fusion/depthEdit'
import { characterHeight, characterMeters } from '@/fusion/placement'
import {
  gridPoints,
  hasGridWarp,
  hasPerspective,
  IDENTITY_WARP,
  isIdentityWarp,
  isValidWarp,
  resampleGrid,
  UNIT_CORNERS,
  WARP_GRID_SIZES,
  type WarpGridSize,
} from '@/fusion/warp'
import type { CalibrationOverlay } from '@/spatial/camera'
import { cameraCorners, characterHeightMeters } from '@/spatial/character'
import { sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { useDepthBrush } from '@/state/depthEdit'
import { characterInfo, useFusion } from '@/state/fusion'
import { regionColor, useRegionTool, type BrushTool } from '@/state/regions'
import { useApp } from '@/state/store'
import { useUI, type PlaceTool } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'
import { AutoPlacement } from './AutoPlacement'

const PLACE_TOOLS: readonly { value: PlaceTool; label: string }[] = [
  { value: 'transform', label: '变换' },
  { value: 'ground', label: '接地点' },
  { value: 'perspective', label: '透视' },
  { value: 'mesh', label: '网格变形' },
  { value: 'depth', label: '深度画笔' },
  { value: 'region', label: '遮挡区域' },
]

const DEPTH_MODE_LABELS: Record<DepthBrushMode, string> = {
  pull: '拉近',
  push: '推远',
  smooth: '平滑',
  restore: '恢复',
}

const BRUSH_TOOL_OPTIONS: readonly { value: BrushTool; label: string }[] = [
  { value: 'brush', label: '画笔涂抹' },
  { value: 'eraser', label: '橡皮擦除' },
]

const OCCLUSION_MODE_SHORT: Record<OcclusionMode, string> = {
  opaque: '不透明',
  medium: '透明介质',
  water: '水体',
  darken: '变暗',
  multiply: '正片叠底',
  none: '不遮挡',
}

const GRID_OPTIONS = WARP_GRID_SIZES.map((n) => ({ value: String(n), label: `${n}×${n}` }))

const PLACE_GUIDE_OPTIONS: readonly { value: Exclude<CalibrationOverlay, 'none' | 'horizon'>; label: string }[] = [
  { value: 'grid', label: '地面透视网格' },
  { value: 'wallX', label: 'X 竖直墙面网格' },
  { value: 'wallZ', label: 'Z 竖直墙面网格' },
  { value: 'cube', label: '3D 参考方盒' },
]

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
  const setDepthStrokes = useApp((s) => s.setDepthStrokes)
  const patchFusion = useApp((s) => s.patchFusion)
  const patchScene = useApp((s) => s.patchScene)
  const patchFocus = useApp((s) => s.patchFocus)
  const patchOcclusion = useApp((s) => s.patchOcclusion)
  const addRegion = useApp((s) => s.addRegion)
  const updateRegion = useApp((s) => s.updateRegion)
  const removeRegion = useApp((s) => s.removeRegion)
  const clearRegionStrokes = useApp((s) => s.clearRegionStrokes)
  useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)
  useFusion((s) => s.warped)

  const placeTool = useUI((s) => s.placeTool)
  const setPlaceTool = useUI((s) => s.setPlaceTool)
  const showOcclusionMask = useUI((s) => s.showOcclusionMask)
  const setShowOcclusionMask = useUI((s) => s.setShowOcclusionMask)
  const placeShowGuide = useUI((s) => s.placeShowGuide)
  const setPlaceShowGuide = useUI((s) => s.setPlaceShowGuide)
  const notify = useUI((s) => s.notify)

  const depthBrush = useDepthBrush()
  const regionTool = useRegionTool()

  const bgDepth = getDepthResult(doc.background?.id)
  const chDepthReady = !!getDepthResult(doc.character?.id)
  const info = characterInfo(doc)
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)
  const zMeters = doc.background && doc.character ? characterMeters(doc, bgDepth, info?.bbox) : 1.5
  const hMeters =
    doc.background && doc.character
      ? characterHeightMeters(characterHeight(doc, info?.bbox), zMeters, doc.background, doc.scene)
      : 0

  const occ = doc.focus.occlusion
  const regions = occ.regions
  const activeRegionIdx = regions.findIndex((r) => r.id === regionTool.active)
  const activeRegion = activeRegionIdx >= 0 ? regions[activeRegionIdx] : null

  const selectPlaceTool = (tool: PlaceTool) => {
    setPlaceTool(tool)
    if (tool === 'region' && regions.length > 0 && !regionTool.active) {
      regionTool.setActive(regions[0].id)
    }
  }
  const currentGuideKind: Exclude<CalibrationOverlay, 'none' | 'horizon'> =
    doc.scene.guideOverlay === 'wallX' ||
    doc.scene.guideOverlay === 'wallZ' ||
    doc.scene.guideOverlay === 'cube'
      ? doc.scene.guideOverlay
      : 'grid'

  const handleApplyCameraPerspective = () => {
    const corners = cameraCorners(doc, bgDepth, info?.bbox)
    const nextWarp = corners ? { ...doc.charWarp, corners } : null
    if (nextWarp && isValidWarp(nextWarp)) {
      setCharWarp(nextWarp)
      notify('已按当前标定相机姿态应用立绘四角透视')
    } else {
      notify('当前立绘位置或相机视角无法生成有效透视变形', 'warn')
    }
  }

  const handleTogglePlaceGuide = (on: boolean) => {
    setPlaceShowGuide(on)
    if (on && (doc.scene.guideOverlay === 'none' || doc.scene.guideOverlay === 'horizon')) {
      patchScene({ guideOverlay: 'grid' }, false)
    }
  }

  return (
    <div className="space-y-3">
      <AutoPlacement />
      {/* 画布工具 */}
      <SectionCard title="画布摆放工具">
        <div className="grid grid-cols-3 gap-1.5">
          {PLACE_TOOLS.map((t) => {
            const active = placeTool === t.value
            return (
              <button
                key={t.value}
                type="button"
                onClick={() => selectPlaceTool(t.value)}
                className="h-8 rounded-xl text-[12.5px] font-medium cursor-pointer border transition-all"
                style={{
                  background: active ? 'var(--primary-container)' : 'var(--surface-container-high)',
                  color: active ? 'var(--on-primary-container)' : 'var(--on-surface)',
                  borderColor: active ? 'var(--primary)' : 'transparent',
                }}
              >
                {t.label}
              </button>
            )
          })}
        </div>
        <p className="text-[12.5px] m-0" style={{ color: 'var(--on-surface-variant)' }}>
          {placeTool === 'transform' && '直接拖动立绘移动；拖动右下角缩放，拖动顶部圆点旋转。'}
          {placeTool === 'ground' && '点击或拖动立绘脚底接地点，决定采样背景深度与阴影落点。'}
          {placeTool === 'perspective' && '拖动四个角点进行单应透视校正，双击任意角点单独复位。'}
          {placeTool === 'mesh' && '拖动 n×n 曲线网格控制点进行自由形变，双击控制点可单独复位。'}
          {placeTool === 'depth' && '在 2D 伪彩视图或 3D 浮雕上直接涂抹，修正手臂、刘海等局部深度。'}
          {placeTool === 'region' && '在下方新建或点选遮挡区域后，在画布上涂抹并为其单独设置遮挡方式。'}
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
          label={doc.automation.placement ? '改用脚下像素深度' : '自动贴合背景深度'}
          description={doc.automation.placement
            ? '智能摆放会按支撑面确定距离，手动调整保留到下次摆放'
            : '关闭后可手动调节立绘前后距离（米）'}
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
          description={doc.automation.placement ? '智能摆放按目标身高或当前身高缩放' : undefined}
          checked={doc.automation.placement || doc.fusion.autoDepthScale}
          disabled={!doc.character || doc.automation.placement}
          onChange={(autoDepthScale) => patchFusion({ autoDepthScale })}
        />

        <SwitchRow
          label="脚下叠加透视参考形状"
          description="在摆放时同步显示网格或方盒，直观核验立绘透视"
          checked={placeShowGuide}
          disabled={!doc.background}
          onChange={handleTogglePlaceGuide}
        />

        {placeShowGuide && (
          <SelectField
            label="参考形状类型"
            value={currentGuideKind}
            options={PLACE_GUIDE_OPTIONS}
            onChange={(guideOverlay) => patchScene({ guideOverlay }, false)}
          />
        )}

        <Button
          variant="tonal"
          size="sm"
          className="w-full"
          isDisabled={!doc.background || !doc.character}
          onPress={handleApplyCameraPerspective}
        >
          按标定相机一键应用透视
        </Button>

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
              const charTransform = defaultLayerTransform(doc.background, doc.character)
              useApp.getState().update((d) => ({
                ...d, charTransform, charWarp: IDENTITY_WARP, fusion: { ...d.fusion, depthMeters: null, ground: null },
              }))
            }}
          >
            复位摆放
          </Button>
        </div>
      </SectionCard>

      {/* 立绘深度画笔编辑 */}
      <SectionCard
        title="立绘深度画笔"
        trailing={
          <span className="md-chip mono">{doc.charDepthEdit.strokes.length} 笔</span>
        }
      >
        <SwitchRow
          label="启用深度画笔（2D / 3D 浮雕绘制）"
          description="开启后 2D 画布自动显示立绘深度伪彩色，也可切至 3D 直接雕刻"
          checked={placeTool === 'depth'}
          disabled={!doc.character}
          onChange={(on) => selectPlaceTool(on ? 'depth' : 'transform')}
        />
        {placeTool === 'depth' && (
          <div className="space-y-2.5 pt-0.5">
            {!chDepthReady && (
              <p className="text-[11.5px] m-0" style={{ color: 'var(--tertiary)' }}>
                立绘深度模型正在推理中，完成后即可涂抹修正深度。
              </p>
            )}
            <Segmented
              value={depthBrush.mode}
              options={DEPTH_BRUSH_MODES.map((m) => ({ value: m, label: DEPTH_MODE_LABELS[m] }))}
              onChange={depthBrush.setMode}
              className="w-full justify-between"
            />
            <SliderField
              label="画笔直径"
              value={depthBrush.size}
              min={4}
              max={300}
              step={2}
              defaultValue={60}
              format={(v) => `${Math.round(v)} px`}
              onChange={depthBrush.setSize}
            />
            <SliderField
              label="画笔强度"
              value={depthBrush.strength * 100}
              min={1}
              max={100}
              step={1}
              defaultValue={50}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => depthBrush.setStrength(v / 100)}
            />
            <SliderField
              label="边缘硬度"
              value={depthBrush.hardness * 100}
              min={0}
              max={95}
              step={1}
              defaultValue={30}
              format={(v) => `${Math.round(v)}%`}
              onChange={(v) => depthBrush.setHardness(v / 100)}
            />
          </div>
        )}
        <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
          <span>已记录 {doc.charDepthEdit.strokes.length} 笔深度修改</span>
          <Button
            variant="text"
            size="sm"
            isDisabled={doc.charDepthEdit.strokes.length === 0}
            onPress={() => setDepthStrokes([])}
          >
            清空深度修改
          </Button>
        </div>
      </SectionCard>

      {/* 物理前景遮挡 */}
      <SectionCard
        title="物理深度遮挡"
        trailing={
          regions.length > 0 && <span className="md-chip mono">{regions.length}/{MAX_REGIONS} 区域</span>
        }
      >
        <SwitchRow
          label="开启前景遮挡"
          description="比立绘更近的实景物体自动遮挡立绘"
          checked={occ.enabled}
          onChange={(enabled) => patchOcclusion({ enabled })}
        />

        <OcclusionStyleControls
          label={regions.length > 0 ? '区域外默认遮挡方式' : '遮挡方式'}
          style={occ}
          disabled={!occ.enabled}
          onChange={(patch) => patchOcclusion(patch)}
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

        {/* 自定义遮挡区域列表与画笔编辑器 */}
        <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--outline-variant)' }}>
          <div className="flex items-center justify-between text-[12.5px]">
            <span className="font-medium" style={{ color: 'var(--on-surface)' }}>
              自定义遮挡区域
            </span>
            <span className="mono text-[11.5px]" style={{ color: 'var(--on-surface-variant)' }}>
              {regions.length}/{MAX_REGIONS}
            </span>
          </div>

          {regions.length > 0 && (
            <div className="space-y-1.5">
              {regions.map((r, i) => {
                const isEditing = placeTool === 'region' && regionTool.active === r.id
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      if (isEditing) {
                        setPlaceTool('transform')
                      } else {
                        regionTool.setActive(r.id)
                        setPlaceTool('region')
                      }
                    }}
                    className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] cursor-pointer border transition-all"
                    style={{
                      background: isEditing ? 'var(--primary-container)' : 'var(--surface-container-high)',
                      borderColor: isEditing ? 'var(--primary)' : 'transparent',
                    }}
                  >
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ background: regionColor(i) }} />
                    <span
                      className="flex-1 font-medium truncate"
                      style={{ color: isEditing ? 'var(--on-primary-container)' : 'var(--on-surface)' }}
                    >
                      遮挡区域 {i + 1}
                    </span>
                    <span className="text-[11.5px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {r.strokes.length > 0 ? `${OCCLUSION_MODE_SHORT[r.mode]} · ${r.strokes.length}笔` : '待涂抹'}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          <Button
            variant="tonal"
            size="sm"
            className="w-full"
            isDisabled={!doc.background || regions.length >= MAX_REGIONS}
            onPress={() => {
              const id = addRegion()
              if (id) {
                regionTool.setActive(id)
                regionTool.setTool('brush')
                setPlaceTool('region')
              }
            }}
          >
            + 添加自定义遮挡区域
          </Button>

          {activeRegion && placeTool === 'region' && (
            <div
              className="rounded-xl p-3 space-y-2.5 border"
              style={{ background: 'var(--surface-container-high)', borderColor: 'var(--outline-variant)' }}
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full" style={{ background: regionColor(activeRegionIdx) }} />
                  正在涂抹：遮挡区域 {activeRegionIdx + 1}
                </span>
                <Button variant="text" size="sm" onPress={() => setPlaceTool('transform')}>
                  完成
                </Button>
              </div>

              <Segmented
                value={regionTool.tool}
                options={BRUSH_TOOL_OPTIONS}
                onChange={regionTool.setTool}
                className="w-full justify-between"
              />
              <SliderField
                label="区域画笔大小"
                value={regionTool.size}
                min={4}
                max={200}
                step={2}
                defaultValue={40}
                format={(v) => `${Math.round(v)} px`}
                onChange={regionTool.setSize}
              />
              <SwitchRow
                label="吸附背景物体边缘"
                description="自动对齐树丛、玻璃边框或墙体边缘"
                checked={occ.snap}
                onChange={(snap) => patchOcclusion({ snap })}
              />

              <OcclusionStyleControls
                label="该区域遮挡方式"
                style={activeRegion}
                disabled={false}
                onChange={(patch) => updateRegion(activeRegion.id, patch)}
              />

              <div className="flex items-center justify-between pt-1">
                <Button
                  variant="text"
                  size="sm"
                  isDisabled={activeRegion.strokes.length === 0}
                  onPress={() => clearRegionStrokes(activeRegion.id)}
                >
                  清空笔画
                </Button>
                <Button
                  variant="text"
                  size="sm"
                  onPress={() => {
                    removeRegion(activeRegion.id)
                    regionTool.setActive(null)
                    setPlaceTool('transform')
                  }}
                >
                  删除该区域
                </Button>
              </div>
            </div>
          )}
        </div>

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

function OcclusionStyleControls({
  label,
  style,
  disabled,
  onChange,
}: {
  label: string
  style: OcclusionStyle
  disabled: boolean
  onChange: (patch: Partial<OcclusionStyle>) => void
}) {
  const isMediumOrWater = style.mode === 'medium' || style.mode === 'water'
  return (
    <div className="space-y-2.5">
      <SelectField
        label={label}
        value={style.mode}
        options={OCCLUSION_OPTIONS}
        disabled={disabled}
        onChange={(mode) => onChange({ mode })}
      />
      {isMediumOrWater && (
        <div className="space-y-2.5 pl-2.5 border-l" style={{ borderColor: 'var(--outline-variant)' }}>
          <SliderField
            label="清澈度"
            value={style.clarity}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0.6}
            disabled={disabled}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(clarity) => onChange({ clarity })}
          />
          <SliderField
            label="浑浊衰减"
            value={style.density}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0.3}
            disabled={disabled}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(density) => onChange({ density })}
          />
          <SliderField
            label="表面纹理细节"
            value={style.detail}
            min={0}
            max={1}
            step={0.02}
            defaultValue={0.3}
            disabled={disabled}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(detail) => onChange({ detail })}
          />
          {style.mode === 'water' && (
            <>
              <SliderField
                label="水线高光"
                value={style.highlight}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.3}
                disabled={disabled}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(highlight) => onChange({ highlight })}
              />
              <SliderField
                label="水面波纹折射"
                value={style.ripple}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.2}
                disabled={disabled}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(ripple) => onChange({ ripple })}
              />
              <SliderField
                label="水面倒影强度"
                value={style.reflection}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.4}
                disabled={disabled}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(reflection) => onChange({ reflection })}
              />
              {style.reflection > 0 && (
                <>
                  <SliderField
                    label="倒影模糊"
                    value={style.reflectionBlur}
                    min={0}
                    max={1}
                    step={0.02}
                    defaultValue={0.3}
                    disabled={disabled}
                    format={(v) => `${Math.round(v * 100)}%`}
                    onChange={(reflectionBlur) => onChange({ reflectionBlur })}
                  />
                  <SliderField
                    label="倒影波纹扭曲"
                    value={style.reflectionRipple}
                    min={0}
                    max={1}
                    step={0.02}
                    defaultValue={0.3}
                    disabled={disabled}
                    format={(v) => `${Math.round(v * 100)}%`}
                    onChange={(reflectionRipple) => onChange({ reflectionRipple })}
                  />
                  <label className="flex items-center justify-between text-[13px] cursor-pointer">
                    <span style={{ color: 'var(--on-surface-variant)' }}>倒影水体滤色</span>
                    <input
                      type="color"
                      value={style.waterColor}
                      disabled={disabled}
                      className="w-8 h-7 rounded border-0 bg-transparent cursor-pointer"
                      onChange={(e) => onChange({ waterColor: e.target.value })}
                    />
                  </label>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
