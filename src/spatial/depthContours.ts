/**
 * 真实物理米制等深线（1m / 2^k m）标注点提取：
 * 与 src/engine/passes.ts 的 metricContour 着色器保持完全一致的深度级，
 * 在引导分辨率深度场上寻找每个可见等深级的连续平滑过零点，用于画布上紧贴白线的小数字标注。
 */
import { sceneDepth } from '@/algo/camera'
import type { DepthResult } from '@/depth/protocol'
import { depthScaleFor, isMetricDepth, sceneRangeMeters } from './depthScale'

export interface ContourLabel {
  /** 文档归一化 UV 坐标 [0..1] */
  u: number
  v: number
  /** 等深线对应的真实距离（米） */
  meters: number
  /** 显示文本，例如 "1m"、"2m"、"0.5m" */
  text: string
  /** true 表示 2^k m 主线，false 表示近景每 1m 细线 */
  major: boolean
}

interface ContourLevel {
  meters: number
  major: boolean
}

/** 与 passes.ts 中 metricContour 一致的全部米制等深线级（2^k m 主线 + <10m 每 1m 细线） */
const ALL_LEVELS: readonly ContourLevel[] = [
  { meters: 0.25, major: true },
  { meters: 0.5, major: true },
  { meters: 1, major: true },
  { meters: 2, major: true },
  { meters: 3, major: false },
  { meters: 4, major: true },
  { meters: 5, major: false },
  { meters: 6, major: false },
  { meters: 7, major: false },
  { meters: 8, major: true },
  { meters: 9, major: false },
  { meters: 16, major: true },
  { meters: 32, major: true },
  { meters: 64, major: true },
]

const GRID_MAX_EDGE = 160
const MAX_TOTAL_LABELS = 10
const MIN_UV_GAP = 0.085
const SECOND_LABEL_UV_GAP = 0.42

export function formatContourMeters(meters: number): string {
  if (meters >= 1 && Math.abs(meters - Math.round(meters)) < 1e-6) return `${Math.round(meters)}m`
  return `${Number(meters.toFixed(2))}m`
}

interface Crossing {
  gx: number
  gy: number
  u: number
  v: number
  smooth: number
}

const contourCache = new WeakMap<DepthResult, { scaleFactor: number; labels: ContourLabel[] }>()

/**
 * 从背景深度结果中提取等深白线上的最佳标注点（文档归一化 UV）。
 * 按 DepthResult 对象引用 + scaleFactor 缓存，拖动/缩放画布时零开销；非米制深度或有效范围为空时返回空数组。
 */
export function extractDepthContourLabels(depth: DepthResult | undefined, scaleFactor = 1): ContourLabel[] {
  if (!depth || !isMetricDepth(depth)) return []
  const cached = contourCache.get(depth)
  if (cached && cached.scaleFactor === scaleFactor) return cached.labels
  const { width: gw, height: gh } = depth.guideSize
  if (gw < 4 || gh < 4) return []

  const scale = depthScaleFor(depth, scaleFactor)
  const range = sceneRangeMeters(depth, scaleFactor)
  const minZ = Math.max(0.05, range.min * 0.9)
  const maxZ = Math.min(scale.far * 0.95, range.max * 1.1)

  const activeLevels = ALL_LEVELS.filter((lv) => lv.meters >= minZ && lv.meters <= maxZ)
  if (activeLevels.length === 0) return []

  // 下采样到固定小网格计算真实距离（耗时 < 2ms）
  const k = Math.min(1, GRID_MAX_EDGE / Math.max(gw, gh))
  const sw = Math.max(4, Math.round(gw * k))
  const sh = Math.max(4, Math.round(gh * k))
  const zGrid = new Float32Array(sw * sh)
  const valid = new Uint8Array(sw * sh)

  for (let y = 0; y < sh; y++) {
    const sy = Math.min(gh - 1, Math.floor(((y + 0.5) * gh) / sh))
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(gw - 1, Math.floor(((x + 0.5) * gw) / sw))
      const srcIdx = sy * gw + sx
      const dstIdx = y * sw + x
      const sky = depth.sky ? depth.sky[srcIdx] : 0
      if (sky > 0.35) continue
      const z = sceneDepth(depth.depth[srcIdx], scale)
      if (!Number.isFinite(z) || z >= scale.far * 0.95) continue
      zGrid[dstIdx] = z
      valid[dstIdx] = 1
    }
  }

  // 先处理主线再处理近景细线，优先保证主线占到最佳位置
  const ordered = [...activeLevels].sort((a, b) => (a.major === b.major ? a.meters - b.meters : a.major ? -1 : 1))
  const picked: ContourLabel[] = []
  const cellHits = new Uint8Array(sw * sh)

  for (const lv of ordered) {
    if (picked.length >= MAX_TOTAL_LABELS) break
    const target = lv.meters
    const crossings: Crossing[] = []
    cellHits.fill(0)

    const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
      const i0 = y0 * sw + x0
      const i1 = y1 * sw + x1
      if (!valid[i0] || !valid[i1]) return
      const za = zGrid[i0]
      const zb = zGrid[i1]
      const da = za - target
      const db = zb - target
      if (da === db) return
      if ((da > 0 && db > 0) || (da < 0 && db < 0)) return
      const t = da / (da - db)
      const u = (x0 + (x1 - x0) * t + 0.5) / sw
      const v = (y0 + (y1 - y0) * t + 0.5) / sh
      if (u < 0.05 || u > 0.95 || v < 0.06 || v > 0.94) return
      const dz = Math.abs(za - zb)
      // 连续平缓表面（地面/墙面）得分接近 1；陡峭深度跳变悬崖得分很低
      const smooth = 1 / (1 + (dz / (target * 0.14)) ** 2)
      const gx = t < 0.5 ? x0 : x1
      const gy = t < 0.5 ? y0 : y1
      cellHits[gy * sw + gx] = 1
      crossings.push({ gx, gy, u, v, smooth })
    }

    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (x + 1 < sw) addEdge(x, y, x + 1, y)
        if (y + 1 < sh) addEdge(x, y, x, y + 1)
      }
    }

    // 过零点太少说明只是局部微弱噪点，跳过
    if (crossings.length < 6) continue

    // 为每个过零点评分：连贯性 × 平缓度 × 画面构图位置
    const scored: Array<{ c: Crossing; score: number }> = []
    for (const c of crossings) {
      let neighbors = 0
      for (let dy = -2; dy <= 2; dy++) {
        const ny = c.gy + dy
        if (ny < 0 || ny >= sh) continue
        for (let dx = -2; dx <= 2; dx++) {
          const nx = c.gx + dx
          if (nx < 0 || nx >= sw) continue
          neighbors += cellHits[ny * sw + nx]
        }
      }
      if (neighbors < 3) continue
      // 偏好中上部区域，温和避开正下方色带 HUD 位置
      const hudPenalty = c.v > 0.82 && c.u > 0.25 && c.u < 0.75 ? 0.25 : 1
      const edgeWeight = Math.min(1, Math.min(c.u, 1 - c.u, c.v, 1 - c.v) / 0.15)
      const continuity = Math.min(1, neighbors / 6)
      const score = c.smooth * continuity * edgeWeight * hudPenalty
      scored.push({ c, score })
    }

    if (scored.length === 0) continue
    scored.sort((a, b) => b.score - a.score)

    const farFromPicked = (u: number, v: number, minGap: number) =>
      picked.every((p) => Math.hypot(p.u - u, p.v - v) >= minGap)

    let addedForLevel = 0
    let firstForLevel: Crossing | null = null
    const maxForLevel = lv.major && crossings.length >= 60 ? 2 : 1

    for (const item of scored) {
      if (addedForLevel >= maxForLevel || picked.length >= MAX_TOTAL_LABELS) break
      if (!farFromPicked(item.c.u, item.c.v, MIN_UV_GAP)) continue
      if (firstForLevel && Math.hypot(firstForLevel.u - item.c.u, firstForLevel.v - item.c.v) < SECOND_LABEL_UV_GAP) continue
      // 第二个标注要求质量足够高
      if (firstForLevel && item.score < scored[0].score * 0.6) break
      picked.push({
        u: item.c.u,
        v: item.c.v,
        meters: target,
        text: formatContourMeters(target),
        major: lv.major,
      })
      firstForLevel ??= item.c
      addedForLevel++
    }
  }

  const labels = picked.sort((a, b) => a.meters - b.meters)
  contourCache.set(depth, { scaleFactor, labels })
  return labels
}
