/**
 * P1/P2 交互式标定几何求解器（与 src/spatial/camera.ts 坐标系严格一致）：
 * - 地平线端点 → pitch / roll（与 horizonLine 精确互逆）；
 * - 轻量 fSpy 两组正交消失线求解（Guillou 方法：Fu·Fv + f² = 0）→ fovDeg / pitch / roll / yaw；
 * - 锁定焦距模式（EXIF 已知或 1 点透视走廊）→ 从消失线稳定求解 pitch / roll / yaw；
 * - 已知物理长度参考标尺（Reference Ruler）→ 反算 MoGe-2 全局尺度修正系数 scaleFactor；
 * - 2D 透视参考网格与 1 m 参考立方体投影（肉眼一键核验标定精度）。
 */
import { normalize, sceneDepth, unproject } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { sampleDepthMedian } from '@/lighting/sampling'
import {
  cameraFocal,
  FOV_RANGE,
  groundAxes,
  PITCH_RANGE,
  poseFromUp,
  ROLL_RANGE,
  sceneAxes,
  type CalibrationSegment,
  type ScaleRuler,
  type SceneSpatialDoc,
  type VanishingLines,
} from './camera'
import { clampScaleFactor, depthScaleFor } from './depthScale'

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

/** 相机空间 3D 点 → 文档像素坐标（不在相机前方时返回 null） */
export function projectCameraPoint(p: Vec3, size: Size, fovDeg: number): Point | null {
  if (p[2] > -1e-4) return null
  const f = cameraFocal({ fovDeg }, size)
  return {
    x: size.width / 2 + (f * p[0]) / -p[2],
    y: size.height / 2 - (f * p[1]) / -p[2],
  }
}

/** 过文档像素 a、b 的地平线 → pitch 与 roll（与 horizonLine 精确互逆） */
export function orientationFromHorizon(a: Point, b: Point, size: Size, fovDeg: number): { pitch: number; roll: number } {
  const [l, r] = a.x <= b.x ? [a, b] : [b, a]
  const roll = clamp(Math.atan2(r.y - l.y, Math.max(r.x - l.x, 1e-6)), ...ROLL_RANGE)
  const cx = size.width / 2
  const cy = size.height / 2
  const d = -(l.x - cx) * Math.sin(roll) + (l.y - cy) * Math.cos(roll)
  const f = cameraFocal({ fovDeg }, size)
  const pitch = clamp(Math.atan(d / Math.max(f, 1)), ...PITCH_RANGE)
  return { pitch, roll }
}

// ── fSpy 消失点标定 ──

export type VanishingError = 'parallel-first' | 'parallel-second' | 'not-orthogonal' | 'out-of-range'

export type VanishingSolution =
  | {
      ok: true
      fovDeg: number
      pitch: number
      roll: number
      yaw: number
      vp1: Point | null
      vp2: Point | null
    }
  | { ok: false; error: VanishingError }

/** 两条归一化 UV 线段所在直线的交点（相对主点、y 向上像素坐标）；近平行时返回 null */
function vanishingPoint([s, t]: [CalibrationSegment, CalibrationSegment], size: Size): [number, number] | null {
  const k = Math.max(size.width, size.height)
  const h = (p: Point): Vec3 => [((p.x - 0.5) * size.width) / k, ((0.5 - p.y) * size.height) / k, 1]
  const v = cross(cross(h(s[0]), h(s[1])), cross(h(t[0]), h(t[1])))
  if (Math.abs(v[2]) < 1e-3 * Math.hypot(v[0], v[1])) return null
  return [(v[0] / v[2]) * k, (v[1] / v[2]) * k]
}

/** 两条近平行线段的平均屏幕方向（y 向上），用于锁定焦距时近似无穷远消失点 */
function parallelDirection([s, t]: [CalibrationSegment, CalibrationSegment], size: Size): Vec3 {
  const d1: [number, number] = [(s[1].x - s[0].x) * size.width, (s[0].y - s[1].y) * size.height]
  const d2: [number, number] = [(t[1].x - t[0].x) * size.width, (t[0].y - t[1].y) * size.height]
  const sign = d1[0] * d2[0] + d1[1] * d2[1] >= 0 ? 1 : -1
  return normalize([d1[0] + sign * d2[0], d1[1] + sign * d2[1], 0])
}

function toDocPoint(vp: [number, number] | null, size: Size): Point | null {
  if (!vp) return null
  return { x: size.width / 2 + vp[0], y: size.height / 2 - vp[1] }
}

/**
 * 两组正交平行线求解相机内参与姿态：
 * - lockFov = false：标准 fSpy / Guillou 闭式解（Fu·Fv + f² = 0），同步解出 fovDeg + pitch + roll + yaw；
 * - lockFov = true：固定传入的 lockedFovDeg（如 EXIF 焦距），即使某组线近平行（1 点透视）也可稳定求解 pitch + roll + yaw。
 */
export function solveVanishingLines(lines: VanishingLines, size: Size, lockedFovDeg = 50): VanishingSolution {
  const fu = vanishingPoint(lines.first, size)
  const fv = vanishingPoint(lines.second, size)

  let f: number
  let fovDeg: number
  let du: Vec3
  let dv: Vec3

  if (lines.lockFov) {
    fovDeg = clamp(lockedFovDeg, ...FOV_RANGE)
    f = cameraFocal({ fovDeg }, size)
    du = fu ? normalize([fu[0], fu[1], -f]) : parallelDirection(lines.first, size)
    dv = fv ? normalize([fv[0], fv[1], -f]) : parallelDirection(lines.second, size)
    if (Math.hypot(...cross(du, dv)) < 0.15) return { ok: false, error: 'not-orthogonal' }
  } else {
    if (!fu) return { ok: false, error: 'parallel-first' }
    if (!fv) return { ok: false, error: 'parallel-second' }
    const f2 = -(fu[0] * fv[0] + fu[1] * fv[1])
    if (f2 <= 1) return { ok: false, error: 'not-orthogonal' }
    f = Math.sqrt(f2)
    fovDeg = (2 * Math.atan(Math.max(size.width, size.height) / 2 / f) * 180) / Math.PI
    if (fovDeg < FOV_RANGE[0] || fovDeg > FOV_RANGE[1]) return { ok: false, error: 'out-of-range' }
    du = normalize([fu[0], fu[1], -f])
    dv = normalize([fv[0], fv[1], -f])
  }

  let up: Vec3 = lines.secondAxis === 'vertical' ? dv : normalize(cross(du, dv))
  if (up[1] < 0) up = [-up[0], -up[1], -up[2]]
  // 锁定焦距且为“水平+竖直”时，确保 du 与 up 尽量正交后再取 yaw
  const { pitch, roll } = poseFromUp(up)
  if (
    pitch <= PITCH_RANGE[0] + 1e-4 ||
    pitch >= PITCH_RANGE[1] - 1e-4 ||
    roll <= ROLL_RANGE[0] + 1e-4 ||
    roll >= ROLL_RANGE[1] - 1e-4
  ) {
    return { ok: false, error: 'out-of-range' }
  }

  const { right, back } = groundAxes({ pitch, roll })
  let yaw = Math.atan2(dot(du, back), dot(du, right))
  if (yaw > Math.PI / 2) yaw -= Math.PI
  else if (yaw <= -Math.PI / 2) yaw += Math.PI

  return {
    ok: true,
    fovDeg: Math.round(fovDeg * 10) / 10,
    pitch,
    roll,
    yaw,
    vp1: toDocPoint(fu, size),
    vp2: toDocPoint(fv, size),
  }
}

/** 构造一组干净的初始消失线（UV 坐标），贴合当前标定视角或默认对称收敛布局 */
export function defaultVanishingLines(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw'>,
  secondAxis: VanishingLines['secondAxis'] = 'horizontal',
  lockFov = false,
): VanishingLines {
  if (secondAxis === 'vertical') {
    const yawTilt = Math.sin(scene.roll) * 0.04
    return {
      first: [
        [
          { x: 0.16, y: 0.66 },
          { x: 0.44, y: 0.58 },
        ],
        [
          { x: 0.16, y: 0.86 },
          { x: 0.44, y: 0.74 },
        ],
      ],
      second: [
        [
          { x: 0.28 + yawTilt, y: 0.24 },
          { x: 0.25, y: 0.72 },
        ],
        [
          { x: 0.72 + yawTilt, y: 0.24 },
          { x: 0.75, y: 0.72 },
        ],
      ],
      secondAxis: 'vertical',
      lockFov,
    }
  }
  return {
    first: [
      [
        { x: 0.14, y: 0.68 },
        { x: 0.44, y: 0.58 },
      ],
      [
        { x: 0.18, y: 0.88 },
        { x: 0.48, y: 0.73 },
      ],
    ],
    second: [
      [
        { x: 0.56, y: 0.58 },
        { x: 0.86, y: 0.68 },
      ],
      [
        { x: 0.52, y: 0.73 },
        { x: 0.82, y: 0.88 },
      ],
    ],
    secondAxis: 'horizontal',
    lockFov,
  }
}

// ── 参考物理标尺（修正 MoGe-2 米制尺度漂移）──

export interface RulerMeasurement {
  /** 未乘 scaleFactor 前的原始 MoGe-2 3D 距离（米） */
  rawMeters: number
  /** 应用当前 scaleFactor 后的 3D 距离（米） */
  scaledMeters: number
  /** 使标尺等于 ruler.meters 所需的全局 scaleFactor */
  suggestedScaleFactor: number
  valid: boolean
}

export function measureScaleRuler(
  ruler: ScaleRuler,
  depth: DepthResult | undefined,
  size: Size,
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'scaleFactor'>,
): RulerMeasurement {
  if (!depth) {
    return { rawMeters: 0, scaledMeters: 0, suggestedScaleFactor: scene.scaleFactor, valid: false }
  }
  const pa: Point = { x: ruler.a.x * size.width, y: ruler.a.y * size.height }
  const pb: Point = { x: ruler.b.x * size.width, y: ruler.b.y * size.height }
  const rawScale = depthScaleFor(depth, 1)
  const da = sampleDepthMedian(depth, pa, size)
  const db = sampleDepthMedian(depth, pb, size)
  const za = sceneDepth(da, rawScale)
  const zb = sceneDepth(db, rawScale)
  if (za >= rawScale.far * 0.9 || zb >= rawScale.far * 0.9) {
    return { rawMeters: 0, scaledMeters: 0, suggestedScaleFactor: scene.scaleFactor, valid: false }
  }
  const wa = unproject(pa, da, size, scene.fovDeg, rawScale)
  const wb = unproject(pb, db, size, scene.fovDeg, rawScale)
  const rawMeters = Math.hypot(wb[0] - wa[0], wb[1] - wa[1], wb[2] - wa[2])
  if (!(rawMeters > 0.02)) {
    return { rawMeters: 0, scaledMeters: 0, suggestedScaleFactor: scene.scaleFactor, valid: false }
  }
  const scaledMeters = rawMeters * clampScaleFactor(scene.scaleFactor)
  const suggestedScaleFactor = clampScaleFactor(Math.max(0.05, ruler.meters) / rawMeters)
  return { rawMeters, scaledMeters, suggestedScaleFactor, valid: true }
}

// ── 2D 透视参考网格（全息渐隐地平面）与可拖动 3D 参考立方体投影 ──

export interface ProjectedLine {
  a: Point
  b: Point
  axis?: 'x' | 'y' | 'z' | 'grid' | 'subgrid' | 'ring'
  opacity?: number
}

export interface HolographicGridData {
  lines: ProjectedLine[]
  ringLabels: Array<{ pos: Point; text: string }>
  poleTicks: Array<{ a: Point; b: Point; label: string }>
  originDoc: Point | null
  yawHandleDoc: Point | null
  originDepthM: number
  stepMeters: number
}

export interface InteractiveCubeFace {
  points: Point[]
  kind: 'bottom' | 'top' | 'x' | 'z'
}

export interface InteractiveCubeEdge {
  a: Point
  b: Point
  axis: 'x' | 'y' | 'z' | 'edge'
  front: boolean
}

export interface InteractiveCubeData {
  faces: InteractiveCubeFace[]
  edges: InteractiveCubeEdge[]
  centerDoc: Point | null
  baseCenterDoc: Point | null
  yawHandleDoc: Point | null
  topLabelDoc: Point | null
  sideMeters: number
  depthMeters: number
}

const NEAR_CLIP_Z = 0.14

/** 相机空间 3D 线段近平面裁剪并投影至文档像素，彻底避免相机后方点倒置飞线 */
function clipAndProjectSegment(p0: Vec3, p1: Vec3, size: Size, fovDeg: number): { a: Point; b: Point } | null {
  let q0 = p0
  let q1 = p1
  const out0 = q0[2] > -NEAR_CLIP_Z
  const out1 = q1[2] > -NEAR_CLIP_Z
  if (out0 && out1) return null
  if (out0 || out1) {
    const t = (-NEAR_CLIP_Z - q0[2]) / (q1[2] - q0[2])
    const mid: Vec3 = [q0[0] + (q1[0] - q0[0]) * t, q0[1] + (q1[1] - q0[1]) * t, -NEAR_CLIP_Z]
    if (out0) q0 = mid
    else q1 = mid
  }
  const a = projectCameraPoint(q0, size, fovDeg)
  const b = projectCameraPoint(q1, size, fovDeg)
  if (!a || !b) return null
  return { a, b }
}

function add3(a: Vec3, b: Vec3, s: number): Vec3 {
  return [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]
}

/** 选定 3D 参考锚点（使用用户拖动锚点或默认接地点，实时采样 MoGe-2 深度） */
function referenceAnchor3D(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  anchorDoc?: Point | null,
): { origin: Vec3; depthMeters: number; unitMeters: number } {
  const pt = anchorDoc ?? { x: size.width * 0.5, y: size.height * 0.78 }
  const scale = depthScaleFor(depth, scene.scaleFactor)
  const d = depth ? sampleDepthMedian(depth, pt, size) : 0.35
  const z = clamp(sceneDepth(d, scale), 0.35, 35)
  const f = cameraFocal(scene, size)
  const origin: Vec3 = [((pt.x - size.width / 2) * z) / f, ((size.height / 2 - pt.y) * z) / f, -z]
  // 场景典型基准尺度（使用深度范围中值，防止拖动方盒跨阈值时尺寸突变）
  const refZ = depth?.metricRange ? Math.sqrt(depth.metricRange.min * depth.metricRange.max) * clampScaleFactor(scene.scaleFactor) : z
  const unitMeters = refZ < 2.2 ? 0.5 : refZ < 7.0 ? 1.0 : 2.0
  return { origin, depthMeters: z, unitMeters }
}

export const GUIDE_SCALE_RANGE: readonly [number, number] = [0.25, 4]

/**
 * 全息渐隐无限地平面透视网格：
 * - 向四周延展的大尺度主/次米制地平面网格（近平面精确裁剪 + 按距中心物理距离平滑淡出）；
 * - 地面同心透视测距环（1×、2×、4× 步长）+ 米制刻度标签；
 * - 1.65 m 竖直激光身高标尺（带 0.5 m / 1.0 m / 1.65 m 刻度）+ 可拖拽原点与偏航手柄。
 */
export function projectHolographicGrid(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  anchorDoc?: Point | null,
  guideScale = 1,
): HolographicGridData {
  const { origin, depthMeters, unitMeters } = referenceAnchor3D(scene, size, depth, anchorDoc)
  const { x, y, z } = sceneAxes(scene)
  const scaleMul = clamp(guideScale, GUIDE_SCALE_RANGE[0], GUIDE_SCALE_RANGE[1])
  const step = Number((unitMeters * scaleMul).toPrecision(2))
  const halfMajor = 7
  const maxR = halfMajor * step
  const segCount = 7
  const lines: ProjectedLine[] = []

  const pushFadeLine = (p0: Vec3, p1: Vec3, axis: ProjectedLine['axis'], baseOpacity: number) => {
    for (let k = 0; k < segCount; k++) {
      const t0 = k / segCount
      const t1 = (k + 1) / segCount
      const a3: Vec3 = [p0[0] + (p1[0] - p0[0]) * t0, p0[1] + (p1[1] - p0[1]) * t0, p0[2] + (p1[2] - p0[2]) * t0]
      const b3: Vec3 = [p0[0] + (p1[0] - p0[0]) * t1, p0[1] + (p1[1] - p0[1]) * t1, p0[2] + (p1[2] - p0[2]) * t1]
      const midDist = Math.hypot((a3[0] + b3[0]) * 0.5 - origin[0], (a3[1] + b3[1]) * 0.5 - origin[1], (a3[2] + b3[2]) * 0.5 - origin[2])
      const radialFade = Math.exp(-((midDist / maxR) ** 2) * 1.9)
      if (radialFade < 0.04) continue
      const proj = clipAndProjectSegment(a3, b3, size, scene.fovDeg)
      if (proj) lines.push({ ...proj, axis, opacity: baseOpacity * radialFade })
    }
  }

  // 主网格线与主坐标轴
  for (let i = -halfMajor; i <= halfMajor; i++) {
    const a1 = add3(add3(origin, x, -maxR), z, i * step)
    const b1 = add3(add3(origin, x, maxR), z, i * step)
    pushFadeLine(a1, b1, i === 0 ? 'x' : 'grid', i === 0 ? 0.95 : 0.62)

    const a2 = add3(add3(origin, z, -maxR), x, i * step)
    const b2 = add3(add3(origin, z, maxR), x, i * step)
    pushFadeLine(a2, b2, i === 0 ? 'z' : 'grid', i === 0 ? 0.95 : 0.62)
  }

  // 近中心半格细分线（-3..+3 内加密）
  const subMax = 3 * step
  for (let i = -3; i < 3; i++) {
    const off = (i + 0.5) * step
    pushFadeLine(add3(add3(origin, x, -subMax), z, off), add3(add3(origin, x, subMax), z, off), 'subgrid', 0.28)
    pushFadeLine(add3(add3(origin, z, -subMax), x, off), add3(add3(origin, z, subMax), x, off), 'subgrid', 0.28)
  }

  // 同心透视距离环（1×, 2×, 4× step）
  const ringLabels: Array<{ pos: Point; text: string }> = []
  const ringSteps = [1, 2, 4]
  const ringSegs = 48
  for (const mult of ringSteps) {
    const r = mult * step
    const ringFade = mult === 1 ? 0.72 : mult === 2 ? 0.52 : 0.34
    for (let k = 0; k < ringSegs; k++) {
      const th0 = (k / ringSegs) * Math.PI * 2
      const th1 = ((k + 1) / ringSegs) * Math.PI * 2
      const p0 = add3(add3(origin, x, Math.cos(th0) * r), z, Math.sin(th0) * r)
      const p1 = add3(add3(origin, x, Math.cos(th1) * r), z, Math.sin(th1) * r)
      const proj = clipAndProjectSegment(p0, p1, size, scene.fovDeg)
      if (proj) lines.push({ ...proj, axis: 'ring', opacity: ringFade })
    }
    const labelPt = projectCameraPoint(add3(origin, x, r), size, scene.fovDeg)
    if (labelPt) ringLabels.push({ pos: labelPt, text: `${r % 1 === 0 ? r.toFixed(0) : r.toFixed(1)}m` })
  }

  // 竖直 1.65 m 人物身高标尺与刻度
  const poleHeight = 1.65
  const poleProj = clipAndProjectSegment(origin, add3(origin, y, poleHeight), size, scene.fovDeg)
  if (poleProj) lines.push({ ...poleProj, axis: 'y', opacity: 0.95 })

  const poleTicks: Array<{ a: Point; b: Point; label: string }> = []
  for (const h of [0.5, 1.0, 1.65]) {
    const center3 = add3(origin, y, h)
    const tickProj = clipAndProjectSegment(add3(center3, x, -0.08 * step), add3(center3, x, 0.08 * step), size, scene.fovDeg)
    if (tickProj) poleTicks.push({ ...tickProj, label: `${h.toFixed(h === 1.65 ? 2 : 1)}m` })
  }

  return {
    lines,
    ringLabels,
    poleTicks,
    originDoc: projectCameraPoint(origin, size, scene.fovDeg),
    yawHandleDoc: projectCameraPoint(add3(origin, x, step * 1.4), size, scene.fovDeg),
    originDepthM: depthMeters,
    stepMeters: step,
  }
}

/** 兼容简化投影调用 */
export function projectSceneGrid(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  anchorDoc?: Point | null,
): ProjectedLine[] {
  return projectHolographicGrid(scene, size, depth, anchorDoc).lines
}

export interface WallGridData {
  lines: ProjectedLine[]
  originDoc: Point | null
  yawHandleDoc: Point | null
  originDepthM: number
  stepMeters: number
  axis: 'x' | 'z'
}

/**
 * 竖直墙面透视网格（沿 X-Y 或 Z-Y 平面竖立在接地点上），用于核验建筑墙面、门框、橱窗的竖直透视。
 */
export function projectWallGrid(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  wallAxis: 'x' | 'z',
  anchorDoc?: Point | null,
  guideScale = 1,
): WallGridData {
  const { origin, depthMeters, unitMeters } = referenceAnchor3D(scene, size, depth, anchorDoc)
  const { x, y, z } = sceneAxes(scene)
  const scaleMul = clamp(guideScale, GUIDE_SCALE_RANGE[0], GUIDE_SCALE_RANGE[1])
  const step = Number((unitMeters * scaleMul).toPrecision(2))
  const horiz = wallAxis === 'x' ? x : z
  const ortho = wallAxis === 'x' ? z : x
  const halfW = 5
  const heightCells = 4
  const maxW = halfW * step
  const maxH = heightCells * step
  const lines: ProjectedLine[] = []

  // 水平横线（地面基线高亮为主轴颜色）
  for (let iy = 0; iy <= heightCells; iy++) {
    const base = add3(origin, y, iy * step)
    const proj = clipAndProjectSegment(add3(base, horiz, -maxW), add3(base, horiz, maxW), size, scene.fovDeg)
    if (proj) {
      lines.push({
        ...proj,
        axis: iy === 0 ? wallAxis : 'grid',
        opacity: iy === 0 ? 0.95 : 0.65,
      })
    }
  }

  // 竖直线（中心 y 轴绿色高亮）
  for (let ix = -halfW; ix <= halfW; ix++) {
    const base = add3(origin, horiz, ix * step)
    const proj = clipAndProjectSegment(base, add3(base, y, maxH), size, scene.fovDeg)
    if (proj) {
      lines.push({
        ...proj,
        axis: ix === 0 ? 'y' : 'grid',
        opacity: ix === 0 ? 0.95 : 0.65,
      })
    }
  }

  // 地面正交参考轴（短轴指示法线方向）
  const orthoProj = clipAndProjectSegment(origin, add3(origin, ortho, step * 1.2), size, scene.fovDeg)
  if (orthoProj) {
    lines.push({ ...orthoProj, axis: wallAxis === 'x' ? 'z' : 'x', opacity: 0.9 })
  }

  return {
    lines,
    originDoc: projectCameraPoint(origin, size, scene.fovDeg),
    yawHandleDoc: projectCameraPoint(add3(origin, horiz, step * 1.4), size, scene.fovDeg),
    originDepthM: depthMeters,
    stepMeters: step,
    axis: wallAxis,
  }
}

/**
 * 可拖动深度感知 3D 参考立方体：
 * - 带背面剔除的半透明面片填充；
 * - 隐藏背棱自动虚线显示，可见前棱高亮实线 + RGB 正交主轴；
 * - 提供底面中心锚点、立方体中心与偏航旋转手柄，支持拖到画面任意 3D 表面实时透视缩放。
 */
export function projectInteractiveCube(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  anchorDoc?: Point | null,
  guideScale = 1,
): InteractiveCubeData {
  const { origin, depthMeters, unitMeters } = referenceAnchor3D(scene, size, depth, anchorDoc)
  const scaleMul = clamp(guideScale, GUIDE_SCALE_RANGE[0], GUIDE_SCALE_RANGE[1])
  const side = unitMeters * 0.85 * scaleMul
  const { x, y, z } = sceneAxes(scene)
  const base = add3(add3(origin, x, -side * 0.5), z, -side * 0.5)

  // 8 个顶点：idx = ix + iy*2 + iz*4
  const verts: Vec3[] = []
  for (let iz = 0; iz < 2; iz++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let ix = 0; ix < 2; ix++) {
        verts.push(add3(add3(add3(base, x, ix * side), y, iy * side), z, iz * side))
      }
    }
  }
  const projVerts = verts.map((v) => projectCameraPoint(v, size, scene.fovDeg))

  const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]]
  const faceSpecs: Array<{ ids: [number, number, number, number]; normal: Vec3; kind: InteractiveCubeFace['kind'] }> = [
    { ids: [0, 1, 5, 4], normal: neg(y), kind: 'bottom' },
    { ids: [2, 3, 7, 6], normal: y, kind: 'top' },
    { ids: [1, 3, 7, 5], normal: x, kind: 'x' },
    { ids: [0, 4, 6, 2], normal: neg(x), kind: 'x' },
    { ids: [4, 5, 7, 6], normal: z, kind: 'z' },
    { ids: [0, 2, 3, 1], normal: neg(z), kind: 'z' },
  ]

  const faceFront: boolean[] = []
  const faces: InteractiveCubeFace[] = []
  for (const f of faceSpecs) {
    const c: Vec3 = [
      (verts[f.ids[0]][0] + verts[f.ids[1]][0] + verts[f.ids[2]][0] + verts[f.ids[3]][0]) * 0.25,
      (verts[f.ids[0]][1] + verts[f.ids[1]][1] + verts[f.ids[2]][1] + verts[f.ids[3]][1]) * 0.25,
      (verts[f.ids[0]][2] + verts[f.ids[1]][2] + verts[f.ids[2]][2] + verts[f.ids[3]][2]) * 0.25,
    ]
    // 相机在原点，面朝向相机 iff dot(normal, -center) > 0
    const isFront = -(f.normal[0] * c[0] + f.normal[1] * c[1] + f.normal[2] * c[2]) > 0
    faceFront.push(isFront)
    // 始终绘制底面落脚阴影，其余仅绘制朝向相机的半透明面
    if (isFront || f.kind === 'bottom') {
      const pts = f.ids.map((id) => projVerts[id])
      if (pts.every((p): p is Point => p !== null)) {
        faces.push({ points: pts, kind: f.kind })
      }
    }
  }

  // 12 条棱及其所属的两个面索引
  const edgeSpecs: Array<[number, number, InteractiveCubeEdge['axis'], [number, number]]> = [
    [0, 1, 'x', [0, 5]],
    [1, 5, 'z', [0, 2]],
    [5, 4, 'edge', [0, 4]],
    [4, 0, 'z', [0, 3]],
    [2, 3, 'edge', [1, 5]],
    [3, 7, 'edge', [1, 2]],
    [7, 6, 'edge', [1, 4]],
    [6, 2, 'edge', [1, 3]],
    [0, 2, 'y', [3, 5]],
    [1, 3, 'edge', [2, 5]],
    [5, 7, 'edge', [2, 4]],
    [4, 6, 'edge', [3, 4]],
  ]

  const edges: InteractiveCubeEdge[] = []
  for (const [i0, i1, axis, [fA, fB]] of edgeSpecs) {
    const seg = clipAndProjectSegment(verts[i0], verts[i1], size, scene.fovDeg)
    if (seg) {
      edges.push({ ...seg, axis, front: faceFront[fA] || faceFront[fB] })
    }
  }

  return {
    faces,
    edges,
    centerDoc: projectCameraPoint(add3(origin, y, side * 0.5), size, scene.fovDeg),
    baseCenterDoc: projectCameraPoint(origin, size, scene.fovDeg),
    yawHandleDoc: projectCameraPoint(add3(origin, x, side * 0.95), size, scene.fovDeg),
    topLabelDoc: projectCameraPoint(add3(origin, y, side * 1.08), size, scene.fovDeg),
    sideMeters: side,
    depthMeters,
  }
}

export function projectReferenceCube(
  scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll' | 'yaw' | 'scaleFactor'>,
  size: Size,
  depth: DepthResult | undefined,
  anchorDoc?: Point | null,
): { lines: ProjectedLine[]; sideMeters: number } {
  const data = projectInteractiveCube(scene, size, depth, anchorDoc)
  return {
    lines: data.edges.map((e) => ({ a: e.a, b: e.b, axis: e.axis === 'edge' ? 'grid' : e.axis })),
    sideMeters: data.sideMeters,
  }
}
