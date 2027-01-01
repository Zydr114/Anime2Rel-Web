/** 把经柱影验证的窄结构补进投影网格。仅在相机、深度或分析结果变化时执行。 */
import { Vector3 } from 'three/webgpu'
import { clamp } from '@/algo/geometry'
import type { SunField } from '@/analysis/sunField'
import type { SunPost } from '@/analysis/sunFit'
import type { projectionGrid } from '@/depth/windowEvidence'
import { recoverRails } from './sunRails'
import type { SurfaceCamera, SurfaceDepth, SunSurface } from './sunSurface'

export type PostField = Pick<SunField, 'width' | 'height' | 'posts' | 'guide' | 'gain' | 'projection' | 'direction'>

export interface Bar {
  base: Vector3
  tip: Vector3
  radius: number
  confidence: number
  /** 横梁在左或右图边仍有截面证据。尾部单独一圈，衰减到零。 */
  edge?: -1 | 1
}

type Grid = ReturnType<typeof projectionGrid>
const SIDES = 8
const MAX_STEPS = 48
const MAX_POSTS = 48

function makeView(depth: SurfaceDepth, camera: SurfaceCamera, field: PostField) {
  const { width: w, height: h } = depth.guideSize
  const { a, b } = camera.scale
  const f = camera.focal * w / camera.document.width
  const inverse = (x: number, y: number) => {
    if (!(x >= 0 && y >= 0 && x < w && y < h)) return 0
    const i = Math.floor(y) * w + Math.floor(x)
    const d = a * depth.depth[i] + b
    return d > 1 / camera.scale.far && !(depth.sky && depth.sky[i] > 0.5) ? d : 0
  }
  const project = (p: Vector3) => ({ x: w / 2 - f * p.x / p.z, y: h / 2 + f * p.y / p.z, d: -1 / p.z })
  const point = (x: number, y: number, d: number) => new Vector3((x - w / 2) / (f * d), (h / 2 - y) / (f * d), -1 / d)
  return { w, h, f, field, inverse, project, point }
}

export type PostView = ReturnType<typeof makeView>

/** 分析与渲染深度可能来自不同尺寸。二次检查轴线和横截面，避免错配时挖空已有网格。 */
function measured(p: SunPost, scale: number, view: PostView, stride: number) {
  const { project, inverse, f } = view
  const base = new Vector3(...p.base).multiplyScalar(scale)
  const tip = new Vector3(...p.tip).multiplyScalar(scale)
  const radius = p.radius * scale
  if (!(base.z < 0 && tip.z < 0 && radius > 0 && radius * 4 < base.distanceTo(tip))) return
  if (!(p.confidence >= 0.7 && p.confidence <= 1)) return
  const q = new Vector3()
  let matches = 0, edges = 0, low = Infinity, high = 0
  for (let j = 0; j < 18; j++) {
    const { x, y, d } = project(q.copy(base).lerp(tip, (j + 0.5) / 18))
    const ratio = inverse(x, y) / d
    if (!(Math.abs(ratio - 1) < 0.12)) continue
    low = Math.min(low, ratio)
    high = Math.max(high, ratio)
    matches++
    const r = Math.ceil(f * radius * d * 1.3 + 2)
    const lo = p.kind ? inverse(x, y - r) : inverse(x - r, y)
    const hi = p.kind ? inverse(x, y + r) : inverse(x + r, y)
    if (Math.min(lo, hi) < 0.86 * d) edges++
  }
  if (matches < 12 || edges < 7) return
  return { base, tip, radius, confidence: p.confidence, precise: matches === 18 && (high - low) * f < 0.7 * stride }
}

/** 只替换与实测杆件同深度的相机可见表皮。保留缝隙的远景，避免新旧轮廓投出两道影子。 */
function replaceSkin(bar: Bar, view: PostView, grid: Grid, mask: Uint8Array) {
  const { columns, rows, stride } = grid
  const a = view.project(bar.base), b = view.project(bar.tip)
  const dx = b.x - a.x, dy = b.y - a.y
  const len = dx * dx + dy * dy
  if (len < 1) return
  const radius = bar.radius * view.f * 1.12
  const border = radius * Math.max(a.d, b.d) + stride
  const x0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - border) / stride))
  const x1 = Math.min(columns, Math.ceil((Math.max(a.x, b.x) + border) / stride))
  const y0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - border) / stride))
  const y1 = Math.min(rows, Math.ceil((Math.max(a.y, b.y) + border) / stride))
  for (let j = y0; j < y1; j++) {
    for (let i = x0; i < x1; i++) {
      const x = i * stride + 0.5, y = j * stride + 0.5
      const t = clamp(((x - a.x) * dx + (y - a.y) * dy) / len, 0, 1)
      const d = a.d + t * (b.d - a.d)
      if ((x - a.x - t * dx) ** 2 + (y - a.y - t * dy) ** 2 > (radius * d + 0.65 * stride) ** 2) continue
      if (Math.abs(view.inverse(x, y) / d - 1) < 0.14) mask[j * columns + i] = 1
    }
  }
}

export function preparePosts(depth: SurfaceDepth, camera: SurfaceCamera, grid: Grid) {
  const field = camera.postField
  const input = field?.posts
  if (!field || !input || input.length < 3 || input.length > MAX_POSTS || !(camera.scale.a > 0)) return
  const view = makeView(depth, camera, field)
  if (!(field.width > 0 && field.height > 0 && Math.abs(field.width * view.h / (field.height * view.w) - 1) < 0.025)) return
  const rods: Bar[] = [], beams: Bar[] = []
  let precise = true
  for (const p of input) {
    const bar = measured(p, 1 / camera.scale.a, view, grid.stride)
    if (!bar) continue
    precise &&= bar.precise
    const list = p.kind ? beams : rods
    list.push(bar)
  }
  // 各轴线完整，深度起伏不足一个采样格时保留原截面，避免近似的八棱柱损失方梁细节。
  if (rods.length < 3 || precise) return
  const mask = new Uint8Array(grid.columns * grid.rows)
  const replace = (bar: Bar) => replaceSkin(bar, view, grid, mask)
  rods.forEach(replace)
  const bars = beams.length ? recoverRails(rods, beams, view, replace) : rods
  return { mask, bars, reserve: bars.length * SIDES * (MAX_STEPS + 2) }
}

/** 闭合八棱柱。沿轴细分使点光源的抛物投影也能弯曲，最多增加一个渐隐端。 */
export function appendPosts(
  target: Pick<SunSurface, 'position' | 'uncertainty' | 'index'>, bars: Bar[], vertices: number, indices: number,
) {
  const { position, uncertainty, index } = target
  const center = new Vector3()
  for (const bar of bars) {
    const axis = bar.tip.clone().sub(bar.base)
    const length = axis.length()
    const steps = clamp(Math.ceil(length / (0.045 * Math.min(-bar.base.z, -bar.tip.z))), 1, MAX_STEPS)
    axis.normalize()
    const normal = new Vector3(Math.abs(axis.x) < 0.9 ? 1 : 0, Math.abs(axis.x) < 0.9 ? 0 : 1, 0).cross(axis).normalize()
    const tangent = axis.clone().cross(normal)
    // 用内切圆半径定义截面，避免八棱柱的平面缩进。
    const radius = bar.radius / Math.cos(Math.PI / SIDES)
    const first = vertices
    const begin = bar.edge === -1 ? -1 : 0
    const end = bar.edge === 1 ? steps + 1 : steps
    for (let i = begin; i <= end; i++) {
      const tail = i < 0 || i > steps
      center.copy(bar.base).lerp(bar.tip, clamp(i / steps, 0, 1))
      if (tail) center.addScaledVector(axis, (i < 0 ? -3 : 3) * bar.radius)
      for (let j = 0; j < SIDES; j++) {
        const angle = (2 * Math.PI * j) / SIDES
        const u = radius * Math.cos(angle), v = radius * Math.sin(angle)
        position[vertices * 3] = center.x + normal.x * u + tangent.x * v
        position[vertices * 3 + 1] = center.y + normal.y * u + tangent.y * v
        position[vertices * 3 + 2] = center.z + normal.z * u + tangent.z * v
        uncertainty[vertices] = tail ? 1.3 : 0.5 * (1 - bar.confidence)
        if (i > begin) {
          const a = vertices, b = j + 1 === SIDES ? a + 1 - SIDES : a + 1
          index.set([a - SIDES, a, b - SIDES, b - SIDES, a, b], indices)
          indices += 6
        }
        vertices++
      }
    }
    const last = vertices - SIDES
    for (let i = 1; i < SIDES - 1; i++) {
      index.set([first, first + i, first + i + 1, last, last + i + 1, last + i], indices)
      indices += 6
    }
  }
  return { vertices, indices }
}
