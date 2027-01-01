/**
 * 晴天浅积水的保守识别。寻找同时有蓝天、相近色相的光滑水平面和粗糙干地的照片。
 * 必须存在镜面内的亮度、色度变化。单色蓝漆、均匀阴影或单纯湿亮的路面没有足够证据。
 * 这不是水体分割器。独立的水面遮挡模式仍然由用户指定。
 */
import { clamp } from '@/algo/geometry'
import { boxMean } from '@/algo/raster'
import type { Scene } from './scene'

export interface Puddles {
  width: number
  height: number
  /** R 局部镜面，G 天空倒影，B 干湿过渡，A 天光色相。 */
  mask: Uint8Array
}

const smooth = (lo: number, hi: number, x: number) => {
  const t = clamp((x - lo) / (hi - lo), 0, 1)
  return t * t * (3 - 2 * t)
}

export function findPuddles({ width, height, normal, confidence, linear, luma, sky }: Scene): Puddles | undefined {
  const n = width * height
  if (n < 1200) return
  // 对数色度向量与曝光无关。用真实天空样本约束沿蓝色轴的方向。
  let r0 = 0, b0 = 0, count = 0
  for (let i = 0; i < n * 0.53; i++) {
    if (sky[i] < 0.75 || luma[i] < 0.18) continue
    const g = linear[i * 3 + 1] + 0.005
    const r = Math.log2(g / (linear[i * 3] + 0.005))
    const b = Math.log2((linear[i * 3 + 2] + 0.005) / g)
    if (r <= 0.2 || b <= 0.13) continue
    r0 += r
    b0 += b
    count++
  }
  if (count < 0.012 * n) return
  const magnitude = Math.hypot(r0, b0)
  r0 /= magnitude
  b0 /= magnitude
  const mean = boxMean(luma, width, height, 1)
  const high = new Float32Array(n)
  // 限制单个高反差边缘的贡献。单条岸线或栏杆不能充当一片粗糙颗粒。
  for (let i = 0; i < n; i++) high[i] = Math.min(0.49, Math.abs(luma[i] - mean[i]) / (0.015 + luma[i]))
  const detail = boxMean(high, width, height, 2)
  const floor = new Float32Array(n)
  const blue = new Float32Array(n)
  const seeds = new Float32Array(n)
  let mass = 0, sum = 0, sum2 = 0, rough = 0
  for (let i = Math.floor(n * 0.33); i < n; i++) {
    const f = smooth(0.62, 0.91, normal[3 * i + 1]) * smooth(0.38, 0.73, confidence[i]) * (1 - sky[i])
    if (f < 0.01) continue
    floor[i] = f
    const g = linear[i * 3 + 1] + 0.005
    const r = Math.log2(g / (linear[i * 3] + 0.005))
    const b = Math.log2((linear[i * 3 + 2] + 0.005) / g)
    const radial = r * r0 + b * b0
    const deviation = Math.abs(r * b0 - b * r0)
    blue[i] = smooth(0.22, 0.66, radial) * (1 - smooth(0.18, 0.5, deviation / Math.max(radial, 0.4)))
    const weight = f * blue[i] * (1 - smooth(0.035, 0.105, detail[i])) * smooth(0.035, 0.14, luma[i])
    seeds[i] = weight
    mass += weight
    sum += weight * luma[i]
    sum2 += weight * luma[i] ** 2
    rough += f * (1 - blue[i]) * smooth(0.13, 0.28, detail[i])
  }
  if (mass < 0.016 * n || rough < 0.022 * n) return
  // 使用相对亮度的离散程度，暗色底材上的变化也应当有效。
  const average = sum / mass
  if (sum2 / mass - average ** 2 < (0.14 * (average + 0.045)) ** 2) return
  const radius = Math.max(3, Math.round(Math.max(width, height) / 35))
  const near = boxMean(seeds, width, height, radius)
  const wide = boxMean(seeds, width, height, 4 * radius)
  const mask = new Uint8Array(n * 4)
  // 从蓝天证据延伸到附近白云、高光及树木倒影。砂砾等高频材质优先保留漫反射。
  let clouds = 0
  for (let i = 0; i < n; i++) {
    if (!floor[i]) continue
    const local = smooth(0.008, 0.15, near[i])
    const reach = Math.max(local, 0.9 * smooth(0.055, 0.38, wide[i]), blue[i] * smooth(0.018, 0.11, wide[i]))
    const fine = 1 - smooth(0.07, 0.2, detail[i])
    const bright = smooth(0.18, 0.46, luma[i])
    const open = Math.max(blue[i], bright * fine)
    const skyLight = Math.max(blue[i], bright) * smooth(0.01, 0.063, luma[i])
    const w = floor[i] * reach * Math.max(open, fine * 0.84)
    if (blue[i] < 0.4) clouds += w * bright
    mask[4 * i] = Math.round(255 * w)
    mask[4 * i + 1] = Math.round(255 * skyLight * w)
    mask[4 * i + 2] = Math.round(255 * floor[i] * reach * (1 - fine))
    mask[4 * i + 3] = Math.round(255 * blue[i])
  }
  if (clouds < 0.0018 * n) return
  return { width, height, mask }
}
