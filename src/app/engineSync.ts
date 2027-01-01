/**
 * 将文档状态、深度结果、融合 Worker 统计、光源分析与 UI 视图状态自动同步到 GPU Engine。
 */
import { startAutoAnalysis } from '@/analysis/service'
import { currentAtmosphereParams } from '@/atmosphere/service'
import { startAutoDepth } from '@/depth/service'
import type { Engine } from '@/engine/Engine'
import { currentFocusParams, currentRegionMask } from '@/focus/service'
import {
  currentBackgroundRelightParams,
  currentFusionParams,
  currentMatte,
  currentNormals,
  currentShadowParams,
  startAutoFusion,
} from '@/fusion/service'
import { maskParams } from '@/grade/mask'
import { currentBrushMasks } from '@/grade/maskBrush'
import { gradeParams } from '@/grade/params'
import { postParams } from '@/grade/post'
import { daylightFor } from '@/fusion/daylight'
import { computeBallPreview } from '@/lighting/preview'
import { depthDisplayIsLog, depthScaleFor, isMetricDepth, sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth, type DebugView } from '@/state/depth'
import { currentDepthEdit } from '@/state/depthEdit'
import { characterInfo, useFusion } from '@/state/fusion'
import { getAnalysis, useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

function syncAll(engine: Engine): void {
  const doc = useApp.getState().doc
  const ui = useUI.getState()
  const lightingState = useLighting.getState()

  const bgDepth = getDepthResult(doc.background?.id)
  const chDepth = getDepthResult(doc.character?.id)
  const info = characterInfo(doc)

  engine.setBackdrop(ui.colorMode)
  engine.setInteracting(!!useApp.getState().gestureBase)
  engine.setDocument(doc)
  engine.setDepth('background', bgDepth)
  engine.setDepth('character', chDepth)
  engine.setDepthEdit(currentDepthEdit(doc))
  engine.setCharacterNormals(currentNormals(doc))
  engine.setCharacterMatte(currentMatte(doc))
  engine.setFusion(currentFusionParams(doc))
  const analysis = getAnalysis(doc.background?.id)
  engine.setSunField(analysis?.sunField, analysis?.transport, doc.fusion.backgroundRelight.puddles ? analysis?.puddles : undefined)
  engine.setBackgroundRelight(currentBackgroundRelightParams(doc))
  engine.setFocus(currentFocusParams(doc))
  engine.setOcclusionRegions(currentRegionMask(doc))
  engine.setShadow(currentShadowParams(doc))
  engine.setAtmosphere(currentAtmosphereParams(doc))
  engine.setGrade(doc.background ? gradeParams(doc.grade) : null)
  engine.setMasks(doc.masks.length ? maskParams(doc.masks) : null)
  engine.setBrushMasks(currentBrushMasks(doc))
  engine.setPost(
    doc.background
      ? postParams(doc.post, daylightFor(doc.fusion.backgroundRelight, doc.lighting, doc.scene, analysis).lighting, doc.background, doc.scene.fovDeg, {
          blades: doc.focus.dof.blades,
          rotation: doc.focus.dof.rotation,
        })
      : null,
  )

  engine.setBallPreview(
    ui.pane === 'fusion' && lightingState.showBall && ui.viewMode === 'composite'
      ? computeBallPreview(doc, analysis, bgDepth, info?.bbox)
      : null,
  )

  const debugView: DebugView =
    ui.viewMode === 'depth' || ui.viewMode === 'normal' || ui.viewMode === 'sky' || ui.viewMode === 'focus'
      ? ui.viewMode
      : 'composite'
  const scale = depthScaleFor(bgDepth, doc.scene.scaleFactor)
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)
  engine.setDebug({
    view: debugView,
    overlay: ui.debugOverlay,
    edgeAlign: ui.debugEdgeAlign,
    depthScale: scale,
    depthRange: range,
    depthLog: depthDisplayIsLog(range),
    colormap: ui.depthColormap,
    metricOverlay: debugView === 'depth' && isMetricDepth(bgDepth),
  })

  const maskOverlay =
    ui.pane === 'post' &&
    ui.postTab === 'grade' &&
    ui.gradeTab === 'local' &&
    ui.showMaskOverlay &&
    ui.viewMode === 'composite' &&
    ui.selectedMaskId
      ? doc.masks.findIndex((m) => m.id === ui.selectedMaskId)
      : -1

  const compare = !ui.comparing ? 'off' : ui.pane === 'post' ? 'grade' : 'raw'
  engine.setDisplay({
    compare,
    showNormals: ui.pane === 'fusion' && ui.showNormals && ui.viewMode === 'composite',
    showMask: ui.pane === 'place' && ui.showOcclusionMask && ui.viewMode === 'composite',
    original: false,
    relief: ui.pane === 'place' && ui.placeTool === 'depth' && ui.viewMode === 'composite',
    distortion: ui.pane === 'post' && ui.viewMode === 'composite',
    maskOverlay,
    hideCharacter: ui.pane === 'scene',
  })
}

export function startEngineSync(engine: Engine): () => void {
  const stopDepth = startAutoDepth()
  const stopAnalysis = startAutoAnalysis()
  const stopFusion = startAutoFusion()

  const sync = () => engine.syncWhenAvailable(() => syncAll(engine))
  sync()

  const unsubs = [
    useApp.subscribe(sync),
    useDepth.subscribe((s, prev) => {
      if (s.resultsVersion !== prev.resultsVersion) sync()
    }),
    useFusion.subscribe(sync),
    useLighting.subscribe((s, prev) => {
      if (s.analyses !== prev.analyses || s.showBall !== prev.showBall) sync()
    }),
    useUI.subscribe((s, prev) => {
      // 缩放、保存进度、提示消息等不会改变合成结果。
      if (
        s.pane !== prev.pane || s.postTab !== prev.postTab || s.gradeTab !== prev.gradeTab ||
        s.placeTool !== prev.placeTool || s.viewMode !== prev.viewMode || s.colorMode !== prev.colorMode ||
        s.comparing !== prev.comparing || s.showNormals !== prev.showNormals || s.showOcclusionMask !== prev.showOcclusionMask ||
        s.debugOverlay !== prev.debugOverlay || s.debugEdgeAlign !== prev.debugEdgeAlign || s.depthColormap !== prev.depthColormap ||
        s.selectedMaskId !== prev.selectedMaskId || s.showMaskOverlay !== prev.showMaskOverlay
      ) sync()
    }),
  ]

  return () => {
    for (const u of unsubs) u()
    stopDepth()
    stopAnalysis()
    stopFusion()
  }
}
