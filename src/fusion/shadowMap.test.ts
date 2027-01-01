import { describe, expect, it } from 'vitest'
import type { Vec3 } from '@/algo/sh'
import { boxSegment, extrudeCorners, lightUV, occupancyCorners, penumbraRadius, shadowMapParams, texelRay, uprightCorners } from './shadowMap'

const size = { width: 1000, height: 800 }
const focal = 900
// 立在 5 米外的人物：画面上 300–700 × 200–700，距离 4.8–5.4 米
const corners = occupancyCorners([300, 200, 700, 700], size, focal, 4.8, 5.4)
const inside = (uvs: number) => uvs >= 0 && uvs <= 1

describe('shadow map', () => {
  it.each([-0.22, 0, 0.44, 0.76, 1.03])('透视投影的立柱可以恢复原高度和脚点，俯角 %f', (pitch) => {
    const roll = 0.18
    const up: Vec3 = [Math.sin(roll) * Math.cos(pitch), Math.cos(roll) * Math.cos(pitch), Math.sin(pitch)]
    const foot: Vec3 = [0.25, -1.05, -4.6]
    const top: Vec3 = [foot[0] + 1.74 * up[0], foot[1] + 1.74 * up[1], foot[2] + 1.74 * up[2]]
    // 独立的正向投影。压到与脚点相同的深度再交给校正函数。
    const flat: Vec3 = [top[0] * foot[2] / top[2], top[1] * foot[2] / top[2], foot[2]]
    const floor = foot[0] * up[0] + foot[1] * up[1] + foot[2] * up[2]
    const { points, tilt } = uprightCorners([foot, flat], up, floor, -foot[2])
    expect(tilt).toBeCloseTo(up[2], 10)
    for (let k = 0; k < 3; k++) {
      expect(points[0][k]).toBeCloseTo(foot[k], 10)
      expect(points[1][k]).toBeCloseTo(top[k], 10)
    }
  })

  it('水平拍摄时保留原有立绘厚度与包围盒', () => {
    const { tilt, points } = uprightCorners(corners, [0, 1, 0], -1.4, 5)
    expect(tilt).toBe(0)
    expect(points).toEqual(corners)
  })

  it('极端俯视、横滚和画外裁切共用有界斜率，仍保持画面坐标和前后深度次序', () => {
    const up: Vec3 = [0.12, 0.2, Math.sqrt(1 - 0.12 ** 2 - 0.2 ** 2)]
    const box = occupancyCorners([-580, -300, 975, 1410], size, 510, 3.7, 4.2)
    const floor = -4.3
    const planeZ = 4
    const { tilt, points } = uprightCorners(box, up, floor, planeZ)
    expect(tilt).toBeGreaterThan(0)
    expect(tilt).toBeLessThan(up[2])
    points.forEach((p, i) => {
      const q = box[i]
      const depth = planeZ - p[2] + q[2]
      const height = (p[0] * up[0] + p[1] * up[1] + p[2] * up[2]) * depth / -p[2] - floor
      expect(depth).toBeCloseTo(planeZ - height * tilt, 9)
      expect(Math.abs(p[2] / q[2] - 1)).toBeLessThanOrEqual(2 / 3 + 1e-8)
      expect(p[0] / p[2]).toBeCloseTo(q[0] / q[2], 9)
      expect(p[1] / p[2]).toBeCloseTo(q[1] / q[2], 9)
      if (i >= 4) expect(p[2] - points[i - 4][2]).toBeCloseTo(-0.5, 9)
    })
  })

  it('covers every corner of the occupied box for ortho and perspective projections', () => {
    const sun = shadowMapParams({ projection: 'ortho', vector: [0.5, 0.6, -0.62] }, corners)!
    const lamp = shadowMapParams({ projection: 'perspective', vector: [3, 2, -2] }, corners)!
    expect(sun.projection).toBe('ortho')
    expect(sun.coneCos).toBe(-1)
    expect(lamp.projection).toBe('perspective')
    expect(lamp.coneCos).toBe(-1)
    for (const p of [sun, lamp])
      for (const c of corners) {
        const [u, v, s] = lightUV(p, c)
        expect(inside(u) && inside(v) && inside(s)).toBe(true)
      }
  })

  it('aligns perspective shadow map along spotlight cone axis and stores coneCos', () => {
    const spotDir: Vec3 = [-0.5, -0.4, -0.768]
    const outerAngle = (38 * Math.PI) / 180
    const spot = shadowMapParams({ projection: 'perspective', vector: [2, 2, -1.5], direction: spotDir, outerAngle }, corners)!
    expect(spot.projection).toBe('perspective')
    expect(spot.coneCos).toBeCloseTo(Math.cos(outerAngle), 6)
    for (const c of corners) {
      const [u, v, s] = lightUV(spot, c)
      expect(inside(u) && inside(v) && inside(s)).toBe(true)
    }
  })

  it('keeps true spotlight coneDir when forward falls back to box center so in-cone receivers are not clipped', () => {
    // 复现审查用例：外锥角 10°，灯在 [0, 1, -4] 瞄准脚部 [0, 0, -5]；包围盒包含头顶，导致投影轴 forward 回退到包围盒中心
    const lightPos: Vec3 = [0, 1, -4]
    const feet: Vec3 = [0, 0, -5]
    const rawDir: Vec3 = [feet[0] - lightPos[0], feet[1] - lightPos[1], feet[2] - lightPos[2]]
    const len = Math.hypot(...rawDir)
    const spotDir: Vec3 = [rawDir[0] / len, rawDir[1] / len, rawDir[2] / len]
    const outerAngle = (10 * Math.PI) / 180
    // 包围盒从脚部 y=0 延伸到头顶 y=2.2，使头顶角点相对 spotDir 偏角过大而触发 forward 回退
    const tallCorners: Vec3[] = [
      [-0.3, 0, -5.1],
      [0.3, 0, -5.1],
      [-0.3, 2.2, -5.1],
      [0.3, 2.2, -5.1],
      [-0.3, 0, -4.9],
      [0.3, 0, -4.9],
      [-0.3, 2.2, -4.9],
      [0.3, 2.2, -4.9],
    ]
    const params = shadowMapParams({ projection: 'perspective', vector: lightPos, direction: spotDir, outerAngle }, tallCorners)!
    expect(params).not.toBeNull()
    // 确认 forward 确实发生了回退（与真实光锥轴不同）
    const forwardDotSpot = params.forward[0] * spotDir[0] + params.forward[1] * spotDir[1] + params.forward[2] * spotDir[2]
    expect(forwardDotSpot).toBeLessThan(params.coneCos)
    // 但用于光锥裁剪的 coneDir 仍为真实聚光灯方向，脚部在光锥轴上不会被裁掉
    expect(params.coneDir[0]).toBeCloseTo(spotDir[0], 6)
    expect(params.coneDir[1]).toBeCloseTo(spotDir[1], 6)
    expect(params.coneDir[2]).toBeCloseTo(spotDir[2], 6)
    const feetCos = spotDir[0] * params.coneDir[0] + spotDir[1] * params.coneDir[1] + spotDir[2] * params.coneDir[2]
    expect(feetCos).toBeGreaterThan(params.coneCos)
  })

  it('maps texel rays back onto their own texel', () => {
    for (const light of [
      { projection: 'ortho' as const, vector: [0, 0.7, 0.71] as Vec3 },
      { projection: 'perspective' as const, vector: [-2, 3, -1] as Vec3 },
    ]) {
      const p = shadowMapParams(light, corners)!
      const { origin, dir } = texelRay(p, 0.3, 0.6)
      const [t0, t1] = boxSegment(origin, dir, p.boxMin, p.boxMax)
      expect(t1).toBeGreaterThan(t0)
      const t = (t0 + t1) / 2
      const x: Vec3 = [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t]
      const [u, v, s] = lightUV(p, x)
      expect(u).toBeCloseTo(0.3, 6)
      expect(v).toBeCloseTo(0.6, 6)
      // 沿光线的参数就是 s
      expect(s * p.range[1] + p.range[0]).toBeCloseTo(t, 6)
    }
  })

  it('sees a camera-facing slab edge-on under side light', () => {
    // 正面来光时，贴图平面上的范围是人物的宽和高；侧光时宽度只剩厚度
    const front = shadowMapParams({ projection: 'ortho', vector: [0, 0, 1] }, occupancyCorners([480, 200, 520, 700], size, focal, 5, 5.3))!
    const side = shadowMapParams({ projection: 'ortho', vector: [1, 0, 0] }, occupancyCorners([480, 200, 520, 700], size, focal, 5, 5.3))!
    const width = (p: NonNullable<typeof front>, c: Vec3[]) => {
      const us = c.map((x) => lightUV(p, x)[0] * p.rect[2])
      return Math.max(...us) - Math.min(...us)
    }
    const slab = occupancyCorners([480, 200, 520, 700], size, focal, 5, 5.3)
    expect(width(side, slab)).toBeGreaterThan(0.28)
    expect(width(side, slab)).toBeLessThan(0.36)
    expect(width(front, slab)).toBeLessThan(0.3)
  })

  it('extrudes the body horizontally, away from the camera', () => {
    // 相机略向下看：地面法线不是 y 轴。向后延伸后离地高度不变，水平方向远了 body
    const up: Vec3 = [0, Math.cos(0.2), Math.sin(0.2)]
    const all = extrudeCorners(corners, up, 0.3)
    expect(all).toHaveLength(16)
    const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    const flat = (c: Vec3): Vec3 => c.map((x, k) => x - dot(c, up) * up[k]) as Vec3
    corners.forEach((c, i) => {
      const back = all[8 + i]
      expect(dot(back, up)).toBeCloseTo(dot(c, up), 9)
      expect(Math.hypot(...flat(back)) - Math.hypot(...flat(c))).toBeCloseTo(0.3, 9)
    })
  })

  it('refuses a perspective light inside the occupied box', () => {
    expect(shadowMapParams({ projection: 'perspective', vector: [0, 0, -5] }, corners)).toBeNull()
  })

  it('widens the penumbra with the distance to the blocker', () => {
    const p = shadowMapParams({ projection: 'ortho', vector: [0.3, 0.8, 0.5] }, corners)!
    expect(penumbraRadius(p, 5, 5, 0.1)).toBe(0)
    expect(penumbraRadius(p, 6, 5, 0.1)).toBeGreaterThan(penumbraRadius(p, 5.5, 5, 0.1))
    expect(penumbraRadius(p, 4, 5, 0.1)).toBe(0)
  })

  it('leaves a transparent border for broad penumbras without moving the light-space centre', () => {
    for (const input of [
      { projection: 'ortho' as const, vector: [0, 0.7, 0.71] as Vec3 },
      { projection: 'perspective' as const, vector: [-2, 3, -1] as Vec3 },
    ]) {
      const sharp = shadowMapParams(input, corners, 0.01)!
      const soft = shadowMapParams(input, corners, 0.18)!
      expect(soft.rect[2]).toBeGreaterThan(sharp.rect[2])
      expect(soft.range).toEqual(sharp.range)
      for (const axis of [0, 1]) {
        expect(soft.rect[axis] + soft.rect[2] / 2).toBeCloseTo(sharp.rect[axis] + sharp.rect[2] / 2, 8)
      }
      for (const corner of corners) {
        const [u, v] = lightUV(soft, corner)
        expect(Math.min(u, v, 1 - u, 1 - v)).toBeGreaterThan(0.15)
      }
    }
  })
})
