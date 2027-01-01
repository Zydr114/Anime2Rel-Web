/**
 * 单视图中可见表面之间的一次漫反射近似。按方位积分地平线升高带来的遮蔽，
 * 同一方向上只给新露出的立体角计一次权重。遮挡者背光时仍挡住环境，但没有回光。
 * 缺失几何留空。积分只在分析 Worker 中做一次，交互时按光源方向重新求值。
 */
import { clamp } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import { boxMean } from '@/algo/raster'
import type { Scene } from './scene'
import { scatteredEvidence } from './scatteredLight'
import type { SunField } from './sunField'

export interface SceneTransport {
  width: number
  height: number
  /** 主要回光面的法线一阶矩（RGB），局部环境遮蔽率（A）。 */
  geometry: Uint8Array
  /** 按立体角加权的近邻漫反射率（RGB）。A 为碎片表面日光证据，窗光模式下为透射率。 */
  reflectance: Uint8Array
}

const DIRECTIONS = 12
const sat = (v: number) => clamp(v, 0, 1)

function offsets(w: number, h: number) {
  const scale = Math.max(w, h) / 512
  return Array.from({ length: DIRECTIONS }, (_, i) => {
    const a = (i + 0.5) * (2 * Math.PI / DIRECTIONS)
    return [4, 8, 16, 30, 54, 92, 146].map((r) => {
      const d = Math.max(2, r * scale)
      return { dx: Math.round(Math.cos(a) * d), dy: Math.round(Math.sin(a) * d) }
    })
  })
}

/** 包含低通的形状因子和法线一阶矩，避免方向采样条带。法线在加权后再归一化。 */
function encode(planes: Float32Array[], w: number, h: number) {
  const data = new Uint8Array(w * h * 4)
  const smoothWeight = boxMean(planes[7], w, h, 1)
  for (let c = 0; c < 4; c++) {
    const channel = boxMean(planes[c], w, h, 1)
    for (let i = 0; i < channel.length; i++) {
      const v = c < 3 ? 0.5 + 0.5 * channel[i] / Math.max(smoothWeight[i], 1e-4) : channel[i]
      data[i * 4 + c] = Math.round(sat(v) * 255)
    }
  }
  const reflectance = new Uint8Array(data.length)
  for (let c = 0; c < 3; c++) {
    const channel = boxMean(planes[c + 4], w, h, 1)
    for (let i = 0; i < channel.length; i++) reflectance[4 * i + c] = Math.round(sat(channel[i]) * 255)
  }
  return { geometry: data, reflectance }
}

export function estimateTransport(scene: Scene, field?: SunField, shift = 0.1, window?: (u: number, v: number) => number): SceneTransport {
  const { width: w, height: h, normal, depth, linear, sky, confidence } = scene
  const width = Math.ceil(w / 3), height = Math.ceil(h / 3)
  const f = focalLength(w, h, scene.fovDeg)
  const p = new Float32Array(w * h * 3)
  const color = new Float32Array(p.length)
  for (let i = 0; i < w * h; i++) {
    if (sky[i] > 0.4 || confidence[i] < 0.12 || !(depth[i] > 0)) continue
    const z = 1 / Math.max(depth[i] + shift, 0.001)
    p[i * 3] = (i % w + 0.5 - 0.5 * w) * z / f
    p[i * 3 + 1] = (0.5 * h - (i / w | 0) - 0.5) * z / f
    p[i * 3 + 2] = -z
    for (let c = 0; c < 3; c++) {
      const logGain = field ? field.gain[4 * i + c] * field.gain[4 * i + 3] : 0
      color[i * 3 + c] = Math.min(0.92, 1.7 * linear[i * 3 + c] * 2 ** logGain)
    }
  }

  const planes = Array.from({ length: 8 }, () => new Float32Array(width * height))
  const rays = offsets(w, h)
  for (let k = 0; k < width * height; k++) {
    const x = Math.floor((k % width + 0.5) * w / width)
    const y = Math.floor(((k / width | 0) + 0.5) * h / height)
    const i = (y * w + x) * 3
    if (!p[i + 2]) continue
    const radius2 = (0.46 * p[i + 2]) ** 2
    for (const ray of rays) {
      let horizon = 0
      for (const { dx, dy } of ray) {
        const qx = x + dx, qy = y + dy
        if (qx < 0 || qx >= w || qy < 0 || qy >= h) break
        const j = (qy * w + qx) * 3
        if (!p[j + 2]) continue
        const vx = p[j] - p[i], vy = p[j + 1] - p[i + 1], vz = p[j + 2] - p[i + 2]
        const d2 = vx * vx + vy * vy + vz * vz
        if (d2 < 1e-10 || d2 > 6 * radius2) continue
        const inv = 1 / Math.sqrt(d2)
        const elevation = (normal[i] * vx + normal[i + 1] * vy + normal[i + 2] * vz) * inv
        if (elevation <= 0.09) continue
        // cos 加权半球内的投影立体角，深度误差留出约 5° 的容差。
        const covered = ((elevation - 0.09) / 0.91) ** 2 / (1 + d2 / radius2)
        if (covered <= horizon) continue
        const area = (covered - horizon) / DIRECTIONS
        horizon = covered
        planes[3][k] += area
        const facing = -(normal[j] * vx + normal[j + 1] * vy + normal[j + 2] * vz) * inv
        if (facing <= 0) continue
        const weight = area * Math.sqrt(facing)
        planes[7][k] += weight
        for (let c = 0; c < 3; c++) {
          planes[c][k] += weight * normal[j + c]
          planes[c + 4][k] += weight * color[j + c]
        }
      }
    }
  }
  const result = encode(planes, width, height)
  const scattered = field && scatteredEvidence(scene, field, width, height)
  if (scattered) {
    const filtered = boxMean(scattered, width, height, 1)
    for (let i = 0; i < filtered.length; i++) result.reflectance[4 * i + 3] = Math.round(255 * filtered[i])
  } else if (!field && window) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      result.reflectance[4 * (y * width + x) + 3] = Math.round(255 * window((x + 0.5) / width, (y + 0.5) / height))
    }
  }
  return { width, height, ...result }
}
