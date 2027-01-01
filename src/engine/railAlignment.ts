/**
 * 用原片上实测的窄影线约束梁柱深度。这里仅处理三维端点，不生成或平移阴影贴图。
 * 原光方向、支撑面、两条分离的梁及两侧明暗证据须同时可靠，才作校正。
 */
import { Vector3 } from 'three/webgpu'
import { clamp } from '@/algo/geometry'
import { robustLeastSquares } from '@/algo/linalg'
import type { Bar, PostView } from './sunPosts'

export interface Anchor {
  x: number
  rod: Bar
  supplemental?: boolean
}

export function railAlignment(rods: Bar[], view: PostView) {
  const { projection, gain, width, height, direction } = view.field
  if (projection.length !== width * height * 4 || gain.length !== projection.length) return
  // 标定过的柱脚落在同一平面。只有一排共线点时不能确定其法向。
  const pts = Float64Array.from(rods.flatMap((v) => v.base.toArray()))
  const fit = robustLeastSquares(pts, new Float64Array(rods.length).fill(-1), new Float64Array(rods.length).fill(1), 3)
  if (!fit) return
  const n = new Vector3().fromArray(fit.beta)
  const h = 1 / n.length()
  n.normalize()
  const lamp = new Vector3(...direction)
  const cosine = lamp.dot(n)
  if (!(n.y > 0.82 && cosine > 0.18 && Number.isFinite(h)) || rods.some((p) => Math.abs(p.base.dot(n) + h) > h * 0.08)) return
  const f = view.f * width / view.w

  function shadow(x: number, y: number) {
    if (!(x >= 0 && y >= 0 && x < width && y < height)) return NaN
    const i = 4 * (Math.floor(y) * width + Math.floor(x))
    if (projection[i + 1] < 75 || gain[i + 3] < 0.3) return NaN
    const a = projection[i + 2] / 127.5 - 1, b = projection[i + 3] / 127.5 - 1
    const z = 1 - Math.abs(a) - Math.abs(b)
    const nx = z >= 0 ? a : Math.sign(a) * (1 - Math.abs(b))
    const ny = z >= 0 ? b : Math.sign(b) * (1 - Math.abs(a))
    if (nx * n.x + ny * n.y + z * n.z < 0.86 * Math.sqrt(nx * nx + ny * ny + z * z)) return NaN
    return 1 - projection[i] / 255
  }

  const q = new Vector3(), p = new Vector3()
  function project(v: Vector3) {
    q.copy(v).addScaledVector(lamp, -(v.dot(n) + h) / cosine)
    return { x: width / 2 - f * q.x / q.z, y: height / 2 + f * q.y / q.z, d: -1 / q.z }
  }

  /** 中央比两侧都暗才是强支持。遇障碍、材质边界、广域阴影或视野外不加分。 */
  function contrast(from: Vector3, to: Vector3, radius: number) {
    const a = project(from), b = project(to)
    const len = Math.hypot(a.x - b.x, a.y - b.y)
    if (!(len >= 18 && a.d > 0 && b.d > 0)) return
    const dx = (a.y - b.y) / len, dy = (b.x - a.x) / len
    return (v: Vector3) => {
      const { x, y, d } = project(v)
      const r = clamp(1.92 * f * d * radius, 3, 19)
      const l = shadow(x + dx * r, y + dy * r), b = shadow(x - dx * r, y - dy * r)
      const vote = shadow(x, y) - 0.72 * Math.max(l, b) - 0.14 * (l + b)
      return Number.isFinite(vote) ? vote : 0
    }
  }

  /** 沿相机射线调整两端逆深度。预存每个截面的分数，组合搜索时无需反复采样原片。 */
  function offsets(bar: Bar) {
    const { base, tip } = bar
    const sample = contrast(base, tip, bar.radius)
    if (!sample) return
    const steps = 36, limit = 14, range = limit * 2 + 1
    const table = new Float32Array(steps * range), weights = new Float32Array(steps)
    const m = new Vector3()
    let baseline = 0
    for (let i = 0; i < steps; i++) {
      const u = (i + 0.5) / steps
      const t = u * base.z / (tip.z * (1 - u) + base.z * u)
      m.copy(base).lerp(tip, t)
      weights[i] = t
      for (let j = -limit; j <= limit; j++) {
        table[i * range + j + limit] = sample(p.copy(m).multiplyScalar(1 / (1 + j * 0.01)))
      }
      baseline += table[i * range + limit] / steps
    }
    let best = Math.max(0, baseline + 0.13)
    let result: [number, number] | undefined
    for (let a = -limit; a <= limit; a++) {
      for (let b = -limit; b <= limit; b++) {
        if (Math.abs(a - b) > 8) continue
        let sum = 0, hits = 0
        for (let i = 0; i < steps; i++) {
          const v = table[i * range + limit + Math.round(a + (b - a) * weights[i])]
          sum += v
          if (v > 0.36) hits++
        }
        const score = sum / steps - 0.0035 * (Math.abs(a) + Math.abs(b)) - 0.005 * Math.abs(a - b)
        if (hits < steps / 3 || sum < steps * 0.24 || score <= best) continue
        best = score
        result = [1 + 0.01 * a, 1 + 0.01 * b]
      }
    }
    return result
  }

  return (upper: Bar, lower: Bar, anchors: Anchor[]) => {
    const a = offsets(upper), b = offsets(lower)
    if (!a || !b) return
    // 在支撑面上取共同纵轴，按里程连接两根梁。每根柱最多移动相邻间距的 32%，
    // 不让周期结构匹配到同一道暗线。两端始终落在梁上，换光向也不会出现悬空接缝。
    const axis = upper.tip.clone().sub(upper.base).projectOnPlane(n).normalize()
    const line = (bar: Bar, shift: [number, number]) => {
      const base = bar.base.clone().divideScalar(shift[0]), tip = bar.tip.clone().divideScalar(shift[1])
      const delta = tip.clone().sub(base), len = delta.dot(axis), start = base.dot(axis)
      if (!(len > 0.1 && len > 0.88 * delta.length())) return
      return { base, tip, at: (x: number) => base.clone().addScaledVector(delta, clamp((x - start) / len, 0, 1)) }
    }
    const u = line(upper, a), d = line(lower, b)
    if (!u || !d) return
    anchors.sort((a, b) => a.x - b.x)
    const centers = anchors.map(({ rod }) => rod.tip.dot(axis) * 2 / (b[0] + b[1]))
    const moved: { base: Vector3, tip: Vector3 }[] = []
    for (let i = 0; i < anchors.length; i++) {
      const { rod, supplemental } = anchors[i]
      const x = centers[i]
      const gap = Math.min(i ? x - centers[i - 1] : Infinity, i + 1 < centers.length ? centers[i + 1] - x : Infinity)
      if (!(gap > 0)) return
      const limit = Math.min(gap * 0.32, -0.022 * rod.tip.z)
      let pos = x, best = 0, baseline = 0
      for (let j = -5; j <= 5; j++) {
        const t = x + limit * j / 5
        const from = u.at(t), to = d.at(t)
        const sample = contrast(from, to, rod.radius)
        if (!sample) continue
        let score = 0, hits = 0
        for (let k = 0; k < 24; k++) {
          const v = sample(p.copy(from).lerp(to, (k + 0.5) / 24))
          score += v / 24
          if (v > 0.36) hits++
        }
        score -= 0.018 * Math.abs(j)
        if (!j) baseline = score
        if (hits >= 8 && score > best) { best = score; pos = t }
      }
      if (best < Math.max(0.31, baseline + 0.09)) pos = x
      const tip = u.at(pos), base = d.at(pos)
      const down = base.clone().sub(tip)
      if (!(-down.dot(n) > 0.94 * down.length() && down.length() > 0.25 * h)) return
      if (!supplemental && rod.radius > 0.68 * upper.radius) {
        // 保留实测粗柱的落脚点约束，细杆止于下横梁。
        const foot = tip.clone().addScaledVector(down, -(n.dot(tip) + h) / n.dot(down))
        base.copy(rod.base).lerp(foot, Math.min(0.5, 3.5 * rod.radius / rod.base.distanceTo(foot)))
      }
      moved.push({ base, tip })
    }
    upper.base = u.base
    upper.tip = u.tip
    lower.base = d.base
    lower.tip = d.tip
    anchors.forEach(({ rod }, i) => Object.assign(rod, moved[i]))
  }
}
