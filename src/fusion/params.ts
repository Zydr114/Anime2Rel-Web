/**
 * 由融合参数与统计量换算出的着色器参数（docs/Plan.md §3.3）。纯函数，GPU 实现见 src/engine/fusion.ts。
 * 颜色匹配：白平衡适配 → Oklab 影调曲线 → 饱和度收敛 → 环境色调；
 * 重光照：C · lerp(1, S(N) / S_ref, strength) + 轮廓光 + 高光，S_ref 是正面半球上的平均光照（独立轮廓光不参与 S_ref）。
 */
import { adaptationMatrix, luminance, type Mat3 } from '@/algo/cat'
import { normalize, sceneDepth, unproject, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import { evalSh, type ShRgb, type Vec3 } from '@/algo/sh'
import { pointAttenuation, wrapDiffuse } from '@/algo/shading'
import { monotoneCurve, type MonotoneCurve } from '@/algo/curve'
import {
  areaLightBasis,
  LIGHT_TYPE_TAG,
  pointLightRadius,
  type Light,
  type LightingDoc,
  type LightTypeTag,
} from '@/lighting/model'
import { RELIGHT_STYLES, type FusionDoc, type RelightStyle } from './model'
import type { BackgroundInfo, FusionStats } from './protocol'
import type { LabStats } from './stats'

/** 与 src/engine/passes.ts 的 PREVIEW_LIGHTS 一致 */
export const FUSION_LIGHTS = 8

/** 影调曲线每段斜率（对比度）的范围，防止背景过平或过陡时立绘被压扁或拉爆 */
const TONE_SLOPE = [0.4, 2.5] as const
/** 饱和度收敛的色度缩放范围 */
const SATURATION_SCALE = [0.4, 1.15] as const
/** 直射光可见度的范围：立绘周围比整张背景暗（如站在阴影里）时减弱直射光 */
const VISIBILITY = [0.4, 1.3] as const
/** 肤色保护时色调与饱和度调整保留的比例 */
export const SKIN_KEEP = 0.3

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

/** 白平衡适配矩阵：立绘按 D65 绘制，适配到按强度插值的背景白点。 */
export function whiteAdaptation(colorMatch: FusionDoc['colorMatch'], background: Vec3): Mat3 {
  const k = colorMatch.whiteBalance
  return adaptationMatrix([1, 1, 1], background.map((c) => 1 + (c - 1) * k))
}

/**
 * 影调曲线：立绘明度的 P1（黑位）与 P50（中间调）按强度映射到背景对应分位；P99 跟随中间调的曝光变化，
 * 而不是匹配背景的 P99——立绘周围的背景里往往没有白色物体，其最亮处并不代表光照的强弱。
 * 以中位数为支点限制两段的斜率，分位点重合等退化情况返回恒等曲线。
 */
export function toneCurve(character: LabStats, local: LabStats, strength: number): MonotoneCurve {
  const xs = character.quantiles
  const identity = monotoneCurve([0, 0.5, 1], [0, 0.5, 1])
  if (!(xs[1] - xs[0] > 1e-3 && xs[2] - xs[1] > 1e-3)) return identity
  const mid = xs[1] + (local.quantiles[1] - xs[1]) * strength
  const target = [xs[0] + (local.quantiles[0] - xs[0]) * strength, mid, (xs[2] * mid) / xs[1]]
  const lo = clamp((target[1] - target[0]) / (xs[1] - xs[0]), ...TONE_SLOPE)
  const hi = clamp((target[2] - target[1]) / (xs[2] - xs[1]), ...TONE_SLOPE)
  const ys = [target[1] - lo * (xs[1] - xs[0]), target[1], target[1] + hi * (xs[2] - xs[1])]
  return monotoneCurve(xs, ys)
}

/** 漫反射风格，与着色器一致 */
export function styleDiffuse(style: RelightStyle, cos: number, softness: number, cel: { threshold: number; softness: number }): number {
  if (style === 'soft') return ((cos + 1) / 2) ** 2
  if (style === 'cel') {
    const w = Math.max(cel.softness, 1e-3)
    const t = clamp((cos - cel.threshold + w) / (2 * w), 0, 1)
    return t * t * (3 - 2 * t)
  }
  return wrapDiffuse(cos, softness)
}

export interface FusionLight {
  /** 0=directional, 1=point, 2=spot, 3=area, 4=rim */
  typeTag: LightTypeTag
  /** 相机空间位置（point/spot/area 有效） */
  position: Vec3
  /** 方向向量：directional/rim 为指向光源单位向量；spot 为照射方向；area 为发光面法线 */
  direction: Vec3
  /** 面光源局部右轴（模长编码半宽 width/2） */
  right: Vec3
  /** 面光源局部上轴（模长编码半高 height/2） */
  up: Vec3
  /** 线性 RGB，已乘以强度和直射光可见度 */
  color: Vec3
  /** [softness, radius, p2, p3]：spot 为 cosInner/cosOuter，area 为 width/height，rim 为 width/wrap */
  params: [number, number, number, number]
}

/** 将文档中的任意光源打包为统一 GPU/CPU FusionLight 结构。 */
export function packFusionLight(
  l: Light,
  size: Size,
  fovDeg: number,
  depthScale: DepthScale,
  referenceDistance: number,
  visibility = 1,
): FusionLight {
  const color: Vec3 = [l.color[0] * l.intensity * visibility, l.color[1] * l.intensity * visibility, l.color[2] * l.intensity * visibility]
  switch (l.type) {
    case 'directional':
      return {
        typeTag: LIGHT_TYPE_TAG.directional,
        position: [0, 0, 0],
        direction: normalize(l.direction),
        right: [0, 0, 0],
        up: [0, 0, 0],
        color,
        params: [l.softness, referenceDistance, 0, 0],
      }
    case 'point': {
      const radius = pointLightRadius(l, referenceDistance)
      return {
        typeTag: LIGHT_TYPE_TAG.point,
        position: unproject(l.position, l.position.depth, size, fovDeg, depthScale),
        direction: [0, 0, 1],
        right: [0, 0, 0],
        up: [0, 0, 0],
        color,
        params: [l.softness, radius, 0, 0],
      }
    }
    case 'spot': {
      const radius = pointLightRadius(l, referenceDistance)
      const inner = clamp(l.innerAngle, 0.01, Math.PI / 2 - 0.02)
      const outer = clamp(Math.max(l.outerAngle, inner + 0.01), inner + 0.01, Math.PI / 2)
      return {
        typeTag: LIGHT_TYPE_TAG.spot,
        position: unproject(l.position, l.position.depth, size, fovDeg, depthScale),
        direction: normalize(l.direction),
        right: [0, 0, 0],
        up: [0, 0, 0],
        color,
        params: [l.softness, radius, Math.cos(inner), Math.cos(outer)],
      }
    }
    case 'area': {
      const radius = pointLightRadius(l, referenceDistance)
      const { normal, right, up } = areaLightBasis(l.direction, l.up)
      const halfW = Math.max(l.width * 0.5, 0.02)
      const halfH = Math.max(l.height * 0.5, 0.02)
      return {
        typeTag: LIGHT_TYPE_TAG.area,
        position: unproject(l.position, l.position.depth, size, fovDeg, depthScale),
        direction: normal,
        right: [right[0] * halfW, right[1] * halfW, right[2] * halfW],
        up: [up[0] * halfH, up[1] * halfH, up[2] * halfH],
        color,
        params: [l.softness, radius, l.width, l.height],
      }
    }
    case 'rim':
      return {
        typeTag: LIGHT_TYPE_TAG.rim,
        position: [0, 0, 0],
        direction: normalize(l.direction),
        right: [0, 0, 0],
        up: [0, 0, 0],
        color,
        params: [l.softness, 1, l.width, l.wrap],
      }
  }
}

/** CPU 侧统一求值单盏 FusionLight 在点 at（相机空间）处的等效方向与有效颜色，与 GPU evalTaggedLight 严格一致。 */
export function effectiveFusionLight(light: FusionLight, at: Vec3): { direction: Vec3; color: Vec3 } {
  switch (light.typeTag) {
    case LIGHT_TYPE_TAG.directional:
      return { direction: light.direction, color: light.color }
    case LIGHT_TYPE_TAG.rim:
      return { direction: light.direction, color: [0, 0, 0] }
    case LIGHT_TYPE_TAG.point: {
      const v: Vec3 = [light.position[0] - at[0], light.position[1] - at[1], light.position[2] - at[2]]
      const k = pointAttenuation(Math.hypot(...v), light.params[1])
      return { direction: normalize(v), color: [light.color[0] * k, light.color[1] * k, light.color[2] * k] }
    }
    case LIGHT_TYPE_TAG.spot: {
      const v: Vec3 = [light.position[0] - at[0], light.position[1] - at[1], light.position[2] - at[2]]
      const dist = Math.hypot(...v)
      const dir = normalize(v)
      const distAtten = pointAttenuation(dist, light.params[1])
      const spotCos = dot([-dir[0], -dir[1], -dir[2]], light.direction)
      const cone = smoothstep(light.params[3], light.params[2], spotCos)
      const k = distAtten * cone
      return { direction: dir, color: [light.color[0] * k, light.color[1] * k, light.color[2] * k] }
    }
    case LIGHT_TYPE_TAG.area: {
      const halfW = Math.max(Math.hypot(...light.right), 1e-4)
      const halfH = Math.max(Math.hypot(...light.up), 1e-4)
      const uAxis: Vec3 = [light.right[0] / halfW, light.right[1] / halfW, light.right[2] / halfW]
      const vAxis: Vec3 = [light.up[0] / halfH, light.up[1] / halfH, light.up[2] / halfH]
      const rel: Vec3 = [at[0] - light.position[0], at[1] - light.position[1], at[2] - light.position[2]]
      const pu = clamp(dot(rel, uAxis), -halfW, halfW)
      const pv = clamp(dot(rel, vAxis), -halfH, halfH)
      const closest: Vec3 = [
        light.position[0] + uAxis[0] * pu + vAxis[0] * pv,
        light.position[1] + uAxis[1] * pu + vAxis[1] * pv,
        light.position[2] + uAxis[2] * pu + vAxis[2] * pv,
      ]
      const v: Vec3 = [closest[0] - at[0], closest[1] - at[1], closest[2] - at[2]]
      const dist = Math.hypot(...v)
      const dir = normalize(v)
      const facing = smoothstep(-0.05, 0.15, dot([-dir[0], -dir[1], -dir[2]], light.direction))
      const k = pointAttenuation(dist, light.params[1]) * facing
      return { direction: dir, color: [light.color[0] * k, light.color[1] * k, light.color[2] * k] }
    }
  }
}

export interface FusionParams {
  // 颜色匹配
  cat: Mat3
  tone: MonotoneCurve
  /** 色度缩放（饱和度收敛） */
  chromaScale: number
  /** 环境色调：叠加到 a/b 上的偏移，明度低于 tintL 时按比例减弱 */
  tint: [number, number]
  tintL: number
  /** 肤色保护：1 开启 */
  skinProtect: number

  // 重光照
  relight: number
  style: number
  cel: { threshold: number; softness: number }
  /** 1 / S_ref（逐通道） */
  inverseReference: Vec3
  /** 已乘以环境光倍率 */
  ambient: ShRgb
  lights: FusionLight[]
  /** 立绘平面的相机参数：像素 → 相机空间位置 P = ((x − W/2)·k, (H/2 − y)·k, −depth) */
  plane: { k: number; depth: number }
  /** 点光源衰减的参考距离（相机到立绘中心） */
  referenceDistance: number
  /** 轮廓光与高光的系数（已除以 S_ref 的亮度）以及立绘中间调的线性亮度 */
  rim: number
  /** 独立轮廓光（typeTag=4）的归一化倍率，不依赖 S_ref 下限避免纯轮廓光时失效 */
  standaloneRim: number
  specular: number
  mid: number

  // 边缘与质感（文档像素）
  lightWrap: number
  wrapRadius: number
  feather: number
  /** 文档分辨率下的噪声标准差（sRGB 编码值，已乘以强度） */
  noise: Vec3
  decontaminate: boolean
  shrink: number
}

/** 余弦加权的正面半球采样（Fibonacci 螺旋），用于 S_ref */
const HEMISPHERE_SAMPLES = 128
const HEMISPHERE: Vec3[] = Array.from({ length: HEMISPHERE_SAMPLES }, (_, i) => {
  const u = (i + 0.5) / HEMISPHERE_SAMPLES
  const r = Math.sqrt(u)
  const phi = i * Math.PI * (3 - Math.sqrt(5))
  return [r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u)]
})

export interface FusionInputs {
  fusion: FusionDoc
  lighting: LightingDoc
  /** 相机视场角（长边，度） */
  fovDeg: number
  size: Size
  background: BackgroundInfo | null
  stats: FusionStats | null
  /** 分析得到的环境光；未分析时为 undefined */
  ambient: ArrayLike<number> | undefined
  /** 立绘中心（文档像素）与所在的归一化逆深度 */
  center: Point
  /** 立绘变换后在文档像素空间的包围盒（可选；未传时围绕 center 按默认比例估算） */
  bounds?: { x0: number; y0: number; x1: number; y1: number }
  depth: number
  /** 逆深度到距离的换算（深度校准） */
  depthScale: DepthScale
}

interface PlaneRect {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

const REF_GRID = 7

/**
 * 为局部光源（spot / area）在立绘实际范围内计算空间平均参考照度：
 * 在立绘变换后的矩形范围内做均匀网格采样（并包含钳制到立绘范围内的光轴交点以防极窄光斑漏采），
 * 既避免光锥完全错过立绘时抬高 S_ref 压暗人物，也避免单个最亮样本代表整张立绘。
 */
function referenceFusionLight(light: FusionLight, at: Vec3, rect: PlaneRect): { direction: Vec3; color: Vec3 } {
  if (light.typeTag !== LIGHT_TYPE_TAG.spot && light.typeTag !== LIGHT_TYPE_TAG.area) {
    return effectiveFusionLight(light, at)
  }
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let dirX = 0
  let dirY = 0
  let dirZ = 0
  let weightSum = 0
  let count = 0

  const accumulate = (p: Vec3) => {
    const cand = effectiveFusionLight(light, p)
    sumR += cand.color[0]
    sumG += cand.color[1]
    sumB += cand.color[2]
    const w = luminance(cand.color)
    if (w > 1e-8) {
      dirX += cand.direction[0] * w
      dirY += cand.direction[1] * w
      dirZ += cand.direction[2] * w
      weightSum += w
    }
    count++
  }

  // 1. 立绘矩形范围内的均匀网格采样
  const spanX = rect.maxX - rect.minX
  const spanY = rect.maxY - rect.minY
  for (let iy = 0; iy < REF_GRID; iy++) {
    const py = rect.minY + ((iy + 0.5) / REF_GRID) * spanY
    for (let ix = 0; ix < REF_GRID; ix++) {
      const px = rect.minX + ((ix + 0.5) / REF_GRID) * spanX
      accumulate([px, py, at[2]])
    }
  }

  // 2. 若光轴与立绘平面 z = at[2] 的交点落在立绘范围内（或钳制至边界），追加采样以防极窄光锥落入网格缝隙
  const dz = light.direction[2]
  if (Math.abs(dz) > 1e-4) {
    const t = (at[2] - light.position[2]) / dz
    if (t > 0) {
      const ix = clamp(light.position[0] + light.direction[0] * t, rect.minX, rect.maxX)
      const iy = clamp(light.position[1] + light.direction[1] * t, rect.minY, rect.maxY)
      accumulate([ix, iy, at[2]])
    }
  }

  const inv = 1 / Math.max(count, 1)
  const color: Vec3 = [sumR * inv, sumG * inv, sumB * inv]
  if (weightSum > 1e-8) {
    return { direction: normalize([dirX, dirY, dirZ]), color }
  }
  return { direction: effectiveFusionLight(light, at).direction, color }
}

/** 局部光源完全未命中立绘采样点时的稳定参考亮度回退（按距离衰减估算，不施加锥角/背向裁剪） */
function fallbackReferenceLight(light: FusionLight, at: Vec3): { direction: Vec3; color: Vec3 } {
  if (light.typeTag === LIGHT_TYPE_TAG.directional) {
    return { direction: light.direction, color: light.color }
  }
  if (light.typeTag === LIGHT_TYPE_TAG.rim) {
    return { direction: light.direction, color: [0, 0, 0] }
  }
  const v: Vec3 = [light.position[0] - at[0], light.position[1] - at[1], light.position[2] - at[2]]
  const k = pointAttenuation(Math.hypot(...v), light.params[1])
  return { direction: normalize(v), color: [light.color[0] * k, light.color[1] * k, light.color[2] * k] }
}

/** 计算一组参考光源 + 环境光在正面半球上的平均照度 S_ref */
function hemisphereReference(
  ambient: ShRgb,
  samples: readonly { direction: Vec3; color: Vec3; softness: number }[],
  style: RelightStyle,
  cel: { threshold: number; softness: number },
): Vec3 {
  const reference: Vec3 = [0, 0, 0]
  for (const n of HEMISPHERE) {
    const s = evalSh(ambient, n).map((v) => Math.max(0, v))
    for (const l of samples) {
      const d = styleDiffuse(style, n[0] * l.direction[0] + n[1] * l.direction[1] + n[2] * l.direction[2], l.softness, cel)
      for (let c = 0; c < 3; c++) s[c] += l.color[c] * d
    }
    for (let c = 0; c < 3; c++) reference[c] += s[c] / HEMISPHERE.length
  }
  return reference
}

export function fusionParams(input: FusionInputs): FusionParams {
  const { fusion, lighting, size, background, stats, fovDeg } = input
  const { colorMatch: cm, relight: rl, edge } = fusion
  const character = stats?.character ?? null
  const local = stats?.local ?? null
  const hasStats = !!character && !!local && local.weight > 0

  // 颜色匹配
  const cat = whiteAdaptation(cm, background?.whitePoint ?? [1, 1, 1])
  const tone = hasStats ? toneCurve(character, local, cm.tone) : monotoneCurve([0, 0.5, 1], [0, 0.5, 1])
  // 影调变化时色度随明度等比缩放，这里按中位数的变化预估缩放后的立绘色度
  const lRatio = hasStats ? tone.ys[1] / Math.max(tone.xs[1], 1e-3) : 1
  const chromaRatio = hasStats && character.chromaP90 > 1e-3 ? local.chromaP90 / (character.chromaP90 * lRatio) : 1
  const chromaScale = clamp(1 + (chromaRatio - 1) * cm.saturation, ...SATURATION_SCALE)
  const tint: [number, number] = hasStats ? [local.mean[0] * cm.chroma, local.mean[1] * cm.chroma] : [0, 0]

  // 光源：相机空间中立绘中心的位置
  const scale = input.depthScale
  const at = unproject(input.center, input.depth, size, fovDeg, scale)
  const referenceDistance = Math.hypot(...at)
  const visibility =
    stats && background ? clamp(Math.sqrt(luminance(stats.localColor) / Math.max(luminance(background.meanColor), 1e-4)), ...VISIBILITY) : 1
  const enabled = lighting.lights.filter((l) => l.enabled).slice(0, FUSION_LIGHTS)
  const lights: FusionLight[] = enabled.map((l) => packFusionLight(l, size, fovDeg, scale, referenceDistance, visibility))
  const ambient = Float64Array.from(input.ambient ?? new Array<number>(27).fill(0), (v) => v * lighting.ambient)

  const D = sceneDepth(input.depth, scale)
  const planeK = D / focalLength(size.width, size.height, fovDeg)
  const charRect: PlaneRect = input.bounds
    ? {
        minX: (Math.min(input.bounds.x0, input.bounds.x1) - size.width * 0.5) * planeK,
        maxX: (Math.max(input.bounds.x0, input.bounds.x1) - size.width * 0.5) * planeK,
        minY: (size.height * 0.5 - Math.max(input.bounds.y0, input.bounds.y1)) * planeK,
        maxY: (size.height * 0.5 - Math.min(input.bounds.y0, input.bounds.y1)) * planeK,
      }
    : {
        minX: at[0] - size.width * 0.25 * planeK,
        maxX: at[0] + size.width * 0.25 * planeK,
        minY: at[1] - size.height * 0.35 * planeK,
        maxY: at[1] + size.height * 0.35 * planeK,
      }

  // S_ref：立绘实际范围内的光照在正面半球上的平均（显式排除独立轮廓光 typeTag === 4）
  const cel = { threshold: rl.celThreshold, softness: rl.celSoftness }
  const diffuseLights = lights.filter((l) => l.typeTag !== LIGHT_TYPE_TAG.rim)
  const hasDiffuseLights = diffuseLights.some((l) => luminance(l.color) > 1e-6)
  const refSamples = diffuseLights.map((l) => ({ ...referenceFusionLight(l, at, charRect), softness: l.params[0] }))
  let reference = hemisphereReference(ambient, refSamples, rl.style, cel)
  let refLuma = luminance(reference)
  // 若存在激活的非轮廓光源，但采样点均落在锥外/背面，则回退到无裁剪的距离参考亮度，避免重光照意外关闭或分母发散
  if (refLuma <= 1e-4 && hasDiffuseLights) {
    const fallbackSamples = diffuseLights.map((l) => ({ ...fallbackReferenceLight(l, at), softness: l.params[0] }))
    reference = hemisphereReference(ambient, fallbackSamples, rl.style, cel)
    refLuma = luminance(reference)
  }
  // 某个通道几乎没有光时不放大该通道的比值
  const floor = Math.max(...reference) * 0.05
  const inverseReference = reference.map((v) => 1 / Math.max(v, floor, 1e-6)) as Vec3
  const lit = refLuma > 1e-4 || hasDiffuseLights

  return {
    cat,
    tone,
    chromaScale,
    tint,
    tintL: hasStats ? Math.max(local.quantiles[1], 0.2) : 0.5,
    skinProtect: cm.skinProtect ? 1 : 0,

    relight: lit ? rl.strength : 0,
    style: RELIGHT_STYLES.indexOf(rl.style),
    cel,
    inverseReference,
    ambient,
    lights,
    plane: { k: planeK, depth: D },
    referenceDistance,
    rim: lit && refLuma > 1e-6 ? rl.rim / refLuma : 0,
    standaloneRim: 1 / Math.max(refLuma, 0.25),
    specular: lit && refLuma > 1e-6 ? rl.specular / refLuma : 0,
    mid: tone.ys[1] ** 3,

    lightWrap: edge.lightWrap,
    wrapRadius: edge.wrapRadius * Math.min(size.width, size.height),
    feather: edge.feather,
    noise: (background?.noise ?? [0, 0, 0]).map((v) => v * edge.noise) as Vec3,
    decontaminate: edge.decontaminate,
    shrink: edge.shrink,
  }
}
