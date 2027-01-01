import { describe, expect, it } from 'vitest'
import { angleBetween, normalize, rayToPixel } from '@/algo/camera'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import { fuse } from './fuse'
import type { Scene } from './scene'
import { estimateSunField } from './sunField'
import { fitCastSun } from './sunFit'

type Beam = 'none' | 'solid' | 'broken'
type Shadow = 'actual' | 'stripes' | 'diagonal' | 'detached' | 'broad' | 'leaves' | 'tiles' | 'random' | 'inconsistent'
interface Shot {
  width: number
  fovDeg: number
  shift: number
  tilt: number
  roll: number
  seed: number
  noise: number
  count: number
  side: number
  alongStreet: boolean
  angle: number
  slope: number
  prior: Vec3
}

const rad = Math.PI / 180
const floorTilt = 14 * rad
const ny = Math.cos(floorTilt), nz = Math.sin(floorTilt)
function random(seed: number) {
  return () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296)
}

/** 射线与圆柱求交得到解析深度，圆柱与太阳在地面的投影直接给出窄影。
 * 这两步都不调用待测模块。相机离地 1，支撑面为 n·P = -1。 */
function build(options: {
  side?: number; shift?: number; beam?: Beam; shadows?: Shadow; count?: number; shot?: Shot
} = {}) {
  const { shot, shadows = 'actual', beam = 'none' } = options
  const { side = 1, shift = 0.0001, count = 5 } = shot ?? options
  const { width = 320, fovDeg = 66, tilt = 14, roll = 0, angle = side === 1 ? 196 : -16, slope = 1 } = shot ?? {}
  const height = Math.round(width * 0.666)
  const f = focalLength(width, height, fovDeg)
  const st = Math.sin(tilt * rad), ct = Math.cos(tilt * rad)
  const sr = Math.sin(roll * rad), cr = Math.cos(roll * rad)
  const up: Vec3 = [ct * sr, ct * cr, st]
  const a = slope * Math.cos(angle * rad), b = slope * Math.sin(angle * rad)
  const sun = normalize([up[0] + a * cr - b * st * sr, up[1] - a * sr - b * st * cr, st + b * ct])
  const prior = normalize(shot?.prior ?? [-0.2 * side, 0.4, -0.88])
  const rng = random(shot?.seed ?? 0)
  const position = -0.88 * side
  const poles = Array.from({ length: count }, (_, i) => {
    if (!shot) return { x: position, z: -1.62 - 0.55 * i, height: 1, radius: 0.038 }
    const x = shot.alongStreet ? side * (0.84 + 0.15 * (rng() - 0.5)) : -0.95 + 1.9 * i / (count - 1)
    const z = shot.alongStreet ? -1.63 - 0.41 * i + 0.06 * (rng() - 0.5) : -3.3 + 0.2 * (rng() - 0.5)
    return { x, z, radius: 0.03 + rng() * 0.018, height: 0.78 + rng() * 0.48 }
  })
  const bar = (v: number) => beam !== 'none' && v <= -1.62 && v >= -3.82 && (beam !== 'broken' || Math.abs(v + 1.895) > 0.13)
  const scale = shot ? 0.95 / Math.max(0.9, st + height / (2 * f) + Math.abs(sr) * width / (2 * f)) : 1
  const n = width * height
  const depth = new Float32Array(n), confidence = new Float32Array(n)
  const scene: Scene = {
    width, height, fovDeg, depth, confidence, sky: new Float32Array(n), skyCore: new Uint8Array(n),
    normal: new Float32Array(3 * n), linear: new Float32Array(3 * n), luma: new Float32Array(n), clipped: new Uint8Array(n),
  }
  const projection = new Uint8Array(4 * n), gain = new Float32Array(4 * n)
  const pixels: number[] = []
  for (let i = 0; i < n; i++) {
    const rx = (i % width + 0.5 - width / 2) / f
    const ry = (height / 2 - (i / width | 0) - 0.5) / f
    const x = cr * rx - sr * ry, z = -st * sr * rx - st * cr * ry - ct, g = up[0] * rx + up[1] * ry - st
    const floor = -g
    let d = Math.max(floor, 0.02)
    const aa = x * x + z * z
    for (const p of poles) {
      const t = x * p.x + z * p.z
      const disc = t * t - aa * (p.x ** 2 + p.z ** 2 - p.radius ** 2)
      if (disc < 0 || t <= 0) continue
      const distance = (t - Math.sqrt(disc)) / aa
      const above = 1 + g * distance
      if (above >= 0 && above <= p.height) d = Math.max(d, 1 / distance)
    }
    if (beam !== 'none') {
      const t = x * position, rr = x * x + g * g
      const disc = t * t - rr * (position ** 2 - 0.035 ** 2)
      if (disc >= 0 && t > 0) {
        const distance = (t - Math.sqrt(disc)) / rr
        if (bar(z * distance)) d = Math.max(d, 1 / distance)
      }
    }
    depth[i] = Math.max(0, d * scale - shift + (shot?.noise ?? 0) * (rng() + rng() - 1) * d)
    if (!depth[i] || (d === 0.02 && floor < 0.02)) {
      scene.sky[i] = 1
      continue
    }
    confidence[i] = 1
    if (d > floor) continue
    const u = x / floor, v = z / floor
    let occ = Number(Math.abs(u + a - position) < 0.035 && bar(v + b))
    for (let j = 0; j < poles.length; j++) {
      const p = poles[j]
      const du = p.x - u, dv = p.z - v
      const factor = shadows === 'inconsistent' ? [0.36, 1.48, 0.6, 1.85, 0.9, 0.42, 1.25][j] : 1
      const along = Math.min(p.height * factor, Math.max(0, (du * a + dv * b) / (slope * slope)))
      const gap = Math.sqrt((du - a * along) ** 2 + (dv - b * along) ** 2) - p.radius
      occ = Math.max(occ, Math.min(1, 0.5 - gap / 0.012))
    }
    if (shadows === 'stripes') occ = Number(Math.sin(17 * v) > 0.68)
    if (shadows === 'diagonal') occ = Number(Math.sin(15 * (a * v - b * u) / slope) > 0.62)
    if (shadows === 'detached' && poles.some((p) => Math.hypot(p.x - u, p.z - v) < 0.36)) occ = 0
    if (shadows === 'broad') occ = Number(u < 0)
    if (shadows === 'tiles') occ = Number((Math.floor(u * 4) + Math.floor(v * 4)) % 2 !== 0)
    if (shadows === 'leaves') occ = Number(Math.sin(14 * u + rng() * 0.02) + 0.9 * Math.cos(26 * v + 3 * u) + Math.sin(v * 11 - 6 * u) > 0)
    if (shadows === 'random') occ = Number(rng() < 0.3)
    scene.normal.set(up, 3 * i)
    pixels.push(i)
    projection[4 * i] = Math.round(255 * (1 - occ))
    projection[4 * i + 1] = 255
    gain[4 * i + 3] = 1
  }
  const solved = [{ region: { pixels: Int32Array.from(pixels), normal: up }, gap: 2.5, weight: pixels.length }]
  return { scene, shift, sun, prior, solved, projection, gain, solve: () => fitCastSun(scene, solved, gain, projection, prior, shift) }
}

function benchmarkShots(validation: boolean): Shot[] {
  const rng = random(validation ? 20270428 : 20270111)
  return Array.from({ length: validation ? 640 : 320 }, (_, i) => {
    const alongStreet = i % 2 === 0, side = i % 4 < 2 ? 1 : -1
    const angle = (alongStreet ? 192 : 275) + (rng() - 0.5) * 88
    const theta = (angle + rng() * 118 - 59) * rad
    const roll = (rng() - 0.5) * 14, tilt = 10 + rng() * 12, length = 0.45 + rng() * 1.72
    const prior: Vec3 = [Number((-side * Math.cos(theta) * length).toFixed(5)), 1, Number((Math.sin(theta) * length).toFixed(5))]
    return {
      seed: (validation ? 73352 : 54780) + i, count: 4 + i % 4, angle: side > 0 ? 180 - angle : angle, slope: 0.48 + 1.57 * rng(),
      fovDeg: 55 + rng() * 21, width: [384, 448, 512][i % 3], roll, tilt, side, prior, alongStreet,
      noise: [0, 0.006, 0.012, 0.02, 0.025][i % 5], shift: i % 3 ? 0.0001 : 0.1,
    }
  })
}

describe('多条有实物对应的影线校准主光', () => {
  it.each([1, -1])('从大偏差恢复，镜像与伪深度平移保持一致，侧别 %d', (side) => {
    const test = build({ side, shift: side === 1 ? 0.0001 : 0.1 })
    const before = test.projection.slice()
    const result = test.solve()!
    expect(angleBetween(test.prior, test.sun)).toBeGreaterThan(Math.PI / 4)
    expect(angleBetween(result.direction, test.sun)).toBeLessThan(4 * Math.PI / 180)
    expect(test.projection.every((v, i) => v === before[i])).toBe(true)
    expect(result.posts.length).toBeGreaterThanOrEqual(3)
    for (const p of result.posts) {
      expect(p.kind).toBeUndefined()
      expect(p.confidence).toBeGreaterThanOrEqual(0.7)
      expect(p.radius).toBeGreaterThan(0.015)
      expect(p.radius).toBeLessThan(0.06)
      expect(p.base[1] * ny + p.base[2] * nz).toBeCloseTo(-1, 4)
      expect(p.tip[1] * ny + p.tip[2] * nz).toBeCloseTo(0, 1)
    }
  })

  it('实测连续横梁可投影，断开的缺口不自动连接', () => {
    const beams = (beam: Beam) => build({ beam }).solve()!.posts.filter((p) => p.kind === 'beam')
    const full = beams('solid'), broken = beams('broken')
    expect(full.length).toBeGreaterThan(0)
    expect(broken.length).toBeLessThan(full.length)
    const crossesGap = (p: (typeof full)[number]) => {
      const v = (q: Vec3) => q[2] * ny - q[1] * nz
      return (v(p.base) + 1.895) * (v(p.tip) + 1.895) < 0
    }
    expect(full.some(crossesGap)).toBe(true)
    expect(broken.some(crossesGap)).toBe(false)
  })

  it.each(['stripes', 'detached', 'broad'] as const)('地面有 %s 干扰时不强改光向', (shadows) => {
    expect(build({ shadows }).solve()).toBeUndefined()
  })

  it('地砖斜纹、断续树影和互相冲突的影长曾在多个柱脚附近产生伪匹配', () => {
    const cases = benchmarkShots(false)
    expect(build({ shot: cases[68], shadows: 'diagonal' }).solve()).toBeUndefined()
    expect(build({ shot: cases[230], shadows: 'leaves' }).solve()).toBeUndefined()
    expect(build({ shot: cases[18], shadows: 'inconsistent' }).solve()).toBeUndefined()
  })

  it('单柱或双柱无充分约束，未知区域和不可信平面不投票', () => {
    expect(build({ count: 2 }).solve()).toBeUndefined()
    const data = build()
    data.gain.fill(0)
    expect(data.solve()).toBeUndefined()
    const uncertain = build()
    uncertain.solved[0].region.normal = [0, 0, 1]
    expect(uncertain.solve()).toBeUndefined()
  })

  it('从场景颜色自动识别地面及窄影，画内太阳候选仍以实测位置为准', () => {
    const { scene, shift, prior, sun, projection, gain } = build()
    for (let i = 0; i < scene.depth.length; i++) {
      const floor = gain[4 * i + 3] > 0
      const lit = projection[4 * i] / 255
      if (!floor) scene.normal[3 * i + 2] = 1
      const r = floor ? 0.08 + 0.67 * lit : 0.1
      const g = floor ? 0.095 + 0.55 * lit : 0.1
      const b = floor ? 0.12 + 0.37 * lit : 0.1
      scene.linear.set([r, g, b], 3 * i)
      scene.luma[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const pt = rayToPixel(prior, scene, scene.fovDeg)!
    const analyze = (confidence: number, color: Vec3, shading = true) => fuse({
      scene, contour: null, skyGradient: null, contrast: 9,
      sky: { fraction: 0.2, variation: 0.45, luma: 0.5, color: [0.6, 0.8, 1] },
      visible: [{ x: pt.x, y: Math.max(3, pt.y), radius: 3, inSky: true, depth: 0, confidence, color }],
      shading: shading ? {
        sh: new Float64Array(27), direction: prior, color: [1, 0.95, 0.88],
        confidence: 0.7, directionality: 0.8, samples: 5000,
        fitLight: () => ({ intensity: 0.8, ambient: [0.2, 0.2, 0.2] }),
      } : null,
    })
    const blue: Vec3 = [0.62, 0.84, 1]
    const cloud = analyze(0.56, blue)
    expect(cloud.candidates[0].weakSkySpot).toBe(true)
    const field = estimateSunField(scene, cloud, undefined, shift)!
    expect(angleBetween(field.direction, sun)).toBeLessThan(5 * rad)
    expect(field.posts!.length).toBeGreaterThanOrEqual(3)
    for (const fused of [analyze(0.85, blue), analyze(0.56, [1, 0.91, 0.74]), analyze(0.56, blue, false)]) {
      expect(fused.candidates[0].weakSkySpot).toBeFalsy()
      const visible = estimateSunField(scene, fused, undefined, shift)!
      expect(visible.direction).toEqual(fused.candidates[0].direction)
      expect(visible.posts).toBeUndefined()
    }
  })
})

// 大规模扫描显式启用，常规开发只跑上面的短例。原始结果及复测方法见 docs/relighting/sun-fit.md。
const sweep = import.meta.env.VITE_SUN_FIT_SWEEP
if (sweep === '1' || sweep === 'dev') {
  it('统计校准率、三维光向误差及各类干扰的误接受次数', () => {
    const shots = benchmarkShots(sweep === '1')
    const modes: Shadow[] = ['actual', 'stripes', 'diagonal', 'leaves', 'tiles', 'random', 'detached', 'inconsistent']
    const quantile = (x: number[], q: number) => x.sort((a, b) => a - b)[Math.floor(q * x.length)]
    for (const shadows of modes) {
      const before: number[] = [], after: number[] = [], time: number[] = []
      const allBefore: number[] = [], allAfter: number[] = []
      for (const shot of shots) {
        const data = build({ shot, shadows })
        const start = performance.now()
        const result = data.solve()
        time.push(performance.now() - start)
        const oldError = angleBetween(data.prior, data.sun) / rad
        const error = result ? angleBetween(result.direction, data.sun) / rad : oldError
        allBefore.push(oldError)
        allAfter.push(error)
        if (!result) continue
        before.push(oldError)
        after.push(error)
      }
      console.log(shadows, {
        accepted: after.length, total: shots.length, medianMs: quantile(time, 0.5), p90Ms: quantile(time, 0.9),
        ...(shadows === 'actual' && {
          priorMedian: quantile(before, 0.5), median: quantile(after, 0.5), p90: quantile(after, 0.9),
          maximum: Math.max(...after), allPrior: quantile(allBefore, 0.5), allMedian: quantile(allAfter, 0.5),
          allPriorP90: quantile(allBefore, 0.9), allP90: quantile(allAfter, 0.9),
        }),
      })
      if (shadows === 'actual') {
        expect(after.length).toBeGreaterThan(shots.length / 2)
        expect(quantile(after, 0.9)).toBeLessThan(5)
        expect(quantile(allAfter, 0.5)).toBeLessThan(quantile(allBefore, 0.5))
      } else expect(after.length).toBeLessThan(shots.length / 100)
    }
  }, 600_000)
}
