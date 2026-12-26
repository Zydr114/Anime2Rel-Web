/**
 * 模块化光源类型注册表：集中声明每种光源的名称、图标、默认工厂、属性描述符、方向球样式与 2D/3D 交互能力。
 * 未来新增光源类型只需在此注册条目并在着色器 evalTaggedLight 中添加对应分支，无需逐处修改二元判断。
 */
import { normalize } from '@/algo/camera'
import type { Vec3 } from '@/algo/sh'
import {
  LIGHT_TYPE_TAG,
  LIGHT_TYPES,
  newAreaLight,
  newDirectionalLight,
  newPointLight,
  newRimLight,
  newSpotLight,
  type Light,
  type LightPosition,
  type LightType,
  type LightTypeTag,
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

export interface LightFieldDescriptor {
  key: string
  label: string
  min: number
  max: number
  step: number
  unit: string
  defaultValue: number
}

export interface CreateLightContext {
  /** 空间光源默认放置位置（文档像素与归一化逆深度） */
  position?: LightPosition
  /** 空间光源默认物理衰减半径（米） */
  radius?: number | null
  /** 空间光源默认瞄准方向（从光源指向目标，相机空间单位向量） */
  aimDirection?: Vec3
}

export interface LightTypeSpec {
  type: LightType
  typeTag: LightTypeTag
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
  fields: readonly LightFieldDescriptor[]
  createDefault: (ctx?: CreateLightContext) => Light
}

const DEFAULT_POS: LightPosition = { x: 500, y: 240, depth: 0.5 }

export const LIGHT_REGISTRY: Record<LightType, LightTypeSpec> = {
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
      { key: 'innerAngle', label: '内锥角', min: 2, max: 80, step: 1, unit: '°', defaultValue: 20 },
      { key: 'outerAngle', label: '外锥角', min: 5, max: 88, step: 1, unit: '°', defaultValue: 40 },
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
      { key: 'width', label: '发光面宽度', min: 0.1, max: 6, step: 0.05, unit: 'm', defaultValue: 1.2 },
      { key: 'height', label: '发光面高度', min: 0.1, max: 6, step: 0.05, unit: 'm', defaultValue: 0.8 },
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
      { key: 'width', label: '轮廓宽度', min: 0.25, max: 3.0, step: 0.05, unit: '×', defaultValue: 1.0 },
      { key: 'wrap', label: '边缘包裹', min: 0, max: 1, step: 0.02, unit: '', defaultValue: 0.45 },
    ],
    createDefault: () => newRimLight(undefined, 1.0),
  },
}

export const LIGHT_TYPE_LIST: readonly LightTypeSpec[] = LIGHT_TYPES.map((t) => LIGHT_REGISTRY[t])

export function getLightSpec(type: LightType): LightTypeSpec {
  return LIGHT_REGISTRY[type]
}
