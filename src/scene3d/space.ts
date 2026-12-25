/**
 * 纯物理米制 3D 视口坐标、轨道/原相机投影与射线拾取（无 1.6 m 假地板）。
 */
import type { Point, Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { cameraFocal, cameraToWorld, worldToCamera, type SceneSpatialDoc } from '@/spatial/camera'

export type View3dPreset = 'camera' | 'iso' | 'top' | 'left' | 'right'

export interface OrbitCamera {
  target: Vec3
  distance: number
  yaw: number
  pitch: number
  fovDeg: number
}

export interface Projection {
  viewport: Size
  focal: number
  principal: Point
  position: Vec3
  right: Vec3
  up: Vec3
  back: Vec3
}

export interface Ray3 {
  origin: Vec3
  dir: Vec3
}

export const ORBIT_PITCH_LIMIT = 1.42

export function directionToWorld(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, dir: Vec3): Vec3 {
  return cameraToWorld(scene, dir)
}

export function directionToCamera(scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>, dir: Vec3): Vec3 {
  return worldToCamera(scene, dir)
}

/** 文档像素 + 沿光轴真实距离 z（米）→ 世界空间点（米），原相机位于原点 (0, 0, 0) */
export function docToWorld(scene: SceneSpatialDoc, size: Size, p: Point, zMeters: number): Vec3 {
  const f = cameraFocal(scene, size)
  const camPoint: Vec3 = [((p.x - size.width / 2) * zMeters) / f, ((size.height / 2 - p.y) * zMeters) / f, -zMeters]
  return cameraToWorld(scene, camPoint)
}

/** 世界空间点（米）→ 文档像素与沿光轴真实距离（米）；在原相机后方时返回 null */
export function worldToDoc(scene: SceneSpatialDoc, size: Size, worldPt: Vec3): { point: Point; zMeters: number } | null {
  const cam = worldToCamera(scene, worldPt)
  const zMeters = -cam[2]
  if (zMeters <= 0.05) return null
  const f = cameraFocal(scene, size)
  return {
    point: {
      x: size.width / 2 + (cam[0] * f) / zMeters,
      y: size.height / 2 - (cam[1] * f) / zMeters,
    },
    zMeters,
  }
}

/** 原相机视角的 3D 投影（与 2D 画面重合） */
export function cameraProjection(scene: SceneSpatialDoc, size: Size, viewport: Size): Projection {
  const fitScale = Math.min(viewport.width / Math.max(1, size.width), viewport.height / Math.max(1, size.height)) * 0.92
  const focal = cameraFocal(scene, size) * fitScale
  return {
    viewport,
    focal,
    principal: { x: viewport.width / 2, y: viewport.height / 2 },
    position: [0, 0, 0],
    right: cameraToWorld(scene, [1, 0, 0]),
    up: cameraToWorld(scene, [0, 1, 0]),
    back: cameraToWorld(scene, [0, 0, 1]),
  }
}

/** 构造轨道相机投影参数 */
export function orbitProjection(orbit: OrbitCamera, viewport: Size): Projection {
  const cp = Math.cos(orbit.pitch)
  const sp = Math.sin(orbit.pitch)
  const cy = Math.cos(orbit.yaw)
  const sy = Math.sin(orbit.yaw)

  const back: Vec3 = [cp * sy, sp, cp * cy]
  const position: Vec3 = [
    orbit.target[0] + back[0] * orbit.distance,
    orbit.target[1] + back[1] * orbit.distance,
    orbit.target[2] + back[2] * orbit.distance,
  ]
  const rightRaw: Vec3 = [cy, 0, -sy]
  const rLen = Math.hypot(...rightRaw) || 1
  const right: Vec3 = [rightRaw[0] / rLen, rightRaw[1] / rLen, rightRaw[2] / rLen]
  const up: Vec3 = [
    back[1] * right[2] - back[2] * right[1],
    back[2] * right[0] - back[0] * right[2],
    back[0] * right[1] - back[1] * right[0],
  ]
  const focal = viewport.height / (2 * Math.tan(((orbit.fovDeg * Math.PI) / 180) / 2))
  return {
    viewport,
    focal,
    principal: { x: viewport.width / 2, y: viewport.height / 2 },
    position,
    right,
    up,
    back,
  }
}

/** 从原相机投影平滑转换为轨道相机，避免开始拖拽时视角跳变 */
export function orbitFromCamera(proj: Projection, target: Vec3): OrbitCamera {
  const vx = proj.position[0] - target[0]
  const vy = proj.position[1] - target[1]
  const vz = proj.position[2] - target[2]
  const distance = Math.max(0.25, Math.hypot(vx, vy, vz))
  const bx = vx / distance
  const by = vy / distance
  const bz = vz / distance
  const pitch = Math.max(-ORBIT_PITCH_LIMIT, Math.min(ORBIT_PITCH_LIMIT, Math.asin(Math.max(-1, Math.min(1, by)))))
  const yaw = Math.atan2(bx, bz)
  const fovDeg = (2 * Math.atan(proj.viewport.height / (2 * Math.max(proj.focal, 1))) * 180) / Math.PI
  return { target, distance, yaw, pitch, fovDeg: Math.max(20, Math.min(90, fovDeg)) }
}

/** 预设 3D 轨道视角 */
export function presetOrbit(preset: Exclude<View3dPreset, 'camera'>, target: Vec3, referenceMeters: number): OrbitCamera {
  const distance = Math.max(0.6, referenceMeters * 1.35)
  switch (preset) {
    case 'top':
      return { target, distance: distance * 1.15, yaw: 0, pitch: 1.28, fovDeg: 45 }
    case 'left':
      return { target, distance, yaw: -Math.PI / 2, pitch: 0.16, fovDeg: 45 }
    case 'right':
      return { target, distance, yaw: Math.PI / 2, pitch: 0.16, fovDeg: 45 }
    case 'iso':
    default:
      return { target, distance, yaw: 0.52, pitch: 0.3, fovDeg: 45 }
  }
}

export function defaultOrbit(target: Vec3, referenceMeters: number): OrbitCamera {
  return presetOrbit('iso', target, referenceMeters)
}

/** 屏幕像素 → 穿过该像素的世界空间射线 */
export function screenRay(p: Projection, s: Point): Ray3 {
  const sx = s.x - p.principal.x
  const sy = p.principal.y - s.y
  const dx = p.right[0] * sx + p.up[0] * sy - p.back[0] * p.focal
  const dy = p.right[1] * sx + p.up[1] * sy - p.back[1] * p.focal
  const dz = p.right[2] * sx + p.up[2] * sy - p.back[2] * p.focal
  const len = Math.hypot(dx, dy, dz) || 1
  return { origin: p.position, dir: [dx / len, dy / len, dz / len] }
}

/** 世界空间点 → 屏幕像素坐标；在相机背后时返回 null */
export function projectToScreen(p: Projection, world: Vec3): Point | null {
  const rx = world[0] - p.position[0]
  const ry = world[1] - p.position[1]
  const rz = world[2] - p.position[2]
  const z = -(rx * p.back[0] + ry * p.back[1] + rz * p.back[2])
  if (z <= 1e-4) return null
  const x = rx * p.right[0] + ry * p.right[1] + rz * p.right[2]
  const y = rx * p.up[0] + ry * p.up[1] + rz * p.up[2]
  return {
    x: p.principal.x + (x * p.focal) / z,
    y: p.principal.y - (y * p.focal) / z,
  }
}

/** 3D 视口右下角 2D 实时小预览的矩形（CSS 像素） */
export function pipPreviewRect(viewport: Size, docSize: Size, visible: boolean): { x: number; y: number; width: number; height: number } {
  if (!visible || viewport.width < 420 || viewport.height < 300) return { x: 0, y: 0, width: 0, height: 0 }
  const maxW = Math.min(240, Math.round(viewport.width * 0.24))
  const maxH = Math.min(180, Math.round(viewport.height * 0.24))
  const k = Math.min(maxW / Math.max(1, docSize.width), maxH / Math.max(1, docSize.height))
  const width = Math.max(60, Math.round(docSize.width * k))
  const height = Math.max(45, Math.round(docSize.height * k))
  const margin = 18
  return {
    x: viewport.width - width - margin,
    y: viewport.height - height - 74,
    width,
    height,
  }
}
