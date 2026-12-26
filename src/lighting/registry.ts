/**
 * 模块化光源类型注册表：集中声明每种光源的名称、图标、默认工厂、属性描述符、方向球样式与 2D/3D 交互能力。
 * 这是内置光源的静态注册表。新增类型还需实现文档模型、存档校验、CPU/GPU 求值及相应的空间几何。
 */
import { normalize } from '@/algo/camera'
import type { Vec3 } from '@/algo/sh'
import {
  DEFAULT_AREA_HEIGHT,
  DEFAULT_AREA_WIDTH,
  DEFAULT_RIM_WIDTH,
  DEFAULT_RIM_WRAP,
  DEFAULT_SPOT_INNER,
  DEFAULT_SPOT_OUTER,
  LIGHT_TYPE_TAG,
  LIGHT_TYPES,
  newAreaLight,
  newDirectionalLight,
  newPointLight,
  newRimLight,
  newSpotLight,
  type Light,
  type LightPatch,
  type LightPosition,
  type LightType,
} from './model'

export interface LightCapabilities {
  /** 是否具有 3D 空间位置（支持 2D/3D 位置拖拽、深度推拉与表面吸附） */
  hasPosition: boolean
  /** 是否具有朝向/方向向量 */
  hasDirection: boolean
  /** 是否支持 2D/3D 目标点/瞄准手柄拖拽（spot / area） */
  hasTarget: boolean
  /** 是否具有物理矩形尺寸 width × height（area） */
  hasSize: boolean
  /** 是否具有内外锥角（spot） */
  hasCone: boolean
  /** 是否具有物理衰减半径（point / spot / area） */
  hasRadius: boolean
  /** 是否具有独立轮廓光参数 width / wrap（rim） */
  hasRimParams: boolean
  /** 在光照方向球上的交互模式：drag=可直接拖拽方向，marker=展示等效来光标记，none=不显示 */
  sphereMode: 'drag' | 'marker' | 'none'
  /** 是否参与背景重光照 */
  affectsBackground: boolean
  /** 是否可作为主光源投射站立阴影 */
  castsShadow: boolean
}

type LightByType = { [L in Light as L['type']]: L }

export interface LightFieldDescriptor<T extends LightType> {
  key: T extends LightType ? keyof LightByType[T] & string : never
  label: string
  min: number
  max: number
  step: number
  defaultValue: number
  format: (value: number) => string
  read: (light: LightByType[T]) => number
  patch: (light: LightByType[T], value: number) => LightPatch
}

export interface CreateLightContext {
  /** 空间光源默认放置位置（文档像素与归一化逆深度） */
  position?: LightPosition
  /** 空间光源默认物理衰减半径（米） */
  radius?: number | null
  /** 空间光源默认瞄准方向（从光源指向目标，相机空间单位向量） */
  aimDirection?: Vec3
}

export interface LightTypeSpec<T extends LightType> {
  type: T
  typeTag: (typeof LIGHT_TYPE_TAG)[T]
  /** 简短中文名（用于芯片列表、编号前缀如「聚光灯 1」） */
  label: string
  /** 完整中文名（用于添加菜单与开关标签） */
  fullLabel: string
  /** 简洁图形徽标 */
  icon: string
  /** 光照方向球标记形状 */
  sphereMarker: 'circle' | 'diamond' | 'triangle' | 'square' | 'ring'
  /** 添加按钮是否依赖已加载背景 */
  requiresBackground: boolean
  capabilities: LightCapabilities
  fields: readonly LightFieldDescriptor<T>[]
  createDefault: (ctx?: CreateLightContext) => LightByType[T]
}

const DEFAULT_POS: LightPosition = { x: 500, y: 240, depth: 0.5 }

const RAD = Math.PI / 180
const degrees = (value: number) => `${Math.round(value)}°`
const meters = (value: number) => `${value.toFixed(2)} m`

export const LIGHT_REGISTRY: { [T in LightType]: LightTypeSpec<T> } = {
  directional: {
    type: 'directional',
    typeTag: LIGHT_TYPE_TAG.directional,
    label: '太阳',
    fullLabel: '太阳 / 方向光',
    icon: '☀',
    sphereMarker: 'circle',
    requiresBackground: false,
    capabilities: {
      hasPosition: false,
      hasDirection: true,
      hasTarget: false,
      hasSize: false,
      hasCone: false,
      hasRadius: false,
      hasRimParams: false,
      sphereMode: 'drag',
      affectsBackground: true,
      castsShadow: true,
    },
    fields: [],
    createDefault: () => newDirectionalLight(0.85),
  },
  point: {
    type: 'point',
    typeTag: LIGHT_TYPE_TAG.point,
    label: '点光',
    fullLabel: '点光源',
    icon: '●',
    sphereMarker: 'diamond',
    requiresBackground: true,
    capabilities: {
      hasPosition: true,
      hasDirection: false,
      hasTarget: false,
      hasSize: false,
      hasCone: false,
      hasRadius: true,
      hasRimParams: false,
      sphereMode: 'marker',
      affectsBackground: true,
      castsShadow: true,
    },
    fields: [],
    createDefault: (ctx) => newPointLight(ctx?.position ?? DEFAULT_POS, 1.1, ctx?.radius ?? null),
  },
  spot: {
    type: 'spot',
    typeTag: LIGHT_TYPE_TAG.spot,
    label: '聚光灯',
    fullLabel: '聚光灯',
    icon: '▼',
    sphereMarker: 'triangle',
    requiresBackground: true,
    capabilities: {
      hasPosition: true,
      hasDirection: true,
      hasTarget: true,
      hasSize: false,
      hasCone: true,
      hasRadius: true,
      hasRimParams: false,
      sphereMode: 'marker',
      affectsBackground: true,
      castsShadow: true,
    },
    fields: [
      {
        key: 'innerAngle', label: '内锥角', min: 2, max: 80, step: 1, defaultValue: DEFAULT_SPOT_INNER / RAD,
        format: degrees,
        read: (l) => l.innerAngle / RAD,
        patch: (l, deg) => ({ innerAngle: deg * RAD, outerAngle: Math.max(l.outerAngle, (deg + 2) * RAD) }),
      },
      {
        key: 'outerAngle', label: '外锥角', min: 5, max: 88, step: 1, defaultValue: DEFAULT_SPOT_OUTER / RAD,
        format: degrees,
        read: (l) => l.outerAngle / RAD,
        patch: (l, deg) => ({ outerAngle: deg * RAD, innerAngle: Math.max(2 * RAD, Math.min(l.innerAngle, (deg - 2) * RAD)) }),
      },
    ],
    createDefault: (ctx) =>
      newSpotLight(
        ctx?.position ?? DEFAULT_POS,
        ctx?.aimDirection ? normalize(ctx.aimDirection) : undefined,
        1.35,
        ctx?.radius ?? null,
      ),
  },
  area: {
    type: 'area',
    typeTag: LIGHT_TYPE_TAG.area,
    label: '面光源',
    fullLabel: '矩形面光源',
    icon: '▭',
    sphereMarker: 'square',
    requiresBackground: true,
    capabilities: {
      hasPosition: true,
      hasDirection: true,
      hasTarget: true,
      hasSize: true,
      hasCone: false,
      hasRadius: true,
      hasRimParams: false,
      sphereMode: 'marker',
      affectsBackground: true,
      castsShadow: true,
    },
    fields: [
      {
        key: 'width', label: '发光面宽度（米）', min: 0.1, max: 6, step: 0.05, defaultValue: DEFAULT_AREA_WIDTH,
        format: meters, read: (l) => l.width, patch: (_, width) => ({ width: Number(width.toFixed(2)) }),
      },
      {
        key: 'height', label: '发光面高度（米）', min: 0.1, max: 6, step: 0.05, defaultValue: DEFAULT_AREA_HEIGHT,
        format: meters, read: (l) => l.height, patch: (_, height) => ({ height: Number(height.toFixed(2)) }),
      },
    ],
    createDefault: (ctx) =>
      newAreaLight(
        ctx?.position ?? DEFAULT_POS,
        ctx?.aimDirection ? normalize(ctx.aimDirection) : undefined,
        1.15,
        ctx?.radius ?? null,
      ),
  },
  rim: {
    type: 'rim',
    typeTag: LIGHT_TYPE_TAG.rim,
    label: '轮廓光',
    fullLabel: '独立轮廓光',
    icon: '◎',
    sphereMarker: 'ring',
    requiresBackground: false,
    capabilities: {
      hasPosition: false,
      hasDirection: true,
      hasTarget: false,
      hasSize: false,
      hasCone: false,
      hasRadius: false,
      hasRimParams: true,
      sphereMode: 'drag',
      affectsBackground: false,
      castsShadow: false,
    },
    fields: [
      {
        key: 'width', label: '轮廓宽度倍率', min: 0.25, max: 3, step: 0.05, defaultValue: DEFAULT_RIM_WIDTH,
        format: (v) => `${v.toFixed(2)}×`, read: (l) => l.width, patch: (_, width) => ({ width }),
      },
      {
        key: 'wrap', label: '边缘包裹范围', min: 0, max: 1, step: 0.02, defaultValue: DEFAULT_RIM_WRAP,
        format: (v) => `${Math.round(v * 100)}%`, read: (l) => l.wrap, patch: (_, wrap) => ({ wrap }),
      },
    ],
    createDefault: () => newRimLight(undefined, 1.0),
  },
}

export const LIGHT_TYPE_LIST: readonly (typeof LIGHT_REGISTRY)[LightType][] = LIGHT_TYPES.map((t) => LIGHT_REGISTRY[t])

export function getLightSpec<T extends LightType>(type: T): (typeof LIGHT_REGISTRY)[T] {
  return LIGHT_REGISTRY[type]
}

/** 将字段绑定到匹配的光源，面板只处理显示单位下的数值。 */
export function lightInspectorFields<T extends LightType>(light: LightByType[T] & { type: T }) {
  const type: T = light.type
  const spec: LightTypeSpec<T> = LIGHT_REGISTRY[type]
  return spec.fields.map(({ read, patch, ...field }) => ({
    ...field,
    value: read(light),
    patch: (value: number) => patch(light, value),
  }))
}
