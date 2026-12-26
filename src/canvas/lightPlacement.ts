/**
 * 2D 光源编辑器的纯几何投影与手柄定位逻辑（与 React 组件解耦，便于单元测试与 Fast Refresh）。
 */
import { inverseDepth, rayToPixel, sceneDepth, unproject, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { hasLightPosition, MAX_LIGHT_DEPTH, pointLightRadius, type Light } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'

const INSIDE_MARGIN = 0.12
const EDGE_INSET = 24

export type LightPlacement =
  | { kind: 'position'; at: Point; target?: { at: Point; depth: number } }
  | { kind: 'direction'; at: Point }
  | { kind: 'edge'; at: Point; angle: number }
  | null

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
      const minZ = Math.max(sceneDepth(MAX_LIGHT_DEPTH, scale) * 1.05, 0.05)
      const maxZ = sceneDepth(0, scale) * 0.99
      let aimDist = Math.min(Math.max(pointLightRadius(light, Math.hypot(...origin)) * 0.45, 0.35), 2.5)
      // 若瞄准点越过相机近平面或超出最大可编码深度，沿原始方向缩短瞄准向量，保证同一三维点可无损反投影
      if (light.direction[2] > 1e-6) {
        const maxForward = Math.max((z0 - minZ) * 0.85, 0) / light.direction[2]
        aimDist = Math.min(aimDist, maxForward)
      } else if (light.direction[2] < -1e-6 && maxZ > z0) {
        const maxBackward = (maxZ - z0) / -light.direction[2]
        aimDist = Math.min(aimDist, maxBackward)
      }
      if (aimDist > 1e-4) {
        const targetCam: Vec3 = [
          origin[0] + light.direction[0] * aimDist,
          origin[1] + light.direction[1] * aimDist,
          origin[2] + light.direction[2] * aimDist,
        ]
        const targetDoc = projectCamPoint(targetCam, doc, fovDeg)
        if (targetDoc) {
          const targetZ = Math.max(-targetCam[2], minZ)
          const targetDepth = clamp(inverseDepth(targetZ, scale), 0, MAX_LIGHT_DEPTH)
          return { kind: 'position', at, target: { at: toScreen(targetDoc), depth: targetDepth } }
        }
      }
      // 极端退化兜底（光源本身已紧贴近平面且朝向相机后方）
      const dx = light.direction[0]
      const dy = -light.direction[1]
      const len = Math.hypot(dx, dy) || 1
      return {
        kind: 'position',
        at,
        target: { at: { x: at.x + (dx / len) * 56, y: at.y + (dy / len) * 56 }, depth: light.position.depth },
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
