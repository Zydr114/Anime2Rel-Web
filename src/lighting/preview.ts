/**
 * 灰球预览（docs/Plan.md §3.2）：在立绘位置放一个灰色漫反射球，用环境光加所有启用的光源照明。
 * 空间光源（点光源、聚光灯、矩形面光源）按球心的 2.5D 位置求等效方向与衰减；独立轮廓光不参与漫反射灰球着色。
 */
import { normalize, unproject, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import { pointAttenuation, type ShadeLight } from '@/algo/shading'
import type { ShRgb, Vec3 } from '@/algo/sh'
import type { AnalysisResult } from '@/analysis/protocol'
import { depthScaleFor } from '@/spatial/depthScale'
import type { DepthResult } from '@/depth/protocol'
import { daylightAmbient, daylightFor } from '@/fusion/daylight'
import { photoLightIndex, sampleLocalLight } from '@/fusion/localLighting'
import { characterDepth } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import type { DocState } from '@/state/store'
import { areaLightBasis, lightReferenceDistance, pointLightRadius, type Light } from './model'

export interface BallPreview {
  /** 文档像素 */
  center: Point
  radius: number
  /** 已乘以环境光倍率 */
  ambient: ShRgb
  /** 在球心处等效的光源（空间光源已换算为方向与衰减） */
  lights: ShadeLight[]
  /** 与 lights 一一对应的光源 id */
  ids: string[]
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** 灰球的位置和大小：有立绘时放在立绘中心，否则放在画面中央。 */
export function ballPlacement(doc: DocState, size: Size): { center: Point; radius: number } {
  const short = Math.min(size.width, size.height)
  const ch = doc.character
  if (!ch) return { center: { x: size.width / 2, y: size.height / 2 }, radius: 0.08 * short }
  const t = doc.charTransform
  const w = ch.width * t.scale
  const h = ch.height * t.scale
  const radius = Math.max(0.03 * short, Math.min(0.12 * h, 0.35 * w))
  return { center: { x: t.x, y: t.y }, radius }
}

/** 某个光源在位置 at（相机空间，单位与 scale 一致）处的等效方向光。 */
export function effectiveLight(light: Light, at: Vec3, size: Size, fovDeg: number, scale: DepthScale): ShadeLight {
  const color: Vec3 = [light.color[0] * light.intensity, light.color[1] * light.intensity, light.color[2] * light.intensity]
  switch (light.type) {
    case 'directional':
      return { direction: normalize(light.direction), color, softness: light.softness }
    case 'rim':
      // 独立轮廓光不参与漫反射灰球与阴影分母，返回零漫反射能量
      return { direction: normalize(light.direction), color: [0, 0, 0], softness: light.softness }
    case 'point': {
      const p = unproject(light.position, light.position.depth, size, fovDeg, scale)
      const v: Vec3 = [p[0] - at[0], p[1] - at[1], p[2] - at[2]]
      const dist = Math.hypot(v[0], v[1], v[2])
      const k = pointAttenuation(dist, pointLightRadius(light, lightReferenceDistance(scale)))
      return { direction: normalize(v), color: [color[0] * k, color[1] * k, color[2] * k], softness: light.softness }
    }
    case 'spot': {
      const p = unproject(light.position, light.position.depth, size, fovDeg, scale)
      const v: Vec3 = [p[0] - at[0], p[1] - at[1], p[2] - at[2]]
      const dist = Math.hypot(v[0], v[1], v[2])
      const dir = normalize(v)
      const distAtten = pointAttenuation(dist, pointLightRadius(light, lightReferenceDistance(scale)))
      const spotDir = normalize(light.direction)
      const spotCos = dot([-dir[0], -dir[1], -dir[2]], spotDir)
      const cone = smoothstep(Math.cos(light.outerAngle), Math.cos(light.innerAngle), spotCos)
      const k = distAtten * cone
      return { direction: dir, color: [color[0] * k, color[1] * k, color[2] * k], softness: light.softness }
    }
    case 'area': {
      const p = unproject(light.position, light.position.depth, size, fovDeg, scale)
      const { normal, right, up } = areaLightBasis(light.direction, light.up)
      const halfW = light.width * 0.5
      const halfH = light.height * 0.5
      const rel: Vec3 = [at[0] - p[0], at[1] - p[1], at[2] - p[2]]
      const pu = clamp(dot(rel, right), -halfW, halfW)
      const pv = clamp(dot(rel, up), -halfH, halfH)
      const closest: Vec3 = [
        p[0] + right[0] * pu + up[0] * pv,
        p[1] + right[1] * pu + up[1] * pv,
        p[2] + right[2] * pu + up[2] * pv,
      ]
      const v: Vec3 = [closest[0] - at[0], closest[1] - at[1], closest[2] - at[2]]
      const dist = Math.hypot(v[0], v[1], v[2])
      const dir = normalize(v)
      const facing = smoothstep(-0.05, 0.15, dot([-dir[0], -dir[1], -dir[2]], normal))
      const k = pointAttenuation(dist, pointLightRadius(light, lightReferenceDistance(scale))) * facing
      return { direction: dir, color: [color[0] * k, color[1] * k, color[2] * k], softness: light.softness }
    }
  }
}

/** 灰球深度与立绘相同（见 characterDepth）。 */
export function computeBallPreview(
  doc: DocState,
  analysis: AnalysisResult | undefined,
  depth: DepthResult | undefined,
  bbox?: CharacterInfo['bbox'],
): BallPreview | null {
  const bg = doc.background
  if (!bg) return null
  const { center, radius } = ballPlacement(doc, bg)
  const day = daylightFor(doc.fusion.backgroundRelight, doc.lighting, doc.scene, analysis)
  const { ambient: k, lights } = day.lighting
  const { fovDeg } = doc.scene
  const scale = depthScaleFor(depth, doc.scene.scaleFactor)
  const inverse = characterDepth(doc, depth, bbox)
  const at = unproject(center, inverse, bg, fovDeg, scale)
  const enabled = lights.filter((l) => l.enabled)
  const local = doc.automation.localLight && analysis?.illumination
    ? sampleLocalLight(analysis.illumination, center, { size: bg, depth: inverse, depthScale: scale, fovDeg })
    : null
  const source = local && analysis ? photoLightIndex(analysis, enabled) : -1
  return {
    center,
    radius,
    ambient: Float64Array.from(daylightAmbient(analysis?.ambient, day.state) ?? new Array(27).fill(0), (v, i) => v * k * (local?.[i % 3] ?? 1)),
    lights: enabled.map((l, i) => {
      const light = effectiveLight(l, at, bg, fovDeg, scale)
      if (i === source && local) light.color = light.color.map((v) => v * local[3]) as Vec3
      return light
    }),
    ids: enabled.map((l) => l.id),
  }
}
