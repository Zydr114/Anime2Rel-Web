/**
 * 物理米制深度尺度（唯一事实来源）：
 * - MoGe-2 / 绝对深度模型直接返回 depth.metricScale（1/z = a·d + b，MoGe-2 下 b = 0）；
 * - 支持场景全局物理尺度修正系数 scaleFactor（z' = z · scaleFactor），一键修正单目米制漂移并同步作用于立绘身高、景深、雾效、光照与 3D 视口。
 */
import type { DepthScale } from '@/algo/camera'
import { clamp } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'

/** 备用相对深度模型（如 Depth Anything v2 Small）的合理默认尺度（约 0.9 m – 10 m） */
export const FALLBACK_METRIC_SCALE: DepthScale = { a: 1.0, b: 0.1, far: 80 }

export const SCALE_FACTOR_RANGE: readonly [number, number] = [0.15, 8.0]

export function clampScaleFactor(factor: number | undefined): number {
  return typeof factor === 'number' && Number.isFinite(factor) ? clamp(factor, ...SCALE_FACTOR_RANGE) : 1
}

/** 当前背景深度对应的物理米制换算参数（含 scene.scaleFactor 修正） */
export function depthScaleFor(depth: Pick<DepthResult, 'metricScale'> | undefined, scaleFactor = 1): DepthScale {
  const base = depth?.metricScale ?? FALLBACK_METRIC_SCALE
  const s = clampScaleFactor(scaleFactor)
  if (Math.abs(s - 1) < 1e-6) return base
  return { a: base.a / s, b: base.b / s, far: base.far * s }
}

/** 深度结果是否为真实物理米制 */
export function isMetricDepth(depth: DepthResult | undefined): boolean {
  return Boolean(depth?.metricScale)
}

/** 归一化逆深度公式 1/z = a·(d + shift) 中的 shift = b / a；纯绝对深度模型下严格为 0 */
export function depthShiftFor(scale: DepthScale): number {
  return scale.a > 1e-6 ? Math.max(0, scale.b / scale.a) : 0
}

/** 当前场景的有效物理距离范围（米，含 scene.scaleFactor 修正） */
export function sceneRangeMeters(depth: DepthResult | undefined, scaleFactor = 1): { min: number; max: number } {
  const s = clampScaleFactor(scaleFactor)
  if (depth?.metricRange) {
    const min = Math.max(0.05, depth.metricRange.min * s)
    const max = Math.max(min + 0.1, depth.metricRange.max * s)
    return { min, max }
  }
  return { min: 0.5 * s, max: 15 * s }
}

/** 深度视图在大景深跨度（max/min > 8）时自动切为对数距离映射，室内/中近景用线性距离映射 */
export const DEPTH_LOG_RATIO_THRESHOLD = 8

export function depthDisplayIsLog(range: { min: number; max: number }): boolean {
  return range.max / Math.max(range.min, 0.05) > DEPTH_LOG_RATIO_THRESHOLD
}

/** 生成与深度视图着色器严格对齐的色带刻度（从远到近，共 count 个） */
export function depthDisplayTicks(range: { min: number; max: number }, count = 5): number[] {
  const min = Math.max(0.05, range.min)
  const max = Math.max(min + 0.05, range.max)
  const isLog = depthDisplayIsLog({ min, max })
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    // 左端为远 (u = 0 -> max)，右端为近 (u = 1 -> min)
    const u = count > 1 ? i / (count - 1) : 0
    if (isLog) {
      out.push(max * (min / max) ** u)
    } else {
      out.push(max - (max - min) * u)
    }
  }
  return out
}
