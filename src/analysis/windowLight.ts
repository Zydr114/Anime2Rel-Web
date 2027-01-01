import { normalize, pixelToRay } from '@/algo/camera'
import { clamp, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { windowSampler, type WindowEvidence } from '@/depth/windowEvidence'
import { MAX_CANDIDATES, type FuseOutput } from './fuse'
import type { Scene } from './scene'

export interface Aperture {
  guideSize: Size
  windows: WindowEvidence
}

/**
 * 只有深度、窗格及亮度同时支持室内开口，且无可靠直射时才启用。
 * 透光面积的一阶矩近似宽光源，仰角混入天空半球的先验。照片没有日盘，
 * 不能将这条射线当作真实的太阳方向。保留低置信度点灯以供手动选用。
 */
export function windowLight(scene: Scene, fused: FuseOutput, aperture: Aperture) {
  if (aperture.windows.confidence < 0.35) return
  const direct = fused.candidates.find((l) => l.type === 'directional')
  if (direct && !fused.diffuse && direct.direction[1] > 0.05 &&
    (direct.sources.includes('A') || direct.intensity > 0.22)) return
  const sample = windowSampler(aperture)
  const { width, height, linear, luma } = scene
  const total = [0, 0, 0], rgb = [0, 0, 0]
  let mass = 0, n = 0
  for (let y = 0; y < height; y += 3) for (let x = 0; x < width; x += 3) {
    n++
    const i = y * width + x
    const w = sample((x + 0.5) / width, (y + 0.5) / height) * Math.sqrt(luma[i])
    if (w < 0.025) continue
    const d = pixelToRay({ x: x + 0.5, y: y + 0.5 }, scene, scene.fovDeg)
    mass += w
    for (let k = 0; k < 3; k++) {
      total[k] += d[k] * w
      rgb[k] += linear[3 * i + k] * w
    }
  }
  if (mass < 0.008 * n) return
  const direction = normalize([total[0], Math.max(total[1], 0) + 0.49 * mass, total[2]])
  const maxValue = Math.max(...rgb)
  const color = rgb.map((channel) => clamp(channel / maxValue, 0.68, 1)) as Vec3
  // 局部蓝白高光（过曝云、白色窗框）可能正好没有透射证据。以窄邻域恢复
  // 开口包络，实际合成仍在原分辨率依亮度与颜色区分玻璃和不透光的框。
  const opening = (u: number, v: number) => {
    let support = sample(u, v)
    for (const d of [-0.018, -0.009, 0.009, 0.018]) {
      support = Math.max(support, sample(u + d, v), sample(u, v + d * width / height))
    }
    return support
  }
  const points = fused.candidates.filter((l) => l.type === 'point')
  for (const p of points) {
    if (!p.position || p.confidence > 0.84 || p.color[0] > p.color[2]) continue
    const { u, v } = p.position
    const support = opening(u, v)
    p.confidence *= 1 - 0.68 * clamp(support * 8, 0, 1)
  }
  fused.diffuse = false
  fused.candidates = [{
    type: 'directional', direction, position: null, color, softness: 0.68,
    intensity: clamp(0.065 + (0.43 * mass) / n, 0.075, 0.18),
    confidence: 0.48 * aperture.windows.confidence, sources: ['F'],
  }, ...points.slice(0, MAX_CANDIDATES - 1)]
  return opening
}
