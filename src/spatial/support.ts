/** 从已缓存的背景深度与法线提取可见支撑面。坐标与相机模型一致，深度是沿光轴的 Z。 */
import { sceneDepth } from '@/algo/camera'
import { clamp, fitWithin, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { cameraFocal, cameraUp, type SceneSpatialDoc } from './camera'
import { depthScaleFor } from './depthScale'

export type SupportDepth = Pick<DepthResult, 'guideSize' | 'depth' | 'normal' | 'sky' | 'metricScale'>
export type SupportCalibration = Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'scaleFactor'>

export interface SupportPlane {
  /** 相机空间平面 n·P = offset，法线指向相机，offset < 0。 */
  normal: Vec3
  offset: number
  /** 有效像素数和分析网格边界（右、下不包含）。 */
  area: number
  bounds: { x0: number; y0: number; x1: number; y1: number }
}

export interface SupportMap extends Size {
  /** 0 不可站立，正数索引 planes[id - 1]。 */
  ids: Uint16Array
  /** 0..255，0 无效。 */
  confidence: Uint8Array
  planes: SupportPlane[]
}

const MAX_EDGE = 512
const MIN_UP = Math.cos((40 * Math.PI) / 180)
const MIN_CONFIDENCE = 110
const UNVISITED = 65535
const cache = new WeakMap<SupportDepth, { key: string; map: SupportMap }>()

/** 平面法向上的允许误差，不能用固定深度差断开远处陡变的连续地板。 */
const tolerance = (z: number) => clamp(0.01 * z, 0.02, 0.06)

/** 射线用原引导像素中心，避免缩小和宽高取整让支撑面偏离标定。 */
function axis(size: number, source: number, focal: number) {
  const pixels = new Int32Array(size)
  const rays = new Float32Array(size)
  for (let i = 0; i < size; i++) {
    pixels[i] = Math.floor(((i + 0.5) * source) / size)
    rays[i] = (pixels[i] + 0.5 - source / 2) / focal
  }
  return { pixels, rays }
}

/**
 * 平面上的 1/Z 是归一化画面坐标 (x,y) 的仿射函数。用 Z² 加权纠正近处
 * 样本的杠杆效应，二次拟合时对远离初始面的点降权。每面至多取 1024 点。
 */
function fitPlane(
  indices: Uint32Array,
  count: number,
  rx: Float32Array,
  ry: Float32Array,
  depths: Float32Array,
): { normal: Vec3; offset: number } | null {
  let a = 0
  let b = 0
  let c = 0
  let norm = 0
  for (let pass = 0; pass < 2; pass++) {
    let sw = 0, sx = 0, sy = 0, sv = 0, sxx = 0, syy = 0, sxy = 0, sxv = 0, syv = 0
    const step = Math.max(1, count / 1024)
    for (let i = 0; i < count; i += step) {
      const index = indices[Math.floor(i)]
      const x = rx[index % rx.length]
      const y = ry[Math.floor(index / rx.length)]
      const z = depths[index]
      const v = 1 / z
      const error = pass ? ((a * x + b * y + c - v) * z) / (norm * tolerance(z)) : 0
      const w = (z * z) / (1 + error * error)
      sw += w
      sx += w * x
      sy += w * y
      sv += w * v
      sxx += w * x * x
      syy += w * y * y
      sxy += w * x * y
      sxv += w * x * v
      syv += w * y * v
    }
    sxx -= sx * sx / sw
    syy -= sy * sy / sw
    sxy -= sx * sy / sw
    sxv -= sx * sv / sw
    syv -= sy * sv / sw
    const det = sxx * syy - sxy * sxy
    if (!(det > 1e-8 * sxx * syy)) return null
    a = (sxv * syy - syv * sxy) / det
    b = (syv * sxx - sxv * sxy) / det
    c = (sv - a * sx - b * sy) / sw
    norm = Math.hypot(a, b, c)
    if (!(norm > 1e-6)) return null
  }
  return { normal: [-a / norm, -b / norm, c / norm], offset: -1 / norm }
}

/** 构建时仅需一个单通道深度副本和一条复用队列，无需 XYZ 点云、原图或额外推理。 */
function buildMap(data: SupportDepth, scene: SupportCalibration): SupportMap {
  const { width, height } = fitWithin(data.guideSize, MAX_EDGE)
  const size = width * height
  const ids = new Uint16Array(size)
  const confidence = new Uint8Array(size)
  const planes: SupportPlane[] = []
  const depths = new Float32Array(size)
  const queue = new Uint32Array(size)
  const { normal, sky, guideSize } = data
  const up = cameraUp(scene)
  const f = cameraFocal(scene, guideSize)
  const { pixels: cols, rays: rx } = axis(width, guideSize.width, f)
  const { pixels: rows, rays: ry } = axis(height, guideSize.height, -f)
  const scale = depthScaleFor(data, scene.scaleFactor)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = rows[y] * guideSize.width + cols[x]
      const o = 4 * src
      if ((sky?.[src] ?? 0) > 0.35 || normal[o + 3] < 32) continue
      const nx = normal[o] - 127.5
      const ny = normal[o + 1] - 127.5
      const nz = normal[o + 2] - 127.5
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
      const align = (nx * up[0] + ny * up[1] + nz * up[2]) / len
      if (len < 64 || align < MIN_UP || nx * rx[x] + ny * ry[y] - nz >= -0.02 * len) continue
      const z = sceneDepth(data.depth[src], scale)
      if (!(z > 0 && z < 0.98 * scale.far)) continue
      const i = y * width + x
      depths[i] = z
      ids[i] = UNVISITED
      confidence[i] = Math.round(255 * (0.6 * (align - MIN_UP) / (1 - MIN_UP) + 0.4 * (normal[o + 3] / 255)))
    }
  }

  const minArea = Math.max(10, Math.round(size * 0.00025))
  const neighbors = [-1, 1, -width, width]
  for (let seed = 0; seed < size; seed++) {
    if (ids[seed] !== UNVISITED) continue
    queue[0] = seed
    ids[seed] = 0
    let count = 1
    for (let q = 0; q < count; q++) {
      const i = queue[q]
      const x = i % width
      const y = Math.floor(i / width)
      const o = 4 * (rows[y] * guideSize.width + cols[x])
      const nx = normal[o] - 127.5
      const ny = normal[o + 1] - 127.5
      const nz = normal[o + 2] - 127.5
      const d = (nx * rx[x] + ny * ry[y] - nz) * depths[i]
      const threshold = 127.5 * tolerance(depths[i])
      for (let k = 0; k < 4; k++) {
        const j = i + neighbors[k]
        if (ids[j] !== UNVISITED || (k === 0 && x === 0) || (k === 1 && x === width - 1)) continue
        // 只跨越局部切平面内的相邻点，防止同朝向的台阶合并。
        const dj = (nx * rx[j % width] + ny * ry[Math.floor(j / width)] - nz) * depths[j]
        if (Math.abs(dj - d) > threshold) continue
        ids[j] = 0
        queue[count++] = j
      }
    }

    const fit = count >= minArea && fitPlane(queue, count, rx, ry, depths)
    if (!fit) continue
    const [nx, ny, nz] = fit.normal
    if (nx * up[0] + ny * up[1] + nz * up[2] < MIN_UP) continue
    let x0 = width, y0 = height, x1 = 0, y1 = 0, area = 0
    const areaScore = Math.min(1, count / (minArea * 8))
    for (let q = 0; q < count; q++) {
      const i = queue[q]
      const x = i % width
      const y = Math.floor(i / width)
      const z = depths[i]
      const error = Math.abs((nx * rx[x] + ny * ry[y] - nz) * z - fit.offset) / tolerance(z)
      if (error > 3) continue
      confidence[i] = Math.round(confidence[i] * 0.5 + 255 * (0.35 / (1 + error * error) + 0.15 * areaScore))
      if (confidence[i] < MIN_CONFIDENCE) continue
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x + 1)
      y1 = Math.max(y1, y + 1)
      queue[area++] = i
    }
    if (area < minArea || x1 - x0 < 3 || y1 - y0 < 2) continue
    const id = planes.push({ ...fit, area, bounds: { x0, y0, x1, y1 } })
    for (let q = 0; q < area; q++) ids[queue[q]] = id
  }
  for (let i = 0; i < size; i++) if (!ids[i]) confidence[i] = 0
  return { width, height, ids, confidence, planes }
}

/** 深度结果不可变；相机标定改变后替换缓存，角色移动和灯光调整不触发重算。 */
export function getSupportMap(depth: SupportDepth, scene: SupportCalibration): SupportMap {
  const key = [scene.fovDeg, scene.pitch, scene.roll, scene.scaleFactor].join('/')
  const hit = cache.get(depth)
  if (hit?.key === key) return hit.map
  const map = buildMap(depth, scene)
  cache.set(depth, { key, map })
  return map
}

/** 文档坐标对应的支撑图索引，画面外返回 -1。 */
export function supportIndex(map: SupportMap, point: Point, size: Size): number {
  const x = Math.floor((point.x / size.width) * map.width)
  const y = Math.floor((point.y / size.height) * map.height)
  return x >= 0 && y >= 0 && x < map.width && y < map.height ? y * map.width + x : -1
}

/** 与非单位射线 (x,y,-1) 求交，结果直接是光轴深度。 */
export function supportDepth(plane: SupportPlane, point: Point, size: Size, focal: number): number | null {
  const [nx, ny, nz] = plane.normal
  const dot = (nx * (point.x - size.width / 2) + ny * (size.height / 2 - point.y)) / focal - nz
  return dot < -1e-4 ? plane.offset / dot : null
}
