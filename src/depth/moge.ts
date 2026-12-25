/**
 * MoGe-2 单目几何估计模型的前后处理（纯 TypeScript，不依赖推理后端）：
 * - 输入：RGB [0, 1] NCHW（MoGe-2 内部 DINOv2Encoder 自带 ImageNet 均值方差归一化）
 * - 输出：points (H,W,3)、normal (H,W,3, OpenCV 坐标系)、mask (H,W)、metric_scale (1)
 * - 后处理：按 microsoft/MoGe 的 recover_focal_shift 算法还原焦距、Z 平移与真实米制深度，
 *   并将 OpenCV 法线 (x右, y下, z前) 转换为本项目相机空间法线 (x右, y上, z指向相机)。
 */
import type { Size } from './pipeline'

const MIN_DEPTH_M = 0.05
const MAX_DOWNSAMPLE = 64

/** 引导图（RGB [0,1] 交错）→ MoGe-2 输入张量（NCHW，保持 [0,1] 不做外部归一化）。 */
export function toMogeInput(guide: Float32Array, size: Size): Float32Array {
  const n = size.width * size.height
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    out[i] = guide[i * 3]
    out[n + i] = guide[i * 3 + 1]
    out[2 * n + i] = guide[i * 3 + 2]
  }
  return out
}

export interface FocalShiftResult {
  /** 相对图像半对角线的焦距（与 MoGe 定义一致） */
  focal: number
  /** 点云 Z 轴平移量（在乘以 metric_scale 之前） */
  shift: number
  /** 估算的横向、纵向与长边视场角（度） */
  fovXDeg: number
  fovYDeg: number
  fovLongDeg: number
}

interface SampledPoints {
  count: number
  px: Float64Array
  py: Float64Array
  pz: Float64Array
  u: Float64Array
  v: Float64Array
  minZ: number
  maxZ: number
}

/** 按最多 64×64 均匀采样有效 3D 点和对应的归一化视平面坐标 uv。 */
function sampleViewPlanePoints(points: Float32Array, width: number, height: number, mask?: Float32Array): SampledPoints {
  const sw = Math.min(width, MAX_DOWNSAMPLE)
  const sh = Math.min(height, MAX_DOWNSAMPLE)
  const maxN = sw * sh
  const px = new Float64Array(maxN)
  const py = new Float64Array(maxN)
  const pz = new Float64Array(maxN)
  const u = new Float64Array(maxN)
  const v = new Float64Array(maxN)

  const diag = Math.hypot(width, height)
  const spanX = width / diag
  const spanY = height / diag
  const xSpan = width > 1 ? (spanX * (width - 1)) / width : 0
  const ySpan = height > 1 ? (spanY * (height - 1)) / height : 0

  let count = 0
  let minZ = Infinity
  let maxZ = -Infinity
  for (let sy = 0; sy < sh; sy++) {
    const y = Math.min(height - 1, Math.floor(((sy + 0.5) * height) / sh))
    const vv = height > 1 ? -ySpan + (2 * ySpan * y) / (height - 1) : 0
    for (let sx = 0; sx < sw; sx++) {
      const x = Math.min(width - 1, Math.floor(((sx + 0.5) * width) / sw))
      const idx = y * width + x
      if (mask && mask[idx] <= 0.5) continue
      const x3 = points[idx * 3]
      const y3 = points[idx * 3 + 1]
      const z3 = points[idx * 3 + 2]
      if (!Number.isFinite(x3) || !Number.isFinite(y3) || !Number.isFinite(z3)) continue
      const uu = width > 1 ? -xSpan + (2 * xSpan * x) / (width - 1) : 0
      px[count] = x3
      py[count] = y3
      pz[count] = z3
      u[count] = uu
      v[count] = vv
      if (z3 < minZ) minZ = z3
      if (z3 > maxZ) maxZ = z3
      count++
    }
  }
  return { count, px, py, pz, u, v, minZ, maxZ }
}

/** 线性最小二乘初值：min Σ |f·xy - s·uv - uv·z|² */
function legacyFocalShift(s: SampledPoints): { focal: number; shift: number } {
  let a00 = 1e-6
  let a01 = 0
  let a11 = 1e-6
  let b0 = 0
  let b1 = 0
  for (let i = 0; i < s.count; i++) {
    const x = s.px[i]
    const y = s.py[i]
    const z = s.pz[i]
    const uu = s.u[i]
    const vv = s.v[i]
    a00 += x * x + y * y
    a01 += -(x * uu + y * vv)
    a11 += uu * uu + vv * vv
    b0 += x * uu * z + y * vv * z
    b1 += -(uu * uu + vv * vv) * z
  }
  const det = a00 * a11 - a01 * a01
  if (!(Math.abs(det) > 1e-12)) return { focal: 1, shift: 0 }
  const focal = (a11 * b0 - a01 * b1) / det
  const shift = (-a01 * b0 + a00 * b1) / det
  return {
    focal: Number.isFinite(focal) && focal > 0.1 ? focal : 1,
    shift: Number.isFinite(shift) ? shift : 0,
  }
}

/** 给定 shift，求最优闭式 focal 及投影残差平方和。 */
function evalShift(s: SampledPoints, shift: number): { focal: number; err: number } {
  let num = 0
  let den = 0
  for (let i = 0; i < s.count; i++) {
    const d = s.pz[i] + shift
    if (d <= 1e-4) return { focal: 1, err: Infinity }
    const inv = 1 / d
    const xp = s.px[i] * inv
    const yp = s.py[i] * inv
    num += xp * s.u[i] + yp * s.v[i]
    den += xp * xp + yp * yp
  }
  if (!(den > 1e-12) || !(num > 0)) return { focal: 1, err: Infinity }
  const focal = num / den
  let err = 0
  for (let i = 0; i < s.count; i++) {
    const inv = 1 / (s.pz[i] + shift)
    const ex = focal * s.px[i] * inv - s.u[i]
    const ey = focal * s.py[i] * inv - s.v[i]
    err += ex * ex + ey * ey
  }
  return { focal, err }
}

/**
 * 从 MoGe-2 输出的仿射 3D 点云恢复焦距与 Z 平移（对应 MoGe 的 recover_focal_shift_numpy）。
 */
export function recoverFocalShift(points: Float32Array, width: number, height: number, mask?: Float32Array): FocalShiftResult {
  const s = sampleViewPlanePoints(points, width, height, mask)
  const diag = Math.hypot(width, height)
  const toFov = (focal: number) => {
    const f = Math.min(20, Math.max(0.15, focal))
    const fovXDeg = (2 * Math.atan(width / diag / f) * 180) / Math.PI
    const fovYDeg = (2 * Math.atan(height / diag / f) * 180) / Math.PI
    return { focal: f, fovXDeg, fovYDeg, fovLongDeg: Math.max(fovXDeg, fovYDeg) }
  }
  if (s.count < 8) return { ...toFov(1), shift: 0 }

  const init = legacyFocalShift(s)
  const zSpan = Math.max(s.maxZ - s.minZ, 1)
  // 严格保证所有有效样本点满足 pz + shift > 0
  const loBound = -s.minZ + 1e-3
  const hiBound = Math.max(loBound + zSpan * 4, init.shift + zSpan * 2, 10)

  // 先做对数/线性混合粗扫描定位全局最优邻域，再黄金分割精修
  const candidates: number[] = [Math.max(loBound, init.shift), Math.max(loBound, 0)]
  const steps = 48
  for (let k = 0; k <= steps; k++) {
    const t = k / steps
    // 在靠近 loBound 处加密采样（shift 往往接近 -minZ + 小正数或 0）
    candidates.push(loBound + (hiBound - loBound) * t * t)
  }
  candidates.sort((a, b) => a - b)

  let bestIdx = 0
  let bestErr = Infinity
  for (let i = 0; i < candidates.length; i++) {
    const r = evalShift(s, candidates[i])
    if (r.err < bestErr) {
      bestErr = r.err
      bestIdx = i
    }
  }

  let a = candidates[Math.max(0, bestIdx - 1)]
  let b = candidates[Math.min(candidates.length - 1, bestIdx + 1)]
  if (b - a < 1e-6) {
    a = Math.max(loBound, candidates[bestIdx] - 0.1 * zSpan)
    b = candidates[bestIdx] + 0.1 * zSpan
  }
  const phi = (Math.sqrt(5) - 1) / 2
  let c = b - phi * (b - a)
  let d = a + phi * (b - a)
  let fc = evalShift(s, c).err
  let fd = evalShift(s, d).err
  for (let iter = 0; iter < 40 && b - a > 1e-5; iter++) {
    if (fc < fd) {
      b = d
      d = c
      fd = fc
      c = b - phi * (b - a)
      fc = evalShift(s, c).err
    } else {
      a = c
      c = d
      fc = fd
      d = a + phi * (b - a)
      fd = evalShift(s, d).err
    }
  }
  const shift = (a + b) / 2
  const final = evalShift(s, shift)
  const focal = Number.isFinite(final.focal) && final.err < Infinity ? final.focal : init.focal
  return { ...toFov(focal), shift }
}

/** 给定固定焦距与 shift，计算投影残差平方和。 */
function evalFixedFocalShift(s: SampledPoints, focal: number, shift: number): number {
  let err = 0
  for (let i = 0; i < s.count; i++) {
    const d = s.pz[i] + shift
    if (d <= 1e-4) return Infinity
    const inv = 1 / d
    const ex = focal * s.px[i] * inv - s.u[i]
    const ey = focal * s.py[i] * inv - s.v[i]
    err += ex * ex + ey * ey
  }
  return err
}

/**
 * 在已知精确长边视场角（例如来自 EXIF 或 fSpy 消失点标定）时，
 * 固定焦距并仅优化 MoGe-2 点云的一维 Z 平移 shift，消除单目焦距-深度耦合畸变（耗时 < 1 ms）。
 */
export function recoverShiftForFocal(
  points: Float32Array,
  width: number,
  height: number,
  fixedFovLongDeg: number,
  mask?: Float32Array,
): FocalShiftResult {
  const s = sampleViewPlanePoints(points, width, height, mask)
  const diag = Math.hypot(width, height)
  const longNorm = Math.max(width, height) / diag
  const clampedFov = Math.min(130, Math.max(12, fixedFovLongDeg))
  const fixedFocal = Math.min(20, Math.max(0.15, longNorm / Math.tan((clampedFov * Math.PI) / 360)))
  const fovXDeg = (2 * Math.atan(width / diag / fixedFocal) * 180) / Math.PI
  const fovYDeg = (2 * Math.atan(height / diag / fixedFocal) * 180) / Math.PI
  const base = { focal: fixedFocal, fovXDeg, fovYDeg, fovLongDeg: Math.max(fovXDeg, fovYDeg) }
  if (s.count < 8) return { ...base, shift: 0 }

  const zSpan = Math.max(s.maxZ - s.minZ, 1)
  const loBound = -s.minZ + 1e-3
  const hiBound = Math.max(loBound + zSpan * 5, 12)

  const candidates: number[] = [Math.max(loBound, 0)]
  const steps = 48
  for (let k = 0; k <= steps; k++) {
    const t = k / steps
    candidates.push(loBound + (hiBound - loBound) * t * t)
  }
  candidates.sort((a, b) => a - b)

  let bestIdx = 0
  let bestErr = Infinity
  for (let i = 0; i < candidates.length; i++) {
    const err = evalFixedFocalShift(s, fixedFocal, candidates[i])
    if (err < bestErr) {
      bestErr = err
      bestIdx = i
    }
  }

  let a = candidates[Math.max(0, bestIdx - 1)]
  let b = candidates[Math.min(candidates.length - 1, bestIdx + 1)]
  if (b - a < 1e-6) {
    a = Math.max(loBound, candidates[bestIdx] - 0.1 * zSpan)
    b = candidates[bestIdx] + 0.1 * zSpan
  }
  const phi = (Math.sqrt(5) - 1) / 2
  let c = b - phi * (b - a)
  let d = a + phi * (b - a)
  let fc = evalFixedFocalShift(s, fixedFocal, c)
  let fd = evalFixedFocalShift(s, fixedFocal, d)
  for (let iter = 0; iter < 40 && b - a > 1e-5; iter++) {
    if (fc < fd) {
      b = d
      d = c
      fd = fc
      c = b - phi * (b - a)
      fc = evalFixedFocalShift(s, fixedFocal, c)
    } else {
      a = c
      c = d
      fc = fd
      d = a + phi * (b - a)
      fd = evalFixedFocalShift(s, fixedFocal, d)
    }
  }
  return { ...base, shift: (a + b) / 2 }
}

export interface MogeRawOutputs {
  /** (H, W, 3) 仿射点云 */
  points: Float32Array
  /** (H, W, 3) OpenCV 坐标系法线（x右, y下, z前） */
  normal: Float32Array
  /** (H, W) 有效性概率 [0, 1]（天空/无穷远接近 0） */
  mask: Float32Array
  /** 标量米制缩放因子 */
  metricScale: number
  width: number
  height: number
  maxDepth?: number
  /** 可选：已知精确长边视场角（来自 EXIF 或 fSpy 消失点），提供时固定焦距仅重解 shift */
  fixedFovLongDeg?: number
}

export interface MogeGeometry {
  /** 每个像素的真实距离（米），无穷远/无效像素钳制到 maxDepth */
  depthMeters: Float32Array
  /** 相机空间法线 (H, W, 3)（x右, y上, z指向相机），交错存放 */
  normal: Float32Array
  /** 法线置信度 [0, 1]（来自模型有效掩码） */
  confidence: Float32Array
  /** 由模型有效掩码推导的天空/无穷远遮罩 [0, 1] */
  skyMask: Float32Array
  /** 估算的相机长边视场角（度） */
  fovLongDeg: number
  focal: number
  shift: number
}

/**
 * 将 MoGe-2 ONNX 原始输出转换为真实米制深度、相机空间法线、置信度、天空掩码与视场角。
 */
export function mogeOutputsToGeometry(input: MogeRawOutputs): MogeGeometry {
  const { points, normal: rawNormal, mask, width, height } = input
  const maxDepth = Math.max(1, input.maxDepth ?? 80)
  const scale = Number.isFinite(input.metricScale) && input.metricScale > 1e-4 ? input.metricScale : 1
  const fs =
    input.fixedFovLongDeg && Number.isFinite(input.fixedFovLongDeg)
      ? recoverShiftForFocal(points, width, height, input.fixedFovLongDeg, mask)
      : recoverFocalShift(points, width, height, mask)

  const n = width * height
  const depthMeters = new Float32Array(n)
  const normal = new Float32Array(n * 3)
  const confidence = new Float32Array(n)
  const skyMask = new Float32Array(n)

  for (let i = 0; i < n; i++) {
    const mRaw = mask[i]
    const m = Number.isFinite(mRaw) ? Math.min(1, Math.max(0, mRaw)) : 0
    // 平滑天空概率：mask > 0.65 为实景，mask < 0.35 为无穷远/天空
    const sky = Math.min(1, Math.max(0, (0.65 - m) / 0.3))
    skyMask[i] = sky

    const zRaw = (points[i * 3 + 2] + fs.shift) * scale
    if (m > 0.35 && Number.isFinite(zRaw) && zRaw > 0) {
      depthMeters[i] = Math.min(maxDepth, Math.max(MIN_DEPTH_M, zRaw))
    } else {
      depthMeters[i] = maxDepth
    }

    // OpenCV 法线 (x右, y下, z前) → Anime2Rel 相机空间法线 (x右, y上, z指向相机)
    let nx = rawNormal[i * 3]
    let ny = -rawNormal[i * 3 + 1]
    let nz = -rawNormal[i * 3 + 2]
    const validN = Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)
    const len = validN ? Math.hypot(nx, ny, nz) : 0
    if (len > 1e-5) {
      nx /= len
      ny /= len
      nz /= len
    } else {
      nx = 0
      ny = 0
      nz = 1
    }
    // 天空/低置信度区域平滑回退到朝向相机 (0, 0, 1)
    const keep = 1 - sky
    nx *= keep
    ny *= keep
    nz = nz * keep + sky
    const len2 = Math.hypot(nx, ny, nz) || 1
    normal[i * 3] = nx / len2
    normal[i * 3 + 1] = ny / len2
    normal[i * 3 + 2] = nz / len2
    confidence[i] = m * keep
  }

  return {
    depthMeters,
    normal,
    confidence,
    skyMask,
    fovLongDeg: fs.fovLongDeg,
    focal: fs.focal,
    shift: fs.shift,
  }
}
