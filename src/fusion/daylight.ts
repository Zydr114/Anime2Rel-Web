/**
 * 编辑太阳时以相机标定出的重力轴作为天顶。所有变化都相对于拍摄时刻，
 * 不反写灯表，恢复原方向时没有漂移。显式设置的光色和色温优先。
 */
import { fromAngles, toAngles } from '@/algo/camera'
import { clamp } from '@/algo/geometry'
import { kelvinToRgb } from '@/algo/kelvin'
import type { Vec3 } from '@/algo/sh'
import type { AnalysisResult, LightCandidate } from '@/analysis/protocol'
import type { DirectionalLight, LightingDoc, LightPatch } from '@/lighting/model'
import { cameraUp, fromGround, toGround, type SceneSpatialDoc } from '@/spatial/camera'
import type { FusionDoc } from './model'
import { originalSun, photoSun } from './sun'

export interface Daylight {
  up: Vec3
  direction: Vec3
  /** 接近地平线的程度；0 为拍摄原光，1 为日落时的光色。 */
  dusk: number
  /** 关闭太阳时转为更漫射的天空。 */
  overcast: number
  /** 环境 SH 各通道的相对亮度。 */
  skyScale: Vec3
  /** 只有画面中确有天空时才加入远景散射。 */
  outdoor: number
  /** 室内天光模型。接收面与窗外透射光分开处理。 */
  window?: boolean
}

export interface DaylightSolution {
  lighting: LightingDoc
  state?: Daylight
}

const sat = (x: number) => clamp(x, 0, 1)
const smooth = (x: number) => {
  const t = sat(x)
  return t * t * (3 - 2 * t)
}
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

export function daylightFor(
  settings: FusionDoc['backgroundRelight'], lighting: LightingDoc,
  scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, analysis?: AnalysisResult,
): DaylightSolution {
  const weight = settings.enabled && settings.mode === 'replace' ? settings.daylight ?? 0 : 0
  if (weight <= 0 || !analysis) return { lighting }
  const source = analysis.candidates[analysis.sunField?.source ?? analysis.candidates.findIndex((l) => l.type === 'directional')]
  if (!source) return { lighting }
  const l = originalSun(source, lighting.lights)
  const outdoor = smooth((analysis.report.skyFraction - 0.003) / 0.02)
  const window = source?.sources.includes('F')
  if (!l?.solar && (analysis.diffuse || (!analysis.sunField && !outdoor && !window && !source.sources.includes('A')))) return { lighting }
  const up = cameraUp(scene)
  const oldSin = dot(up, source.direction)
  if (oldSin < 0.02 && !l?.solar) return { lighting }
  const sun = photoSun(source, lighting.lights)
  if (!sun) return { lighting }
  const direction = l?.direction ?? source.direction
  const energy = l?.enabled ? l.intensity / Math.max(source.intensity, 1e-4) : 0
  const h = dot(up, direction)
  const moved = 1 - sun.alignment
  const lower = sat((oldSin - h) / Math.max(oldSin - 0.055, 0.12))
  // 拍摄仰角可能被云、河面反光或相机俯角低估。用户点选时按当前标定仰角
  // 给出暮色。普通拖动仍以实拍为基准，回到原光后不会残留额外色偏。
  const progression = l?.solar ? 0.93 : moved * Math.sqrt(lower)
  const dusk = weight * progression * smooth((0.61 - h) / 0.54) * smooth(energy * 4)
  const overcast = weight * smooth(1 - energy)
  if (dusk + overcast < 1e-5 && !window) return { lighting }
  // 日落时直射偏黄红，未被太阳照到的半球由相对偏蓝的天空填充。
  const skyScale = [0.35, 0.46, 0.71].map((v, c) =>
    (1 + (v - 1) * dusk) * (1 + (c - 1) * overcast * 0.075)) as Vec3
  const state = { up, direction, dusk, overcast, skyScale, outdoor, window }
  if (!l?.enabled || !dusk || l.manualColor || l.kelvin !== null || l.color.some((v, c) => Math.abs(v - source.color[c]) > 0.015)) {
    return { lighting, state }
  }
  const warm = kelvinToRgb(2350 + 1450 * sat(h / 0.35))
  const color = l.color.map((v, c) => v + (warm[c] - v) * dusk) as Vec3
  const lights = lighting.lights.map((light) => light === l ? { ...light, color } : light)
  return { lighting: { ...lighting, lights }, state }
}

export function daylightAmbient(ambient: ArrayLike<number> | undefined, daylight?: Daylight) {
  return daylight && ambient ? Float64Array.from(ambient, (v, i) => v * daylight.skyScale[i % 3]) : ambient
}

export type SunPreset = 'original' | 'off' | 'noon' | 'sunset'

/** 用户设置的方位决定从画面哪一侧升落。还原只还原照片太阳，不改动手动灯。 */
export function sunPatch(
  key: SunPreset, light: DirectionalLight, source: LightCandidate, scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>,
): LightPatch {
  if (key === 'off') return { enabled: false }
  if (key === 'original') {
    return { enabled: true, direction: source.direction, color: source.color, intensity: source.intensity, kelvin: null, softness: source.softness, manualColor: false, solar: false }
  }
  const { azimuth } = toAngles(toGround(scene, light.direction))
  const elevation = (key === 'noon' ? 66 : 9) * Math.PI / 180
  const open = source.sources.includes('F') || source.softness === 1
  const intensity = open && light.intensity === source.intensity ? 0.54 : light.intensity || source.intensity
  const softness = open && light.softness === source.softness ? 0.1 : light.softness
  return { enabled: true, solar: true, intensity, softness, direction: fromGround(scene, fromAngles(azimuth, elevation)) }
}
