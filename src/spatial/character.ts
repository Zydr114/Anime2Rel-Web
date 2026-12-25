/**
 * 立绘物理尺度与真实深度透视换算（2D 面板读数、3D 视口高度、阴影、景深共用同一套函数，误差为 0）。
 */
import { inverseDepth, sceneDepth, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'
import { sampleDepth, sampleDepthMedian } from '@/lighting/sampling'
import { cameraFocal, type SceneSpatialDoc } from './camera'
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
