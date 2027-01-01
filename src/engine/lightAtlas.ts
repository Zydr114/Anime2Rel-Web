/** 背景重新投影的灯与照到立绘的灯共用同一份几何。 */
import type { Vec3 } from '@/algo/sh'
import { backgroundLights, BG_SHADOW_LIGHTS, type BackgroundRelightParams } from '@/fusion/bgRelight'
import type { FusionLight } from '@/fusion/params'
import { LIGHT_TYPE_TAG, type Light } from '@/lighting/model'

const MAX_WIDTH = 1024

export interface Projector {
  local: boolean
  /** 方向光为指向太阳的单位向量，局部光源为相机空间位置。 */
  vector: Vec3
  softness: number
  /** 矩形灯的等效半径，米。 */
  radius?: number
}

export interface LightPlan {
  lights: Projector[]
  /** 前几盏灯为背景灯，顺序对应 shadowLightIndices。 */
  background: number
  /** 立绘收到的主光。无对应投影时为 −1，改用屏幕空间查询。 */
  receiver: number
}

function projector(light: FusionLight): Projector {
  const local = light.typeTag !== LIGHT_TYPE_TAG.directional
  return {
    local,
    vector: local ? light.position : light.direction,
    softness: light.params[0],
    radius: light.typeTag === LIGHT_TYPE_TAG.area ? Math.sqrt(Math.hypot(...light.right) * Math.hypot(...light.up)) : 0,
  }
}

/** 灯光强度和色温不影响几何。角色可以使用空闲槽位，不能挤走背景的主灯。 */
export function sceneLights(bg: BackgroundRelightParams | null, receive?: FusionLight): LightPlan {
  const lights: Projector[] = []
  if (bg?.enabled && bg.shadow > 0) {
    for (const index of bg.shadowLightIndices) {
      if (index < 0) break
      lights.push(projector(bg.lights[index]))
    }
  }
  const background = lights.length
  let receiver = -1
  if (receive) {
    const lamp = projector(receive)
    receiver = lights.findIndex((l) => l.local === lamp.local && l.radius === lamp.radius &&
      l.vector.every((n, k) => Math.abs(n - lamp.vector[k]) < 1e-6))
    if (receiver < 0 && lights.length < BG_SHADOW_LIGHTS) receiver = lights.push(lamp) - 1
  }
  return { lights, background, receiver }
}

/**
 * 返回角色投影联动强度及对应的背景投影槽。角色灯序包含轮廓光，背景排除轮廓光，
 * newOnly 还会重排已有灯。只扣除同一盏灯已经被挡住的部分，原光透射率另算。
 */
export function castSceneWeight(bg: BackgroundRelightParams | null, lights: readonly Light[], casterIndex: number): [number, number] {
  if (!bg?.enabled || bg.shadow <= 0 || casterIndex < 0) return [0, 0]
  const caster = lights.filter((l) => l.enabled)[casterIndex]
  const i = backgroundLights(lights, bg.mode).indexOf(caster)
  if (i < 0) return [0, 0]
  const slot = bg.shadowLightIndices.indexOf(i)
  if (slot < 0) return [0, 0]
  const replay = bg.mode === 'replace' && bg.sun?.index === i ? bg.sun.alignment * bg.recovery : 0
  return [Math.min(1, bg.strength * bg.shadow * bg.lights[i].deltaWeight * (1 - replay)), slot]
}

/**
 * 竖排最多三盏灯。首盏方向光占一个正方形，次方向光占半边长的正方形，
 * 局部灯的两个半球各占半边长的正方形。单灯最大 1024²，三灯不超过 1024 × 2048。
 */
export function atlasLayout(lights: readonly Projector[], maxEdge: number) {
  const sun = lights.findIndex((l) => !l.local)
  const rows = lights.length + Number(sun >= 0)
  const width = Math.min(MAX_WIDTH, 2 * Math.floor(maxEdge / Math.max(2, rows)))
  const height = rows * width / 2
  let row = 0
  const slots = lights.map((l, i) => {
    const lines = i === sun ? 2 : 1
    const slot = { y: row / rows, width: i === sun || l.local ? 1 : 0.5, height: lines / rows, size: lines * width / 2 }
    row += lines
    return slot
  })
  return { width, height, slots }
}
