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
import type { AnalysisResult } from '@/analysis/protocol'
import {
  areaLightBasis,
  LIGHT_TYPE_TAG,
  lightReferenceDistance,
  lightsFromCandidates,
  pointLightRadius,
  type Light,
  type LightingDoc,
  type LightTypeTag,
} from '@/lighting/model'
import { RELIGHT_STYLES, type FusionDoc, type RelightStyle } from './model'
import { sampleCharacterLight, type LocalLighting } from './localLighting'
import type { BackgroundInfo, FusionStats } from './protocol'
import type { LabStats } from './stats'
import type { GroundSampling } from './grounding'
import { photoSun } from './sun'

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
  sceneExposure: boolean
  surfaceLight: {
    bounds: [number, number, number, number]
    depth: number
    focal: number
    scale: DepthScale
    strength: number
  } | null
  measured: { ground: GroundSampling; index: number; direction: Vec3; energy: number } | null
  relight: number
  style: number
  cel: { threshold: number; softness: number }
  /** 1 / S_ref（逐通道） */
  inverseReference: Vec3
  /** 已乘以环境光倍率 */
  ambient: ShRgb
  /** 仅修正实际受光，参考曝光与光源打包均使用未遮挡值。 */
  localLighting: LocalLighting | null
  /** 仅对该灯的高光和常规轮廓光限幅，保持与阴影贴图一致的光源顺序。 */
  lights: (FusionLight & { highlightScale: number })[]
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
  /** 原始光源和 SH 用于稳定曝光，与局部照明开关独立。 */
  photoAnalysis?: AnalysisResult
  ground?: GroundSampling | null
  /** 仅开启空间光照时传入 */
  localAnalysis?: AnalysisResult
  dragging?: boolean
  /** 实景投影已启用且具备米制深度时，避免重复估算直射光遮挡。 */
  receiveShadow?: boolean
  /** 立绘中心（文档像素）与所在的归一化逆深度 */
  center: Point
  /** 立绘变换后不透明区域的四个角（文档像素，顺序 TL/TR/BR/BL；保留旋转朝向） */
  box?: readonly [Point, Point, Point, Point]
  /** 立绘变换后在文档像素空间的轴对齐包围盒（兼容旧调用方；若同时传入 box 则优先使用 box） */
  bounds?: { x0: number; y0: number; x1: number; y1: number }
  depth: number
  /** 逆深度到距离的换算（深度校准） */
  depthScale: DepthScale
}

/** 相机空间中位于立绘平面 z = at[2] 上的有向平行四边形：P(u, v) = origin + u * uAxis + v * vAxis, (u, v) ∈ [0, 1]² */
interface PlaneQuad {
  ox: number
  oy: number
  ux: number
  uy: number
  vx: number
  vy: number
  uLen: number
  vLen: number
}

const REF_GRID = 7
const SPOT_MAX_DEPTH = 7
const SPOT_MIN_DEPTH = 2
/** 参考照度分母的平滑正则化下限：避免零照度发散，同时不在低照度边界产生硬切换跳变 */
const REF_REGULARIZATION = 1e-4

function quadPoint(quad: PlaneQuad, u: number, v: number, z: number): Vec3 {
  return [quad.ox + u * quad.ux + v * quad.vx, quad.oy + u * quad.uy + v * quad.vy, z]
}

/**
 * 判断相机空间中以 center 为中心、radius 为外接球半径的单元格是否与聚光灯外锥相交，
 * 以及是否完全落在内锥内部（外/内半角均 <= π/2，因此无需三角函数即可精确判定）。
 */
function cellConeStatus(
  light: FusionLight,
  center: Vec3,
  radius: number,
  cosInner: number,
  sinInner: number,
  cosOuter: number,
  sinOuter: number,
): { intersectsOuter: boolean; insideInner: boolean } {
  const dx = center[0] - light.position[0]
  const dy = center[1] - light.position[1]
  const dz = center[2] - light.position[2]
  const dist = Math.hypot(dx, dy, dz)
  if (dist <= radius) return { intersectsOuter: true, insideInner: false }
  const cosBeta = (dx * light.direction[0] + dy * light.direction[1] + dz * light.direction[2]) / dist
  const sinAlpha = radius / dist
  const cosAlpha = Math.sqrt(Math.max(1 - sinAlpha * sinAlpha, 0))
  // θ_outer ∈ (0, π/2], α ∈ (0, π/2) ⇒ θ_outer + α < π，cos 在 [0, π] 严格单调递减
  const cosOuterExpanded = cosOuter * cosAlpha - sinOuter * sinAlpha
  if (cosBeta < cosOuterExpanded) return { intersectsOuter: false, insideInner: false }
  // 单元格完全在内锥内：β + α <= θ_inner ⇔ β <= θ_inner - α（需 θ_inner > α，即 sinInner > sinAlpha）
  const insideInner = sinInner > sinAlpha && cosBeta >= cosInner * cosAlpha + sinInner * sinAlpha
  return { intersectsOuter: true, insideInner }
}

/**
 * 为局部光源（spot / area）在立绘实际有向矩形范围内计算面积加权平均参考照度：
 * - spot：沿立绘局部坐标 (u, v) ∈ [0, 1]² 做自适应四叉树细分，自动裁剪外锥外空白区域并按单元格面积加权积分，
 *   既避免窄光斑扫过网格点时曝光跳变，也避免旋转后包围盒空白角落影响参考照度；
 * - area：在立绘局部坐标 (u, v) ∈ [0, 1]² 上做均匀网格采样。
 */
function referenceFusionLight(
  light: FusionLight,
  at: Vec3,
  quad: PlaneQuad,
): { direction: Vec3; color: Vec3; peakLuma: number } {
  if (light.typeTag !== LIGHT_TYPE_TAG.spot && light.typeTag !== LIGHT_TYPE_TAG.area) {
    // 方向光与点光源保留旧工程的半球归一化，独立轮廓光的漫反射为零。
    return { ...effectiveFusionLight(light, at), peakLuma: 0 }
  }
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let dirX = 0
  let dirY = 0
  let dirZ = 0
  let weightSum = 0
  let peakLuma = 0

  const accumulateWeighted = (p: Vec3, areaWeight: number) => {
    const cand = effectiveFusionLight(light, p)
    sumR += cand.color[0] * areaWeight
    sumG += cand.color[1] * areaWeight
    sumB += cand.color[2] * areaWeight
    const candLuma = luminance(cand.color)
    peakLuma = Math.max(peakLuma, candLuma)
    const w = candLuma * areaWeight
    if (w > 1e-12) {
      dirX += cand.direction[0] * w
      dirY += cand.direction[1] * w
      dirZ += cand.direction[2] * w
      weightSum += w
    }
  }

  if (light.typeTag === LIGHT_TYPE_TAG.area) {
    const cellArea = 1 / (REF_GRID * REF_GRID)
    for (let iy = 0; iy < REF_GRID; iy++) {
      const v = (iy + 0.5) / REF_GRID
      for (let ix = 0; ix < REF_GRID; ix++) {
        const u = (ix + 0.5) / REF_GRID
        accumulateWeighted(quadPoint(quad, u, v, at[2]), cellArea)
      }
    }
  } else {
    const cosInner = clamp(light.params[2], 0, 1)
    const cosOuter = clamp(light.params[3], 0, 1)
    const sinInner = Math.sqrt(Math.max(1 - cosInner * cosInner, 0))
    const sinOuter = Math.sqrt(Math.max(1 - cosOuter * cosOuter, 0))

    const integrateLeaf = (u0: number, v0: number, du: number, dv: number) => {
      const subArea = du * dv * 0.25
      for (let sy = 0; sy < 2; sy++) {
        const v = v0 + (sy + 0.5) * 0.5 * dv
        for (let sx = 0; sx < 2; sx++) {
          const u = u0 + (sx + 0.5) * 0.5 * du
          accumulateWeighted(quadPoint(quad, u, v, at[2]), subArea)
        }
      }
    }

    const visit = (u0: number, v0: number, du: number, dv: number, depth: number) => {
      const center = quadPoint(quad, u0 + du * 0.5, v0 + dv * 0.5, at[2])
      const cellRadius = 0.5 * (quad.uLen * du + quad.vLen * dv)
      const status = cellConeStatus(light, center, cellRadius, cosInner, sinInner, cosOuter, sinOuter)
      if (!status.intersectsOuter) return
      if (depth >= SPOT_MAX_DEPTH) {
        integrateLeaf(u0, v0, du, dv)
        return
      }
      if (depth >= SPOT_MIN_DEPTH) {
        if (status.insideInner) {
          integrateLeaf(u0, v0, du, dv)
          return
        }
        const dist = Math.hypot(center[0] - light.position[0], center[1] - light.position[1], center[2] - light.position[2])
        if (dist > cellRadius && cellRadius <= dist * sinOuter * 0.25) {
          integrateLeaf(u0, v0, du, dv)
          return
        }
      }
      const hu = du * 0.5
      const hv = dv * 0.5
      visit(u0, v0, hu, hv, depth + 1)
      visit(u0 + hu, v0, hu, hv, depth + 1)
      visit(u0, v0 + hv, hu, hv, depth + 1)
      visit(u0 + hu, v0 + hv, hu, hv, depth + 1)
    }

    visit(0, 0, 1, 1, 0)

    // 仅用于峰值照度估算（不参与面积积分）：补采光轴与立绘有向矩形平面的交点（钳制至局部 [0,1]²），
    // 防止极近距离极窄光斑落在叶子采样点间隙导致 peakLuma 抖动，且光锥完全未命中立绘时仍严格为 0
    const dz = light.direction[2]
    if (Math.abs(dz) > 1e-4) {
      const t = (at[2] - light.position[2]) / dz
      if (t > 0) {
        const px = light.position[0] + light.direction[0] * t
        const py = light.position[1] + light.direction[1] * t
        const det = quad.ux * quad.vy - quad.uy * quad.vx
        if (Math.abs(det) > 1e-12) {
          const rx = px - quad.ox
          const ry = py - quad.oy
          const u = clamp((rx * quad.vy - ry * quad.vx) / det, 0, 1)
          const v = clamp((quad.ux * ry - quad.uy * rx) / det, 0, 1)
          const axisCand = effectiveFusionLight(light, quadPoint(quad, u, v, at[2]))
          peakLuma = Math.max(peakLuma, luminance(axisCand.color))
        }
      }
    }
  }

  const color: Vec3 = [sumR, sumG, sumB]
  if (weightSum > 1e-12) {
    return { direction: normalize([dirX, dirY, dirZ]), color, peakLuma }
  }
  return { direction: effectiveFusionLight(light, at).direction, color, peakLuma }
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
  const enabled = lighting.lights.filter((l) => l.enabled).slice(0, FUSION_LIGHTS)
  const localLighting = input.localAnalysis && input.box
    ? sampleCharacterLight(input.localAnalysis, enabled, input, input.box, input.dragging)
    : null

  // 颜色匹配
  const cat = whiteAdaptation(cm, background?.whitePoint ?? [1, 1, 1])
  // 局部受光已反映明暗变化，影调中间调向全景回收，避免因脚下的色块再把整个人压暗。
  const fixedTone = rl.sceneExposure && input.photoAnalysis
  const sceneMid = (fixedTone || input.localAnalysis)?.illumination?.midtone
  const toneTarget = local && (localLighting || fixedTone) && sceneMid !== undefined
    ? { ...local, quantiles: local.quantiles.map((q) => q + (sceneMid - local.quantiles[1]) * rl.strength) as Vec3 }
    : local
  let tone = hasStats && toneTarget ? toneCurve(character, toneTarget, cm.tone) : monotoneCurve([0, 0.5, 1], [0, 0.5, 1])
  // 对建筑白墙、亮天空等高调参照，保留立绘原有的白色层次，给后面的直射光留出余量。
  if (input.photoAnalysis && rl.sceneExposure && hasStats && cm.tone > 0 && rl.strength > 0) {
    const middle = Math.min(tone.ys[1], tone.xs[1] + 0.045)
    const black = Math.min(tone.ys[0], tone.xs[0] + 0.022, middle - 0.001)
    const peak = Math.max(middle + 0.04, Math.max(0.91, tone.xs[2]))
    tone = monotoneCurve(tone.xs, [black, middle, Math.min(peak, tone.ys[2])])
  }
  // 影调变化时色度随明度等比缩放，这里按中位数的变化预估缩放后的立绘色度
  const lRatio = hasStats ? tone.ys[1] / Math.max(tone.xs[1], 1e-3) : 1
  const chromaRatio = hasStats && character.chromaP90 > 1e-3 ? local.chromaP90 / (character.chromaP90 * lRatio) : 1
  const chromaScale = clamp(1 + (chromaRatio - 1) * cm.saturation, ...SATURATION_SCALE)
  const tint: [number, number] = hasStats ? [local.mean[0] * cm.chroma, local.mean[1] * cm.chroma] : [0, 0]

  // 光源：相机空间中立绘中心的位置
  const scale = input.depthScale
  const at = unproject(input.center, input.depth, size, fovDeg, scale)
  const referenceDistance = lightReferenceDistance(scale)
  const useReceiver = input.receiveShadow && enabled.some((l) => l.type !== 'rim' && l.intensity * luminance(l.color) > 1e-6)
  const visibility = !input.localAnalysis && !useReceiver && stats && background
    ? clamp(Math.sqrt(luminance(stats.localColor) / Math.max(luminance(background.meanColor), 1e-4)), ...VISIBILITY)
    : 1
  const lights: FusionLight[] = enabled.map((l) => packFusionLight(l, size, fovDeg, scale, referenceDistance, visibility))
  const ambient = Float64Array.from(input.ambient ?? new Array<number>(27).fill(0), (v) => v * lighting.ambient)

  const D = sceneDepth(input.depth, scale)
  const focal = focalLength(size.width, size.height, fovDeg)
  const planeK = D / focal
  let surfaceLight: FusionParams['surfaceLight'] = null
  if (input.localAnalysis && input.box && rl.surfaceLight && rl.strength > 0) {
    const xs = input.box.map((p) => p.x), ys = input.box.map((p) => p.y)
    const x = Math.min(...xs), y = Math.min(...ys)
    surfaceLight = {
      bounds: [x, y, Math.max(1, Math.max(...xs) - x), Math.max(1, Math.max(...ys) - y)],
      depth: D, focal, scale, strength: rl.surfaceLight,
    }
  }
  const toPlane = (p: Point): [number, number] => [(p.x - size.width * 0.5) * planeK, (size.height * 0.5 - p.y) * planeK]
  const makeQuad = (c0: [number, number], c1: [number, number], c3: [number, number]): PlaneQuad => {
    const ux = c1[0] - c0[0]
    const uy = c1[1] - c0[1]
    const vx = c3[0] - c0[0]
    const vy = c3[1] - c0[1]
    return { ox: c0[0], oy: c0[1], ux, uy, vx, vy, uLen: Math.hypot(ux, uy), vLen: Math.hypot(vx, vy) }
  }
  const charQuad: PlaneQuad = input.box
    ? makeQuad(toPlane(input.box[0]), toPlane(input.box[1]), toPlane(input.box[3]))
    : input.bounds
      ? makeQuad(
          toPlane({ x: Math.min(input.bounds.x0, input.bounds.x1), y: Math.min(input.bounds.y0, input.bounds.y1) }),
          toPlane({ x: Math.max(input.bounds.x0, input.bounds.x1), y: Math.min(input.bounds.y0, input.bounds.y1) }),
          toPlane({ x: Math.min(input.bounds.x0, input.bounds.x1), y: Math.max(input.bounds.y0, input.bounds.y1) }),
        )
      : makeQuad(
          [at[0] - size.width * 0.25 * planeK, at[1] + size.height * 0.35 * planeK],
          [at[0] + size.width * 0.25 * planeK, at[1] + size.height * 0.35 * planeK],
          [at[0] - size.width * 0.25 * planeK, at[1] - size.height * 0.35 * planeK],
        )

  // 每盏灯保留对应的采样槽位。独立轮廓光的参考颜色为零，不影响 S_ref。
  const cel = { threshold: rl.celThreshold, softness: rl.celSoftness }
  const hasDiffuseLights = lights.some((l) => l.typeTag !== LIGHT_TYPE_TAG.rim && luminance(l.color) > 1e-6)
  const refSamples = lights.map((l) => ({ ...referenceFusionLight(l, at, charQuad), softness: l.params[0] }))
  // 不能把当前光强或颜色归一化掉。参照只取拍摄时原有并启用的光，独立补光、开关、
  // 转向、人物进入阴影都只改变分子。未完成分析或旧工程沿用即时半球平均。
  const analysis = input.photoAnalysis
  let sceneExposure = false
  let reference = hemisphereReference(ambient, refSamples, rl.style, cel)
  if (rl.sceneExposure && analysis) {
    const baseLights = lightsFromCandidates(analysis.candidates, size, true)
      .filter((l) => l.enabled)
      .map((l) => packFusionLight(l, size, fovDeg, scale, referenceDistance, 1))
      .map((l) => ({ ...referenceFusionLight(l, at, charQuad), softness: l.params[0] }))
    const baseline = Float64Array.from(analysis.ambient)
    const captured = hemisphereReference(baseline, baseLights, rl.style, cel)
    // 逆光照片里正面半球看不到主光。曝光仍由整个世界决定，否则仅仅把太阳
    // 转到镜头一侧就可能使人物跃升数档。全方向 Lambert 余弦均值为 1/4。
    if (analysis.sunField) {
      const source = analysis.candidates[analysis.sunField.source]
      if (source) for (let c = 0; c < 3; c++) {
        const isotropic = baseline[c] * 0.282095 + source.color[c] * source.intensity * 0.25
        captured[c] = Math.max(captured[c], isotropic)
      }
    }
    if (luminance(captured) > 0.006) {
      const neutral = luminance(captured)
      reference = captured.map((v) => 0.76 * v + 0.24 * neutral) as Vec3
      sceneExposure = true
    }
  }
  const source = input.localAnalysis?.candidates[input.localAnalysis.sunField?.source ?? -1]
  const sun = source && photoSun(source, lighting.lights)
  const measured = sun && sun.characterIndex >= 0 && (sun.alignment > 0 || sun.projection > 0) && input.ground
    ? { ground: input.ground, index: sun.characterIndex, direction: sun.current, energy: Math.min(1, luminance(sun.ratio) * 2) }
    : null
  const refLuma = luminance(reference)
  // 「是否启用重光照」与「归一化分母正则化」分离：保留面积积分并用平滑正则化避免零照度发散或阈值硬切换跳变
  const lit = refLuma > 1e-4 || hasDiffuseLights
  // 某个通道几乎没有光时不放大该通道的比值
  const floor = Math.max(...reference) * 0.05
  const inverseReference = reference.map((v) => 1 / Math.hypot(Math.max(v, floor), REF_REGULARIZATION)) as Vec3
  // 各灯的光斑可能互不相交。共享半球平均亮度，窄光斑的峰值只限制该灯自身的增益。
  const rimSpecRef = Math.hypot(refLuma, REF_REGULARIZATION)
  const scaledLights = lights.map((light, i) => {
    const localRef = Math.hypot(Math.max(refLuma, refSamples[i].peakLuma * 0.25), REF_REGULARIZATION)
    return { ...light, highlightScale: rimSpecRef / localRef }
  })

  return {
    cat,
    tone,
    chromaScale,
    tint,
    tintL: hasStats ? Math.max(local.quantiles[1], 0.2) : 0.5,
    skinProtect: cm.skinProtect ? 1 : 0,

    sceneExposure,
    surfaceLight,
    measured,
    relight: lit ? rl.strength : 0,
    style: RELIGHT_STYLES.indexOf(rl.style),
    cel,
    inverseReference,
    ambient,
    localLighting,
    lights: scaledLights,
    plane: { k: planeK, depth: D },
    referenceDistance,
    rim: lit ? rl.rim / rimSpecRef : 0,
    standaloneRim: 1 / Math.max(refLuma, 0.25),
    specular: lit ? rl.specular / rimSpecRef : 0,
    mid: tone.ys[1] ** 3,

    lightWrap: edge.lightWrap,
    wrapRadius: edge.wrapRadius * Math.min(size.width, size.height),
    feather: edge.feather,
    noise: (background?.noise ?? [0, 0, 0]).map((v) => v * edge.noise) as Vec3,
    decontaminate: edge.decontaminate,
    shrink: edge.shrink,
  }
}
