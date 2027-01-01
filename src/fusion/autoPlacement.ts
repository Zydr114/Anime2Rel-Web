/** 点击、拖动和全图推荐共用的落脚求解器。只返回预览，文档提交由交互层完成。 */
import { sceneDepth } from '@/algo/camera'
import { clamp, layerToDoc, type LayerTransform, type Point, type Size } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'
import { waterActive } from '@/focus/model'
import { cameraFocal } from '@/spatial/camera'
import { characterHeightMeters, MAX_CHAR_METERS } from '@/spatial/character'
import { depthScaleFor } from '@/spatial/depthScale'
import { getSupportMap, supportDepth, supportIndex, type SupportMap } from '@/spatial/support'
import type { DocState } from '@/state/store'
import { contactPatches } from './contacts'
import { characterMeters, groundUV } from './placement'
import type { CharacterInfo } from './protocol'

export interface PlacementOptions {
  /** 未指定时维持现有物理身高。非米制背景始终保留像素大小。 */
  heightMeters?: number | null
  /** 点击搜索半径，单位为文档像素；0 只接受精确命中。 */
  radiusPx?: number
  /** 拖动时传入前一帧的支撑面，抑制台阶边界抖动。 */
  previousPlaneId?: number
  /** 可复用 Worker 计算的支撑面。 */
  support?: SupportMap
}

export interface PlacementResult {
  transform: LayerTransform
  depthMeters: number | null
  ground: DocState['fusion']['ground']
  point: Point
  planeId: number
  score: number
  warning: string | null
}

/** UV 已经经过变形，仅应用旋转和翻转，返回单位缩放下相对图层中心的向量。 */
function offset(t: LayerTransform, size: Size, u: number, v: number) {
  return layerToDoc({ ...t, x: 0, y: 0, scale: 1 }, { x: (u - 0.5) * size.width, y: (v - 0.5) * size.height })
}

function prepare(doc: DocState, depth: DepthResult, info: CharacterInfo, options: PlacementOptions) {
  const { background: bg, character: ch, charTransform: t } = doc
  if (!bg || !ch || (!doc.fusion.ground && (info.cut || waterActive(doc.focus)))) return null
  const height = ch.height * (info.bbox.y1 - info.bbox.y0)
  if (!(height > 0)) return null
  const map = options.support ?? getSupportMap(depth, doc.scene)
  const focal = cameraFocal(doc.scene, bg)
  const uv = groundUV(doc, info.bbox, depth)
  const anchor = offset(t, ch, uv.u, uv.v)
  const origin = { x: t.x + anchor.x * t.scale, y: t.y + anchor.y * t.scale }
  // 初始立绘可能在画外、天空或墙面上。此时由背景中位数推出来的原始身高没有意义。
  let target = depth.metricScale ? options.heightMeters : null
  if (depth.metricScale && target == null && (doc.fusion.depthMeters !== null || map.ids[supportIndex(map, origin, bg)])) {
    target = characterHeightMeters(height * t.scale, characterMeters(doc, depth, info.bbox), bg, doc.scene)
  }
  const feet = contactPatches(doc, info, !!depth.metricScale).flatMap(({ u, v, width }) =>
    [u - width * 0.3, u, u + width * 0.3].map((x) => offset(t, ch, x, v)),
  )

  const at = (point: Point): PlacementResult | null => {
    const index = supportIndex(map, point, bg)
    const planeId = map.ids[index]
    if (!planeId) return null
    const z = supportDepth(map.planes[planeId - 1], point, bg, focal)
    if (z === null || z < 0.2 || z > MAX_CHAR_METERS) return null
    const scale = target == null ? t.scale : (target * focal) / (z * height)
    // 与工程文件支持的缩放范围一致，不静默改变目标身高。
    if (!(scale >= 0.02 && scale <= 20)) return null
    const transform = { ...t, x: point.x - anchor.x * scale, y: point.y - anchor.y * scale, scale }
    const stable = feet.every((p) => {
      const foot = { x: transform.x + p.x * scale, y: transform.y + p.y * scale }
      return map.ids[supportIndex(map, foot, bg)] === planeId
    })
    return {
      transform,
      depthMeters: depth.metricScale ? z : null,
      ground: doc.fusion.ground,
      point,
      planeId,
      score: map.confidence[index] / 255,
      warning: stable ? null : '脚底跨越支撑面边界，请调整落脚点',
    }
  }
  return { map, bg, ch, height, at }
}

/** 优先保持精确命中的亚像素落点。仅在落空或切换支撑面时搜索邻近网格。 */
export function solvePlacement(
  doc: DocState,
  depth: DepthResult,
  info: CharacterInfo,
  point: Point,
  options: PlacementOptions = {},
): PlacementResult | null {
  const context = prepare(doc, depth, info, options)
  if (!context) return null
  const { bg, map, at } = context
  if (supportIndex(map, point, bg) < 0) return null
  const exact = at(point)
  const prev = options.previousPlaneId
  // 极小缩放下 CSS 半径可能覆盖整张图。把搜索窗口限制在约 52×52 个分析像素。
  const radius = Math.min(options.radiusPx ?? 24, Math.max(bg.width, bg.height) * 0.05)
  if (!(radius > 0) || (exact && (!prev || prev === exact.planeId))) return exact
  const sx = bg.width / map.width
  const sy = bg.height / map.height
  const x0 = Math.max(0, Math.floor((point.x - radius) / sx))
  const x1 = Math.min(map.width - 1, Math.floor((point.x + radius) / sx))
  const y0 = Math.max(0, Math.floor((point.y - radius) / sy))
  const y1 = Math.min(map.height - 1, Math.floor((point.y + radius) / sy))
  let best = exact
  let bestScore = exact ? 0.6 + 0.2 * exact.score : 0
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * map.width + x
      if (!map.ids[i] || (exact && map.ids[i] !== prev)) continue
      // 大倍率放大时也能吸附到边界，并沿连续地面平滑移动。
      const px = clamp(point.x, (x + 0.01) * sx, (x + 0.99) * sx)
      const py = clamp(point.y, (y + 0.01) * sy, (y + 0.99) * sy)
      const d = Math.hypot(px - point.x, py - point.y) / radius
      if (d > 1) continue
      const score = 0.6 * (1 - d) + 0.2 * (map.confidence[i] / 255) + (map.ids[i] === prev ? 0.2 : 0)
      if (score <= bestScore) continue
      const candidate = at({ x: px, y: py })
      if (!candidate) continue
      best = candidate
      bestScore = score
    }
  }
  return best
}

/** 在已变形的非透明扫描线上均匀取样，不使用空白画布边界，也不再变形一次。 */
function silhouette(info: CharacterInfo, t: LayerTransform, ch: Size): Point[] {
  const { rows, rowSpan } = info
  const bins = rows.length / 2
  const occupied: number[] = []
  for (let i = 0; i < bins; i++) if (rows[2 * i + 1] > rows[2 * i]) occupied.push(i)
  const points: Point[] = []
  const n = Math.min(occupied.length, 20)
  for (let i = 0; i < n; i++) {
    const r = occupied[Math.round(i * (occupied.length - 1) / Math.max(1, n - 1))]
    const v = rowSpan[0] + ((r + 0.5) / bins) * (rowSpan[1] - rowSpan[0])
    for (let j = 0; j < 5; j++) {
      const u = rows[2 * r] + (rows[2 * r + 1] - rows[2 * r]) * j / 4
      points.push(offset(t, ch, u, v))
    }
  }
  return points
}

/** 全图粗网格最多测试 768 个落点。按脚底、主体可见度、尺度和构图排序后做空间去重。 */
export function suggestPlacements(
  doc: DocState,
  depth: DepthResult,
  info: CharacterInfo,
  options: PlacementOptions = {},
): PlacementResult[] {
  const context = prepare(doc, depth, info, options)
  if (!context) return []
  const { bg, ch, height, map, at } = context
  const points = silhouette(info, doc.charTransform, ch)
  if (!points.length) return []
  const scale = depthScaleFor(depth, doc.scene.scaleFactor)
  const { width, height: rows } = depth.guideSize
  const ranked: PlacementResult[] = []
  const nx = Math.min(32, map.width)
  const ny = Math.min(24, map.height)
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const u = (i + 0.5) / nx
      const v = (j + 0.5) / ny
      const candidate = at({ x: u * bg.width, y: v * bg.height })
      if (!candidate || candidate.warning) continue
      const t = candidate.transform
      const fraction = height * t.scale / bg.height
      if (fraction < 0.08 || fraction > 1.1) continue
      const z = candidate.depthMeters ?? sceneDepth(depth.depth[Math.floor(v * rows) * width + Math.floor(u * width)], scale)
      let clipped = 0
      let obscured = 0
      for (const p of points) {
        const x = (t.x + p.x * t.scale) / bg.width
        const y = (t.y + p.y * t.scale) / bg.height
        if (x < 0 || y < 0 || x >= 1 || y >= 1) {
          clipped++
          continue
        }
        const k = Math.floor(y * rows) * width + Math.floor(x * width)
        if ((depth.sky?.[k] ?? 0) < 0.5 && sceneDepth(depth.depth[k], scale) + doc.focus.occlusion.toleranceMeters < z) obscured++
      }
      if (clipped > 0 || obscured > points.length * 0.35) continue
      const visible = 1 - obscured / points.length
      const framing = 1 - clamp(Math.abs(fraction - 0.6) / 0.6, 0, 1)
      const thirds = 1 - Math.min(Math.abs(u - 1 / 3), Math.abs(u - 2 / 3)) * 3
      candidate.score = 0.35 * candidate.score + 0.3 * visible + 0.2 * framing + 0.15 * thirds
      ranked.push(candidate)
    }
  }
  const best: PlacementResult[] = []
  for (const p of ranked.sort((a, b) => b.score - a.score)) {
    if (best.some((q) => Math.hypot((p.point.x - q.point.x) / bg.width, (p.point.y - q.point.y) / bg.height) < 0.2)) continue
    best.push(p)
    if (best.length === 3) break
  }
  return best
}
