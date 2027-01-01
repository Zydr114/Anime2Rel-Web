/** 实景向立绘投影。只追踪在立绘上贡献最大的一盏灯，顺序始终沿用重光照的灯槽。 */
import { luminance } from '@/algo/cat'
import { fitWithin, layerToDoc, type LayerTransform, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { LIGHT_TYPE_TAG } from '@/lighting/model'
import { effectiveFusionLight, type FusionLight, type FusionParams } from './params'

export interface ReceiverInput {
  lights: readonly FusionLight[]
  plane: FusionParams['plane']
  transform: LayerTransform
  document: Size
  heightPx: number
  texture: Size
  maxEdge: number
  dragging: boolean
}

export function environmentShadowPlan(input: ReceiverInput) {
  const { lights, plane, transform, document, heightPx, texture, dragging } = input
  if (!(plane.depth > 0 && plane.k > 0 && heightPx > 0 && transform.scale > 0)) return null
  // 聚光灯可能只照到头或脚。沿角色纵轴取三个样点，以有效亮度计入锥角、面光源朝向和距离衰减。
  const points = [-0.35, 0, 0.35].map((fraction): Vec3 => {
    const p = layerToDoc(transform, { x: 0, y: (fraction * heightPx) / transform.scale })
    return [(p.x - document.width / 2) * plane.k, (document.height / 2 - p.y) * plane.k, -plane.depth]
  })
  let lightIndex = -1
  let best = 1e-6
  lights.forEach((light, i) => {
    if (light.typeTag === LIGHT_TYPE_TAG.rim) return
    const score = points.reduce((sum, p) => sum + luminance(effectiveFusionLight(light, p).color), 0)
    if (score > best) {
      best = score
      lightIndex = i
    }
  })
  if (lightIndex < 0) return null

  const light = lights[lightIndex]
  const cap = Math.min(dragging ? 128 : 320, input.maxEdge)
  const size = fitWithin(texture, cap)
  // 过滤核最宽为 1.5 + 0.013 × 长边，静止时读到 mip 3，交互时到 mip 2。
  // WebGL 在奇数尺寸的 mip 上可能漏掉一行或一列。对齐的是采样格，立绘 UV 与文档几何不变。
  const stride = Math.max(size.width, size.height) > 192 ? 8 : 4
  const align = (n: number) => n < 32 ? n : Math.min(Math.round(n / stride), Math.floor(cap / stride)) * stride
  size.width = align(size.width)
  size.height = align(size.height)
  const long = Math.max(size.width, size.height)
  const height = plane.k * heightPx
  // 单张深度图只能恢复可见表面。限制射线长度和遮挡物厚度，避免把远离光路的前景当成整堵墙。
  const reach = Math.min(plane.depth * 0.95, height * 3.5)
  const thickness = Math.min(plane.depth * 0.16, height * 0.48)
  const softness = light.params[0]
  return {
    lightIndex,
    light,
    size,
    steps: dragging ? 12 : 24,
    sourceLod: Math.max(0, Math.log2(Math.max(texture.width, texture.height) / long)),
    blur: (0.003 + 0.01 * softness) * long,
    reach,
    thickness,
  }
}
