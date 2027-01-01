/** 文档中的光源（可撤销）：判别联合模型、类型守卫、默认值，以及由分析候选、画面位置创建光源。 */
import { fromAngles, normalize, pixelToRay, sceneDepth, type DepthScale } from '@/algo/camera'
import type { Point, Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { Estimator, LightCandidate, SunSamples } from '@/analysis/protocol'

export type LightType = 'directional' | 'point' | 'spot' | 'area' | 'rim'

export const LIGHT_TYPES: readonly LightType[] = ['directional', 'point', 'spot', 'area', 'rim']

/** 着色器统一整型标签（与 src/engine/lightEval.ts 一致） */
export const LIGHT_TYPE_TAG = {
  directional: 0,
  point: 1,
  spot: 2,
  area: 3,
  rim: 4,
} as const satisfies Record<LightType, 0 | 1 | 2 | 3 | 4>

export type LightTypeTag = (typeof LIGHT_TYPE_TAG)[LightType]

/** 文档像素坐标与该处的归一化逆深度（1 为照片中最近的景物；在 3D 视图中可以放得更近，大于 1） */
export interface LightPosition {
  x: number
  y: number
  depth: number
}

export interface LightOrigin {
  /** 原照片主方向光。旋转、排序和重新打开工程后仍可追踪。 */
  primary?: boolean
  sources: Estimator[]
  confidence: number
}

export interface LightBase {
  id: string
  type: LightType
  enabled: boolean
  /** 线性 RGB，最大分量为 1 */
  color: Vec3
  /** 通过色温设置颜色时记录色温，其他方式改色后为 null */
  kelvin: number | null
  /** 与背景像素同一量纲的强度 */
  intensity: number
  /** 软硬度 [0,1] */
  softness: number
  /** 来自自动分析的候选：参与的估计器与置信度 */
  origin: LightOrigin | null
}

/** 方向光（太阳 / 天光）：direction 为指向光源的单位向量（相机空间：x 右、y 上、z 指向相机） */
export interface DirectionalLight extends LightBase {
  type: 'directional'
  direction: Vec3
  /** 用户明确指定了灯色，即使取色与拍摄原色相同也不跟随日落自动变色。 */
  manualColor?: boolean
  /** 主动选择了日照预设，按标定仰角联动天光。恢复原光时取消。 */
  solar?: boolean
}

/** 点光源：位于文档像素与归一化逆深度处，按物理半衰半径平方反比衰减 */
export interface PointLight extends LightBase {
  type: 'point'
  position: LightPosition
  /** 物理衰减半衰半径（米）；null 表示自动跟随场景参考距离 */
  radius: number | null
}

/** 聚光灯：从 position 沿照射方向 direction（相机空间单位向量）投射内外锥角光锥 */
export interface SpotLight extends LightBase {
  type: 'spot'
  position: LightPosition
  /** 照射方向（从灯指向受照目标的单位向量，相机空间） */
  direction: Vec3
  /** 物理衰减半衰半径（米）；null 表示自动跟随场景参考距离 */
  radius: number | null
  /** 内锥半角（弧度） */
  innerAngle: number
  /** 外锥半角（弧度，大于 innerAngle） */
  outerAngle: number
}

/** 矩形面光源（柔光箱）：位于 position，发光面法线为 direction，上方向为 up，物理尺寸 width × height（米） */
export interface AreaLight extends LightBase {
  type: 'area'
  position: LightPosition
  /** 发光面法线（指向受照一侧的单位向量，相机空间） */
  direction: Vec3
  /** 发光面上方向参考向量（相机空间） */
  up: Vec3
  /** 矩形发光面宽度（米） */
  width: number
  /** 矩形发光面高度（米） */
  height: number
  /** 物理衰减半衰半径（米）；null 表示自动跟随场景参考距离 */
  radius: number | null
}

/** 独立轮廓光：仅作用于立绘边缘轮廓通道与后期轮廓光束，不参与漫反射和背景重光照 */
export interface RimLight extends LightBase {
  type: 'rim'
  /** 指向光源的单位向量（相机空间，与方向光约定一致） */
  direction: Vec3
  /** 轮廓带宽度倍率 */
  width: number
  /** 边缘包裹范围 [0, 1] */
  wrap: number
  /** 固定为 false：不污染背景重光照 */
  affectsBackground: false
}

export type Light = DirectionalLight | PointLight | SpotLight | AreaLight | RimLight

/** 删除或撤销光源后，检查器和画布吸管仍应操作同一盏可见的灯。 */
export function resolveActiveLight(lights: readonly Light[], selectedId: string | null): Light | null {
  return lights.find((light) => light.id === selectedId) ?? lights[0] ?? null
}

/** 用于状态更新的分布式局部补丁类型 */
export type LightPatch =
  | Partial<Omit<DirectionalLight, 'id' | 'type'>>
  | Partial<Omit<PointLight, 'id' | 'type'>>
  | Partial<Omit<SpotLight, 'id' | 'type'>>
  | Partial<Omit<AreaLight, 'id' | 'type'>>
  | Partial<Omit<RimLight, 'id' | 'type'>>

export interface LightingDoc {
  /** 手动指定的同材质明暗参照，绑定本背景。 */
  samples?: SunSamples
  lights: Light[]
  /** 环境光强度倍率 */
  ambient: number
  /** 光源列表来自哪张背景的分析结果；与当前背景不一致时，分析完成后自动替换 */
  analyzedFor: string | null
}

export const DEFAULT_LIGHTING: LightingDoc = { lights: [], ambient: 1, analyzedFor: null }
export const MAX_LIGHTS = 8
/** 空间光源归一化逆深度的上限：3D 视图中的灯可以比照片中最近的景物还近，实际由离原相机的最近距离限制（见 src/scene3d/layout.ts） */
export const MAX_LIGHT_DEPTH = 1e4
export const DEFAULT_INTENSITY = 0.5
/** 置信度达到该值的点光源候选默认启用；方向光只默认启用排名最高的一个，避免同一个太阳被叠加两次 */
export const POINT_ENABLE_CONFIDENCE = 0.4

export const DEFAULT_SPOT_INNER = (20 * Math.PI) / 180
export const DEFAULT_SPOT_OUTER = (40 * Math.PI) / 180
export const DEFAULT_AREA_WIDTH = 1.2
export const DEFAULT_AREA_HEIGHT = 0.8
export const DEFAULT_RIM_WIDTH = 1.0
export const DEFAULT_RIM_WRAP = 0.45

// ---- 类型守卫 ----

export const isLightType = (v: unknown): v is LightType => typeof v === 'string' && (LIGHT_TYPES as readonly string[]).includes(v)
export const isDirectionalLight = (l: Light): l is DirectionalLight => l.type === 'directional'
export const isPointLight = (l: Light): l is PointLight => l.type === 'point'
export const isSpotLight = (l: Light): l is SpotLight => l.type === 'spot'
export const isAreaLight = (l: Light): l is AreaLight => l.type === 'area'
export const isRimLight = (l: Light): l is RimLight => l.type === 'rim'
export const hasLightPosition = (l: Light): l is PointLight | SpotLight | AreaLight =>
  l.type === 'point' || l.type === 'spot' || l.type === 'area'
export const hasLightDirection = (l: Light): l is DirectionalLight | SpotLight | AreaLight | RimLight => l.type !== 'point'
export const hasLightRadius = (l: Light): l is PointLight | SpotLight | AreaLight => hasLightPosition(l)

/** 固定在原相机中轴、归一化逆深度 0.5 的场景尺度。自动半径和背景
 * 曝光参照只随场景标定变化，不随立绘位置、显隐或有无立绘而变化。 */
export function lightReferenceDistance(scale: DepthScale): number {
  return Math.max(sceneDepth(0.5, scale), 1e-4)
}

/** 空间光源的有效物理衰减半径（米）：优先使用光源自带半径，否则回退到场景参考距离。 */
export function pointLightRadius(light: { radius?: number | null }, fallback: number): number {
  return light.radius != null && Number.isFinite(light.radius) && light.radius > 1e-4 ? light.radius : Math.max(fallback, 1e-4)
}

/** 正交化矩形面光源的局部基轴（相机空间）：normal 为发光面法线，right 与 up 相互正交且为单位向量。 */
export function areaLightBasis(direction: Vec3, upHint: Vec3 = [0, 1, 0]): { normal: Vec3; right: Vec3; up: Vec3 } {
  const normal = normalize(direction)
  const hint = normalize(upHint)
  const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const fallback: Vec3 = Math.abs(normal[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const rawRight = cross(hint, normal)
  const rightLen = Math.hypot(...rawRight)
  const right = rightLen > 1e-4 ? ([rawRight[0] / rightLen, rawRight[1] / rightLen, rawRight[2] / rightLen] as Vec3) : normalize(cross(fallback, normal))
  const up = normalize(cross(normal, right))
  return { normal, right, up }
}

let counter = 0
export function newLightId(): string {
  return `light-${++counter}`
}

function baseFields<T extends LightType>(type: T, intensity: number, softness: number, id = newLightId()): LightBase & { type: T } {
  return {
    id,
    type,
    enabled: true,
    color: [1, 1, 1],
    kelvin: null,
    intensity,
    softness,
    origin: null,
  }
}

/** reference 为 true 时只作只读曝光参照，交互中不消耗文档灯光 ID。 */
export function lightsFromCandidates(candidates: readonly LightCandidate[], doc: Size, reference = false): Light[] {
  const firstDirectional = candidates.findIndex((c) => c.type === 'directional')
  return candidates.map((c, i): Light => {
    const id = reference ? `reference-${i}` : undefined
    const enabled = c.type === 'directional' ? i === firstDirectional : c.confidence >= POINT_ENABLE_CONFIDENCE
    const origin: LightOrigin = { sources: c.sources, confidence: c.confidence }
    if (c.type === 'directional') origin.primary = i === firstDirectional
    if (c.type === 'point') {
      const position: LightPosition = c.position
        ? { x: c.position.u * doc.width, y: c.position.v * doc.height, depth: c.position.depth }
        : { x: doc.width / 2, y: doc.height / 2, depth: 0.5 }
      return {
        ...baseFields('point', c.intensity, c.softness, id),
        enabled,
        position,
        radius: null,
        color: c.color,
        origin,
      }
    }
    return {
      ...baseFields('directional', c.intensity, c.softness, id),
      enabled,
      direction: c.direction,
      color: c.color,
      origin,
    }
  })
}

/** 新的方向光：默认从左前上方照来。 */
export function newDirectionalLight(intensity = DEFAULT_INTENSITY): DirectionalLight {
  return {
    ...baseFields('directional', intensity, 0.2),
    direction: fromAngles((-35 * Math.PI) / 180, (40 * Math.PI) / 180),
  }
}

/** 新的点光源：位于文档像素 (x, y)、归一化逆深度 depth 处。 */
export function newPointLight(position: LightPosition, intensity = DEFAULT_INTENSITY, radius: number | null = null): PointLight {
  return {
    ...baseFields('point', intensity, 0.4),
    position,
    radius,
  }
}

/** 新的聚光灯：默认斜向下方照向人物。 */
export function newSpotLight(
  position: LightPosition,
  direction: Vec3 = normalize([0, -0.75, -0.66]),
  intensity = DEFAULT_INTENSITY,
  radius: number | null = null,
): SpotLight {
  return {
    ...baseFields('spot', intensity, 0.25),
    position,
    direction: normalize(direction),
    radius,
    innerAngle: DEFAULT_SPOT_INNER,
    outerAngle: DEFAULT_SPOT_OUTER,
  }
}

/** 新的矩形面光源（柔光箱）：默认斜向照向人物。 */
export function newAreaLight(
  position: LightPosition,
  direction: Vec3 = normalize([-0.35, -0.25, -0.9]),
  intensity = DEFAULT_INTENSITY,
  radius: number | null = null,
): AreaLight {
  return {
    ...baseFields('area', intensity, 0.55),
    position,
    direction: normalize(direction),
    up: [0, 1, 0],
    width: DEFAULT_AREA_WIDTH,
    height: DEFAULT_AREA_HEIGHT,
    radius,
  }
}

/** 新的独立轮廓光：默认从右后上方逆光打亮人物轮廓，不影响背景。 */
export function newRimLight(
  direction: Vec3 = fromAngles((145 * Math.PI) / 180, (25 * Math.PI) / 180),
  intensity = 1.0,
): RimLight {
  return {
    ...baseFields('rim', intensity, 0.2),
    direction: normalize(direction),
    width: DEFAULT_RIM_WIDTH,
    wrap: DEFAULT_RIM_WRAP,
    affectsBackground: false,
  }
}

/**
 * 新灯在画面上的默认位置（docs/Plan.md §3.7 M8.9）：人物肩部的斜上方，约在头部的高度，放在画面中空间较大的一侧。
 * @param box 立绘不透明区域的四个角（文档像素，见 characterBox）；没有立绘时为空，放在画面中央偏上
 */
export function lampPosition(box: readonly Point[], doc: Size): Point {
  if (box.length === 0) return { x: doc.width * 0.5, y: doc.height * 0.3 }
  const xs = box.map((p) => p.x)
  const ys = box.map((p) => p.y)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const cx = (x0 + x1) / 2
  const side = cx < doc.width / 2 ? 1 : -1
  const clamp = (v: number, hi: number) => Math.min(Math.max(v, 0), hi)
  return { x: clamp(cx + side * 0.6 * (x1 - x0), doc.width), y: clamp(y0 + 0.1 * (y1 - y0), doc.height) }
}

/** 在画面上的点 p 处添加光源：落在天空里是方向光（穿过该像素的射线），否则是位于该处深度的点光源。 */
export function newLightAt(
  p: Point,
  doc: Size,
  fovDeg: number,
  sample: { depth: number; sky: number },
  intensity = DEFAULT_INTENSITY,
): DirectionalLight | PointLight {
  if (sample.sky > 0.5) {
    return {
      ...baseFields('directional', intensity, 0.1),
      direction: pixelToRay(p, doc, fovDeg),
    }
  }
  return newPointLight({ x: p.x, y: p.y, depth: sample.depth }, intensity)
}
