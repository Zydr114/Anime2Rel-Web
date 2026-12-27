/** 从分析 Worker 已有的低分辨率场景提取照片中的局部受光证据。 */
import { normalize } from '@/algo/camera'
import { luminance } from '@/algo/cat'
import { clamp } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { wrapDiffuse } from '@/algo/shading'
import type { FuseOutput } from './fuse'
import type { IlluminationGrid, LightCandidate, LightProbe } from './protocol'
import type { Scene } from './scene'

const CELL = 24
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

interface Patch {
  depth: number
  normal: Vec3
  confidence: number
  chroma: Vec3
  contrast: number
  y: number
  /** 除掉全局模型预测的朝向差异，保留反照率与局部明暗变化。 */
  relative: number
  directShare: number
}

function patch(
  scene: Scene, x0: number, x1: number, y0: number, y1: number, ambient: number, sun?: LightCandidate,
): Patch | null {
  const normal: Vec3 = [0, 0, 0]
  const color: Vec3 = [0, 0, 0]
  let total = 0
  let count = 0
  let d = 0
  let d2 = 0
  let y2 = 0
  // 最多约 6.6 万次采样。格内混入天空、曝光截断以及几何边界的样本不参与估计。
  for (let row = y0; row < y1; row += 2) {
    for (let col = x0; col < x1; col += 2) {
      count++
      const i = row * scene.width + col
      const w = scene.confidence[i]
      const z = scene.depth[i]
      if (scene.clipped[i] || scene.sky[i] > 0.2 || !(w > 0.1) || !Number.isFinite(z)) continue
      for (let k = 0; k < 3; k++) {
        normal[k] += scene.normal[3 * i + k] * w
        color[k] += scene.linear[3 * i + k] * w
      }
      total += w
      d += z * w
      d2 += z * z * w
      y2 += scene.luma[i] ** 2 * w
    }
  }
  if (total < Math.max(4, 0.2 * count)) return null
  const depth = d / total
  const y = luminance(color) / total
  const coherence = Math.hypot(...normal) / total
  if (!(coherence > 0.85) || y < 0.012 || d2 / total - depth ** 2 > 0.06 ** 2) return null
  const contrast = Math.sqrt(Math.max(0, y2 / total - y ** 2)) / y
  if (contrast > 0.65) return null
  const n = normalize(normal)
  const direct = sun ? wrapDiffuse(dot(sun.direction, n), sun.softness) * luminance(sun.color) * sun.intensity : 0
  const irradiance = Math.max(0.01, ambient + direct)
  return {
    depth, normal: n, y, contrast,
    confidence: total / count * coherence / (1 + 3 * contrast ** 2),
    chroma: color.map((v) => v / (total * y)) as Vec3,
    relative: y / irradiance,
    directShare: direct / irradiance,
  }
}

/** 相近朝向、深度、纹理对比度和色度才可作参考。比全遮光还暗的色块很可能是另一种材质。 */
function comparable(p: Patch, q: Patch): boolean {
  if (Math.abs(p.depth - q.depth) > 0.14 || dot(p.normal, q.normal) < 0.95 || Math.abs(p.contrast - q.contrast) > 0.23) return false
  const ratio = Math.min(p.relative, q.relative) / Math.max(p.relative, q.relative)
  // 纯漫射场景允许较大的窗边至室内亮度差，但不会据此判定主光被遮挡。
  const share = Math.max(p.directShare, q.directShare)
  if (ratio < (share < 0.1 ? 0.22 : Math.max(0.16, 0.65 * (1 - share)))) return false
  const dc = (p.chroma[0] - q.chroma[0]) ** 2 + (p.chroma[1] - q.chroma[1]) ** 2 + (p.chroma[2] - q.chroma[2]) ** 2
  return dc < 0.14
}

export function estimateIllumination(scene: Scene, fused: FuseOutput): IlluminationGrid | undefined {
  const columns = Math.ceil(scene.width / CELL)
  const rows = Math.ceil(scene.height / CELL)
  const source = fused.diffuse ? -1 : fused.candidates.findIndex((c) => c.type === 'directional')
  const sun = fused.candidates[source]
  // 全局融合保留环境 SH 的 L0。只在同一表面估计「直射光在总亮度中的比例」。
  const ambient = 0.282095 * luminance([fused.ambient[0], fused.ambient[1], fused.ambient[2]])
  const x = (i: number) => Math.round(i * scene.width / columns)
  const y = (j: number) => Math.round(j * scene.height / rows)
  const patches = Array.from({ length: columns * rows }, (_, index) => {
    const i = index % columns
    const j = Math.floor(index / columns)
    return patch(scene, x(i), x(i + 1), y(j), y(j + 1), ambient, sun)
  })
  const valid = patches.filter((p): p is Patch => p !== null).sort((a, b) => a.y - b.y)
  if (valid.length < 4) return undefined
  const midtone = Math.cbrt(valid[Math.floor(valid.length / 2)].y)
  const mean: Vec3 = [0, 0, 0]
  for (const p of valid) for (let k = 0; k < 3; k++) mean[k] += p.chroma[k] / valid.length
  // 参照色按明暗预排序一次，避免逐探针排序。512 长边时每维至多 22 个格子。
  valid.sort((a, b) => a.relative - b.relative)
  const peers = new Float64Array(valid.length)
  const probes = patches.map((p): LightProbe | null => {
    if (!p) return null
    let n = 0
    for (const q of valid) if (comparable(p, q)) peers[n++] = q.relative
    if (n < 4) return null
    const confidence = p.confidence * Math.min(1, (n - 1) / 8)
    const bright = peers[Math.floor((n - 1) * 0.85)]
    const median = peers[Math.floor(n / 2)]
    // Y / Y_lit = 1 − 遮挡率 · D/(A+D)。在弱直射、近中性材质等歧义情形下限制影响。
    const directTrust = sun ? clamp((p.directShare - 0.1) / 0.35, 0, 1) * sun.confidence : 0
    const lost = clamp((1 - p.relative / bright - 0.04) / Math.max(0.1, p.directShare), 0, 1)
    const occlusion = 0.85 * directTrust * lost
    // 已解释为直射阴影的变化不再压低环境光。色偏只取相对场景的差，避免重复白平衡。
    const gain = 1 + (1 - directTrust) * clamp(Math.sqrt(p.relative / median) - 1, -0.2, 0.25)
    const tint = p.chroma.map((v, k) => clamp((v - mean[k]) * 0.24, -0.12, 0.12)) as Vec3
    return { depth: p.depth, normal: p.normal, confidence, gain, tint, occlusion }
  })
  return probes.some(Boolean) ? { columns, rows, probes, source, midtone } : undefined
}
