/** 光源分析的完整流程。可在 Worker 和单测中复用。 */
import { estimateContours } from './contours'
import type { Vec3 } from '@/algo/sh'
import { fuse } from './fuse'
import { estimateIllumination } from './illumination'
import type { AnalysisResult, SunSamples } from './protocol'
import { findPuddles } from './puddles'
import { lumaContrast, prepareScene, type SceneNormalInput } from './scene'
import { estimateShading } from './shading'
import { estimateSkyGradient, skyStats } from './skyGradient'
import { calibrateSun, detectDaylight } from './solarCalibration'
import { estimateTransport } from './transport'
import { detectVisibleLights } from './visible'
import { windowLight, type Aperture } from './windowLight'

/**
 * @param rgba 分析分辨率的 sRGB 背景
 * @param depth、sky 已缩放到同一分辨率的深度与天空遮罩
 */
export function analyze(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  depth: Float32Array,
  sky: Float32Array | null,
  fovDeg: number,
  normalShift?: number,
  predictedNormal?: SceneNormalInput,
  samples?: SunSamples,
  { aperture, up }: { aperture?: Aperture; up?: Vec3 } = {},
): AnalysisResult {
  const t0 = performance.now()
  const scene = prepareScene(rgba, width, height, depth, sky, fovDeg, normalShift, predictedNormal)
  const visible = detectVisibleLights(scene)
  const shading = estimateShading(scene)
  const contour = estimateContours(scene)
  const skyGradient = estimateSkyGradient(scene)
  const stats = skyStats(scene)
  const contrast = lumaContrast(scene)
  const fused = fuse({ scene, visible, shading, contour, skyGradient, sky: stats, contrast, up })
  const sunField = detectDaylight(scene, fused, samples, normalShift)
  if (sunField) calibrateSun(fused, sunField)
  const window = !sunField && aperture ? windowLight(scene, fused, aperture) : undefined
  return {
    size: { width, height },
    candidates: fused.candidates,
    ambient: Array.from(fused.ambient),
    diffuse: fused.diffuse,
    illumination: estimateIllumination(scene, fused),
    sunField,
    puddles: stats.fraction >= 0.01 && !window ? findPuddles(scene) : undefined,
    transport: estimateTransport(scene, sunField, normalShift, window),
    report: {
      visible: { count: visible.length, sky: visible.filter((v) => v.inSky).length },
      sh: shading ? { direction: shading.direction, confidence: shading.confidence, directionality: shading.directionality, samples: shading.samples } : null,
      contour: contour ? { angle: contour.angle, confidence: contour.confidence, samples: contour.samples } : null,
      skyGradient: skyGradient ? { angle: skyGradient.angle, confidence: skyGradient.confidence } : null,
      skyFraction: stats.fraction,
      skyVariation: stats.variation,
      contrast,
    },
    ms: performance.now() - t0,
  }
}
