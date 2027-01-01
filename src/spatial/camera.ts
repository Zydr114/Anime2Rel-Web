/**
 * 统一物理米制相机与姿态模型（Single Source of Truth）：
 * - 世界空间：相机位于原点 (0, 0, 0)，+Y 为重力上方向，-Z 为水平前方，+X 为右方；
 * - 支持三层渐进式标定：
 *   P0 自动（EXIF 焦距 + MoGe-2 点云焦距 + 水平面/竖直墙面联合重力姿态估计 + 米制尺度修正 scaleFactor）；
 *   P1 直观画布交互（可拖地平线 + 3D 透视参考网格/立方体验证 + 接地点局部斜坡法线）；
 *   P2 轻量 fSpy 消失点标定（2 组正交平行线或锁定焦距解姿态，反哺 MoGe-2 点云 shift）。
 */
import { clamp, type Point, type Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import type { Homography } from '@/fusion/warp'

export type FovSource = 'default' | 'exif' | 'moge' | 'vanishing' | 'manual'
export type CalibrationMethod = 'auto' | 'horizon' | 'lines' | 'ruler'
export type CalibrationOverlay = 'none' | 'horizon' | 'grid' | 'wallX' | 'wallZ' | 'cube'
export type LineSecondAxis = 'horizontal' | 'vertical'

/** 线段两端（文档归一化 UV [0..1]） */
export type CalibrationSegment = [Point, Point]

export interface VanishingLines {
  /** 第一组：沿地面某个水平方向的两条平行边 */
  first: [CalibrationSegment, CalibrationSegment]
  /** 第二组：与第一组正交的水平边，或竖直边 */
  second: [CalibrationSegment, CalibrationSegment]
  secondAxis: LineSecondAxis
  /** 锁定当前焦距（如已读取 EXIF），仅由消失点求解姿态与偏航角 */
  lockFov: boolean
}

export interface ScaleRuler {
  /** 文档 UV [0..1] */
  a: Point
  b: Point
  /** 用户指定的真实物理长度（米），例如门高 2.0 m */
  meters: number
}

export interface SceneSpatialDoc {
  /** 相机长边视场角（度） */
  fovDeg: number
  /** 为 true 时优先采纳 EXIF 焦距，否则采纳 MoGe-2 预测 FOV */
  fovAuto: boolean
  /** 当前 FOV 的来源标记 */
  fovSource: FovSource
  /** 相机俯仰角（弧度，抬头为正，低头为负） */
  pitch: number
  /** 相机滚转角（弧度，画面地平线向右下方倾斜为正） */
  roll: number
  /** 场景水平偏航角（弧度，参考网格/方盒红轴相对相机横轴的角度） */
  yaw: number
  /** 为 true 时在背景深度完成后自动从模型法线联合估计重力姿态 */
  poseAuto: boolean
  /** 物理米制全局尺度修正倍率（修正 MoGe-2 单目尺度漂移，默认 1.0） */
  scaleFactor: number
  /** 当前标定交互模式 */
  calibrationMethod: CalibrationMethod
  /** 画面验证辅助覆盖层 */
  guideOverlay: CalibrationOverlay
  /** fSpy 消失点平行线（未启用过时为 null） */
  lines: VanishingLines | null
  /** 物理尺度参考标尺（未启用过时为 null） */
  ruler: ScaleRuler | null
  /** 投影与接地是否采用接地点局部表面法线（用于斜坡/楼梯/倾斜平面） */
  localGroundNormal: boolean
}

export const DEFAULT_SCENE: SceneSpatialDoc = {
  fovDeg: 50,
  fovAuto: true,
  fovSource: 'default',
  pitch: 0,
  roll: 0,
  yaw: 0,
  poseAuto: true,
  scaleFactor: 1,
  calibrationMethod: 'auto',
  guideOverlay: 'none',
  lines: null,
  ruler: null,
  localGroundNormal: false,
}

export const FOV_RANGE: readonly [number, number] = [18, 115]
export const PITCH_RANGE: readonly [number, number] = [-1.05, 1.05]
export const ROLL_RANGE: readonly [number, number] = [-0.6, 0.6]

/** 长边焦距（文档像素） */
export function cameraFocal(scene: Pick<SceneSpatialDoc, 'fovDeg'>, size: Size): number {
  return focalLength(size.width, size.height, scene.fovDeg)
}

/** 相机空间方向/点 → 世界空间（先撤销滚转，再撤销俯仰；相机原点固定在 (0, 0, 0)） */
export function cameraToWorld(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, v: Vec3): Vec3 {
  const cr = Math.cos(scene.roll)
  const sr = Math.sin(scene.roll)
  const x1 = cr * v[0] - sr * v[1]
  const y1 = sr * v[0] + cr * v[1]
  const z1 = v[2]

  const cp = Math.cos(scene.pitch)
  const sp = Math.sin(scene.pitch)
  return [x1, cp * y1 - sp * z1, sp * y1 + cp * z1]
}

/** 世界空间方向/点 → 相机空间（cameraToWorld 的逆） */
export function worldToCamera(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, v: Vec3): Vec3 {
  const cp = Math.cos(scene.pitch)
  const sp = Math.sin(scene.pitch)
  const x1 = v[0]
  const y1 = cp * v[1] + sp * v[2]
  const z1 = -sp * v[1] + cp * v[2]

  const cr = Math.cos(scene.roll)
  const sr = Math.sin(scene.roll)
  return [cr * x1 + sr * y1, -sr * x1 + cr * y1, z1]
}

/** 世界重力上方向 (0, 1, 0) 在相机空间中的单位向量 */
export function cameraUp(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>): Vec3 {
  return worldToCamera(scene, [0, 1, 0])
}

/** 由相机空间重力上方向单位向量反解 pitch 与 roll（与 cameraUp 互逆） */
export function poseFromUp(up: Vec3): { pitch: number; roll: number } {
  const len = Math.hypot(up[0], up[1], up[2]) || 1
  let ux = up[0] / len
  let uy = up[1] / len
  let uz = up[2] / len
  if (uy < 0) {
    ux = -ux
    uy = -uy
    uz = -uz
  }
  const pitch = clamp(Math.asin(clamp(-uz, -0.95, 0.95)), ...PITCH_RANGE)
  const roll = clamp(Math.atan2(ux, Math.max(uy, 1e-4)), ...ROLL_RANGE)
  return { pitch, roll }
}

/** 地面上的标准正交基（相机空间）：right（横向投影）、back（朝向相机）、up（重力上方向） */
export function groundAxes(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>): { right: Vec3; back: Vec3; up: Vec3 } {
  const up = cameraUp(scene)
  const rx = 1 - up[0] * up[0]
  const ry = -up[0] * up[1]
  const rz = -up[0] * up[2]
  const rLen = Math.hypot(rx, ry, rz) || 1
  const right: Vec3 = [rx / rLen, ry / rLen, rz / rLen]
  const back: Vec3 = [
    right[1] * up[2] - right[2] * up[1],
    right[2] * up[0] - right[0] * up[2],
    right[0] * up[1] - right[1] * up[0],
  ]
  return { right, back, up }
}

/**
 * 相机空间方向 → 地面坐标系分量（右、上、朝向相机一侧）：
 * 仰角为与地面夹角，方位角从相机一侧（顺光）量起，正值来自右侧。
 */
export function toGround(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, d: Vec3): Vec3 {
  const { right, back, up } = groundAxes(scene)
  return [
    d[0] * right[0] + d[1] * right[1] + d[2] * right[2],
    d[0] * up[0] + d[1] * up[1] + d[2] * up[2],
    d[0] * back[0] + d[1] * back[1] + d[2] * back[2],
  ]
}

/** 地面坐标系分量 → 相机空间方向（toGround 的逆） */
export function fromGround(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, g: Vec3): Vec3 {
  const { right, back, up } = groundAxes(scene)
  return [
    right[0] * g[0] + up[0] * g[1] + back[0] * g[2],
    right[1] * g[0] + up[1] * g[1] + back[1] * g[2],
    right[2] * g[0] + up[2] * g[1] + back[2] * g[2],
  ]
}

/** 参考网格/立方体的三个世界正交轴（相机空间，受 yaw 水平旋转） */
export function sceneAxes(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll' | 'yaw'>): { x: Vec3; y: Vec3; z: Vec3 } {
  const { right, back, up } = groundAxes(scene)
  const cy = Math.cos(scene.yaw)
  const sy = Math.sin(scene.yaw)
  const x: Vec3 = [right[0] * cy + back[0] * sy, right[1] * cy + back[1] * sy, right[2] * cy + back[2] * sy]
  const z: Vec3 = [back[0] * cy - right[0] * sy, back[1] * cy - right[1] * sy, back[2] * cy - right[2] * sy]
  return { x, y: up, z }
}

/** 地平线在文档像素空间的最接近中心点、向右方向与向下法线（指向地面一侧） */
export function horizonLine(scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll'>, size: Size): { point: Point; dir: Point; normal: Point } {
  const f = cameraFocal(scene, size)
  const d = f * Math.tan(scene.pitch)
  const sr = Math.sin(scene.roll)
  const cr = Math.cos(scene.roll)
  return {
    point: { x: size.width / 2 - sr * d, y: size.height / 2 + cr * d },
    dir: { x: cr, y: sr },
    normal: { x: -sr, y: cr },
  }
}

/**
 * 过接地点 groundPoint 的水平镜面反射单应矩阵（文档像素 → 文档像素）。
 * 完全由相机姿态 cameraUp 与接地点决定，与假想相机高度无关。
 */
export function mirrorHomography(scene: Pick<SceneSpatialDoc, 'fovDeg' | 'pitch' | 'roll'>, size: Size, groundPoint: Point): Homography {
  const f = cameraFocal(scene, size)
  const cx = size.width / 2
  const cy = size.height / 2
  const u = cameraUp(scene)
  const gx = (groundPoint.x - cx) / f
  const gy = (cy - groundPoint.y) / f
  const ug = u[0] * gx + u[1] * gy - u[2]

  const r00 = 1 - 2 * u[0] * u[0]
  const r01 = -2 * u[0] * u[1]
  const r02 = -2 * u[0] * u[2] - 2 * ug * u[0]
  const r10 = -2 * u[1] * u[0]
  const r11 = 1 - 2 * u[1] * u[1]
  const r12 = -2 * u[1] * u[2] - 2 * ug * u[1]
  const r20 = -2 * u[2] * u[0]
  const r21 = -2 * u[2] * u[1]
  const r22 = 1 - 2 * u[2] * u[2] - 2 * ug * u[2]

  const a00 = 1 / f
  const a02 = -cx / f
  const a11 = -1 / f
  const a12 = cy / f
  const a22 = -1

  const m00 = r00 * a00
  const m01 = r01 * a11
  const m02 = r00 * a02 + r01 * a12 + r02 * a22
  const m10 = r10 * a00
  const m11 = r11 * a11
  const m12 = r10 * a02 + r11 * a12 + r12 * a22
  const m20 = r20 * a00
  const m21 = r21 * a11
  const m22 = r20 * a02 + r21 * a12 + r22 * a22

  return Float64Array.of(
    f * m00 - cx * m20,
    f * m01 - cx * m21,
    f * m02 - cx * m22,
    -f * m10 - cy * m20,
    -f * m11 - cy * m21,
    -f * m12 - cy * m22,
    -m20,
    -m21,
    -m22,
  )
}

/** 将文档像素单应矩阵转为文档 UV 单应矩阵 */
export function homographyToUV(H: Homography, size: Size): Homography {
  const { width: w, height: h } = size
  return Float64Array.of(
    H[0],
    (H[1] * h) / w,
    H[2] / w,
    (H[3] * w) / h,
    H[4],
    H[5] / h,
    H[6] * w,
    H[7] * h,
    H[8],
  )
}

export interface GravityPoseEstimate {
  pitch: number
  roll: number
  confidence: number
  source: 'floor' | 'walls' | 'hybrid' | 'none'
}

/**
 * 曼哈顿世界联合重力姿态估计（水平面 + 竖直墙面/柱子正交约束）：
 * 1. 收集水平面候选法线（ny > 0.50，满足 n ∥ u）；
 * 2. 收集竖直墙面/立柱候选法线（|ny| < 0.35，满足 n ⊥ u），将夹角 > 28° 的墙面两两叉积得到竖直方向投票；
 * 3. 在水平面投票与墙面正交投票上执行稳健均值漂移聚类，再对高置信竖直墙面做一步正交化精修，
 *    使无地面的街景仰拍、室内墙角与普通地面照片都能高精度恢复 pitch 与 roll。
 */
export function estimateGravityPose(depth: Pick<DepthResult, 'guideSize' | 'normalSource' | 'normal' | 'sky'> | undefined): GravityPoseEstimate {
  if (!depth || depth.normalSource !== 'model') return { pitch: 0, roll: 0, confidence: 0, source: 'none' }
  const { width, height } = depth.guideSize
  const total = width * height
  const step = Math.max(1, Math.floor(Math.sqrt(total / 4096)))

  const floors: Array<[number, number, number, number]> = []
  const walls: Array<[number, number, number, number]> = []
  let checked = 0

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const idx = y * width + x
      checked++
      if (depth.sky && depth.sky[idx] > 0.35) continue
      const o = idx * 4
      const conf = depth.normal[o + 3] / 255
      if (conf < 0.45) continue
      const nx = (depth.normal[o] / 255) * 2 - 1
      const ny = (depth.normal[o + 1] / 255) * 2 - 1
      const nz = (depth.normal[o + 2] / 255) * 2 - 1
      const len = Math.hypot(nx, ny, nz)
      if (len < 0.5) continue
      const ux = nx / len
      const uy = ny / len
      const uz = nz / len
      if (uy > 0.5) {
        floors.push([ux, uy, uz, conf])
      } else if (Math.abs(uy) < 0.38) {
        walls.push([ux, uy, uz, conf])
      }
    }
  }

  // 从竖直墙面中选出代表性方向聚类（最多 16 个方向桶），计算两两叉积得到竖直轴候选
  const wallClusters: Array<{ x: number; y: number; z: number; w: number }> = []
  for (const [wx, wy, wz, wc] of walls) {
    let merged = false
    for (const c of wallClusters) {
      const l = Math.hypot(c.x, c.y, c.z) || 1
      const cos = (wx * c.x + wy * c.y + wz * c.z) / l
      if (cos > 0.94) {
        c.x += wx * wc
        c.y += wy * wc
        c.z += wz * wc
        c.w += wc
        merged = true
        break
      }
    }
    if (!merged && wallClusters.length < 18) {
      wallClusters.push({ x: wx * wc, y: wy * wc, z: wz * wc, w: wc })
    }
  }

  const wallVotes: Array<[number, number, number, number]> = []
  for (let i = 0; i < wallClusters.length; i++) {
    const a = wallClusters[i]
    const la = Math.hypot(a.x, a.y, a.z) || 1
    const ax = a.x / la
    const ay = a.y / la
    const az = a.z / la
    for (let j = i + 1; j < wallClusters.length; j++) {
      const b = wallClusters[j]
      const lb = Math.hypot(b.x, b.y, b.z) || 1
      const bx = b.x / lb
      const by = b.y / lb
      const bz = b.z / lb
      let cx = ay * bz - az * by
      let cy = az * bx - ax * bz
      let cz = ax * by - ay * bx
      const sinAngle = Math.hypot(cx, cy, cz)
      if (sinAngle < 0.46) continue // 两墙夹角需 > 27°
      cx /= sinAngle
      cy /= sinAngle
      cz /= sinAngle
      if (cy < 0) {
        cx = -cx
        cy = -cy
        cz = -cz
      }
      if (cy < 0.45) continue
      const voteW = Math.min(a.w, b.w) * sinAngle * sinAngle * 0.75
      wallVotes.push([cx, cy, cz, voteW])
    }
  }

  const hasFloors = floors.length >= Math.max(10, checked * 0.02)
  const hasWalls = wallVotes.length > 0 && walls.length >= Math.max(16, checked * 0.03)
  if (!hasFloors && !hasWalls) return { pitch: 0, roll: 0, confidence: 0, source: 'none' }

  const combined: Array<[number, number, number, number]> = []
  if (hasFloors) combined.push(...floors)
  if (hasWalls) combined.push(...wallVotes)

  let sx = 0
  let sy = 0
  let sz = 0
  let sw = 0
  for (const [ux, uy, uz, w] of combined) {
    sx += ux * w
    sy += uy * w
    sz += uz * w
    sw += w
  }
  if (sw < 1e-4) return { pitch: 0, roll: 0, confidence: 0, source: 'none' }

  let mx = sx / sw
  let my = sy / sw
  let mz = sz / sw
  const l0 = Math.hypot(mx, my, mz) || 1
  mx /= l0
  my /= l0
  mz /= l0

  // 三轮稳健均值漂移（剔除斜坡/窗帘褶皱等离群法线）
  for (let iter = 0; iter < 3; iter++) {
    let rx = 0
    let ry = 0
    let rz = 0
    let rw = 0
    for (const [ux, uy, uz, w] of combined) {
      const cos = ux * mx + uy * my + uz * mz
      if (cos < 0.86) continue
      const ww = w * cos * cos
      rx += ux * ww
      ry += uy * ww
      rz += uz * ww
      rw += ww
    }
    if (rw < 1e-4) break
    const l = Math.hypot(rx, ry, rz) || 1
    mx = rx / l
    my = ry / l
    mz = rz / l
  }

  // 若同时有清晰竖直墙面，沿 n_wall · u = 0 做轻微正交投影精修
  if (hasWalls) {
    let dx = 0
    let dy = 0
    let dz = 0
    let wt = 0
    for (const c of wallClusters) {
      const l = Math.hypot(c.x, c.y, c.z) || 1
      const wx = c.x / l
      const wy = c.y / l
      const wz = c.z / l
      const proj = wx * mx + wy * my + wz * mz
      if (Math.abs(proj) > 0.25) continue
      dx -= wx * proj * c.w
      dy -= wy * proj * c.w
      dz -= wz * proj * c.w
      wt += c.w
    }
    if (wt > 1e-4) {
      const gain = hasFloors ? 0.35 : 0.65
      mx += (dx / wt) * gain
      my += (dy / wt) * gain
      mz += (dz / wt) * gain
      const l = Math.hypot(mx, my, mz) || 1
      mx /= l
      my /= l
      mz /= l
    }
  }

  const { pitch, roll } = poseFromUp([mx, my, mz])
  const floorConf = hasFloors ? clamp(floors.length / Math.max(checked * 0.16, 1), 0, 1) : 0
  const wallConf = hasWalls ? clamp(walls.length / Math.max(checked * 0.22, 1), 0, 0.9) : 0
  const confidence = clamp(Math.max(floorConf, wallConf, (floorConf + wallConf) * 0.7), 0, 1)
  const source: GravityPoseEstimate['source'] = hasFloors && hasWalls ? 'hybrid' : hasFloors ? 'floor' : 'walls'
  return { pitch, roll, confidence, source }
}

/**
 * 采样接地点邻域的局部支撑面法线（相机空间）：
 * 用于斜坡、台阶等非水平接地面；若接地点附近无有效法线或法线过于陡峭（如墙面），回退到全局 cameraUp。
 */
export function sampleLocalGroundNormal(
  depth: DepthResult | undefined,
  docPoint: Point,
  size: Size,
  fallbackUp: Vec3,
): Vec3 {
  if (!depth || depth.normalSource !== 'model') return fallbackUp
  const { width, height } = depth.guideSize
  const cx = clamp(Math.round((docPoint.x / size.width) * width), 0, width - 1)
  const cy = clamp(Math.round((docPoint.y / size.height) * height), 0, height - 1)
  const radius = Math.max(2, Math.round(Math.min(width, height) * 0.015))

  let sx = 0
  let sy = 0
  let sz = 0
  let sw = 0
  for (let dy = -radius; dy <= radius; dy++) {
    const y = cy + dy
    if (y < 0 || y >= height) continue
    for (let dx = -radius; dx <= radius; dx++) {
      const x = cx + dx
      if (x < 0 || x >= width) continue
      const idx = y * width + x
      if (depth.sky && depth.sky[idx] > 0.35) continue
      const o = idx * 4
      const conf = depth.normal[o + 3] / 255
      if (conf < 0.4) continue
      const nx = (depth.normal[o] / 255) * 2 - 1
      const ny = (depth.normal[o + 1] / 255) * 2 - 1
      const nz = (depth.normal[o + 2] / 255) * 2 - 1
      const len = Math.hypot(nx, ny, nz)
      if (len < 0.5) continue
      const ux = nx / len
      const uy = ny / len
      const uz = nz / len
      // 仅接受与重力上方向夹角 < 45° 的可站立支撑面（剔除墙面/立柱）
      const align = ux * fallbackUp[0] + uy * fallbackUp[1] + uz * fallbackUp[2]
      if (align < 0.7) continue
      const distW = Math.exp(-(dx * dx + dy * dy) / (2 * radius * radius))
      const w = conf * distW
      sx += ux * w
      sy += uy * w
      sz += uz * w
      sw += w
    }
  }
  if (sw < 1e-4) return fallbackUp
  const l = Math.hypot(sx, sy, sz) || 1
  return [sx / l, sy / l, sz / l]
}
