/**
 * 角色对环境的影响。只在变形或更换立绘时重新划分投影面积，移动或重新打光无需读取像素。
 * 按 alpha 质心和方差二分，能区分张开的双腿和举起的手臂，透明画布不贡献遮蔽和反光。
 */
import { fitWithin, layerToDoc, type LayerTransform, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DocState } from '@/state/store'
import type { FusionDoc } from './model'
import { layerUVToDoc } from './placement'
import type { FigurePatch, FootContact } from './protocol'
import type { Bounds } from './warp'

export const MAX_PATCHES = 24
const WHOLE: Bounds = { x0: 0, y0: 0, x1: 1, y1: 1 }

/** 先归并到小网格，限制计算量。覆盖面积始终对原始 alpha 求和。 */
export function figurePatches(alpha: Float32Array, width: number, height: number, box: Bounds = WHOLE): FigurePatch[] {
  const { width: w, height: h } = fitWithin({ width, height }, 96)
  const cells = new Float64Array(w * h)
  for (let y = 0; y < height; y++) {
    const row = Math.floor(((y + 0.5) * h) / height) * w
    for (let x = 0; x < width; x++) cells[row + Math.floor(((x + 0.5) * w) / width)] += alpha[y * width + x]
  }
  function measure(x0: number, y0: number, x1: number, y1: number) {
    let weight = 0, sx = 0, sy = 0, sxx = 0, syy = 0
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const a = cells[y * w + x]
        weight += a
        sx += a * x
        sy += a * y
        sxx += a * x * x
        syy += a * y * y
      }
    }
    const x = sx / Math.max(weight, 1e-9)
    const y = sy / Math.max(weight, 1e-9)
    const vx = sxx - x * sx, vy = syy - y * sy
    // 靠近地面的部分在接地点所占立体角较大，多分配一些面片。
    const score = Math.max(vx, vy) / Math.sqrt(Math.max(weight, 1)) * (1 + 3 * (y / h) ** 4)
    return { x0, y0, x1, y1, weight, x, y, horizontal: vx > vy, score }
  }
  const groups = [measure(0, 0, w, h)]
  if (groups[0].weight <= 0) return []
  while (groups.length < MAX_PATCHES) {
    let index = 0
    for (let j = 1; j < groups.length; j++) if (groups[j].score > groups[index].score) index = j
    const g = groups[index]
    if (g.score < 1e-6) break
    const { x0, y0, x1, y1 } = g
    const k = Math.floor(g.horizontal ? g.x : g.y) + 1
    const a = g.horizontal ? measure(x0, y0, k, y1) : measure(x0, y0, x1, k)
    const b = g.horizontal ? measure(k, y0, x1, y1) : measure(x0, k, x1, y1)
    if (a.weight > 0 && b.weight > 0) groups.splice(index, 1, a, b)
    else g.score = 0
  }
  const dx = box.x1 - box.x0, dy = box.y1 - box.y0
  return groups.map(({ x, y, weight }) => ({
    u: box.x0 + (x + 0.5) / w * dx,
    v: box.y0 + (y + 0.5) / h * dy,
    area: weight / (width * height) * dx * dy,
  }))
}

export interface InfluenceParams extends Omit<FusionDoc['influence'], 'hideCharacter'> {
  /** 面片中心（相机空间，米）及等面积圆盘半径的平方。 */
  patches: { center: Vec3; radius2: number }[]
  /** 鞋底的横向中心、半径（地平线方向的文档像素）与局部深度偏移多项式（米）。 */
  soles: { center: number; radius: number; depth: Vec3 }[]
  /** 地面漫射中环境光的占比和可用于二次反射的光照强度。 */
  ambientShare: number
  illumination: number
  /** 入射光的亮度上界。立绘按人眼观感归一化，回光需要恢复有限的绝对能量。 */
  incident: number
}

/** 仅对反射线校正鞋底的深度。用接地点所在平面分别与轮廓三点的视线求交。
 * 剪影中踮起的脚尖和后跟也可能离地，限制最大前后距离，以免牵动上方的腿。 */
export function reflectedSoles(
  doc: DocState, feet: FootContact[], ground: Point, normal: Vec3, horizon: Point,
  groundZ: number, focal: number, height: number,
): InfluenceParams['soles'] {
  const bg = doc.background
  if (!bg || doc.fusion.ground || !doc.fusion.influence.reflection) return []
  const incidence = (p: Point) =>
    (normal[0] * (p.x - bg.width / 2) + normal[1] * (bg.height / 2 - p.y)) / focal - normal[2]
  const plane = incidence(ground) * groundZ
  const along = (p: Point) => (p.x - ground.x) * horizon.x + (p.y - ground.y) * horizon.y
  const soles: InfluenceParams['soles'] = []
  for (const foot of feet) {
    if (!foot.sole) continue
    const [left, mid, right] = foot.sole.map((q) => layerUVToDoc(doc, q))
    const span = along(right) - along(left)
    const radius = Math.abs(span) / 2
    if (radius < 1 || plane >= 0) continue
    const limit = Math.min(0.28 * height, 2.4 * radius * groundZ / focal)
    const offset = (p: Point) => 0.9 * Math.min(limit, Math.max(-limit, plane / Math.min(incidence(p), -1e-5) - groundZ))
    const a = offset(left), b = offset(mid), c = offset(right)
    const depth: Vec3 = [b, Math.sign(span) * (c - a) * 0.5, (a + c) * 0.5 - b]
    soles.push({ center: (along(left) + along(right)) * 0.5, radius, depth })
  }
  return soles
}

/** 按与立绘受光一致的相机平面还原各面片。几何用距离，面积则按距离的平方缩放。 */
export function influenceParams(
  doc: DocState,
  patches: readonly FigurePatch[] | undefined,
  groundZ: number,
  focal: number,
  ambientLuma: number,
  directLuma: number,
  incidentLuma = ambientLuma + directLuma,
): InfluenceParams | null {
  const bg = doc.background, ch = doc.character
  const { occlusion, bounce, reflection, roughness } = doc.fusion.influence
  const diffuse = patches?.length && (occlusion > 0 || bounce > 0)
  if (!bg || !ch || (!diffuse && reflection <= 0) || !(groundZ > 0 && focal > 0)) return null
  const k = groundZ / focal
  const areaScale = ch.width * ch.height * (doc.charTransform.scale * k) ** 2 / Math.PI
  const total = Math.max(ambientLuma + directLuma, 0)
  return {
    occlusion, bounce, reflection, roughness,
    soles: [],
    ambientShare: total > 1e-6 ? Math.min(1, Math.max(ambientLuma / total, 0)) : 1,
    illumination: total,
    incident: Math.max(total, incidentLuma),
    patches: diffuse ? patches.slice(0, MAX_PATCHES).map(({ u, v, area }) => {
      const p = layerUVToDoc(doc, { x: u, y: v })
      return { center: [(p.x - bg.width / 2) * k, (bg.height / 2 - p.y) * k, -groundZ], radius2: area * areaScale }
    }) : [],
  }
}

/** 给粗糙反射的锥足迹留出透明边界，避免采样到纹理外时沿矩形边缘硬截断。
 * 同一张立绘拖动粗糙度滑块时保持尺寸不变，避免分配显存和改变 mip 层级。 */
export function radianceFrame(source: Size, glossy: boolean, maxEdge: number) {
  const pad = glossy ? Math.ceil(Math.max(source.width, source.height) * 0.18) : 0
  const w = source.width + pad * 2, h = source.height + pad * 2
  // WebGL 与 WebGPU 对奇数尺寸 mip 的取样中心不同。将常用级别对齐到偶数，
  // 多出的纹素放在透明边界，保持纵横两个方向的米 / 纹素完全一致。
  const align = 2 ** Math.max(0, Math.floor(Math.log2(Math.min(128, maxEdge / 8, Math.max(w, h) / 4))))
  const cap = Math.max(align, Math.floor(maxEdge / align) * align)
  const scale = Math.max(1, w / cap, h / cap)
  const pixels = (n: number) => Math.min(cap, Math.ceil(n / (scale * align)) * align)
  const target = { width: pixels(w), height: pixels(h) }
  const width = target.width * scale, height = target.height * scale
  return { width, height, u: source.width / width, v: source.height / height, target }
}

/** 辐亮度图 UV → 文档 UV，包含画外部分及透明边界。 */
export function radianceTransform(doc: Size, transform: LayerTransform, size: Size, offset: Point) {
  const a = layerToDoc(transform, { x: offset.x - size.width / 2, y: offset.y - size.height / 2 })
  const b = layerToDoc(transform, { x: offset.x + size.width / 2, y: offset.y - size.height / 2 })
  const c = layerToDoc(transform, { x: offset.x - size.width / 2, y: offset.y + size.height / 2 })
  return [
    (b.x - a.x) / doc.width, (c.x - a.x) / doc.width, a.x / doc.width,
    (b.y - a.y) / doc.height, (c.y - a.y) / doc.height, a.y / doc.height,
    0, 0, 1,
  ] as const
}
