/**
 * 2D 光源编辑器的纯几何投影与手柄定位逻辑（与 React 组件解耦，便于单元测试与 Fast Refresh）。
 */
import { rayToPixel, unproject, type DepthScale } from '@/algo/camera'
import type { Point, Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import { hasLightPosition, pointLightRadius, type Light } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'

const INSIDE_MARGIN = 0.12
const EDGE_INSET = 24
const MAX_TARGET_SCREEN_DIST = 180

export type LightPlacement =
  | { kind: 'position'; at: Point; target?: { at: Point; z: number } }
  | { kind: 'direction'; at: Point }
  | { kind: 'edge'; at: Point; angle: number }
  | null

/** 将文档像素坐标与相机空间轴向距离 z（正数，米/伪深度单位）还原为相机空间三维点。 */
export function unprojectAtZ(p: Point, z: number, size: Size, fovDeg: number): Vec3 {
  const f = focalLength(size.width, size.height, fovDeg)
  return [((p.x - size.width / 2) * z) / f, ((size.height / 2 - p.y) * z) / f, -z]
}

/** 将相机空间点（前方 z < 0）投影为文档像素坐标。 */
export function projectCamPoint(pt: Vec3, doc: Size, fovDeg: number): Point | null {
  if (pt[2] >= -1e-4) return null
  return rayToPixel(pt, doc, fovDeg)
}

/** 计算单盏光源在 2D 视口中的手柄与（若有）瞄准目标手柄位置。 */
export function resolveLightPlacement(
  light: Light,
  doc: Size,
  fovDeg: number,
  scale: DepthScale,
  toScreen: (p: Point) => Point,
): LightPlacement {
  if (hasLightPosition(light)) {
    const at = toScreen(light.position)
    const spec = getLightSpec(light.type)
    if (spec.capabilities.hasTarget && (light.type === 'spot' || light.type === 'area')) {
      const origin = unproject(light.position, light.position.depth, doc, fovDeg, scale)
      const z0 = -origin[2]
      const minZ = Math.min(0.05, z0 * 0.5)
      let aimDist = Math.min(Math.max(pointLightRadius(light, Math.hypot(...origin)) * 0.45, 0.35), 2.5)
      // 1. 防止瞄准点越过相机近平面：沿原始三维方向缩短向量
      if (light.direction[2] > 1e-6) {
        const maxForward = Math.max((z0 - minZ) * 0.85, 0) / light.direction[2]
        aimDist = Math.min(aimDist, maxForward)
      }
      // 2. 同时限制投影后手柄到灯的屏幕/文档距离，避免手柄飞出视口，同时保持同一三维点无损反投影
      const f = focalLength(doc.width, doc.height, fovDeg)
      const vx = (f * (light.direction[0] * z0 + origin[0] * light.direction[2])) / z0
      const vy = (-f * (light.direction[1] * z0 + origin[1] * light.direction[2])) / z0
      const vLen = Math.hypot(vx, vy)
      const s0 = toScreen({ x: 0, y: 0 })
      const s1 = toScreen({ x: 1, y: 0 })
      const viewScale = Math.hypot(s1.x - s0.x, s1.y - s0.y) || 1
      const maxDocDist = Math.min(Math.min(doc.width, doc.height) * 0.3, MAX_TARGET_SCREEN_DIST / viewScale)
      const denom = vLen + maxDocDist * light.direction[2]
      if (denom > 1e-9) {
        const maxVisDist = (maxDocDist * z0) / denom
        if (maxVisDist > 0) aimDist = Math.min(aimDist, maxVisDist)
      }
      if (aimDist > 1e-4) {
        const targetCam: Vec3 = [
          origin[0] + light.direction[0] * aimDist,
          origin[1] + light.direction[1] * aimDist,
          origin[2] + light.direction[2] * aimDist,
        ]
        const targetDoc = projectCamPoint(targetCam, doc, fovDeg)
        if (targetDoc) {
          return { kind: 'position', at, target: { at: toScreen(targetDoc), z: -targetCam[2] } }
        }
      }
      // 极端退化兜底（z0 <= 0 等非物理输入）
      const dx = light.direction[0]
      const dy = -light.direction[1]
      const len = Math.hypot(dx, dy) || 1
      return {
        kind: 'position',
        at,
        target: { at: { x: at.x + (dx / len) * 56, y: at.y + (dy / len) * 56 }, z: Math.max(z0, 0.05) },
      }
    }
    return { kind: 'position', at }
  }

  const p = rayToPixel(light.direction, doc, fovDeg)
  const mx = doc.width * INSIDE_MARGIN
  const my = doc.height * INSIDE_MARGIN
  if (p && p.x >= -mx && p.x <= doc.width + mx && p.y >= -my && p.y <= doc.height + my) {
    return { kind: 'direction', at: toScreen(p) }
  }
  const dx = light.direction[0]
  const dy = -light.direction[1]
  const len = Math.hypot(dx, dy)
  if (len < 1e-3) return null
  const tl = toScreen({ x: 0, y: 0 })
  const br = toScreen({ x: doc.width, y: doc.height })
  const cx = (tl.x + br.x) / 2
  const cy = (tl.y + br.y) / 2
  const hw = Math.max(1, (br.x - tl.x) / 2 - EDGE_INSET)
  const hh = Math.max(1, (br.y - tl.y) / 2 - EDGE_INSET)
  const k = Math.min(hw / Math.abs(dx / len || 1e-9), hh / Math.abs(dy / len || 1e-9))
  return { kind: 'edge', at: { x: cx + (dx / len) * k, y: cy + (dy / len) * k }, angle: Math.atan2(dy, dx) }
}
