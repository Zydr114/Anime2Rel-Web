/**
 * 2D 光源编辑器的纯几何投影与手柄定位逻辑（与 React 组件解耦，便于单元测试与 Fast Refresh）。
 */
import { rayToPixel, unproject, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import { hasLightPosition, lightReferenceDistance, pointLightRadius, type Light } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'

const INSIDE_MARGIN = 0.12
const EDGE_INSET = 24
const MAX_TARGET_SCREEN_DIST = 180
const VIEWPORT_MARGIN = 6

/** 2D 位置手柄基础半径（选中态为 +2）与目标手柄尺寸/命中半径，与 LightOverlay 共用 */
export const POSITION_HANDLE_RADIUS = 10
export const TARGET_HANDLE_SIZE = 7
export const TARGET_HIT_RADIUS = TARGET_HANDLE_SIZE + 4
/** 选中态位置手柄与目标手柄不重叠所需的最小中心距 */
export const MIN_HANDLE_SEPARATION = POSITION_HANDLE_RADIUS + 2 + TARGET_HIT_RADIUS + 4
const OFFSET_HANDLE_DIST = 34

export interface TargetHandlePlacement {
  /** 目标手柄在屏幕上的显示与命中位置（静止时与位置手柄分离） */
  at: Point
  /** 真实三维目标点在屏幕上的投影坐标（作为拖拽反投影的基准点，偏移显示时与 at 解耦） */
  projectedAt: Point
  /** 真实三维目标点的相机空间轴向距离 z（正数） */
  z: number
  /** 是否因共线或贴近视口边缘空间不足而启用了偏移显示 */
  offset: boolean
}

export type LightPlacement =
  | { kind: 'position'; at: Point; target?: TargetHandlePlacement }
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

interface ScreenBox {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

function safeViewportBox(viewport: Size): ScreenBox {
  const pad = TARGET_HIT_RADIUS + VIEWPORT_MARGIN
  const minX = Math.min(pad, viewport.width * 0.5)
  const maxX = Math.max(minX, viewport.width - pad)
  const minY = Math.min(pad, viewport.height * 0.5)
  const maxY = Math.max(minY, viewport.height - pad)
  return { minX, maxX, minY, maxY }
}

/** 拖拽期间固定按下时的显示偏移。只约束可见手柄，反投影始终使用未经裁剪的坐标。 */
export function dragTargetPlacement(start: TargetHandlePlacement, projectedAt: Point, viewport?: Size): TargetHandlePlacement {
  const x = start.at.x + (projectedAt.x - start.projectedAt.x)
  const y = start.at.y + (projectedAt.y - start.projectedAt.y)
  const box = viewport && viewport.width > 0 && viewport.height > 0 ? safeViewportBox(viewport) : null
  const at = box ? { x: clamp(x, box.minX, box.maxX), y: clamp(y, box.minY, box.maxY) } : { x, y }
  return { at, projectedAt, z: start.z, offset: start.offset || x !== at.x || y !== at.y }
}

function insideBox(p: Point, box: ScreenBox): boolean {
  return p.x >= box.minX - 1e-3 && p.x <= box.maxX + 1e-3 && p.y >= box.minY - 1e-3 && p.y <= box.maxY + 1e-3
}

/** 求从 origin 沿单位方向 (ux, uy) 到达矩形 box 边界的最大正向距离。 */
function rayBoxExitDistance(origin: Point, ux: number, uy: number, box: ScreenBox): number {
  let avail = Infinity
  if (ux > 1e-9) avail = Math.min(avail, (box.maxX - origin.x) / ux)
  else if (ux < -1e-9) avail = Math.min(avail, (box.minX - origin.x) / ux)
  if (uy > 1e-9) avail = Math.min(avail, (box.maxY - origin.y) / uy)
  else if (uy < -1e-9) avail = Math.min(avail, (box.minY - origin.y) / uy)
  return Math.max(0, avail)
}

/** 在视口安全区域内为偏移显示的目标手柄选取一个与灯位置手柄不重叠的屏幕位置。 */
function pickOffsetDisplayAt(at: Point, prefX: number, prefY: number, box: ScreenBox | null): Point {
  const dirs: [number, number][] = []
  const angles = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, (3 * Math.PI) / 4, (-3 * Math.PI) / 4, Math.PI]
  const baseAngle = Math.atan2(prefY, prefX)
  for (const da of angles) {
    dirs.push([Math.cos(baseAngle + da), Math.sin(baseAngle + da)])
  }
  if (box) {
    const cx = (box.minX + box.maxX) * 0.5 - at.x
    const cy = (box.minY + box.maxY) * 0.5 - at.y
    const cl = Math.hypot(cx, cy)
    if (cl > 1e-4) dirs.push([cx / cl, cy / cl])
  }
  for (const [dx, dy] of dirs) {
    const cand: Point = { x: at.x + dx * OFFSET_HANDLE_DIST, y: at.y + dy * OFFSET_HANDLE_DIST }
    if (!box || insideBox(cand, box)) return cand
  }
  const fallbackDir = dirs[dirs.length - 1]
  const raw = { x: at.x + fallbackDir[0] * OFFSET_HANDLE_DIST, y: at.y + fallbackDir[1] * OFFSET_HANDLE_DIST }
  if (!box) return raw
  return {
    x: Math.min(box.maxX, Math.max(box.minX, raw.x)),
    y: Math.min(box.maxY, Math.max(box.minY, raw.y)),
  }
}

/** 计算单盏光源在 2D 视口中的手柄与（若有）瞄准目标手柄位置。 */
export function resolveLightPlacement(
  light: Light,
  doc: Size,
  fovDeg: number,
  scale: DepthScale,
  toScreen: (p: Point) => Point,
  viewport?: Size,
): LightPlacement {
  if (hasLightPosition(light)) {
    const at = toScreen(light.position)
    const spec = getLightSpec(light.type)
    if (spec.capabilities.hasTarget && 'direction' in light) {
      const origin = unproject(light.position, light.position.depth, doc, fovDeg, scale)
      const z0 = -origin[2]
      const minZ = Math.min(0.05, z0 * 0.5)
      let aimDist = Math.min(Math.max(pointLightRadius(light, lightReferenceDistance(scale)) * 0.45, 0.35), 2.5)
      // 1. 防止瞄准点越过相机近平面：沿原始三维方向缩短向量
      if (light.direction[2] > 1e-6) {
        const maxForward = Math.max((z0 - minZ) * 0.85, 0) / light.direction[2]
        aimDist = Math.min(aimDist, maxForward)
      }
      // 2. 同时限制投影后手柄到灯的屏幕/文档距离以及视口内可用射线长度，避免手柄飞出视口
      const f = focalLength(doc.width, doc.height, fovDeg)
      const vx = (f * (light.direction[0] * z0 + origin[0] * light.direction[2])) / z0
      const vy = (-f * (light.direction[1] * z0 + origin[1] * light.direction[2])) / z0
      const vLen = Math.hypot(vx, vy)
      const s0 = toScreen({ x: 0, y: 0 })
      const s1 = toScreen({ x: 1, y: 0 })
      const viewScale = Math.hypot(s1.x - s0.x, s1.y - s0.y) || 1
      const vpBox = viewport && viewport.width > 0 && viewport.height > 0 ? safeViewportBox(viewport) : null

      let maxScreenDist = Math.min(Math.min(doc.width, doc.height) * 0.3 * viewScale, MAX_TARGET_SCREEN_DIST)
      if (vpBox && vLen > 1e-6) {
        const avail = rayBoxExitDistance(at, vx / vLen, vy / vLen, vpBox)
        // 若视口内沿投影方向的可用长度足以分开放置两个手柄，则直接缩短三维向量；否则保持精确三维投影并切换到偏移显示
        if (avail >= MIN_HANDLE_SEPARATION) {
          maxScreenDist = Math.min(maxScreenDist, avail)
        }
      }
      const maxDocDist = maxScreenDist / viewScale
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
          const projectedAt = toScreen(targetDoc)
          const projDist = Math.hypot(projectedAt.x - at.x, projectedAt.y - at.y)
          const needsOffset = projDist < MIN_HANDLE_SEPARATION || (vpBox !== null && !insideBox(projectedAt, vpBox))
          // 共线附近的投影方向极不稳定。使用固定的避让方向，避免松开鼠标时手柄翻到灯的另一侧。
          const useRay = projDist >= MIN_HANDLE_SEPARATION && vLen > 1e-4
          const prefX = useRay ? vx / vLen : Math.SQRT1_2
          const prefY = useRay ? vy / vLen : -Math.SQRT1_2
          const displayAt = needsOffset ? pickOffsetDisplayAt(at, prefX, prefY, vpBox) : projectedAt
          return {
            kind: 'position',
            at,
            target: { at: displayAt, projectedAt, z: -targetCam[2], offset: needsOffset },
          }
        }
      }
      // 极端退化兜底（z0 <= 0 等非物理输入）
      const dx = light.direction[0]
      const dy = -light.direction[1]
      const len = Math.hypot(dx, dy) || 1
      const fallbackAt = pickOffsetDisplayAt(at, dx / len, dy / len, vpBox)
      return {
        kind: 'position',
        at,
        target: { at: fallbackAt, projectedAt: fallbackAt, z: Math.max(z0, 0.05), offset: true },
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
