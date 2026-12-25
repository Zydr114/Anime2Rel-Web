/**
 * 「场景」面板：
 * - 素材管理（背景/立绘 + EXIF 35mm 焦距显示）与 MoGe-2 真实米制深度状态；
 * - 三层渐进式相机标定：
 *   P0 自动（EXIF 焦距 + MoGe-2 水平/墙面联合重力姿态估计 + 米制尺度修正 scaleFactor）；
 *   P1 画布交互（可拖地平线 + 3D 透视参考网格/立方体验证 + 局部斜坡法线）；
 *   P2 轻量 fSpy 消失点标定（2 组正交平行线或锁定焦距解姿态 + 焦距反哺重拟合 MoGe-2 点云 shift）。
 */
import { pickFiles } from '@/app/importer'
import { flushAutosave, pickProjectFile, saveProjectFile } from '@/app/project'
import { reestimate, refitBackgroundFocal } from '@/depth/service'
import { characterHeight, characterMeters } from '@/fusion/placement'
import {
  defaultVanishingLines,
  GUIDE_SCALE_RANGE,
  measureScaleRuler,
  solveVanishingLines,
  type VanishingError,
} from '@/spatial/calibration'
import {
  estimateGravityPose,
  FOV_RANGE,
  PITCH_RANGE,
  ROLL_RANGE,
  type CalibrationMethod,
  type CalibrationOverlay,
  type FovSource,
  type LineSecondAxis,
  type ScaleRuler,
} from '@/spatial/camera'
import { characterHeightMeters } from '@/spatial/character'
import { clampScaleFactor, SCALE_FACTOR_RANGE, sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo, useFusion } from '@/state/fusion'
import { useApp } from '@/state/store'
import { useUI, type ViewportMode } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const METHOD_OPTIONS: readonly { value: CalibrationMethod; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'horizon', label: '地平线' },
  { value: 'lines', label: '消失点' },
  { value: 'ruler', label: '标尺' },
]

const OVERLAY_OPTIONS: readonly { value: CalibrationOverlay; label: string }[] = [
  { value: 'none', label: '关闭' },
  { value: 'horizon', label: '地平线' },
  { value: 'grid', label: '地面透视网格' },
  { value: 'wallX', label: 'X 竖直墙面网格' },
  { value: 'wallZ', label: 'Z 竖直墙面网格' },
  { value: 'cube', label: '3D 参考方盒' },
]

const SECOND_AXIS_OPTIONS: readonly { value: LineSecondAxis; label: string }[] = [
  { value: 'horizontal', label: '水平 X + 水平 Z' },
  { value: 'vertical', label: '水平 X + 竖直 Y' },
]

const FOV_SOURCE_LABEL: Record<FovSource, string> = {
  default: '默认',
  exif: 'EXIF',
  moge: 'MoGe-2',
  vanishing: 'fSpy',
  manual: '手动',
}

const VP_ERROR_TEXT: Record<VanishingError, string> = {
  'parallel-first': '红线近乎平行，请让两条边沿同一方向向远处汇聚（或勾选「锁定焦距」）',
  'parallel-second': '蓝/绿线近乎平行，请让两条边有汇聚趋势（或勾选「锁定焦距」）',
  'not-orthogonal': '两组线不满足正交几何约束，请分别对齐互相垂直的两组建筑边缘',
  'out-of-range': '求解出的视场角或倾角超出合理范围，请微调端点位置',
}

const RULER_PRESETS = [
  { label: '桌高 0.75m', meters: 0.75 },
  { label: '人高 1.65m', meters: 1.65 },
  { label: '门高 2.0m', meters: 2.0 },
  { label: '层高 3.0m', meters: 3.0 },
] as const

const DEBUG_VIEW_OPTIONS: readonly { value: Exclude<ViewportMode, 'view3d'>; label: string }[] = [
  { value: 'composite', label: '合成' },
  { value: 'depth', label: '深度' },
  { value: 'normal', label: '法线' },
  { value: 'sky', label: '天空' },
  { value: 'focus', label: '对焦' },
]

function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`
}

const DEFAULT_RULER: ScaleRuler = {
  a: { x: 0.45, y: 0.35 },
  b: { x: 0.45, y: 0.78 },
  meters: 2.0,
}

export function ScenePanel() {
  const doc = useApp((s) => s.doc)
  const patchScene = useApp((s) => s.patchScene)
  const depthModel = useDepth((s) => s.model)
  const jobs = useDepth((s) => s.jobs)
  const settings = useDepth((s) => s.settings)
  useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)

  const notify = useUI((s) => s.notify)
  const viewMode = useUI((s) => s.viewMode)
  const setViewMode = useUI((s) => s.setViewMode)
  const debugOverlay = useUI((s) => s.debugOverlay)
  const setDebugOverlay = useUI((s) => s.setDebugOverlay)
  const debugEdgeAlign = useUI((s) => s.debugEdgeAlign)
  const setDebugEdgeAlign = useUI((s) => s.setDebugEdgeAlign)
  const guideScale = useUI((s) => s.guideScale)
  const setGuideScale = useUI((s) => s.setGuideScale)
  const guideDim = useUI((s) => s.guideDim)
  const setGuideDim = useUI((s) => s.setGuideDim)

  const bg = doc.background
  const bgDepth = getDepthResult(bg?.id)
  const bgJob = bg ? jobs[bg.id] : undefined
  const chJob = doc.character ? jobs[doc.character.id] : undefined
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)
  const info = characterInfo(doc)

  const currentCharHeightM =
    bg && doc.character
      ? characterHeightMeters(
          characterHeight(doc, info?.bbox),
          characterMeters(doc, bgDepth, info?.bbox),
          bg,
          doc.scene,
        )
      : null

  const activeLines = doc.scene.lines ?? defaultVanishingLines(doc.scene, 'horizontal', doc.scene.fovSource === 'exif')
  const vpSolution = bg && doc.scene.calibrationMethod === 'lines' ? solveVanishingLines(activeLines, bg, doc.scene.fovDeg) : null

  const activeRuler = doc.scene.ruler ?? DEFAULT_RULER
  const rulerMeasure = bg && doc.scene.calibrationMethod === 'ruler' ? measureScaleRuler(activeRuler, bgDepth, bg, doc.scene) : null

  const handleSelectMethod = (method: CalibrationMethod) => {
    const patch: Partial<typeof doc.scene> = { calibrationMethod: method }
    if (method === 'lines' && !doc.scene.lines) {
      patch.lines = defaultVanishingLines(doc.scene, 'horizontal', doc.scene.fovSource === 'exif')
    } else if (method === 'ruler' && !doc.scene.ruler) {
      patch.ruler = { ...DEFAULT_RULER }
    }
    patchScene(patch)
  }

  const handleAutoCalibrate = async () => {
    if (!bgDepth) {
      notify('背景深度尚未完成，请稍候再试', 'warn')
      return
    }
    const patch: Partial<typeof doc.scene> = { fovAuto: true, poseAuto: true }
    let nextFov = doc.scene.fovDeg
    if (bg?.exifFovDeg && Number.isFinite(bg.exifFovDeg)) {
      nextFov = bg.exifFovDeg
      patch.fovDeg = nextFov
      patch.fovSource = 'exif'
    } else if (bgDepth.predictedFovDeg && Number.isFinite(bgDepth.predictedFovDeg)) {
      nextFov = Math.round(bgDepth.predictedFovDeg * 10) / 10
      patch.fovDeg = nextFov
      patch.fovSource = 'moge'
    }
    const est = estimateGravityPose(bgDepth)
    if (est.confidence > 0.12) {
      patch.pitch = est.pitch
      patch.roll = est.roll
    }
    patchScene(patch)
    const srcText =
      est.source === 'hybrid'
        ? '地面+墙面联合'
        : est.source === 'walls'
          ? '竖直墙面正交'
          : est.source === 'floor'
            ? '水平面法线'
            : '水平默认'
    notify(
      `自动标定完成（${FOV_SOURCE_LABEL[patch.fovSource ?? doc.scene.fovSource]} + ${srcText}）：FOV ${nextFov.toFixed(1)}° · 俯仰 ${(((patch.pitch ?? doc.scene.pitch) * 180) / Math.PI).toFixed(1)}°`,
    )
    if (patch.fovSource === 'exif') {
      await refitBackgroundFocal(nextFov)
    }
  }

  const handleApplyExif = async () => {
    if (!bg?.exifFovDeg) return
    patchScene({ fovDeg: bg.exifFovDeg, fovAuto: true, fovSource: 'exif' })
    const ok = await refitBackgroundFocal(bg.exifFovDeg)
    notify(ok ? `已采用 EXIF ${bg.exifFocal35mm}mm 焦距并重拟合点云深度` : `已采用 EXIF ${bg.exifFocal35mm}mm 焦距`)
  }

  const handleRefitFocal = async () => {
    const ok = await refitBackgroundFocal(doc.scene.fovDeg)
    notify(
      ok ? `已用 FOV ${doc.scene.fovDeg.toFixed(1)}° 重拟合 MoGe-2 点云深度` : '当前模型不支持或未缓存背景点云',
      ok ? 'info' : 'warn',
    )
  }

  const handleSwitchSecondAxis = (secondAxis: LineSecondAxis) => {
    const next = defaultVanishingLines(doc.scene, secondAxis, activeLines.lockFov)
    const sol = bg ? solveVanishingLines(next, bg, doc.scene.fovDeg) : null
    if (sol?.ok) {
      patchScene({
        lines: next,
        pitch: sol.pitch,
        roll: sol.roll,
        yaw: sol.yaw,
        poseAuto: false,
        ...(next.lockFov ? {} : { fovDeg: sol.fovDeg, fovAuto: false, fovSource: 'vanishing' as const }),
      })
    } else {
      patchScene({ lines: next })
    }
  }

  const handleToggleLockFov = (lockFov: boolean) => {
    const next = { ...activeLines, lockFov }
    const sol = bg ? solveVanishingLines(next, bg, doc.scene.fovDeg) : null
    if (sol?.ok) {
      patchScene({
        lines: next,
        pitch: sol.pitch,
        roll: sol.roll,
        yaw: sol.yaw,
        poseAuto: false,
        ...(lockFov ? {} : { fovDeg: sol.fovDeg, fovAuto: false, fovSource: 'vanishing' as const }),
      })
    } else {
      patchScene({ lines: next })
    }
  }

  const handleAnchorCharHeight = (targetMeters: number) => {
    if (!currentCharHeightM || currentCharHeightM < 0.05) {
      notify('请先在画面中确认立绘已加载', 'warn')
      return
    }
    const nextFactor = clampScaleFactor(doc.scene.scaleFactor * (targetMeters / currentCharHeightM))
    patchScene({ scaleFactor: Number(nextFactor.toFixed(3)) })
    notify(`已按立绘身高 ${targetMeters.toFixed(2)} m 校准全局尺度（${nextFactor.toFixed(2)}×）`)
  }

  const depthStatus = (() => {
    if (depthModel.state === 'loading') {
      const pct = depthModel.total > 0 ? `${Math.round((depthModel.loaded / depthModel.total) * 100)}%` : '…'
      return `${depthModel.phase === 'model' ? '下载/读取权重' : '初始化运行时'} ${pct}`
    }
    if (depthModel.state === 'error') return `模型加载失败：${depthModel.message}`
    if (bgJob?.state === 'running' || bgJob?.state === 'queued') return '正在推理背景真实米制深度…'
    if (bgJob?.state === 'done' && bgDepth) {
      return `${settings.modelId} (${bgDepth.device.toUpperCase()}) · ${Math.round(bgJob.timings.inference)} ms`
    }
    return '就绪（导入照片后自动运行深度估计）'
  })()

  return (
    <div className="space-y-3">
      {/* 素材管理 */}
      <SectionCard
        title="素材管理"
        trailing={
          bg && (
            <Button variant="text" size="sm" onPress={() => reestimate()}>
              重算深度
            </Button>
          )
        }
      >
        <div className="grid grid-cols-2 gap-2.5">
          <Button variant={bg ? 'tonal' : 'filled'} onPress={() => pickFiles('background')}>
            {bg ? '更换背景' : '导入背景'}
          </Button>
          <Button variant={doc.character ? 'tonal' : 'outlined'} onPress={() => pickFiles('character')}>
            {doc.character ? '更换立绘' : '导入立绘'}
          </Button>
        </div>

        <div className="space-y-1.5 text-[13px] pt-1" style={{ color: 'var(--on-surface-variant)' }}>
          <div className="flex justify-between gap-2">
            <span className="truncate">背景：{bg?.name ?? '未导入'}</span>
            {bg && (
              <span className="mono shrink-0">
                {bg.sourceWidth}×{bg.sourceHeight}
              </span>
            )}
          </div>
          <div className="flex justify-between gap-2">
            <span className="truncate">立绘：{doc.character?.name ?? '未导入'}</span>
            {doc.character && (
              <span className="mono shrink-0">
                {doc.character.width}×{doc.character.height}
              </span>
            )}
          </div>
          {bg?.exifFocal35mm && (
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span style={{ color: 'var(--primary)' }}>
                EXIF 等效焦距：{bg.exifFocal35mm} mm（{bg.exifFovDeg?.toFixed(1)}°）
              </span>
              {doc.scene.fovSource !== 'exif' && (
                <Button variant="text" size="sm" onPress={() => void handleApplyExif()}>
                  采用 EXIF
                </Button>
              )}
            </div>
          )}
        </div>

        <div
          className="rounded-xl px-3 py-2 text-[12.5px] space-y-1.5"
          style={{ background: 'var(--surface-container-high)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                style={{
                  background:
                    depthModel.state === 'error' ? 'var(--error)' : bgJob?.state === 'done' ? '#4ade80' : 'var(--primary)',
                }}
              />
              <span className="truncate">{depthStatus}</span>
            </div>
            {bgDepth && (
              <span className="mono shrink-0 text-[12px]" style={{ color: 'var(--primary)' }}>
                {range.min.toFixed(2)}–{range.max.toFixed(2)} m
              </span>
            )}
          </div>
          {(bgJob || chJob || depthModel.state === 'ready') && (
            <div className="space-y-0.5 text-[11.5px] pt-1 border-t" style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface-variant)' }}>
              {bgJob && (
                <div className="flex justify-between gap-2">
                  <span>背景深度</span>
                  <span className="mono">
                    {bgJob.state === 'done'
                      ? `推理 ${formatMs(bgJob.timings.inference)} · 前后处理 ${formatMs(bgJob.timings.prepare + bgJob.timings.post)}`
                      : bgJob.state === 'error'
                        ? bgJob.message
                        : '计算中…'}
                  </span>
                </div>
              )}
              {chJob && (
                <div className="flex justify-between gap-2">
                  <span>立绘深度</span>
                  <span className="mono">
                    {chJob.state === 'done'
                      ? `推理 ${formatMs(chJob.timings.inference)} · 前后处理 ${formatMs(chJob.timings.prepare + chJob.timings.post)}`
                      : chJob.state === 'error'
                        ? chJob.message
                        : '计算中…'}
                  </span>
                </div>
              )}
              {depthModel.state === 'ready' && depthModel.info.device === 'wasm' && (
                <div className="flex justify-between gap-2">
                  <span>WASM 线程数</span>
                  <span className="mono">{depthModel.info.threads}</span>
                </div>
              )}
              {depthModel.state === 'ready' && depthModel.info.failures.length > 0 && (
                <div className="text-[11px] pt-0.5" style={{ color: 'var(--tertiary)' }}>
                  已自动回退：{depthModel.info.failures.map((f) => `${f.attempt.device}/${f.attempt.precision} (${f.message})`).join('；')}
                </div>
              )}
              {depthModel.state === 'error' && depthModel.failures.length > 0 && (
                <div className="text-[11px] pt-0.5" style={{ color: 'var(--error)' }}>
                  尝试失败：{depthModel.failures.map((f) => `${f.attempt.device}/${f.attempt.precision}: ${f.message}`).join('；')}
                </div>
              )}
            </div>
          )}
        </div>
      </SectionCard>

      {/* 调试视图控制 */}
      <SectionCard title="调试视图">
        <Segmented
          value={viewMode === 'view3d' ? 'composite' : viewMode}
          options={DEBUG_VIEW_OPTIONS}
          onChange={setViewMode}
          className="w-full justify-between"
        />
        <SliderField
          label="调试视图叠加不透明度"
          value={debugOverlay * 100}
          min={0}
          max={100}
          step={1}
          defaultValue={100}
          disabled={viewMode === 'composite' || viewMode === 'view3d'}
          format={(v) => `${Math.round(v)}%`}
          onChange={(v) => setDebugOverlay(v / 100)}
        />
        <SwitchRow
          label="边缘对齐深度（引导滤波）"
          description="关闭可对比模型原始输出的低分辨率深度边缘"
          checked={debugEdgeAlign}
          onChange={setDebugEdgeAlign}
        />
      </SectionCard>

      {/* 三层相机标定（P0 自动 + P1 直观地平线/透视验证 + P2 fSpy 消失点） */}
      <SectionCard
        title="相机透视标定"
        trailing={
          <span className="md-chip mono">
            {FOV_SOURCE_LABEL[doc.scene.fovSource]} · {doc.scene.fovDeg.toFixed(1)}°
          </span>
        }
      >
        <Segmented value={doc.scene.calibrationMethod} options={METHOD_OPTIONS} onChange={handleSelectMethod} className="w-full justify-between" />

        <div className="space-y-2 pt-0.5">
          <SelectField
            label="透视参考形状"
            value={doc.scene.guideOverlay}
            options={OVERLAY_OPTIONS}
            onChange={(guideOverlay) => patchScene({ guideOverlay })}
          />
          {doc.scene.guideOverlay !== 'none' && doc.scene.guideOverlay !== 'horizon' && (
            <>
              <SliderField
                label="参考形状大小倍率"
                value={guideScale}
                min={GUIDE_SCALE_RANGE[0]}
                max={GUIDE_SCALE_RANGE[1]}
                step={0.05}
                defaultValue={1}
                format={(v) => `${v.toFixed(2)}×`}
                onChange={setGuideScale}
              />
              <p className="text-[11.5px] m-0" style={{ color: 'var(--primary)' }}>
                提示：在画布内可直接拖动网格/方盒原点贴合任意表面，拖动旋转点调整偏航。
              </p>
            </>
          )}
          <SwitchRow
            label="压暗背景便于观察参考线"
            checked={guideDim}
            disabled={doc.scene.guideOverlay === 'none' && doc.scene.calibrationMethod === 'auto'}
            onChange={setGuideDim}
          />
        </div>

        {/* 模式专属提示与操作 */}
        {doc.scene.calibrationMethod === 'auto' && (
          <div className="flex gap-2">
            <Button variant="filled" size="sm" className="flex-1" isDisabled={!bgDepth} onPress={() => void handleAutoCalibrate()}>
              自动标定
            </Button>
            <Button variant="outlined" size="sm" onPress={() => patchScene({ pitch: 0, roll: 0, yaw: 0, poseAuto: false })}>
              水平归零
            </Button>
          </div>
        )}

        {doc.scene.calibrationMethod === 'horizon' && (
          <div className="rounded-xl px-3 py-2 text-[12px] leading-relaxed" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
            在画面中直接<strong style={{ color: 'var(--on-surface)' }}>上下拖动地平线中心</strong>调整俯仰，拖动<strong style={{ color: 'var(--on-surface)' }}>左右圆点</strong>旋转水平倾角，配合透视网格核验地面贴合度。
          </div>
        )}

        {doc.scene.calibrationMethod === 'lines' && (
          <div className="space-y-2.5 rounded-xl p-2.5" style={{ background: 'var(--surface-container-high)' }}>
            <Segmented
              value={activeLines.secondAxis}
              options={SECOND_AXIS_OPTIONS}
              onChange={handleSwitchSecondAxis}
              className="w-full justify-between"
            />
            <SwitchRow
              label="锁定当前焦距（仅解姿态）"
              description="已知 EXIF 焦距或单点透视走廊时开启更稳"
              checked={activeLines.lockFov}
              onChange={handleToggleLockFov}
            />
            {vpSolution && (
              <div
                className="text-[12px] px-2.5 py-1.5 rounded-lg leading-snug"
                style={{
                  background: vpSolution.ok
                    ? 'color-mix(in srgb, #4ade80 14%, transparent)'
                    : 'color-mix(in srgb, var(--error) 16%, transparent)',
                  color: vpSolution.ok ? '#86efac' : 'var(--error)',
                }}
              >
                {vpSolution.ok
                  ? `已闭式求解：FOV ${vpSolution.fovDeg.toFixed(1)}° · 俯仰 ${((vpSolution.pitch * 180) / Math.PI).toFixed(1)}° · 滚转 ${((vpSolution.roll * 180) / Math.PI).toFixed(1)}°`
                  : VP_ERROR_TEXT[vpSolution.error]}
              </div>
            )}
            <div className="flex gap-2">
              <Button
                variant="tonal"
                size="sm"
                className="flex-1"
                onPress={() => patchScene({ lines: defaultVanishingLines(doc.scene, activeLines.secondAxis, activeLines.lockFov) })}
              >
                重置参考线
              </Button>
              <Button variant="outlined" size="sm" className="flex-1" isDisabled={!bgDepth} onPress={() => void handleRefitFocal()}>
                重拟合深度
              </Button>
            </div>
          </div>
        )}

        {doc.scene.calibrationMethod === 'ruler' && (
          <div className="space-y-2.5 rounded-xl p-2.5" style={{ background: 'var(--surface-container-high)' }}>
            <p className="text-[12px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
              在画面中把标尺两端拖到已知真实尺寸的物体上（如门框、桌面、行人），一键修正 MoGe-2 的米制尺度漂移。
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {RULER_PRESETS.map((p) => (
                <Button
                  key={p.label}
                  variant={Math.abs(activeRuler.meters - p.meters) < 0.01 ? 'tonal' : 'outlined'}
                  size="sm"
                  onPress={() => patchScene({ ruler: { ...activeRuler, meters: p.meters } })}
                >
                  {p.label}
                </Button>
              ))}
            </div>
            <SliderField
              label="目标真实长度（米）"
              value={activeRuler.meters}
              min={0.15}
              max={12}
              step={0.05}
              defaultValue={2.0}
              format={(v) => `${v.toFixed(2)} m`}
              onChange={(meters) => patchScene({ ruler: { ...activeRuler, meters: Number(meters.toFixed(2)) } })}
            />
            <div className="flex items-center justify-between text-[12px] mono px-0.5" style={{ color: 'var(--on-surface-variant)' }}>
              <span>当前 3D 测量</span>
              <span style={{ color: rulerMeasure?.valid ? 'var(--primary)' : 'var(--error)' }}>
                {rulerMeasure?.valid ? `${rulerMeasure.scaledMeters.toFixed(2)} m（建议 ${rulerMeasure.suggestedScaleFactor.toFixed(2)}×）` : '端点无效'}
              </span>
            </div>
            <Button
              variant="filled"
              size="sm"
              className="w-full"
              isDisabled={!rulerMeasure?.valid}
              onPress={() => {
                if (!rulerMeasure?.valid) return
                const f = Number(rulerMeasure.suggestedScaleFactor.toFixed(3))
                patchScene({ scaleFactor: f })
                notify(`已按 ${activeRuler.meters.toFixed(2)} m 参考标尺校准场景尺度（${f.toFixed(2)}×）`)
              }}
            >
              应用标尺校准场景米制
            </Button>
          </div>
        )}

        {/* 精细参数滑块 */}
        <SliderField
          label="长边视场角（FOV）"
          value={doc.scene.fovDeg}
          min={FOV_RANGE[0]}
          max={FOV_RANGE[1]}
          step={0.2}
          defaultValue={bg?.exifFovDeg ?? bgDepth?.predictedFovDeg ?? 50}
          format={(v) => `${v.toFixed(1)}°`}
          onChange={(fovDeg) => patchScene({ fovDeg, fovAuto: false, fovSource: 'manual' })}
        />

        <SliderField
          label="相机俯仰（Pitch）"
          value={(doc.scene.pitch * 180) / Math.PI}
          min={(PITCH_RANGE[0] * 180) / Math.PI}
          max={(PITCH_RANGE[1] * 180) / Math.PI}
          step={0.5}
          defaultValue={0}
          format={(v) => `${v.toFixed(1)}°`}
          onChange={(deg) => patchScene({ pitch: (deg * Math.PI) / 180, poseAuto: false })}
        />

        <SliderField
          label="相机滚转（Roll）"
          value={(doc.scene.roll * 180) / Math.PI}
          min={(ROLL_RANGE[0] * 180) / Math.PI}
          max={(ROLL_RANGE[1] * 180) / Math.PI}
          step={0.5}
          defaultValue={0}
          format={(v) => `${v.toFixed(1)}°`}
          onChange={(deg) => patchScene({ roll: (deg * Math.PI) / 180, poseAuto: false })}
        />

        {doc.scene.guideOverlay === 'grid' ||
        doc.scene.guideOverlay === 'wallX' ||
        doc.scene.guideOverlay === 'wallZ' ||
        doc.scene.guideOverlay === 'cube' ? (
          <SliderField
            label="参考网格偏航（Yaw）"
            value={(doc.scene.yaw * 180) / Math.PI}
            min={-90}
            max={90}
            step={1}
            defaultValue={0}
            format={(v) => `${Math.round(v)}°`}
            onChange={(deg) => patchScene({ yaw: (deg * Math.PI) / 180 })}
          />
        ) : null}

        <SwitchRow
          label="接地点贴合局部斜坡法线"
          description="站在斜坡或楼梯上时，投影按接地点真实表面法线贴合"
          checked={doc.scene.localGroundNormal}
          onChange={(localGroundNormal) => patchScene({ localGroundNormal })}
        />
      </SectionCard>

      {/* 物理米制尺度修正 */}
      <SectionCard
        title="物理尺度修正"
        trailing={
          doc.scene.scaleFactor !== 1 && (
            <Button variant="text" size="sm" onPress={() => patchScene({ scaleFactor: 1 })}>
              归零 1.0×
            </Button>
          )
        }
      >
        <SliderField
          label="全局米制倍率"
          value={doc.scene.scaleFactor}
          min={SCALE_FACTOR_RANGE[0]}
          max={5}
          step={0.02}
          defaultValue={1}
          format={(v) => `${v.toFixed(2)}×`}
          onChange={(scaleFactor) => patchScene({ scaleFactor: Number(scaleFactor.toFixed(3)) })}
        />

        {currentCharHeightM !== null && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              <span>按当前立绘视觉大小一键锚定身高</span>
              <span className="mono" style={{ color: 'var(--primary)' }}>
                当前 {currentCharHeightM.toFixed(2)} m
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {[1.55, 1.65, 1.75].map((h) => (
                <Button key={h} variant="tonal" size="sm" onPress={() => handleAnchorCharHeight(h)}>
                  定为 {h.toFixed(2)}m
                </Button>
              ))}
            </div>
          </div>
        )}
      </SectionCard>

      {/* 工程文件 */}
      <SectionCard title="工程文件">
        <div className="grid grid-cols-2 gap-2">
          <Button variant="tonal" size="sm" isDisabled={!bg} onPress={() => void saveProjectFile()}>
            保存 .a2r 工程
          </Button>
          <Button variant="outlined" size="sm" onPress={() => pickProjectFile()}>
            打开 .a2r 工程
          </Button>
        </div>
        <Button
          variant="text"
          size="sm"
          className="w-full"
          onPress={() => void flushAutosave().finally(() => useApp.getState().exitToLanding())}
        >
          返回起始页（保留自动保存）
        </Button>
      </SectionCard>
    </div>
  )
}
