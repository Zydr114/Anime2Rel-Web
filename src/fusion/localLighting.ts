/** 把照片的稀疏受光证据投到立绘的有向包围盒。位置和深度均使用完整文档坐标。 */
import { sceneDepth, type DepthScale } from '@/algo/camera'
import type { Point, Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import type { AnalysisResult, IlluminationGrid } from '@/analysis/protocol'
import type { Light } from '@/lighting/model'

/** RGB 是环境光倍率，A 是原始方向光可见度。无证据时全部为 1。 */
export type LocalSample = [number, number, number, number]
export interface LocalLighting {
  lightIndex: number
  /** 文档像素 → 立绘有向包围盒 UV 的仿射变换 */
  u: Vec3
  v: Vec3
  /** 按行排列的 3×5 个采样点 */
  samples: LocalSample[]
}

/** 灯槽位可随开关和排序变化。只绑定到具有相同分析来源且仍在原方位的主光。 */
export function photoLightIndex(analysis: AnalysisResult, enabled: readonly Light[]): number {
  const candidate = analysis.candidates[analysis.illumination?.source ?? -1]
  if (candidate?.type !== 'directional') return -1
  return enabled.findIndex((l) => {
    if (l.type !== 'directional' || !l.origin || l.origin.sources.join() !== candidate.sources.join()) return false
    const [x, y, z] = l.direction
    const d = candidate.direction
    return x * d[0] + y * d[1] + z * d[2] > 1 - 1e-5
  })
}

export interface ProbeCamera {
  size: Size
  fovDeg: number
  depth: number
  depthScale: DepthScale
}

export function sampleLocalLight(grid: IlluminationGrid, p: Point, camera: ProbeCamera): LocalSample {
  const { size, depth, fovDeg, depthScale } = camera
  const { columns, rows, probes } = grid
  const z = sceneDepth(depth, depthScale)
  const f = focalLength(size.width, size.height, fovDeg)
  const x = p.x * columns / size.width - 0.5
  const y = p.y * rows / size.height - 0.5
  if (!(x > -2.5 && y > -2.5 && x < columns + 1.5 && y < rows + 1.5 && Number.isFinite(z))) return [1, 1, 1, 1]
  // 半径 2.5 格内采用紧支撑平滑核，保留缺失样本的权重，平滑回退到全局光照。
  let support = 0
  let weight = 0
  let blocked = 0
  const delta: Vec3 = [0, 0, 0]
  for (let j = Math.ceil(y - 2.5); j <= y + 2.5; j++) {
    for (let i = Math.ceil(x - 2.5); i <= x + 2.5; i++) {
      const r2 = ((i - x) ** 2 + (j - y) ** 2) / 6.25
      if (r2 >= 1) continue
      const kernel = (1 - r2) ** 3
      support += kernel
      if (i < 0 || j < 0 || i >= columns || j >= rows) continue
      const cell = probes[j * columns + i]
      if (!cell) continue
      const sz = sceneDepth(cell.depth, depthScale)
      // 将远墙、前景路人等与立绘距离不同的物体降权。仅朝向受光点的表面能贡献反射色。
      const dz = sz - z
      const w = kernel * cell.confidence / (1 + (dz / (0.25 * z)) ** 2) ** 2
      const dx = ((p.x - size.width / 2) * z - ((i + 0.5) / columns - 0.5) * size.width * sz) / f
      const dy = ((size.height / 2 - p.y) * z - (0.5 - (j + 0.5) / rows) * size.height * sz) / f
      const facing = Math.max(0, dx * cell.normal[0] + dy * cell.normal[1] + dz * cell.normal[2])
      const dist2 = dx * dx + dy * dy + dz * dz
      const bounce = facing / Math.sqrt(dist2 + (0.02 * z) ** 2) / (1 + dist2 / (0.3 * z) ** 2)
      for (let c = 0; c < 3; c++) delta[c] += w * (cell.gain - 1 + cell.tint[c] * bounce)
      blocked += w * cell.occlusion
      weight += w
    }
  }
  const denom = Math.max(weight, 0.7 * support, 1e-6)
  return [1 + delta[0] / denom, 1 + delta[1] / denom, 1 + delta[2] / denom, 1 - blocked / denom]
}

export function sampleCharacterLight(
  analysis: AnalysisResult,
  enabled: readonly Light[],
  camera: ProbeCamera,
  box: readonly [Point, Point, Point, Point],
  dragging = false,
): LocalLighting | null {
  const grid = analysis.illumination
  if (!grid) return null
  const [a, b, , d] = box
  const ux = b.x - a.x
  const uy = b.y - a.y
  const vx = d.x - a.x
  const vy = d.y - a.y
  const det = ux * vy - uy * vx
  if (Math.abs(det) < 1e-6) return null
  const sample = (u: number, v: number) =>
    sampleLocalLight(grid, { x: a.x + ux * u + vx * v, y: a.y + uy * u + vy * v }, camera)
  const samples: LocalSample[] = []
  if (dragging) {
    // 手势中只查头、腰、脚三处，补出同样的网格布局，避免切换着色器。
    const line = [sample(0.5, 0), sample(0.5, 0.5), sample(0.5, 1)]
    for (let i = 0; i < 5; i++) {
      const top = line[Math.floor(i / 2)]
      const bottom = line[Math.ceil(i / 2)]
      const row = top.map((v, k) => (v + bottom[k]) * 0.5) as LocalSample
      samples.push(row, row, row)
    }
  } else {
    for (let j = 0; j < 5; j++) for (let i = 0; i < 3; i++) samples.push(sample(i / 2, j / 4))
  }
  return {
    lightIndex: photoLightIndex(analysis, enabled),
    u: [vy / det, -vx / det, (vx * a.y - vy * a.x) / det],
    v: [-uy / det, ux / det, (uy * a.x - ux * a.y) / det],
    samples,
  }
}
