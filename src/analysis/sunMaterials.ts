/** 先按几何分接收面，再按日光下成对的色度与曝光估计材质。 */
import { clamp } from '@/algo/geometry'
import { boxMean } from '@/algo/raster'
import type { Vec3 } from '@/algo/sh'
import type { Scene } from './scene'

export interface Receiver {
  pixels: Int32Array
  normal: Vec3
}

export interface Signals {
  logY: Float32Array
  red: Float32Array
  blue: Float32Array
  mean: Float32Array
  variance: Float32Array
  low: Float32Array
  contrast: Float32Array
  grain: Float32Array
}

export interface Endpoint {
  y: number
  r: number
  b: number
}

export interface Pair {
  dark: Endpoint
  lit: Endpoint
  confidence: number
  saturated?: boolean
}

const sat = (x: number) => clamp(x, 0, 1)
const smooth = (x: number) => {
  const t = sat(x)
  return t * t * (3 - 2 * t)
}

/** 颜色、曝光不参与分割，避免按阴影边界把同一面拆开。用区内平均法线限制误差累积。 */
export function receivers(scene: Scene) {
  const { width: w, height: h, depth, sky, normal, confidence } = scene
  const count = w * h
  const labels = new Int32Array(count)
  const queue = new Int32Array(count)
  const regions: Receiver[] = []
  for (let i = 0; i < count; i++) {
    if (sky[i] > 0.3 || confidence[i] < 0.16 || !Number.isFinite(depth[i])) labels[i] = -1
  }
  for (let seed = 0; seed < count; seed++) {
    if (labels[seed]) continue
    const id = regions.length + 1
    labels[seed] = id
    queue[0] = seed
    let size = 1
    let nx = normal[3 * seed]
    let ny = normal[3 * seed + 1]
    let nz = normal[3 * seed + 2]
    let length = 1
    for (let head = 0; head < size; head++) {
      const i = queue[head]
      for (let side = 0; side < 4; side++) {
        const j = i + (side < 2 ? (side ? w : -w) : (side === 2 ? -1 : 1))
        if (j < 0 || j >= count || labels[j]) continue
        if (side >= 2 && Math.abs((i % w) - (j % w)) > 1) continue
        if (Math.abs(depth[j] - depth[i]) > 0.022 + 0.055 * depth[i]) continue
        const x = normal[3 * j], y = normal[3 * j + 1], z = normal[3 * j + 2]
        if (x * nx + y * ny + z * nz < 0.955 * length) continue
        nx += x
        ny += y
        nz += z
        length = Math.sqrt(nx * nx + ny * ny + nz * nz)
        labels[j] = id
        queue[size++] = j
      }
    }
    if (size < Math.max(120, count / 300)) {
      for (let k = 0; k < size; k++) labels[queue[k]] = -1
    } else {
      regions.push({ pixels: queue.slice(0, size), normal: [nx / length, ny / length, nz / length] })
    }
  }
  return { labels, regions }
}

export function signals(scene: Scene): Signals {
  const { width, height, linear, luma } = scene
  const logY = new Float32Array(luma.length)
  const red = new Float32Array(luma.length)
  const blue = new Float32Array(luma.length)
  for (let i = 0; i < luma.length; i++) {
    logY[i] = Math.log2(Math.max(luma[i], 1 / 1024))
    const green = linear[3 * i + 1] + 0.003
    red[i] = Math.log2((linear[3 * i] + 0.003) / green)
    blue[i] = Math.log2((linear[3 * i + 2] + 0.003) / green)
  }
  const mean = boxMean(logY, width, height, 1)
  const variance = boxMean(logY.map((x) => x * x), width, height, 1)
  for (let i = 0; i < variance.length; i++) variance[i] = Math.max(0, variance[i] - mean[i] ** 2)
  const low = boxMean(mean, width, height, 2)
  const contrast = boxMean(mean.map((x) => x * x), width, height, 2)
  for (let i = 0; i < low.length; i++) contrast[i] = Math.sqrt(Math.max(0, contrast[i] - low[i] ** 2))
  // 对极强的阶跃不统计纹理能量。纹理指标使用邻域估计，避免在窗格边缘突然跳高。
  const detail = logY.map((v, i) => Math.min(0.13, Math.abs(v - mean[i])) * (1 - smooth((contrast[i] - 0.13) / 0.28)))
  const grain = boxMean(detail, width, height, 7).map((v) => smooth((v - 0.014) / 0.057))
  return { logY, grain, red: boxMean(red, width, height, 1), blue: boxMean(blue, width, height, 1), mean, variance, low, contrast }
}

// 对数曝光联合直方图，步长 1/8 档，范围 −7…0 EV。
const BINS = 57
const bin = (x: number) => clamp(Math.round(-x * 8), 0, BINS - 1)

/**
 * 在交替色块的 X 形交点上，跨过另一条边后亮暗顺序反转。太阳透过窗框或栏杆时，
 * 两条影子相交仍然暗。沿对角、轴向各取三个长宽比，避免把一条细影误当成四个色块。
 */
function boundaryEvidence(
  scene: Scene, labels: Int32Array, pixels: Int32Array, mean: Float32Array, dark: number, lit: number, chroma: number,
) {
  const { width: w, height: h } = scene
  const mid = (lit + dark) / 2, gap = lit - dark
  const across = (i: number, a: number, b: number) => {
    const p = mean[i + a] - mid, q = mean[i - a] - mid, x = mid - mean[i + b], y = mid - mean[i - b]
    if (Math.min(p, q, x, y) > 0.15 * gap) return 1
    if (Math.max(p, q, x, y) < -0.15 * gap) return -1
    return 0
  }
  const valid = (i: number, a: number) => labels[i] === labels[i - a] && labels[i] === labels[i + a]
  const sharp = (i: number, a: number) => valid(i, a) && Math.abs(mean[i + a] - mean[i - a]) > 0.61 * gap
  let corners = 0, boundary = 0
  const unit = Math.max(w, h) / 512
  // 无色差、低反差、几乎平行的两条边也可能是道路标线或墙裙。结构张量
  // 的两个特征值差越大，跨材质误判的风险越高。强光色证据优先于形状。
  let stripes = 0
  if (chroma < 0.2 && gap < 2.1) {
    const r = Math.max(1, Math.round(unit * 2)), d = r * w
    let xx = 0, xy = 0, yy = 0
    for (const i of pixels) {
      if (i % w < r || i % w >= w - r) continue
      const x = valid(i, r) ? mean[i + r] - mean[i - r] : 0
      const y = valid(i, d) ? mean[i + d] - mean[i - d] : 0
      if (x * x + y * y < 0.31 * gap * gap) continue
      xx += x * x
      xy += x * y
      yy += y * y
    }
    const anisotropy = Math.hypot(xx - yy, 2 * xy) / Math.max(1e-5, xx + yy)
    stripes = smooth((anisotropy - 0.68) / 0.13) * (1 - smooth((chroma - 0.1) / 0.1)) * (1 - smooth((gap - 1.45) / 0.65))
  }
  for (const scale of [3, 5, 8]) {
    const r = Math.max(2, Math.round(scale * unit)), d = r * w
    for (const i of pixels) {
      if (i % w < 2 * r || i % w >= w - 2 * r) continue
      if (sharp(i, r) || sharp(i, d)) boundary++
      if (Math.abs(mean[i] - mid) > 0.38 * gap) continue
      const diag = across(i, d + r, d - r)
      if (diag && valid(i, d + r) && valid(i, d - r)
        && across(i, 2 * d + r, 2 * d - r) === diag && across(i, d + 2 * r, d - 2 * r) === diag) corners++
      const axis = across(i, d, r)
      if (axis && valid(i, d) && valid(i, r)
        && across(i, 2 * d + r, 2 * r - d) === axis && across(i, 2 * d - r, 2 * r + d) === axis) corners++
    }
  }
  const pattern = smooth((corners / Math.max(4500, pixels.length) - 0.00045) / 0.0014)
  // 低反差且没有相邻明暗对的面可能只是缓慢的环境光渐变。
  const adjacent = smooth((boundary / (3 * pixels.length) - 0.022) / 0.058)
  return (1 - pattern) * (1 - stripes) * Math.max(adjacent, smooth((gap - 1.32) / 0.55))
}

/** 有相互对照的明暗两端，比一张面的全局分位数更不容易把深色物体当成影子。 */
function fitPair(
  scene: Scene, s: Signals, labels: Int32Array, region: Receiver, requireSun: boolean,
  colored?: { adjacentStops?: number },
): Pair | null {
  const partner = colored?.adjacentStops
  const { width: w, height: h } = scene
  const { pixels } = region
  const { red, blue, mean, variance } = s
  const votes = new Float32Array(BINS * BINS)
  // 同一曝光档可能同时有白墙的阴影和红漆的受光面。两端的色度必须来自对
  // 该峰投票的明暗对，不能在整面墙上各自按亮度取平均。
  const moments = new Float32Array(BINS * BINS * 6)
  const unit = Math.max(w, h) / 512
  const offsets = [6, 15, 36, 82].flatMap((r) => {
    const a = Math.max(2, Math.round(r * unit))
    const d = Math.round(0.707 * a)
    return [a, a * w, d * w - d, d * w + d]
  })
  let total = 0
  for (let k = 0; k < pixels.length; k += 2) {
    const i = pixels[k]
    if (variance[i] > 0.25 || mean[i] < -6.6) continue
    for (const offset of offsets) {
      const j = i + offset
      if (labels[i] !== labels[j] || Math.abs(i % w - j % w) > 84 * unit) continue
      if (variance[j] > 0.25 || mean[j] < -6.6) continue
      const diff = Math.abs(mean[i] - mean[j])
      if (diff < 0.75 || diff > 4.4) continue
      const dr = red[i] - red[j], db = blue[i] - blue[j]
      // 没有独立光向线索时，需要更严格的日光证据。纯黑白纹样不投票。
      if (requireSun) {
        const sign = mean[i] > mean[j] ? 1 : -1
        const warmth = sign * (dr - db)
        // 已证实另一种涂层有强影时，第二种涂层也必须支持相近的曝光差。
        // 未知光向、未知曝光时约束更严，亮端要有色，影中趋冷且饱和度升高。
        if (partner) {
          if (diff < partner * 0.53 || sign * dr < 0.03 * diff || sign * db > -0.03 * diff || warmth > 1.42 * diff) continue
        } else if (colored) {
          const lit = sign > 0 ? i : j
          if (diff < 2 || Math.max(Math.abs(red[lit]), Math.abs(blue[lit])) < 0.4) continue
          const alignment = red[lit] * dr * sign + blue[lit] * db * sign
          if (alignment > -0.28 || sign * dr < 0.12 * diff || sign * db > -0.12 * diff ||
            warmth > 1.38 * diff || Math.abs(dr + db) > 0.28 * diff) continue
        } else if (sign * dr < 0.025 || sign * db > -0.045 || warmth < 0.12 * diff || warmth > 0.85 * diff) continue
      }
      // 光色可在暖直射和冷天空间变化（室内也可以反过来），非日光色差降权。
      const chroma = partner ? 0 : colored ? (dr + db) ** 2 : (dr + 0.72 * db) ** 2 * 5 + (dr * dr + db * db) * 0.2
      const prior = partner ? 2 ** Math.min(4, 2 * (diff - 2)) : 1
      const weight = prior * smooth((diff - 0.75) / 0.65) / ((1 + 10 * (variance[i] + variance[j])) * (1 + chroma) ** 2)
      const a = mean[i] < mean[j] ? i : j, b = i + j - a
      const index = bin(mean[a]) * BINS + bin(mean[b])
      votes[index] += weight
      const m = index * 6
      moments[m] += weight * mean[a]
      moments[m + 1] += weight * red[a]
      moments[m + 2] += weight * blue[a]
      moments[m + 3] += weight * mean[b]
      moments[m + 4] += weight * red[b]
      moments[m + 5] += weight * blue[b]
      total += weight
    }
  }
  if (total < 4) return null
  const bins = boxMean(votes, BINS, BINS, 2)
  let peak = 0
  for (let i = 1; i < bins.length; i++) if (bins[i] > bins[peak]) peak = i
  const a = Math.floor(peak / BINS), b = peak % BINS
  const sums = new Float64Array(6)
  let mass = 0
  for (let u = Math.max(0, a - 2); u <= Math.min(BINS - 1, a + 2); u++) {
    for (let v = Math.max(0, b - 2); v <= Math.min(BINS - 1, b + 2); v++) {
      const index = u * BINS + v
      mass += votes[index]
      for (let c = 0; c < 6; c++) sums[c] += moments[index * 6 + c]
    }
  }
  if (!mass || (sums[3] - sums[0]) / mass < 0.85) return null

  const endpoint = (k: number): Endpoint => {
    let y = sums[k] / mass, r = sums[k + 1] / mass, b = sums[k + 2] / mass
    for (let iter = 0; iter < 3; iter++) {
      let weight = 0, sum = 0, sr = 0, sb = 0
      for (const i of pixels) {
        const dy = (mean[i] - y) / 0.62
        if (Math.abs(dy) > 1) continue
        const dc = (red[i] - r) ** 2 + (blue[i] - b) ** 2
        if (colored && dc > 0.20) continue
        const v = (1 - dy * dy) ** 2 / (1 + 12 * variance[i] + 6 * dc)
        weight += v
        sum += v * mean[i]
        sr += v * red[i]
        sb += v * blue[i]
      }
      if (weight > 0) {
        y = sum / weight
        r = sr / weight
        b = sb / weight
      }
    }
    return { y, r, b }
  }
  const dark = endpoint(0), lit = endpoint(3)
  const gap = lit.y - dark.y
  const r = lit.r - dark.r, bDiff = lit.b - dark.b
  // 饱和色块与文字在亮度轴上也能形成一对峰；与暖冷轴几乎正交的
  // 大幅色度跳变不应仅凭亮度被解释为日照。
  if (!partner && Math.abs(r + bDiff * 0.68) > 1.05) return null
  if (requireSun) {
    const warmth = (r - bDiff) / Math.max(0.01, gap)
    if (partner) {
      if (gap < partner * 0.55 || r < 0.07 * gap || bDiff > -0.055 * gap || warmth > 1.25 ||
        lit.r * r + lit.b * bDiff > -0.25 || Math.hypot(lit.r, lit.b) < 0.67) return null
    } else if (colored) {
      if (gap < 2.25 || r < 0.13 * gap || bDiff > -0.13 * gap || warmth > 1.33 ||
          Math.abs(r + bDiff) > 0.24 * gap || lit.r * r + lit.b * bDiff > -0.35 || Math.hypot(lit.r, lit.b) < 0.52) return null
    } else if (gap < 1.12 || r < 0.046 || bDiff > -0.09 || warmth < 0.135 || warmth > 0.79 || Math.abs(r + bDiff * 0.68) > 0.31) return null
  }
  const strength = 25 * bins[peak] / pixels.length
  const purity = 25 * bins[peak] / total
  const support = smooth((pixels.length / (w * h) - 0.005) / 0.06)
  const concentration = requireSun ? smooth((strength - 0.004) / (0.098 - 0.091 * support))
    : smooth((strength - 0.011) / (0.12 - 0.086 * support))
  const confidence = partner ? Math.min(1, 3 * concentration)
    : smooth((gap - 0.74) / 0.45) * concentration * smooth((purity - 0.025) / 0.16) * (0.32 + 0.68 * support)
  if (confidence <= 0.05) return null
  const edges = boundaryEvidence(scene, labels, pixels, mean, dark.y, lit.y, Math.hypot(r, bDiff))
  const evidence = confidence * (requireSun ? smooth(edges / 0.33) : edges)
  const saturated = !!colored || (requireSun && clippedPaint(dark, lit))
  if (saturated) {
    // 零散的蓝斑不能标定整个平面。两端都需要足够多的同色像素。
    const near = (i: number, e: Endpoint) => Math.abs(mean[i] - e.y) < 0.72
      && (red[i] - e.r) ** 2 + (blue[i] - e.b) ** 2 < 0.42
    let shaded = 0, sunny = 0
    for (const i of pixels) {
      if (near(i, dark)) shaded++
      if (near(i, lit)) sunny++
    }
    if (shaded < pixels.length * (partner ? 0.002 : 0.012) || sunny < pixels.length * 0.07) return null
  }
  return evidence > 0.05 ? { dark, lit, confidence: evidence, saturated } : null
}

export function clippedPaint(dark: Endpoint, lit: Endpoint) {
  const r = lit.r - dark.r, b = lit.b - dark.b
  return lit.y - dark.y > 2.25 && dark.r < -1.25 && r > 0 && b < 0
    && lit.r * r + lit.b * b < -0.35 && Math.hypot(lit.r, lit.b) > 0.65
}

export function estimatePair(scene: Scene, s: Signals, labels: Int32Array, region: Receiver, requireSun: boolean) {
  const base = fitPair(scene, s, labels, region, requireSun)
  if (base || !requireSun || region.pixels.length < 0.04 * scene.width * scene.height) return base
  return fitPair(scene, s, labels, region, true, {})
}

/**
 * 同一个几何面可有多种漆色。先剔除第一组日光色轨迹可解释的像素，再让剩余
 * 连通区域独立找同色明暗对。只有反差与原面相符且有足够证据时才另建材质。
 * 两种材质共享同一个投影面，光路可连续穿过墙裙，曝光或色度不能跨墙裙扩散。
 */
export function materials(scene: Scene, s: Signals, labels: Int32Array, surface: Receiver, pair: Pair, requireSun: boolean, preserveFirst: boolean) {
  const { width: w, height: h } = scene
  const parts = [{ region: surface, pair }]
  const { dark, lit } = pair
  const gap = lit.y - dark.y
  const minSize = Math.max(120, Math.round(0.009 * w * h))
  if (pair.confidence < 0.38 || gap < 1.3 || surface.pixels.length < minSize * 2) return parts
  const dr = lit.r - dark.r, db = lit.b - dark.b
  const inv = 1 / Math.max(0.001, dr * dr + db * db)
  const id = labels[surface.pixels[0]]
  const queue = new Int32Array(surface.pixels.length)
  const pending = -2
  for (const i of surface.pixels) {
    const r = s.red[i] - dark.r, b = s.blue[i] - dark.b
    const t = sat((r * dr + b * db) * inv)
    if ((r - t * dr) ** 2 + (b - t * db) ** 2 > 0.59 ** 2) labels[i] = pending
  }
  for (const seed of surface.pixels) {
    if (labels[seed] !== pending) continue
    const label = -3 - 5 * seed
    queue[0] = seed
    labels[seed] = label
    let count = 1
    for (let k = 0; k < count; k++) {
      const i = queue[k]
      for (const n of [i - w, i + w, i - 1, i + 1]) {
        if (labels[n] !== pending || Math.abs(i % w - n % w) > 1) continue
        if ((s.red[i] - s.red[n]) ** 2 + (s.blue[i] - s.blue[n]) ** 2 > 0.74 ** 2) continue
        queue[count++] = n
        labels[n] = label
      }
    }
    if (count >= minSize && parts.length < 5) {
      const region = { pixels: queue.slice(0, count), normal: surface.normal }
      const next = fitPair(scene, s, labels, region, requireSun)
        ?? (pair.saturated ? fitPair(scene, s, labels, region, true, { adjacentStops: gap }) : null)
      const delta = next ? next.lit.y - next.dark.y : 0
      if (next && next.confidence > 0.34 && delta > gap * 0.58 && delta < gap * 1.65) {
        parts.push({ region, pair: next })
        continue
      }
    }
    for (let k = 0; k < count; k++) labels[queue[k]] = id
  }
  if (parts.length > 1) {
    // 已通过明暗检验的涂料可在门框另一侧重现。用到色度线段的距离重新分配，
    // 不能要求每个小色块自身同时含有阳光和树影，也不把未知物体硬归为第二种漆。
    const palette = parts.map(({ pair: { dark, lit } }) => {
      const r = lit.r - dark.r, b = lit.b - dark.b
      return { dark, r, b, inv: 1 / Math.max(r * r + b * b, 0.001) }
    })
    const groups = parts.map((): number[] => [])
    for (const i of surface.pixels) {
      let closest = 0, best = 0.78 ** 2
      for (let k = 0; k < palette.length; k++) {
        const p = palette[k]
        const r = s.red[i] - p.dark.r, b = s.blue[i] - p.dark.b
        const t = sat((r * p.r + b * p.b) * p.inv)
        const d = (r - t * p.r) ** 2 + (b - t * p.b) ** 2
        if (d < best) {
          best = d
          closest = k
        }
      }
      labels[i] = closest === 0 ? id : -3 - 5 * surface.pixels[0] - closest
      groups[closest].push(i)
    }
    for (let k = 0; k < parts.length; k++) {
      const region = { pixels: Int32Array.from(groups[k]), normal: surface.normal }
      const refit = k === 0 && preserveFirst ? null : fitPair(scene, s, labels, region, requireSun)
      parts[k] = { region, pair: refit ?? parts[k].pair }
    }
  }
  return parts
}
