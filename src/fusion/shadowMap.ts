/**
 * 投影的阴影贴图（docs/Plan.md M8.8d）：从主光源的视角记录立绘占据的体积，GPU 实现见 src/engine/shadowMap.ts。
 *
 * 投影模式枚举化为 projection: 'ortho' | 'perspective'：
 * - 方向光用沿光线方向的正交投影（'ortho'）；
 * - 点光源、聚光灯与矩形面光源用从光源位置出发的透视投影（'perspective'）；
 * - 聚光灯支持沿光锥轴构建透视阴影贴图并按外锥角余弦 coneCos 裁剪。
 */
import type { Point, Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'

export type ShadowProjection = 'ortho' | 'perspective'

export interface ShadowMapParams {
  projection: ShadowProjection
  /** 正交投影：光线的传播方向（背离光源）；透视投影：光源的相机空间位置 */
  light: Vec3
  /** 贴图平面的两个轴与光源的朝向，两两正交 */
  e1: Vec3
  e2: Vec3
  forward: Vec3
  /** 贴图覆盖的 a、b 范围：a0、b0、a 的跨度、b 的跨度 */
  rect: [number, number, number, number]
  /** s 的起点与跨度：贴图中存放 (s − 起点) / 跨度 */
  range: [number, number]
  /** 步进只在占据体积的包围盒内进行（相机空间） */
  boxMin: Vec3
  boxMax: Vec3
  /** 聚光灯外锥角余弦；非聚光灯为 -1（不裁剪） */
  coneCos: number
  /** 聚光灯真实照射方向（单位向量，用于光锥裁剪，不随投影轴回退而偏转） */
  coneDir: Vec3
}

export interface ShadowMapLightInput {
  projection: ShadowProjection
  /** 正交投影为指向光源的单位向量；透视投影为光源相机空间位置 */
  vector: Vec3
  /** 聚光灯照射方向（可选，单位向量，从灯指向受照目标） */
  direction?: Vec3
  /** 聚光灯外锥角（弧度，可选） */
  outerAngle?: number
}

/** 贴图四周多留的比例：半影的模糊不会在边界处截断 */
const PAD = 0.05
/** 灯偏离 forward 超过这个夹角的余弦时视为灯在立绘旁边或之中，不投影 */
const MAX_OFF_AXIS = 0.25

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}

/**
 * 占据体积的 8 个角（相机空间）：画面上的矩形范围在最近、最远距离处的位置。
 * @param rect 文档像素中的范围 x0、y0、x1、y1
 */
export function occupancyCorners(rect: [number, number, number, number], size: Size, focal: number, near: number, far: number): Vec3[] {
  const [x0, y0, x1, y1] = rect
  const out: Vec3[] = []
  for (const z of [near, far])
    for (const [x, y] of [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ])
      out.push([((x - size.width / 2) * z) / focal, ((size.height / 2 - y) * z) / focal, -z])
  return out
}

/**
 * 俯拍时，同一根立柱顶部比脚底更靠近相机。把立绘投影体的前后截面绕脚点立起，
 * 各点只沿相机射线移动，画面的轮廓不变。起伏为零时，基准面的光轴深度满足
 * z = planeZ - tilt · (up·P - floor)。取 tilt = up.z 时，截面正好包含竖直方向。
 */
export function uprightCorners(corners: readonly Vec3[], up: Vec3, floor: number, planeZ: number) {
  // 大幅裁切或接近垂直俯拍时，有的视线与截面几乎平行。所有角共用一个斜率，
  // 保证求交分母至少为 0.1，且深度变化不超过三分之二。逐点限幅会在影子中制造折角。
  let divisor = 1
  for (const p of corners) {
    const d = -p[2], y = dot(up, p)
    const a = up[2] * y / d
    const b = up[2] * (y * planeZ / d - floor) / d
    // 相对深度变化为 -b / (divisor + a)。
    divisor = Math.max(divisor, -a / 0.9, 1.5 * Math.abs(b) - a)
  }
  const tilt = up[2] / divisor
  const points = corners.map((p): Vec3 => {
    const d = -p[2]
    // 截面只决定立绘基准平面，模型的米制起伏沿同一射线前后移动。
    const depth = (planeZ + tilt * floor) / (1 + tilt * dot(up, p) / d)
    const k = 1 + (depth - planeZ) / d
    return [p[0] * k, p[1] * k, p[2] * k]
  })
  return { tilt, points }
}

/** 占据体积的角再加上它们水平向后（与地面平行、背离相机）移动 body 后的位置：身体从正面水平向后延伸 */
export function extrudeCorners(corners: readonly Vec3[], up: Vec3, body: number): Vec3[] {
  const back = corners.map((c) => {
    const k = dot(c, up)
    const flat = unit([c[0] - k * up[0], c[1] - k * up[1], c[2] - k * up[2]])
    return [c[0] + body * flat[0], c[1] + body * flat[1], c[2] + body * flat[2]] as Vec3
  })
  return [...corners, ...back]
}

/** 一组文档像素的外接矩形，四周各放大 margin 倍的尺寸 */
export function boundingRect(points: readonly Point[], margin: number): [number, number, number, number] {
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const mx = (x1 - x0) * margin
  const my = (y1 - y0) * margin
  return [x0 - mx, y0 - my, x1 + mx, y1 + my]
}

/** 与 forward 正交的两个单位向量 */
function basis(forward: Vec3): [Vec3, Vec3] {
  const helper: Vec3 = Math.abs(forward[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const e1 = unit(cross(helper, forward))
  return [e1, cross(forward, e1)]
}

type Frame = Pick<ShadowMapParams, 'projection' | 'light' | 'e1' | 'e2' | 'forward' | 'coneCos' | 'coneDir'>

/** 相机空间的点 → 光源空间 (a, b, s) */
function toLight(f: Frame, x: Vec3): Vec3 {
  if (f.projection === 'ortho') return [dot(x, f.e1), dot(x, f.e2), dot(x, f.forward)]
  const y = sub(x, f.light)
  const depth = Math.max(dot(y, f.forward), 1e-6)
  return [dot(y, f.e1) / depth, dot(y, f.e2) / depth, Math.hypot(...y)]
}

/**
 * 主光源的阴影贴图参数。
 * @param light 投影模式与光源位置/方向（聚光灯可附带锥轴 direction 与外锥角 outerAngle）
 * @param corners 占据体积的角（occupancyCorners）
 * @param penumbra 角半影宽度，柔光时扩大贴图边界，给光照锥留出透明边距。
 * @returns 光源位于占据体积旁边或之中时为 null
 */
export function shadowMapParams(light: ShadowMapLightInput, corners: readonly Vec3[], penumbra = 0): ShadowMapParams | null {
  let frame: Frame
  if (light.projection === 'perspective') {
    const center = corners.reduce<Vec3>(
      (acc, c) => [acc[0] + c[0] / corners.length, acc[1] + c[1] / corners.length, acc[2] + c[2] / corners.length],
      [0, 0, 0],
    )
    const toCenter = unit(sub(center, light.vector))
    // 聚光灯优先沿光锥轴投影（若占据体积完全位于锥轴前方），否则回退至指向体积中心；
    // 真实光锥方向 coneDir 始终保持为聚光灯方向，不随投影轴回退而偏转
    let forward = toCenter
    let coneCos = -1
    let coneDir = toCenter
    if (light.direction) {
      const spotAxis = unit(light.direction)
      coneDir = spotAxis
      if (corners.every((c) => dot(sub(c, light.vector), spotAxis) >= MAX_OFF_AXIS * Math.hypot(...sub(c, light.vector)))) {
        forward = spotAxis
      }
      if (light.outerAngle != null && Number.isFinite(light.outerAngle)) {
        coneCos = Math.cos(Math.min(Math.max(light.outerAngle, 0.02), Math.PI / 2))
      }
    }
    if (corners.some((c) => dot(sub(c, light.vector), forward) < MAX_OFF_AXIS * Math.hypot(...sub(c, light.vector)))) return null
    const [e1, e2] = basis(forward)
    frame = { projection: 'perspective', light: light.vector, e1, e2, forward, coneCos, coneDir }
  } else {
    const forward = unit([-light.vector[0], -light.vector[1], -light.vector[2]])
    const [e1, e2] = basis(forward)
    frame = { projection: 'ortho', light: forward, e1, e2, forward, coneCos: -1, coneDir: forward }
  }
  const coords = corners.map((c) => toLight(frame, c))
  const span = (k: number): [number, number] => {
    const values = coords.map((c) => c[k])
    const lo = Math.min(...values)
    const hi = Math.max(...values)
    const pad = Math.max((hi - lo) * PAD, 1e-4)
    return [lo - pad, hi - lo + 2 * pad]
  }
  const [a0, aSpan] = span(0)
  const [b0, bSpan] = span(1)
  // 正交投影下贴图是正方形的纹素才不会拉伸：短的一边放大到与长的一边相同
  const side = Math.max(aSpan, bSpan) * (1 + Math.min(0.72, Math.max(0, penumbra - 0.025) * 3))
  const boxMin = [0, 1, 2].map((k) => Math.min(...corners.map((c) => c[k]))) as Vec3
  const boxMax = [0, 1, 2].map((k) => Math.max(...corners.map((c) => c[k]))) as Vec3
  return { ...frame, rect: [a0 - (side - aSpan) / 2, b0 - (side - bSpan) / 2, side, side], range: span(2), boxMin, boxMax }
}

/** 相机空间的点 → 贴图坐标 (u, v) 与归一化的 s；与着色器中的 lightUV 一致 */
export function lightUV(p: ShadowMapParams, x: Vec3): Vec3 {
  const [a, b, s] = toLight(p, x)
  return [(a - p.rect[0]) / p.rect[2], (b - p.rect[1]) / p.rect[3], (s - p.range[0]) / p.range[1]]
}

/** 贴图坐标处的光线：起点与单位方向，沿光线的参数 t 就是 s（正交投影的起点在 s = 0 的平面上）；与着色器一致 */
export function texelRay(p: ShadowMapParams, u: number, v: number): { origin: Vec3; dir: Vec3 } {
  const a = p.rect[0] + u * p.rect[2]
  const b = p.rect[1] + v * p.rect[3]
  const lateral: Vec3 = [p.e1[0] * a + p.e2[0] * b, p.e1[1] * a + p.e2[1] * b, p.e1[2] * a + p.e2[2] * b]
  if (p.projection === 'ortho') return { origin: lateral, dir: p.forward }
  return { origin: p.light, dir: unit([p.forward[0] + lateral[0], p.forward[1] + lateral[1], p.forward[2] + lateral[2]]) }
}

/** 光线与包围盒的交段 [t0, t1]；不相交时 t0 > t1 */
export function boxSegment(origin: Vec3, dir: Vec3, min: Vec3, max: Vec3): [number, number] {
  let t0 = -Infinity
  let t1 = Infinity
  for (let k = 0; k < 3; k++) {
    const inv = 1 / (Math.abs(dir[k]) > 1e-9 ? dir[k] : 1e-9)
    const a = (min[k] - origin[k]) * inv
    const b = (max[k] - origin[k]) * inv
    t0 = Math.max(t0, Math.min(a, b))
    t1 = Math.min(t1, Math.max(a, b))
  }
  return [t0, t1]
}

/**
 * 半影：遮挡点与受影点沿光线的距离换算为贴图上的模糊半径（贴图坐标的比例）。
 * k 为单位距离的模糊量（与平面方式的柔和度换算相同）；透视投影的贴图坐标是正切，按受影点到光源的距离换算。
 */
export function penumbraRadius(p: ShadowMapParams, receiver: number, blocker: number, k: number): number {
  const gap = Math.max(receiver - blocker, 0) * k
  return (p.projection === 'perspective' ? gap / Math.max(receiver, 1e-6) : gap) / p.rect[2]
}
