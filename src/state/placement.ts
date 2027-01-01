/** 候选和支撑面显示只属于编辑器。求解结果确认后才一次性写入文档。 */
import { create } from 'zustand'
import type { Point } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { waterActive } from '@/focus/model'
import { solvePlacement, suggestPlacements, type PlacementResult } from '@/fusion/autoPlacement'
import { isIdentityWarp } from '@/fusion/warp'
import { characterPlacementFromWorldGround } from '@/scene3d/layout'
import { worldToDoc } from '@/scene3d/space'
import { getDepthResult, useDepth } from './depth'
import { characterInfo, useFusion } from './fusion'
import { useApp, type DocState } from './store'
import { useUI } from './ui'

interface PlacementPreview {
  showSupport: boolean
  candidates: PlacementResult[]
}

export const usePlacement = create<PlacementPreview>(() => ({ showSupport: false, candidates: [] }))

export function clearCandidates(): void {
  if (usePlacement.getState().candidates.length) usePlacement.setState({ candidates: [] })
}

/** 让已显示的候选只在求解时的资产、相机、立绘和形变下可选。 */
export function watchPlacement(): () => void {
  const app = useApp.subscribe((s, prev) => {
    if (s.doc !== prev.doc) clearCandidates()
  })
  const fusion = useFusion.subscribe((s, prev) => {
    if (s.character !== prev.character || s.warped !== prev.warped) clearCandidates()
  })
  const depth = useDepth.subscribe((s, prev) => {
    if (s.resultsVersion !== prev.resultsVersion) clearCandidates()
  })
  return () => {
    app()
    fusion()
    depth()
    clearCandidates()
  }
}

export function placementIssue(doc: DocState): string | null {
  const info = characterInfo(doc)
  if (!getDepthResult(doc.background?.id)) return '需要背景深度，完成估计后即可摆放'
  if (!info || (!isIdentityWarp(doc.charWarp) && useFusion.getState().warped?.warp !== doc.charWarp)) return '正在分析立绘轮廓'
  if (!doc.fusion.ground && (waterActive(doc.focus) || info.cut)) return '水面或截脚立绘请先用「接地点」指定锚点'
  return null
}

export function previewCandidates(): void {
  const { doc } = useApp.getState()
  const depth = getDepthResult(doc.background?.id)
  const info = characterInfo(doc)
  if (!depth || !info || !doc.automation.placement || placementIssue(doc)) return
  const candidates = suggestPlacements(doc, depth, info, { heightMeters: doc.automation.heightMeters })
  usePlacement.setState({ candidates })
  if (!candidates.length) {
    useUI.getState().notify('没有找到足够稳妥的候选，可调整身高或直接点击地面', 'warn')
    return
  }
  useUI.getState().setPlaceTool('transform')
  useUI.getState().setViewMode('composite')
}

export function applyPlacement(result: PlacementResult): void {
  useApp.getState().update((doc) => ({
    ...doc,
    charTransform: result.transform,
    fusion: { ...doc.fusion, depthMeters: result.depthMeters, ground: result.ground },
  }))
}

export interface SnapGesture {
  planeId?: number
  warning?: string | null
}

/** 用手势起点的尺寸求解，避免连续缩放累计误差。未命中时停留在上一次有效位置。 */
export function placeAt(point: Point, radiusPx: number, drag?: SnapGesture): void {
  const app = useApp.getState()
  const doc = app.gestureBase ?? app.doc
  const issue = placementIssue(doc)
  const depth = getDepthResult(doc.background?.id)
  const info = characterInfo(doc)
  const result = !issue && depth && info && solvePlacement(doc, depth, info, point, {
    radiusPx,
    previousPlaneId: drag?.planeId,
    heightMeters: doc.automation.heightMeters,
  })
  if (result) {
    applyPlacement(result)
    if (drag) drag.planeId = result.planeId
  }
  const warning = result ? result.warning : issue ?? '此处没有可靠的支撑面，请尝试其他位置'
  if (drag) drag.warning = warning
  else if (warning) useUI.getState().notify(warning, 'warn')
}

/** 3D 视口中拖动本体或脚环都经由此处，与 2D 点击共用支撑面和标定。 */
export function dragWorldGround(target: Vec3, height: number, drag: SnapGesture): void {
  const app = useApp.getState()
  const { doc } = app
  if (!doc.background) return
  if (doc.automation.placement) {
    const projected = worldToDoc(doc.scene, doc.background, target)
    if (projected) placeAt(projected.point, doc.background.width * 0.015, drag)
    return
  }
  const result = characterPlacementFromWorldGround(doc, target, height, characterInfo(doc)?.bbox, getDepthResult(doc.background.id))
  if (!result) return
  const { depthMeters, ...transform } = result
  app.update((d) => ({
    ...d, charTransform: { ...d.charTransform, ...transform }, fusion: { ...d.fusion, depthMeters },
  }), false)
}

export function finishPlacement(drag: SnapGesture): void {
  useApp.getState().endGesture()
  if (drag.warning) useUI.getState().notify(drag.warning, 'warn')
}
