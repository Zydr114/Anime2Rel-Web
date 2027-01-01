/** 只在标定器已经看见连续横梁的结构内恢复细杆，不按固定间距复制。 */
import { Vector3 } from 'three/webgpu'
import { clamp } from '@/algo/geometry'
import { robustLeastSquares } from '@/algo/linalg'
import { railAlignment, type Anchor } from './railAlignment'
import type { Bar, PostView } from './sunPosts'

function quantile(values: number[], q = 0.5) {
  return values.slice().sort((a, b) => a - b)[Math.floor(values.length * q)]
}

/** 横梁边缘的 y 和逆深度都随横坐标线性变化。优先选可辨上下两面的截面估计粗细。 */
function profile(group: Bar[], view: PostView) {
  const { w, h, f, inverse, project, point } = view
  const left = project(group[0].base), right = project(group[group.length - 1].tip)
  const radius = group.reduce((sum, b) => sum + b.radius, 0) / group.length
  const span = right.x - left.x
  const start = Math.floor(left.x), end = Math.floor(right.x), count = end - start + 1
  if (span < 18 || start < 0 || end >= w) return
  const rows = new Float64Array(count * 2), inv = new Float64Array(count), edge = new Float64Array(count)
  const weight = new Float64Array(count), top = new Float64Array(count)
  const widths: number[] = []
  let hits = 0, edges = 0
  for (let x = start; x <= end; x++) {
    const i = x - start, t = (x + 0.5 - left.x) / span
    const y = Math.floor(left.y + t * (right.y - left.y)), d = left.d + t * (right.d - left.d)
    const r = f * radius * d
    if (y < 2 * r + 4 || y > h - 2 * r - 4) continue
    const z = inverse(x, y)
    if (Math.abs(z / d - 1) > 0.13) continue
    rows[2 * i] = 1
    rows[2 * i + 1] = t
    inv[i] = z
    weight[i] = 1
    hits++
    let lo = y, hi = y
    while (lo > y - 1.85 * r && inverse(x, lo - 1) > 0.86 * z) lo--
    while (hi < y + 1.85 * r && inverse(x, hi + 1) > 0.86 * z) hi++
    if (lo <= y - 1.85 * r || inverse(x, lo - 3) > 0.82 * z) continue
    top[i] = 1
    edges++
    edge[i] = lo
    if (hi < y + 1.85 * r && inverse(x, hi + 3) < 0.82 * z) widths.push((hi + 1 - lo) / (2 * f * z))
  }
  if (hits < count * 0.82 || edges < count * 0.44 || widths.length < count * 0.12) return
  const fit = robustLeastSquares(rows, inv, weight, 2, { iterations: 3 })
  const line = robustLeastSquares(rows, edge, top, 2, { iterations: 3 })
  const rad = quantile(widths)
  if (!fit || !line || rad < 0.56 * radius || rad > 1.6 * radius) return
  const d = (x: number) => fit.beta[0] + fit.beta[1] * (x - left.x) / span
  const y = (x: number) => line.beta[0] + line.beta[1] * (x - left.x) / span + f * d(x) * rad
  const at = (x: number) => point(x, y(x), d(x))

  // 沿观测到的连通边缘跟踪，连续缺失 3 列就停止。逐段重估斜率，降低远端外推误差。
  function extend(anchor: number, sign: number) {
    let gap = 0, last = anchor, strokes = 0, length = 0
    for (let i = 1; i < Math.min(w * 0.12, span * 0.65); i++) {
      const x = anchor + sign * i
      if (x < 0.5 || x > w - 0.5 || x < left.x - 1.5 * span || x > right.x + 1.5 * span) break
      const z = d(x), r = f * rad * z, v = y(x)
      if (z < d(anchor) * 0.52 || z > d(anchor) * 1.62 || r < 2 || v < 2 * r + 3 || v >= h - 2 * r - 3) break
      if (Math.abs(inverse(x, v) / z - 1) > 0.105) {
        if (++gap > 2) break
        continue
      }
      if (inverse(x, v - Math.ceil(r * 1.2) - 2) < 0.84 * z || inverse(x, v + Math.ceil(r * 1.35) + 3) < 0.84 * z) strokes++
      length++
      gap = 0
      if (strokes >= 0.32 * length) last = x
    }
    return last
  }
  let lo = left.x, hi = right.x
  for (let k = 0; k < 9; k++) {
    const a = extend(lo, -1), b = extend(hi, 1)
    if (a === lo && b === hi) break
    const start = Math.ceil(a), n = Math.floor(b) - start + 1
    const row = new Float64Array(2 * n), value = new Float64Array(n), weights = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const x = start + i + 0.5, z = inverse(x, y(x))
      if (Math.abs(z / d(x) - 1) > 0.11) continue
      row[i * 2] = 1
      row[i * 2 + 1] = (x - left.x) / span
      value[i] = z
      weights[i] = 1
    }
    const refit = robustLeastSquares(row, value, weights, 2, { iterations: 3 })
    if (!refit) break
    const proposed = (x: number) => refit.beta[0] + refit.beta[1] * (x - left.x) / span
    if (Math.max(Math.abs(proposed(a) / d(a) - 1), Math.abs(proposed(b) / d(b) - 1)) > 0.12) break
    lo = a
    hi = b
    fit.beta.set(refit.beta)
  }
  // 近乎正视的梁测到的是前表皮。两端都比已标定轴心近约一个半径时，
  // 将截面中心放回表皮之后，避免新光从侧面照射时整根杆偏到一边。
  const l = 1 / d(left.x), r = 1 / d(right.x)
  const dl = (1 / left.d - l) / rad, dr = (1 / right.d - r) / rad
  if (Math.abs(l - r) < 0.2 * Math.min(l, r) && Math.min(dl, dr) > 0.25 && Math.max(dl, dr) < 1.75) {
    fit.beta[0] = 1 / (l + rad)
    fit.beta[1] = 1 / (r + rad) - fit.beta[0]
  }
  return { at, d, y, rad, lo, hi, left, right }
}

const K = 60

/** 只使用通过柱影验证的杆芯颜色。材质离散或与缝隙背景接近时，完全退回深度截面。 */
function material(view: PostView, anchors: Anchor[], samples: Int32Array, depth: Uint8Array, width: number, x0: number) {
  const { field } = view
  const c = field.guide
  if (c.length !== 4 * field.width * field.height) return
  const red: number[] = [], blue: number[] = []
  for (const { x } of anchors) {
    for (let j = 6; j < 42; j += 2) {
      const i = samples[j * width + clamp(Math.floor(x - x0), 0, width - 1)]
      if (i < 0) continue
      red.push(c[i] - c[i + 1])
      blue.push(c[i + 2] - c[i + 1])
    }
  }
  if (red.length < 18) return
  const u = quantile(red), v = quantile(blue)
  const spread = quantile(red.map((r, i) => Math.hypot(r - u, blue[i] - v)), 0.7)
  if (!(spread < 0.85)) return
  const limit = Math.max(0.46, 1.55 * spread) ** 2
  let n = 0, hits = 0
  const color = new Uint8Array(depth.length)
  for (let j = 0; j < samples.length; j++) {
    const i = samples[j]
    if (i < 0) continue
    const r = c[i] - c[i + 1] - u, b = c[i + 2] - c[i + 1] - v
    if (r * r + b * b < limit) color[j] = 1
    if (j >= width * 5 && j < width * 42 && !depth[j]) {
      n++
      hits += color[j]
    }
  }
  if (n > width * 2 && hits < 0.24 * n) return color
}

/** 在竖直剖面内寻找横向连续、上下有留白的下梁，防止把整片墙或地面误作第二道梁。 */
function lowerBeam(depth: Uint8Array, color: Uint8Array | undefined, w: number, gap: number) {
  let best = 0, lower = 0
  const solid = new Uint8Array(K + 1)
  const step = w * gap
  for (let j = 37; j <= K - gap; j++) {
    let covered = 0, both = 0, above = 0, chroma = 0, contrast = 0
    for (let i = j * w; i < (j + 1) * w; i++) {
      if (!depth[i]) continue
      covered++
      if (color?.[i]) {
        chroma++
        if (!color[i - step] && !color[i + step]) contrast++
      }
      if (!depth[i - step]) {
        above++
        if (!depth[i + step]) both++
      }
    }
    const score = covered + both * 0.55 + above * 0.3 + 0.55 * chroma + 0.38 * contrast
    if (covered > 0.87 * w) solid[j] = 1
    if (score > best && covered > 0.87 * w && ((above > 0.28 * w && both > 0.045 * w) || (chroma > 0.56 * w && contrast > 0.26 * w))) {
      best = score
      lower = j
    }
  }
  // 只有深度可用时，评分峰值往往落在上边缘。取同一连续截面的中线。
  if (!color && lower) {
    let lo = lower, hi = lower
    while (lo > lower - gap && solid[lo - 1]) lo--
    while (hi < lower + gap && solid[hi + 1]) hi++
    if (hi - lo <= gap) return Math.round((lo + hi) / 2)
  }
  return lower
}

function sections(mask: Uint8Array | undefined, radii: Float32Array, last: number) {
  const w = radii.length
  const body = new Uint8Array(w), peak = new Uint8Array(w)
  if (mask) for (let j = 5; j <= last; j++) {
    const row = j * w
    for (let i = 0; i < w;) {
      if (!mask[row + i]) { i++; continue }
      let end = i + 1
      while (end < w && mask[row + end]) end++
      const width = end - i, r = radii[Math.floor((i + end) * 0.5)]
      const narrow = i > 0 && end < w && width >= Math.max(2, 0.31 * r) && width < r * 3.3
      for (let k = i; k < end; k++) {
        body[k]++
        if (narrow) peak[k]++
      }
      i = end
    }
  }
  return { body, peak }
}

/** 上梁出了画面，下梁的端点可能仍在图内。沿工件每半径检查实测深度，延续至最近可见边缘。 */
function observedEnd(bar: Bar, edge: -1 | 1, view: PostView) {
  const start = edge === -1 ? bar.base : bar.tip
  const axis = bar.tip.clone().sub(bar.base).normalize().multiplyScalar(edge)
  const point = new Vector3()
  let open = 0, last = 0
  for (let i = 1; i <= 12; i++) {
    const { x, y, d } = view.project(point.copy(start).addScaledVector(axis, bar.radius * i * 0.5))
    if (x < 0 || x >= view.w || y < 0 || y >= view.h || Math.abs(view.inverse(x, y) / d - 1) >= 0.1) break
    const r = 2 * view.f * d * bar.radius
    if (Math.min(view.inverse(x, y - r), view.inverse(x, y + r)) < 0.84 * d) open++
    if (open >= 0.45 * i) last = i
  }
  return last * bar.radius * 0.5
}

export function recoverRails(rods: Bar[], beams: Bar[], view: PostView, replace: (b: Bar) => void) {
  const { w, h, f, field, inverse, project } = view
  const groups: Bar[][] = []
  for (const bar of beams.sort((a, b) => project(a.base).x - project(b.base).x)) {
    const last = groups.at(-1), joint = last?.at(-1)
    if (last && joint && joint.tip.distanceTo(bar.base) < 2 * Math.max(bar.radius, joint.radius)) last.push(bar)
    else groups.push([bar])
  }
  const align = railAlignment(rods, view)
  const result = [...rods]
  for (const group of groups) {
    const run = profile(group, view)
    if (!run) {
      group.forEach(replace)
      result.push(...group)
      continue
    }
    const { at, d, y, rad, lo, hi, left, right } = run
    const beam: Bar = { base: at(lo), tip: at(hi), radius: rad, confidence: Math.min(...group.map((b) => b.confidence)) }
    const down = new Vector3()
    const anchors: Anchor[] = []
    for (const rod of rods) {
      const p = project(rod.tip)
      if (p.x < left.x - 1 || p.x > right.x + 1 || Math.abs(y(p.x) - p.y) > f * rad * p.d * 1.25 || Math.abs(d(p.x) / p.d - 1) > 0.12) continue
      down.add(rod.base).sub(rod.tip)
      anchors.push({ rod, x: p.x })
      rod.tip.copy(at(p.x))
    }
    result.push(beam)
    replace(beam)
    if (anchors.length < 2) continue
    down.multiplyScalar(1 / anchors.length)
    const x0 = Math.ceil(lo), width = Math.floor(hi) - x0 + 1
    const depth = new Uint8Array(width * (K + 1))
    const samples = new Int32Array(depth.length).fill(-1)
    const radii = new Float32Array(width)
    const point = new Vector3()
    // 随横梁透视变化逐列展开剖面。相邻列在相同相对高度比较，避免直接数屏幕竖线。
    for (let i = 0; i < width; i++) {
      const origin = at(x0 + i + 0.5)
      radii[i] = rad * f / -origin.z
      for (let j = 0; j <= K; j++) {
        const { x, y } = project(point.copy(origin).addScaledVector(down, j / K))
        if (x < 0 || x >= w || y < 0 || y >= h) continue
        const e = inverse(x, y) * -point.z
        const k = j * width + i
        if (e > 0.845 && e < 1.14) depth[k] = 1
        samples[k] = (Math.floor(y * field.height / h) * field.width + Math.floor(x * field.width / w)) * 4
      }
    }
    const color = material(view, anchors, samples, depth, width, x0)
    const gap = clamp(Math.round(1.75 * K * rad / down.length()), 4, 8)
    const lower = lowerBeam(depth, color, width, gap)
    const lowerPoint = (p: Vector3) => p.clone().addScaledVector(down, lower / K)
    const base: Bar | undefined = lower ? { base: lowerPoint(beam.base), tip: lowerPoint(beam.tip), radius: rad * 0.89, confidence: 0.91 } : undefined
    if (base) {
      replace(base)
      result.push(base)
    }
    // 只有贴着图边且连续五列仍能确认材质和深度，才补一小段逐渐消退的末端。
    const edge = lo < 1.5 ? -1 : hi > w - 1.5 ? 1 : 0
    if (edge && color) {
      const cut = (j: number) => {
        const start = j * width + (edge === -1 ? 0 : width - 5)
        let hits = 0
        for (let i = start; i < start + 5; i++) {
          if (!depth[i]) continue
          // 有高光时检查紧邻中轴的同深度位置。
          if (color[i] || (depth[i + width] && color[i + width]) || (j && depth[i - width] && color[i - width])) hits++
        }
        return hits >= 4
      }
      if (cut(0)) beam.edge = edge
      if (base && cut(0) && cut(lower)) base.edge = edge
    }
    const last = Math.min(46, lower ? lower - 3 : 46), n = last - 4
    const geo = sections(depth, radii, last), rgb = sections(color, radii, last)
    const good = (i: number) => (geo.peak[i] > 0.41 * n && geo.body[i] > 0.66 * n)
      || (rgb.peak[i] > 0.51 * n && rgb.body[i] > 0.67 * n && geo.body[i] > 0.42 * n)
    for (let i = 1; i < width - 1 && result.length < 64;) {
      if (!good(i)) { i++; continue }
      const start = i
      while (i < width && good(i)) i++
      const x = (start + i) * 0.5 + x0
      const pixels = f * d(x), radius = (i - start) * 0.5 / pixels
      if (radius < rad * 0.15 || radius > rad * 1.36 || i - start < 2) continue
      if (rods.some((p) => Math.abs(project(p.tip).x - x) < Math.max(rad, p.radius) * pixels * 1.6)) continue
      let confidence = 0
      for (let j = start; j < i; j++) confidence = Math.max(confidence, geo.peak[j] / n, rgb.peak[j] / n)
      if (confidence < 0.48) continue
      const tip = at(x)
      // 颜色阈值往往只覆盖杆芯，两侧共补最多一像素测量误差。
      const border = color ? Math.min(0.5 / pixels, radius * 0.25) : 0
      const rod: Bar = { base: tip.clone().addScaledVector(down, (lower || last) / K), tip, radius: radius + border, confidence }
      result.push(rod)
      replace(rod)
      anchors.push({ x, rod, supplemental: true })
    }
    if (base) {
      const extra = beam.edge ? observedEnd(base, beam.edge, view) : 0
      align?.(beam, base, anchors)
      if (extra && beam.edge) {
        const point = beam.edge === -1 ? base.base : base.tip
        point.addScaledVector(base.tip.clone().sub(base.base).normalize(), beam.edge * extra)
      }
    }
  }
  return result
}
