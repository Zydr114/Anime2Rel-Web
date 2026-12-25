/** 3D 视图中拖动光源与人物的纯向量几何工具（世界坐标，+Y 为上）。 */
import type { Vec3 } from '@/algo/sh'
import type { Ray3 } from './space'

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]
const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0]
}

/** 视线与球面的交点相对球心的单位方向（用于 3D 拖动方向光/太阳）。 */
export function sphereDirection(ray: Ray3, center: Vec3, radius: number, near: boolean): Vec3 {
  const oc = add(ray.origin, center, -1)
  const b = dot(oc, ray.dir)
  const disc = b * b - (dot(oc, oc) - radius * radius)
  if (disc < 0) return unit(add(add(ray.origin, ray.dir, Math.max(0, -b)), center, -1))
  const s = Math.sqrt(disc)
  const t = near && -b - s > 0 ? -b - s : -b + s
  return unit(add(oc, ray.dir, t))
}

/** 视线与过 point、法线为 normal 的平面的交点。 */
export function planeHit(ray: Ray3, point: Vec3, normal: Vec3): Vec3 | null {
  const denom = dot(ray.dir, normal)
  if (Math.abs(denom) < 1e-8) return null
  const t = dot(add(point, ray.origin, -1), normal) / denom
  return t > 0 ? add(ray.origin, ray.dir, t) : null
}

/** 将世界方向吸附到 step（弧度）的整数倍。 */
export function snapDirection(d: Vec3, step: number): Vec3 {
  const snap = (v: number) => Math.round(v / step) * step
  const azimuth = snap(Math.atan2(d[0], d[2]))
  const elevation = snap(Math.asin(Math.max(-1, Math.min(1, d[1]))))
  const c = Math.cos(elevation)
  return [c * Math.sin(azimuth), Math.sin(elevation), c * Math.cos(azimuth)]
}
