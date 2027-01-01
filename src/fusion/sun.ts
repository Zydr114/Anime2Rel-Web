import { clamp } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { LightCandidate } from '@/analysis/protocol'
import type { DirectionalLight, Light } from '@/lighting/model'

/** 原图主光与当前灯表之间的对应关系。不能靠灯的排序或“当前最亮的灯”猜测。 */
export interface PhotoSun {
  /** 仅影响背景的灯表下标（已滤除轮廓光）。 */
  index: number
  /** 全部启用的灯中的下标，供立绘的受光、投影匹配。 */
  characterIndex: number
  /** 仅原方向保留照片中实测的遮挡，光源偏转后交给几何追踪。 */
  alignment: number
  original: Vec3
  current: Vec3
  /** 小角度范围内可使用照片重建遮挡。 */
  projection: number
  /** 当前太阳 RGB 辐照度相对原始太阳的倍率。 */
  ratio: Vec3
}

/** 根据来源匹配，旧工程没有主光标记时使用估计器和置信度。先匹配再检查开关，避免停用后误选第二盏。 */
export function originalSun(source: LightCandidate, lights: readonly Light[]): DirectionalLight | undefined {
  const primary = lights.find((l) => l.type === 'directional' && l.origin?.primary)
  if (primary?.type === 'directional') return primary
  return lights.find((l): l is DirectionalLight => l.type === 'directional' && !!l.origin && l.origin.primary === undefined
    && l.origin.sources.join() === source.sources.join() && Math.abs(source.confidence - l.origin.confidence) < 1e-5)
}

export function photoSun(source: LightCandidate | undefined, lights: readonly Light[]): PhotoSun | null {
  if (source?.type !== 'directional' || source.intensity < 1e-5) return null
  const enabled = lights.filter((l) => l.enabled)
  const sun = originalSun(source, lights)
  if (!sun?.enabled) return { index: -1, characterIndex: -1, alignment: 0, original: source.direction, current: source.direction, projection: 0, ratio: [0, 0, 0] }
  const [x, y, z] = source.direction
  const d = sun.direction
  const angle = Math.acos(clamp(x * d[0] + y * d[1] + z * d[2], -1, 1)) * 180 / Math.PI
  const t = clamp((angle - 0.5) / 10, 0, 1)
  const ramp = (x: number) => {
    const v = clamp(x, 0, 1)
    return v * v * (3 - 2 * v)
  }
  return {
    original: source.direction,
    current: d,
    projection: ramp((angle - 0.12) / 2.5) * (1 - ramp((angle - 7) / 18)),
    index: enabled.filter((l) => l.type !== 'rim').indexOf(sun),
    characterIndex: enabled.indexOf(sun),
    alignment: 1 - t * t * (3 - 2 * t),
    ratio: sun.color.map((v, c) => clamp(sun.intensity * v / Math.max(source.color[c] * source.intensity, 0.001), 0, 12)) as Vec3,
  }
}
