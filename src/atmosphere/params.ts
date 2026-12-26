/**
 * 雾与尘埃的渲染参数（docs/Plan.md §3.7 M8.8c），GPU 实现见 src/engine/atmosphere.ts。
 * 距离按深度校准换算成米，视线方向、离地高度按相机标定计算（相机空间：x 右、y 上、z 指向相机）。
 */
import { inverseDepth, normalize, sceneDepth, unproject, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { hexToLinear } from '@/algo/color'
import { cameraFocal, cameraUp, type SceneSpatialDoc } from '@/spatial/camera'
import type { Light } from '@/lighting/model'
import { circleOfConfusion } from '@/focus/dof'
import type { FocusDoc } from '@/focus/model'
import type { DustParams as DustDoc, FogParams as FogDoc } from './model'

/** 浓度为 1 时的消光系数（1/米）：10 米外只剩 5%。浓度按平方换算，低浓度一端更细 */
export const SIGMA_MAX = 0.3
/** 高度衰减为 1 时，浓度每升高 1 米衰减到 e^−1.5 */
export const FALLOFF_MAX = 1.5

/** 尘埃数量为 1 时的颗粒密度（个/立方米），按平方换算 */
export const DUST_DENSITY_MAX = 20
/** 尘埃大小为 1 时的颗粒半径（米） */
export const DUST_RADIUS_MAX = 0.004
/** 尘埃亮度为 1 时，合焦颗粒的亮度相对光源照度的倍数：阳光下的颗粒远亮于周围，离焦摊开后仍能看到光斑 */
export const DUST_GAIN = 40
/** 尘埃按逆深度等间隔分的层数 */
export const DUST_LAYERS = 8
/** 着色时最多查看周围 (2 × 2 + 1)² 个单元 */
const DUST_REACH_MAX = 2

/** 照亮雾和尘埃的光源：方向光为指向光源的单位向量，局部光源为相机空间位置（米）并携带照射方向与光锥/面光源参数；颜色已乘以强度 */
export interface AtmosphereLight {
  type: Exclude<Light['type'], 'rim'>
  vector: Vec3
  color: Vec3
  /** 照射方向（spot 为光锥轴单位向量，area 为发光面法线单位向量；directional/point 为参考方向） */
  direction: Vec3
  /** spot: cos(innerAngle)，area: width，其余: -1 */
  param0: number
  /** spot: cos(outerAngle)，area: height，其余: -1 */
  param1: number
}

/** 雾和尘埃共用的场景信息 */
export interface AtmosphereView {
  scale: DepthScale
  /** 相机离地高度（米）、世界的上方向（相机空间）、焦距（文档像素） */
  height: number
  up: Vec3
  focal: number
  /** 文档长边（像素）：景深的弥散圆按它换算 */
  docLong: number
  lights: AtmosphereLight[]
}

export interface FogParams {
  /** 地面处的消光系数（1/米） */
  sigma: number
  start: number
  /** 浓度随高度衰减的速度（1/米） */
  falloff: number
  /** 雾色（线性） */
  color: Vec3
  light: number
  noise: number
  noiseSize: number
  sky: boolean
}

/** 构造雾与尘埃场景视图；referenceHeight 为相机相对接地点/基准水平面的高度（米，不再硬编码 1.6 m） */
export function atmosphereView(
  scene: SceneSpatialDoc,
  size: Size,
  scale: DepthScale,
  lights: readonly Light[],
  referenceHeight = 0.8,
): AtmosphereView {
  return {
    scale,
    height: Math.max(0.05, referenceHeight),
    up: cameraUp(scene),
    focal: cameraFocal(scene, size),
    docLong: Math.max(size.width, size.height),
    lights: lights
      .filter((l): l is Exclude<Light, { type: 'rim' }> => l.enabled && l.intensity > 0 && l.type !== 'rim')
      .map((l): AtmosphereLight => {
        const color = l.color.map((c) => c * l.intensity) as Vec3
        switch (l.type) {
          case 'directional': {
            const dir = normalize(l.direction)
            return { type: 'directional', vector: dir, color, direction: dir, param0: -1, param1: -1 }
          }
          case 'point':
            return {
              type: 'point',
              vector: unproject(l.position, l.position.depth, size, scene.fovDeg, scale),
              color,
              direction: [0, 0, -1],
              param0: -1,
              param1: -1,
            }
          case 'spot': {
            const inner = clamp(l.innerAngle, 0.01, Math.PI / 2 - 0.02)
            const outer = clamp(Math.max(l.outerAngle, inner + 0.01), inner + 0.01, Math.PI / 2)
            return {
              type: 'spot',
              vector: unproject(l.position, l.position.depth, size, scene.fovDeg, scale),
              color,
              direction: normalize(l.direction),
              param0: Math.cos(inner),
              param1: Math.cos(outer),
            }
          }
          case 'area':
            return {
              type: 'area',
              vector: unproject(l.position, l.position.depth, size, scene.fovDeg, scale),
              color,
              direction: normalize(l.direction),
              param0: l.width,
              param1: l.height,
            }
        }
      }),
  }
}

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

/**
 * 局部光源（spot / area）在相机空间采样点 samplePoint 处的方向衰减因子（与 GPU src/engine/atmosphere.ts 一致）：
 * - directional / point：恒为 1；
 * - spot：按光锥内外角余弦 smoothstep(cosOuter, cosInner, dot(fromLight, direction))；
 * - area：按发光面正反面朝向 smoothstep(-0.05, 0.15, dot(fromLight, direction))。
 */
export function atmosphereLightDirectionalAtten(light: AtmosphereLight, samplePoint: Vec3): number {
  if (light.type === 'directional' || light.type === 'point') return 1
  const dx = samplePoint[0] - light.vector[0]
  const dy = samplePoint[1] - light.vector[1]
  const dz = samplePoint[2] - light.vector[2]
  const dist = Math.hypot(dx, dy, dz)
  if (dist < 1e-6) return 1
  const cosAngle = (dx * light.direction[0] + dy * light.direction[1] + dz * light.direction[2]) / dist
  if (light.type === 'spot') {
    return smoothstep(light.param1, light.param0, cosAngle)
  }
  return smoothstep(-0.05, 0.15, cosAngle)
}

/** 点光源光晕核心半径比例与有方向局部光源雾段等角分段数（与 src/engine/atmosphere.ts 一致） */
const FOG_LAMP_CORE = 0.1
const FOG_DIR_SAMPLES = 8

/**
 * 局部光源（point / spot / area）在视线 dir、雾段 [start, distance] 上的散射系数（与 GPU applyFog 严格一致）：
 * - point 使用闭式积分；
 * - spot 先解析求视线与外锥的相交区间 [tA, tB] ⊆ [start, distance]（以 τ = t − t0 避免浮点抵消），再在有效区间内等角积分；
 * - area 在雾段 [start, distance] 上按等角变量分段采样方向衰减与消光。
 */
export function fogLocalLightScatter(light: AtmosphereLight, dir: Vec3, start: number, distance: number, sigma: number): number {
  if (light.type === 'directional' || distance <= start) return 0
  const P = light.vector
  const far = Math.hypot(P[0], P[1], P[2])
  const t0 = P[0] * dir[0] + P[1] * dir[1] + P[2] * dir[2]
  const r = far * FOG_LAMP_CORE
  const p2 = P[0] * P[0] + P[1] * P[1] + P[2] * P[2]
  const h2 = Math.max(p2 - t0 * t0, 0)
  const c = Math.sqrt(Math.max(r * r + h2, 1e-6))
  const span = distance - start
  if (light.type === 'point') {
    const u0 = Math.atan((start - t0) / c)
    const u1 = Math.atan((distance - t0) / c)
    const glow = ((far * r) / c) * (u1 - u0)
    const reach = Math.exp(-sigma * clamp(t0 - start, 0, span))
    return sigma * glow * reach
  }
  let tauA = start - t0
  let tauB = distance - t0
  if (light.type === 'spot') {
    const L = light.direction
    const dl = dir[0] * L[0] + dir[1] * L[1] + dir[2] * L[2]
    const pl = P[0] * L[0] + P[1] * L[1] + P[2] * L[2]
    const qL = t0 * dl - pl
    // 1. 前向半空间 qL + dl * τ >= 0
    if (dl > 1e-6) {
      tauA = Math.max(tauA, -qL / dl)
    } else if (dl < -1e-6) {
      tauB = Math.min(tauB, -qL / dl)
    } else if (qL < 0) {
      return 0
    }
    if (tauA >= tauB) return 0
    // 2. 外锥二次不等式 A * τ² + 2 * B * τ + C >= 0（cos(θ_outer) >= 0 时单叶光锥为凸集，交集必为单区间）
    const k = Math.max(light.param1, 0)
    const k2 = k * k
    const A = dl * dl - k2
    const B = dl * qL
    const C = qL * qL - k2 * h2
    if (A < -1e-7) {
      const disc = k2 * (qL * qL + A * h2)
      if (disc <= 0) return 0
      const sq = Math.sqrt(disc)
      tauA = Math.max(tauA, (-B + sq) / A)
      tauB = Math.min(tauB, (-B - sq) / A)
    } else if (A > 1e-7) {
      const disc = k2 * (qL * qL + A * h2)
      if (disc > 0) {
        const sq = Math.sqrt(disc)
        if (dl > 0) {
          tauA = Math.max(tauA, (-B + sq) / A)
        } else {
          tauB = Math.min(tauB, (-B - sq) / A)
        }
      }
    } else if (B > 1e-7) {
      tauA = Math.max(tauA, -C / (2 * B))
    } else if (B < -1e-7) {
      tauB = Math.min(tauB, -C / (2 * B))
    } else if (C < 0) {
      return 0
    }
    if (tauA >= tauB) return 0
  }
  const uA = Math.atan(tauA / c)
  const uB = Math.atan(tauB / c)
  const glow = ((far * r) / c) * (uB - uA)
  let dirWeighted = 0
  for (let k = 0; k < FOG_DIR_SAMPLES; k++) {
    const uk = uA + ((k + 0.5) / FOG_DIR_SAMPLES) * (uB - uA)
    const tk = clamp(t0 + c * Math.tan(uk), t0 + tauA, t0 + tauB)
    const samplePt: Vec3 = [dir[0] * tk, dir[1] * tk, dir[2] * tk]
    const attenK = atmosphereLightDirectionalAtten(light, samplePt)
    const reachK = Math.exp(-sigma * Math.max(tk - start, 0))
    dirWeighted += attenK * reachK
  }
  return sigma * glow * (dirWeighted / FOG_DIR_SAMPLES)
}
export function fogParams(fog: FogDoc, autoColor: Vec3): FogParams {
  return {
    sigma: SIGMA_MAX * fog.density * fog.density,
    start: fog.start,
    falloff: FALLOFF_MAX * fog.falloff,
    color: (fog.color && hexToLinear(fog.color)) || autoColor,
    light: fog.light,
    noise: fog.noise,
    noiseSize: fog.noiseSize,
    sky: fog.sky,
  }
}

/** 文档坐标 p 处的视线：相机空间的单位方向，以及沿视线的距离与沿光轴的距离之比 */
export function viewRay(p: Point, size: Size, focal: number): { dir: Vec3; stretch: number } {
  const ray: Vec3 = [p.x - size.width / 2, size.height / 2 - p.y, -focal]
  return { dir: normalize(ray), stretch: Math.hypot(...ray) / focal }
}

/** (1 − e^−x) / x，x → 0 时为 1 */
const expRatio = (x: number) => (Math.abs(x) < 1e-3 ? 1 - x / 2 : (1 - Math.exp(-x)) / x)

/**
 * 沿视线从起始距离到 distance（米）的光学厚度。浓度随离地高度指数衰减（地面处为 sigma），沿直线积分有闭式解；
 * 高度低于地面的部分（深度误差）按地面计算。与 GPU 的 fogDepth 一致（不含不均匀度）。
 */
export function opticalDepth(fog: Pick<FogParams, 'sigma' | 'start' | 'falloff'>, view: Pick<AtmosphereView, 'height' | 'up'>, dir: Vec3, distance: number): number {
  const s = Math.min(fog.start, distance)
  const rise = dir[0] * view.up[0] + dir[1] * view.up[1] + dir[2] * view.up[2]
  const h0 = Math.max(view.height + s * rise, 0)
  const length = distance - s
  const dh = Math.max(length * rise, -h0)
  return fog.sigma * length * Math.exp(-fog.falloff * h0) * expRatio(fog.falloff * dh)
}

/** 文档坐标 p、归一化逆深度 depth 处景物的透过率 */
export function fogTransmittance(fog: FogParams, view: AtmosphereView, p: Point, depth: number, size: Size): number {
  const { dir, stretch } = viewRay(p, size, view.focal)
  return Math.exp(-opticalDepth(fog, view, dir, sceneDepth(depth, view.scale) * stretch))
}

export interface DustParams {
  /** 颗粒密度（个/立方米）、半径（米） */
  density: number
  radius: number
  brightness: number
  /** 分布的近处与远处距离（米） */
  near: number
  far: number
  seed: number
  /** 散景的光圈叶片数（0 为圆形）与旋转（弧度），与景深一致 */
  blades: number
  rotation: number
}

export function dustParams(dust: DustDoc, dof: Pick<FocusDoc['dof'], 'blades' | 'rotation'>): DustParams {
  return {
    density: DUST_DENSITY_MAX * dust.amount * dust.amount,
    radius: DUST_RADIUS_MAX * dust.size,
    brightness: DUST_GAIN * dust.brightness,
    near: dust.near,
    far: Math.max(dust.far, dust.near * 1.05),
    seed: dust.seed,
    blades: dof.blades,
    rotation: dof.rotation,
  }
}

/**
 * 尘埃的一层：颗粒在画面上是带随机抖动的网格（文档像素），每个基础单元一个颗粒，深度在该层的逆深度范围内随机。
 * 散景圆盘比单元大时，单元按 2 的幂放大（scale），只保留其中一个基础单元的颗粒，亮度乘以 scale²，总光量不变；
 * 放大只在跨过 2 的幂时发生，拖动光圈时颗粒不会整体跳动。
 */
export interface DustLayer {
  /** 基础单元的边长、放大倍数（文档像素） */
  cell: number
  scale: number
  /** 着色时查看周围 (2 × reach + 1)² 个单元 */
  reach: number
  /** 该层的逆距离范围（1/米），near > far */
  near: number
  far: number
}

/**
 * 各层的网格。focus 为景深参数（光圈为 0 时没有散景）。
 * 网格只取决于文档坐标与这些参数，与渲染分辨率无关，预览、整幅导出与分块导出的颗粒位置相同。
 */
export function dustLayers(dust: DustParams, view: Pick<AtmosphereView, 'scale' | 'focal' | 'docLong'>, focus: { focus: number; aperture: number; range: number }): DustLayer[] {
  const w0 = 1 / dust.near
  const step = (w0 - 1 / dust.far) / DUST_LAYERS
  const coc = (z: number) => Math.abs(circleOfConfusion(inverseDepth(z, view.scale), focus.focus, focus.aperture, focus.range)) * view.docLong
  return Array.from({ length: DUST_LAYERS }, (_, k) => {
    const near = w0 - k * step
    const far = near - step
    const [za, zb] = [1 / near, 1 / far]
    // 该层的空间体积换算到每平方文档像素：距离 z 处一个像素对应 (z / focal)² 平方米
    const perPixel = (dust.density * (zb ** 3 - za ** 3)) / (3 * view.focal * view.focal)
    const cell = 1 / Math.sqrt(Math.max(perPixel, 1e-12))
    const radius = Math.max((dust.radius * view.focal) / za, coc(za), coc(zb))
    const scale = 2 ** Math.max(0, Math.ceil(Math.log2(radius / (DUST_REACH_MAX * cell))))
    return { cell, scale, reach: radius <= cell * scale ? 1 : DUST_REACH_MAX, near, far }
  })
}
