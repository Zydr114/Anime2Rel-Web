/**
 * 物理薄透镜景深与米制深度遮挡公式（彻底移除硬编码 DEPTH_SHIFT）：
 * - 按全画幅 36mm 传感器将相机视场角 fovDeg 换算为等效物理焦距 f_mm；
 * - 物理光圈 f-stop（如 f/1.4 – f/16）直接换算为弥散圆半径（相对图像长边）：
 *   CoC_radius / sensor_width = 0.5 * (f_m² / (0.036 * fStop)) * |1/z - 1/z_focus|
 *   因 1/z = a·d + b，故 |1/z - 1/z_focus| = a·|d - d_focus|，与 GPU 逆深度 gather shader 无缝衔接。
 */
import type { DepthScale } from '@/algo/camera'
import { clamp, type Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'

/** 全画幅传感器长边（米） */
const FULL_FRAME_SENSOR_M = 0.036
/** 立绘起伏换算时深度的物理下限（归一化域） */
export const MIN_PSEUDO_DEPTH = 0.05

/** 相机长边视场角（度）→ 等效全画幅物理焦距（米） */
export function equivalentFocalMeters(fovDeg: number): number {
  const rad = (clamp(fovDeg, 10, 140) * Math.PI) / 180
  return FULL_FRAME_SENSOR_M / (2 * Math.tan(rad / 2))
}

/**
 * 物理 f-stop → 着色器逆深度光圈系数（单位：相对图像长边的弥散圆半径 / 单位归一化逆深度差）。
 * 在 MoGe-2 真实米制深度下，scale.a = 1 / z_min，使不同场景尺度（0.6 m 室内 vs 20 m 室外）保持完全一致的真实光学景深。
 */
export function fStopToShaderAperture(fStop: number, fovDeg: number, scale: DepthScale): number {
  const n = clamp(fStop, 0.95, 32)
  const f = equivalentFocalMeters(fovDeg)
  const raw = (0.5 * f * f * scale.a) / (FULL_FRAME_SENSOR_M * n)
  return clamp(raw, 0, 0.08)
}

/** 弥散圆半径（相对图像长边）。正值为近景，负值为远景。 */
export function circleOfConfusion(depth: number, focus: number, aperture: number, range: number): number {
  const delta = depth - focus
  return Math.sign(delta) * aperture * Math.max(Math.abs(delta) - range, 0)
}

/**
 * 立绘起伏换算到（归一化）深度的比例：厚度 × 立绘高度在相机空间中的长度。
 * 纯绝对深度下 shift = 0，无经验偏移。
 */
export function reliefScale(thickness: number, heightPx: number, plane: number, size: Size, fovDeg: number, shift = 0): number {
  const z = 1 / Math.max(plane + shift, 1e-3)
  return (thickness * heightPx * z) / focalLength(size.width, size.height, fovDeg)
}

/** 立绘某处的归一化逆深度 */
export function reliefDepth(plane: number, relief: number, reference: number, scale: number, shift = 0): number {
  const z = 1 / Math.max(plane + shift, 1e-3) - (relief - reference) * scale
  return 1 / Math.max(z, MIN_PSEUDO_DEPTH) - shift
}

/** 物理遮挡容差（米）在立绘距离 zMeters 处对应的归一化逆深度差 */
export function metersToleranceToInverse(toleranceMeters: number, zMeters: number, scale: DepthScale): number {
  if (!(scale.a > 1e-6) || !(zMeters > 0.05)) return 0.02
  const near = Math.max(0.05, zMeters - Math.max(0, toleranceMeters))
  return Math.max(0, (1 / near - 1 / zMeters) / scale.a)
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / Math.max(e1 - e0, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

export function occlusionMask(background: number, character: number, tolerance: number, softness: number): number {
  return smoothstep(tolerance - softness / 2, tolerance + softness / 2, background - character)
}

export type KernelPoint = [x: number, y: number, radius: number, weight: number]

export function bokehKernel(n: number, blades: number, rotation: number): KernelPoint[] {
  const golden = Math.PI * (3 - Math.sqrt(5))
  const sector = blades >= 3 ? (2 * Math.PI) / blades : 0
  const points: KernelPoint[] = []
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt((i + 0.5) / n)
    const theta = i * golden
    let rho = 1
    if (sector) {
      const a = (((theta - rotation) % sector) + sector) % sector
      rho = Math.cos(sector / 2) / Math.cos(a - sector / 2)
    }
    points.push([r * rho * Math.cos(theta), r * rho * Math.sin(theta), r, rho * rho])
  }
  return points
}
