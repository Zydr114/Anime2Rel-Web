/**
 * 背景同步重光照的着色器参数换算（纯函数，GPU 实现见 src/engine/bgRelight.ts）。
 *
 * 核心原则（退光取代而非叠加）：
 * - 照片本身已烘焙原始光照 E_base(P, N)（来自背景自动分析的环境 SH 与原始候选光源）；
 * - 「取代原光（replace）」模式以 E_curr / E_base 进行正则化比值重打光；
 * - 「仅新光源（newOnly）」模式把分析光源固定视作原图已有光照，仅让手动新增光源（origin === null）参与背景重光照；
 * - 独立轮廓光（type === 'rim'，affectsBackground === false）始终被排除在背景重光照之外，避免污染背景比值。
 */
import type { DepthScale } from '@/algo/camera'
import { luminance } from '@/algo/cat'
import { clamp, type Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import { evalSh, type ShRgb, type Vec3 } from '@/algo/sh'
import { wrapDiffuse } from '@/algo/shading'
import type { LightCandidate } from '@/analysis/protocol'
import {
  LIGHT_TYPE_TAG,
  lightReferenceDistance,
  lightsFromCandidates,
  type Light,
  type LightingDoc,
} from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'
import { daylightAmbient, type Daylight } from './daylight'
import type { BackgroundRelightMode, FusionDoc } from './model'
import { photoSun, type PhotoSun } from './sun'
import { effectiveFusionLight, FUSION_LIGHTS, packFusionLight, type FusionLight } from './params'

/** 传给着色器的基准分析光源上限（自动分析最多输出 MAX_CANDIDATES = 3 盏） */
export const BG_BASE_LIGHTS = 4
/** 同时参与光源空间投影的增量背景灯上限 */
export const BG_SHADOW_LIGHTS = 3

/** SH L0 常量基函数值 Y_0^0 = 1 / (2√π) */
const SH_L0 = 0.282095

export interface BackgroundRelightLight extends FusionLight {
  /**
   * 相对原图烘焙光照的增量/变动权重 [0, 1]：
   * 0 = 未改动的原图分析光源（不投射二次阴影、不加假高光）；
   * 1 = 用户新增光源或显著旋转/移位/变色/提亮后的光源。
   */
  deltaWeight: number
}

export interface BackgroundRelightParams {
  daylight?: Daylight
  sun: PhotoSun | null
  /** 使用实测日照的权重。 */
  recovery: number
  parallax: number
  enabled: boolean
  mode: BackgroundRelightMode
  strength: number
  shadow: number
  specular: number
  focal: number
  depthScale: DepthScale
  /** 原图烘焙基准环境 SH 与基准光源（比值分母 E_base） */
  baseAmbient: ShRgb
  baseLights: FusionLight[]
  /** 目标环境 SH 与目标光源（比值分子 E_curr） */
  ambient: ShRgb
  lights: BackgroundRelightLight[]
  /** 最多 3 盏增量/变动主光源在 lights 中的索引（−1 为空位） */
  shadowLightIndices: [number, number, number]
  /** 基准光照在参考点的正面半球平均亮度，用于暗部防噪正则化与高光曝光归一化 */
  baseRefLuma: number
  referenceDistance: number
}

/** 余弦加权的正面半球采样（Fibonacci 螺旋），与 src/fusion/params.ts 一致 */
const HEMISPHERE_SAMPLES = 128
const HEMISPHERE: Vec3[] = Array.from({ length: HEMISPHERE_SAMPLES }, (_, i) => {
  const u = (i + 0.5) / HEMISPHERE_SAMPLES
  const r = Math.sqrt(u)
  const phi = i * Math.PI * (3 - Math.sqrt(5))
  return [r * Math.cos(phi), r * Math.sin(phi), Math.sqrt(1 - u)]
})

export interface BackgroundRelightInputs {
  daylight?: Daylight
  backgroundRelight: FusionDoc['backgroundRelight']
  lighting: LightingDoc
  fovDeg: number
  size: Size
  /** 背景分析得到的原始环境球谐（未乘 lighting.ambient） */
  ambient: ArrayLike<number> | undefined
  /** 背景分析得到的原始候选光源列表（作为照片烘焙光照的不可变基准） */
  baselineCandidates?: readonly LightCandidate[]
  sunSource?: number
  depthScale: DepthScale
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

function vec3Dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

const affectsBg = (l: Light): boolean => l.enabled && getLightSpec(l.type).capabilities.affectsBackground

/** 背景中实际可产生新投影的灯，顺序与灯光参数和阴影槽位一致。 */
export function backgroundLights(lights: readonly Light[], mode: BackgroundRelightMode): Light[] {
  return lights.filter((l) => affectsBg(l) && (mode !== 'newOnly' || l.origin === null)).slice(0, FUSION_LIGHTS)
}

function toFusionLight(light: Light, size: Size, fovDeg: number, depthScale: DepthScale, referenceDistance: number): FusionLight {
  return packFusionLight(light, size, fovDeg, depthScale, referenceDistance, 1)
}

function baselineFromCandidates(candidates: readonly LightCandidate[], size: Size, fovDeg: number, depthScale: DepthScale, referenceDistance: number): FusionLight[] {
  return lightsFromCandidates(candidates, size, true)
    .filter(affectsBg)
    .slice(0, BG_BASE_LIGHTS)
    .map((l) => toFusionLight(l, size, fovDeg, depthScale, referenceDistance))
}

function hemisphereRefLuma(ambient: ShRgb, lights: readonly FusionLight[], at: Vec3): number {
  const atCenter = lights.map((l) => effectiveFusionLight(l, at))
  const ref: Vec3 = [0, 0, 0]
  for (const n of HEMISPHERE) {
    const s = evalSh(ambient, n).map((v) => Math.max(0, v))
    atCenter.forEach((l, i) => {
      const d = wrapDiffuse(n[0] * l.direction[0] + n[1] * l.direction[1] + n[2] * l.direction[2], lights[i].params[0])
      for (let c = 0; c < 3; c++) s[c] += l.color[c] * d
    })
    for (let c = 0; c < 3; c++) ref[c] += s[c] / HEMISPHERE.length
  }
  return luminance(ref)
}

function makeConstantSh(lumaValue: number): ShRgb {
  const sh = new Float64Array(27)
  const c = lumaValue / SH_L0
  sh[0] = c
  sh[1] = c
  sh[2] = c
  return sh
}

function lightsMatch(a: FusionLight, b: FusionLight): boolean {
  if (a.typeTag !== b.typeTag) return false
  if (Math.abs(a.params[0] - b.params[0]) > 1e-3) return false
  if (vec3Dist(a.color, b.color) > 1e-3) return false
  if (a.typeTag === LIGHT_TYPE_TAG.directional) {
    const d = a.direction[0] * b.direction[0] + a.direction[1] * b.direction[1] + a.direction[2] * b.direction[2]
    return d > 1 - 1e-5
  }
  const samePos = vec3Dist(a.position, b.position) < 1e-3 && Math.abs(a.params[1] - b.params[1]) < 1e-3
  if (!samePos) return false
  if (a.typeTag === LIGHT_TYPE_TAG.spot) {
    const d = a.direction[0] * b.direction[0] + a.direction[1] * b.direction[1] + a.direction[2] * b.direction[2]
    return d > 1 - 1e-5 && Math.abs(a.params[2] - b.params[2]) < 1e-3 && Math.abs(a.params[3] - b.params[3]) < 1e-3
  }
  if (a.typeTag === LIGHT_TYPE_TAG.area) {
    const d = a.direction[0] * b.direction[0] + a.direction[1] * b.direction[1] + a.direction[2] * b.direction[2]
    return d > 1 - 1e-5 && vec3Dist(a.right, b.right) < 1e-3 && vec3Dist(a.up, b.up) < 1e-3
  }
  return true
}

function sameLightSet(curr: readonly FusionLight[], base: readonly FusionLight[]): boolean {
  if (curr.length !== base.length) return false
  const used = new Uint8Array(base.length)
  for (const c of curr) {
    let found = -1
    for (let j = 0; j < base.length; j++) {
      if (!used[j] && lightsMatch(c, base[j])) {
        found = j
        break
      }
    }
    if (found < 0) return false
    used[found] = 1
  }
  return true
}

/**
 * 评估一盏当前光源相对于原图基准的增量权重 [0, 1]：
 * - 非分析光源（origin === null）恒为 1；
 * - 未改动或仅调暗的分析光源返回 0（退光但不产生二次阴影和假高光）；
 * - 旋转、移位、变色或提亮的分析光源平滑过渡到 1。
 */
function computeDeltaWeight(curr: FusionLight, baseLights: readonly FusionLight[], isAnalyzed: boolean): number {
  if (!isAnalyzed) return 1
  let best: FusionLight | null = null
  let bestScore = Infinity
  for (const b of baseLights) {
    if (b.typeTag !== curr.typeTag) continue
    const geom =
      curr.typeTag === LIGHT_TYPE_TAG.directional
        ? Math.acos(clamp(curr.direction[0] * b.direction[0] + curr.direction[1] * b.direction[1] + curr.direction[2] * b.direction[2], -1, 1))
        : vec3Dist(curr.position, b.position) / Math.max(b.params[1], 0.25)
    const score = geom + vec3Dist(curr.color, b.color) * 0.5
    if (score < bestScore) {
      bestScore = score
      best = b
    }
  }
  if (!best) return 1

  let geomDiff: number
  if (curr.typeTag === LIGHT_TYPE_TAG.directional) {
    const angle = Math.acos(clamp(curr.direction[0] * best.direction[0] + curr.direction[1] * best.direction[1] + curr.direction[2] * best.direction[2], -1, 1))
    geomDiff = angle / ((15 * Math.PI) / 180)
  } else {
    const posDiff = vec3Dist(curr.position, best.position) / Math.max(curr.params[1] * 0.35, 0.25)
    const radDiff = (Math.abs(curr.params[1] - best.params[1]) / Math.max(best.params[1], 0.25)) * 0.5
    geomDiff = Math.max(posDiff, radDiff)
  }

  const currLuma = Math.max(luminance(curr.color), 1e-6)
  const baseLuma = Math.max(luminance(best.color), 1e-6)
  const brighten = Math.max(0, currLuma - baseLuma) / Math.max(baseLuma, 0.08)
  const chromaDiff =
    Math.hypot(
      curr.color[0] / currLuma - best.color[0] / baseLuma,
      curr.color[1] / currLuma - best.color[1] / baseLuma,
      curr.color[2] / currLuma - best.color[2] / baseLuma,
    ) * 1.4

  const change = Math.max(geomDiff, brighten, chromaDiff)
  return smoothstep(0.03, 0.28, change)
}

function selectShadowLights(lights: readonly BackgroundRelightLight[], at: Vec3): [number, number, number] {
  const scored: { index: number; score: number }[] = []
  const reserve: typeof scored = []
  lights.forEach((l, index) => {
    if (l.deltaWeight <= 0.02) return
    const eff = effectiveFusionLight(l, at)
    const score = l.deltaWeight * luminance(eff.color)
    if (score > 1e-5) scored.push({ index, score })
    else if (l.typeTag === LIGHT_TYPE_TAG.spot || l.typeTag === LIGHT_TYPE_TAG.area) {
      // 参考点可能刚好在光锥外或灯背后，画面边缘仍有直射光。按发光半球的覆盖率
      // 估计优先级，只用空余的投影槽。实际衰减和光锥逐像素求值。
      const coverage = l.typeTag === LIGHT_TYPE_TAG.spot ? 1 - l.params[3] : 1
      const power = l.deltaWeight * luminance(l.color)
      if (power > 1e-5) reserve.push({ index, score: power * coverage })
    }
  })
  scored.sort((a, b) => b.score - a.score)
  if (scored.length < BG_SHADOW_LIGHTS) scored.push(...reserve.sort((a, b) => b.score - a.score))
  return [scored[0]?.index ?? -1, scored[1]?.index ?? -1, scored[2]?.index ?? -1]
}

export function backgroundRelightParams(input: BackgroundRelightInputs): BackgroundRelightParams {
  const { backgroundRelight: bg, lighting, size, fovDeg, depthScale } = input
  const focal = focalLength(size.width, size.height, fovDeg)
  const referenceDistance = lightReferenceDistance(depthScale)
  const at: Vec3 = [0, 0, -referenceDistance]
  const mode: BackgroundRelightMode = bg.mode ?? 'replace'

  const rawBaseAmbient: ShRgb = Float64Array.from(input.ambient ?? new Array<number>(27).fill(0))
  const hasRawAmbient = hemisphereRefLuma(rawBaseAmbient, [], at) > 1e-5

  let baseAmbient: ShRgb
  let currAmbient: ShRgb
  let baseLights: FusionLight[]
  let currLights: BackgroundRelightLight[]
  let baseRefLuma: number
  let hasChanges: boolean

  if (mode === 'newOnly') {
    const newEnabled = backgroundLights(lighting.lights, mode)
    const analyzedEnabled = lighting.lights.filter((l) => affectsBg(l) && l.origin !== null)
    const newFusion: BackgroundRelightLight[] = newEnabled.map((l) => ({
      ...toFusionLight(l, size, fovDeg, depthScale, referenceDistance),
      deltaWeight: 1,
    }))
    const keepBaseCount = Math.min(analyzedEnabled.length, BG_BASE_LIGHTS, FUSION_LIGHTS - newFusion.length)
    baseLights = analyzedEnabled.slice(0, keepBaseCount).map((l) => toFusionLight(l, size, fovDeg, depthScale, referenceDistance))
    currLights = [...newFusion, ...baseLights.map((b) => ({ ...b, deltaWeight: 0 }))]

    baseAmbient = Float64Array.from(rawBaseAmbient)
    baseRefLuma = hemisphereRefLuma(baseAmbient, baseLights, at)
    if (baseRefLuma < 1e-4) {
      const newLuma = hemisphereRefLuma(new Float64Array(27), newFusion, at)
      baseAmbient = makeConstantSh(Math.max(newLuma * 0.5, 0.25))
      baseRefLuma = hemisphereRefLuma(baseAmbient, baseLights, at)
    }
    currAmbient = Float64Array.from(baseAmbient)
    hasChanges = newFusion.length > 0
  } else {
    // replace 模式：以分析出的原始光照为基准，用当前场景光照比值取代
    baseLights = input.baselineCandidates
      ? baselineFromCandidates(input.baselineCandidates, size, fovDeg, depthScale, referenceDistance)
      : lighting.lights
          .filter((l) => affectsBg(l) && l.origin !== null)
          .slice(0, BG_BASE_LIGHTS)
          .map((l) => toFusionLight(l, size, fovDeg, depthScale, referenceDistance))

    const enabledLights = backgroundLights(lighting.lights, mode)
    currLights = enabledLights.map((l) => {
      const f = toFusionLight(l, size, fovDeg, depthScale, referenceDistance)
      return { ...f, deltaWeight: computeDeltaWeight(f, baseLights, l.origin !== null) }
    })

    baseAmbient = Float64Array.from(rawBaseAmbient)
    currAmbient = Float64Array.from(daylightAmbient(rawBaseAmbient, input.daylight)!, (v) => v * lighting.ambient)
    baseRefLuma = hemisphereRefLuma(baseAmbient, baseLights, at)

    const ambientSame = !hasRawAmbient || (Math.abs(lighting.ambient - 1) < 1e-4
      && !input.daylight?.skyScale.some((v) => Math.abs(v - 1) >= 1e-4))
    const lightsSame = sameLightSet(currLights, baseLights)
    hasChanges = !(ambientSame && lightsSame)

    // 尚未有背景分析基准、但用户手动添加了新光源时，用中性环境光作为基准，避免除零
    if (baseRefLuma < 1e-4 && currLights.length > 0) {
      const currLuma = hemisphereRefLuma(new Float64Array(27), currLights, at)
      const neutral = Math.max(currLuma * 0.5, 0.25)
      baseAmbient = makeConstantSh(neutral)
      currAmbient = makeConstantSh(neutral * lighting.ambient)
      baseRefLuma = hemisphereRefLuma(baseAmbient, baseLights, at)
    }
  }

  const shadowLightIndices = selectShadowLights(currLights, at)
  const lit = baseRefLuma > 1e-4 && hasChanges
  const enabled = bg.enabled && lit && bg.strength > 0

  return {
    daylight: mode === 'replace' ? input.daylight : undefined,
    sun: photoSun(input.baselineCandidates?.[input.sunSource ?? -1], lighting.lights),
    parallax: bg.parallax ?? 0,
    recovery: mode === 'replace' ? (bg.recovery ?? 1) : 0,
    enabled,
    mode,
    strength: enabled ? bg.strength : 0,
    shadow: enabled ? bg.shadow : 0,
    specular: enabled ? bg.specular / Math.max(baseRefLuma, 0.08) : 0,
    focal,
    depthScale,
    baseAmbient,
    baseLights,
    ambient: currAmbient,
    lights: currLights,
    shadowLightIndices,
    baseRefLuma: Math.max(baseRefLuma, 1e-4),
    referenceDistance,
  }
}
