/**
 * 立绘物理尺度与真实深度透视换算（2D 面板读数、3D 视口高度、阴影、景深共用同一套函数，误差为 0）。
 */
import { inverseDepth, sceneDepth, type DepthScale } from '@/algo/camera'
import { clamp, docToLayerUV, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { characterGround, characterHeight, characterMeters, layerUVToDoc } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import { hasPerspective, homography, invertHomography, project, UNIT_CORNERS, type Homography } from '@/fusion/warp'
import { sampleDepth, sampleDepthMedian } from '@/lighting/sampling'
import type { DocState } from '@/state/store'
import { cameraFocal, groundAxes, type SceneSpatialDoc } from './camera'
import { depthScaleFor } from './depthScale'

export const MIN_CHAR_METERS = 0.15
export const MAX_CHAR_METERS = 80

/** 立绘距离（米）：手动模式直接返回 meters，自动模式取接地点处背景真实深度 */
export function resolveCharacterMeters(
  depthMetersOverride: number | null,
  bgDepth: DepthResult | undefined,
  groundDocPoint: Point,
  bgSize: Size,
  scaleFactor = 1,
): number {
  if (depthMetersOverride !== null && Number.isFinite(depthMetersOverride)) {
    return clamp(depthMetersOverride, MIN_CHAR_METERS, MAX_CHAR_METERS)
  }
  const scale = depthScaleFor(bgDepth, scaleFactor)
  const inv = sampleDepthMedian(bgDepth, groundDocPoint, bgSize)
  return clamp(sceneDepth(inv, scale), MIN_CHAR_METERS, MAX_CHAR_METERS)
}

/** 物理距离（米）→ 归一化逆深度 d（供 GPU 管线与融合着色器使用） */
export function metersToInverseDepth(meters: number, scale: DepthScale): number {
  return inverseDepth(Math.max(0.05, meters), scale)
}

/** 归一化逆深度 d → 物理距离（米） */
export function inverseDepthToMeters(inv: number, scale: DepthScale): number {
  return sceneDepth(inv, scale)
}

/**
 * 立绘真实物理身高（米）：heightMeters = (heightPx * zMeters) / focal。
 * 2D 检查器读数、3D 视口网格高度、阴影厚度与景深立体起伏严格共用此函数。
 */
export function characterHeightMeters(heightPx: number, zMeters: number, size: Size, scene: Pick<SceneSpatialDoc, 'fovDeg'>): number {
  const f = cameraFocal(scene, size)
  if (!(f > 0) || !(zMeters > 0) || !(heightPx > 0)) return 0
  return (heightPx * zMeters) / f
}

/**
 * 拖动立绘时按真实背景深度自动透视缩放的比例：zFrom / zTo。
 * 若起点或终点落在天空/无效像素处，返回 1（保持当前缩放，不发生跳变）。
 */
export function perspectiveScaleForDrag(
  bgDepth: DepthResult | undefined,
  from: Point,
  to: Point,
  bgSize: Size,
  scaleFactor = 1,
): number {
  if (!bgDepth) return 1
  const sFrom = sampleDepth(bgDepth, from, bgSize)
  const sTo = sampleDepth(bgDepth, to, bgSize)
  if (sFrom.sky > 0.5 || sTo.sky > 0.5) return 1
  const scale = depthScaleFor(bgDepth, scaleFactor)
  const zFrom = sceneDepth(sFrom.depth, scale)
  const zTo = sceneDepth(sTo.depth, scale)
  if (!(zFrom > 0.05) || !(zTo > 0.05) || zFrom >= scale.far * 0.95 || zTo >= scale.far * 0.95) return 1
  return clamp(zFrom / zTo, 0.35, 3.0)
}

/**
 * 按当前标定的相机姿态将立绘立为接地点处的竖直平面，求出文档像素 → 文档像素的单应变换（人物画面高度保持不变）。
 */
export function standingPerspective(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll'>,
  size: Size,
  foot: Point,
  zMeters: number,
  heightPx: number,
): Homography | null {
  if (!(zMeters > 0.05) || !(heightPx > 1)) return null
  const f = cameraFocal(scene, size)
  if (!(f > 0)) return null
  const { right, up } = groundAxes(scene)
  const p0: Vec3 = [((foot.x - size.width / 2) * zMeters) / f, ((size.height / 2 - foot.y) * zMeters) / f, -zMeters]
  const k = zMeters / f
  const toPlane = (q: Point): Vec3 => {
    const dx = (q.x - foot.x) * k
    const dy = -(q.y - foot.y) * k
    return [p0[0] + right[0] * dx + up[0] * dy, p0[1] + right[1] * dx + up[1] * dy, p0[2] + right[2] * dx + up[2] * dy]
  }
  const map = (q: Point): Point | null => {
    const p = toPlane(q)
    if (p[2] > -1e-4) return null
    return { x: size.width / 2 + (f * p[0]) / -p[2], y: size.height / 2 - (f * p[1]) / -p[2] }
  }
  const top = map({ x: foot.x, y: foot.y - heightPx })
  if (!top) return null
  const scale = heightPx / (Math.hypot(top.x - foot.x, top.y - foot.y) || 1)
  const src = [
    { x: foot.x - heightPx, y: foot.y - heightPx },
    { x: foot.x + heightPx, y: foot.y - heightPx },
    { x: foot.x + heightPx, y: foot.y },
    { x: foot.x - heightPx, y: foot.y },
  ]
  const dst: Point[] = []
  for (const q of src) {
    const m = map(q)
    if (!m) return null
    dst.push({ x: foot.x + (m.x - foot.x) * scale, y: foot.y + (m.y - foot.y) * scale })
  }
  return homography(src, dst)
}

/**
 * 一键「按相机透视」的立绘四角（变形后立绘 UV）：
 * 以去掉已有透视的立绘为准，重复点击结果幂等不变。
 */
export function cameraCorners(
  doc: DocState,
  bgDepth: DepthResult | undefined,
  bbox?: CharacterInfo['bbox'],
): Point[] | null {
  const bg = doc.background
  const ch = doc.character
  if (!bg || !ch) return null
  const toLayer = (p: Point) => docToLayerUV(doc.charTransform, ch, p)
  let foot = characterGround(doc, bg, bbox, bgDepth)
  const w = doc.charWarp
  const perspective = hasPerspective(w) ? homography(UNIT_CORNERS, w.corners) : null
  const inverse = perspective && invertHomography(perspective)
  if (inverse) foot = layerUVToDoc(doc, project(inverse, toLayer(foot)))
  const zMeters = characterMeters(doc, bgDepth, bbox)
  const h = standingPerspective(doc.scene, bg, foot, zMeters, characterHeight(doc, bbox))
  return h && UNIT_CORNERS.map((c) => toLayer(project(h, layerUVToDoc(doc, c))))
}
