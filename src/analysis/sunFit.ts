/**
 * 从接收平面上多根直立物的影线校准主光。搜索以相机离地高度为单位，输出为相机空间。
 * 只承认与可见物一一对应、方向及长度相互支持的窄影。画外投影继续由原估计器处理。
 */
import { normalize } from '@/algo/camera'
import { clamp } from '@/algo/geometry'
import { robustLeastSquares } from '@/algo/linalg'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import type { Scene } from './scene'

interface Surface {
  region: { pixels: Int32Array; normal: Vec3 }
  gap: number
  weight: number
}

/** n 指向地面上方，(u,v) 跨越地面，scale 把相机坐标归一到 n·P = -1。 */
interface Plane {
  n: Vec3
  u: Vec3
  v: Vec3
  focal: number
  scale: number
}

// 搜索量与画面复杂度脱钩。优先保留能从更多独立扫描线确认的杆件。
const MAX_POSTS = 12
const MIN_SCORE = 0.24

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** 平面上逆深度是视线横纵坐标的仿射函数。用模型法线做独立核对。 */
function fitPlane(s: Scene, floor: Surface, gain: Float32Array, shift: number): Plane | undefined {
  const { width: w, height: h } = s
  const f = focalLength(w, h, s.fovDeg)
  const { pixels, normal } = floor.region
  const size = Math.min(pixels.length, 2048)
  const a = new Float64Array(size * 3), b = new Float64Array(size), weight = new Float64Array(size)
  for (let j = 0; j < size; j++) {
    const i = pixels[Math.floor(j * pixels.length / size)]
    a[j * 3] = (i % w + 0.5 - w / 2) / f
    a[j * 3 + 1] = (h / 2 - (i / w | 0) - 0.5) / f
    a[j * 3 + 2] = -1
    b[j] = s.depth[i] + shift
    weight[j] = gain[4 * i + 3]
  }
  const fit = robustLeastSquares(a, b, weight, 3, { iterations: 3 })
  if (!fit || fit.r2 < 0.98) return
  const scale = Math.hypot(...fit.beta)
  const n = normalize(Array.from(fit.beta, (v) => -v))
  if (!(scale > 1e-5 && dot(n, normal) > 0.99)) return
  const u = normalize([n[1], -n[0], 0])
  const v: Vec3 = [u[1] * n[2], -u[0] * n[2], u[0] * n[1] - u[1] * n[0]]
  return { n, u, v, focal: f, scale }
}

interface Profile {
  u: number
  v: number
  height: number
  width: number
}

interface Pole extends Profile {
  post?: SunPost
}

interface Section extends Profile {
  x: number
  y: number
  d: number
}

function average(track: Section[], get: (p: Section) => number) {
  return track.reduce((sum, p) => sum + get(p), 0) / track.length
}

/** 沿每行找两侧都有深度跳变的窄前景，跟踪跨行连贯的 3D 竖直段。 */
function posts(s: Scene, plane: Plane, shift: number) {
  const { width: w, height: h, depth } = s
  const { n, u, v, scale, focal: f } = plane
  const tracks: Section[][] = []
  let active: Section[][] = []
  const out: Pole[] = []
  for (let y = 0; y < h; y++) {
    active = active.filter((a) => y - a[a.length - 1].y <= 4)
    const row = y * w
    for (let x = 3; x < w - 3; x++) {
      const i = row + x
      const d = depth[i] + shift
      if (depth[i] < depth[i - 1] || depth[i] <= depth[i + 1] || s.sky[i] > 0.25 || s.confidence[i] < 0.35) continue
      const pixels = f * d / scale
      if (!(pixels >= h * 0.13 && Number.isFinite(pixels))) continue
      const limit = Math.min(0.055 * w, 0.2 * pixels)
      let lo = x, hi = x
      while (lo > 0 && x - lo < limit && depth[row + lo - 1] + shift > 0.915 * d) lo--
      while (hi < w - 1 && hi - lo < limit && depth[row + hi + 1] + shift > 0.915 * d) hi++
      x = hi
      if (hi === lo || hi - lo >= limit) continue
      let l = d, r = d
      for (let j = 1; j <= 6; j++) {
        if (lo >= j) l = Math.min(l, depth[row + lo - j] + shift)
        if (hi + j < w) r = Math.min(r, depth[row + hi + j] + shift)
      }
      if (Math.max(l, r) > 0.86 * d) continue
      const center = (lo + hi) / 2
      const p: Vec3 = [(center + 0.5 - w / 2) / pixels, (h / 2 - y - 0.5) / pixels, -f / pixels]
      const height = 1 + dot(p, n)
      if (!(height > 0.07 && height < 2.7)) continue
      let track = active.find((a) => {
        const last = a[a.length - 1]
        return last.y < y && Math.abs(last.x - center) <= 3 && Math.abs(last.d - d) <= 0.04 * d
      })
      if (!track) {
        track = []
        active.push(track)
        tracks.push(track)
      }
      track.push({ x: center, y, d, u: dot(p, u), v: dot(p, v), height, width: (hi - lo + 1) / pixels })
    }
  }
  for (const track of tracks.sort((a, b) => b.length - a.length)) {
    if (track.length < h * 0.08 || out.length >= MAX_POSTS) break
    const top = track[0], bottom = track[track.length - 1]
    if (top.y < 2 || top.height - bottom.height < 0.3 || bottom.height > 0.65 * top.height) continue
    const x = average(track, (p) => p.u), z = average(track, (p) => p.v)
    if (average(track, (p) => (p.u - x) ** 2 + (p.v - z) ** 2) > 0.012) continue
    const width = average(track, (p) => p.width)
    if (out.some((q) => Math.hypot(q.u - x, q.v - z) < 0.12)) continue
    const pole: Pole = { u: x, v: z, width, height: top.height }
    pole.post = recoverPost(s, plane, shift, pole, track)
    out.push(pole)
  }
  return out
}

/**
 * 实测杆件的投影代理。与相机反投影的方向一致，位置及半径乘 1 / depthScale.a
 * 即得渲染器单位。confidence 是沿轴的深度支持率，不能当作光向置信度。
 */
export interface SunPost {
  base: Vec3
  tip: Vec3
  radius: number
  confidence: number
  /** 立柱按从脚到顶排列，横梁按画面从左到右排列。 */
  kind?: 'beam'
}

/** 直线的横坐标和逆深度都随像素纵坐标线性变化。以延长线与支撑面交点定脚，
 * 避免把最后一次看见细杆的位置当作脚。沿轴每个截面检查中心与两侧。 */
function recoverPost(s: Scene, plane: Plane, shift: number, pole: Pole, track: Section[]): SunPost | undefined {
  const { width: w, height: h } = s
  const { n, scale, focal: f } = plane
  const x = average(track, (p) => p.x + 0.5), y = average(track, (p) => p.y + 0.5), d = average(track, (p) => p.d)
  const variance = average(track, (p) => (p.y + 0.5 - y) ** 2)
  const sx = average(track, (p) => (p.x + 0.5 - x) * (p.y + 0.5 - y)) / variance
  const sd = average(track, (p) => (p.d - d) * (p.y + 0.5 - y)) / variance
  const floor = scale * (n[2] - (n[0] * (x - w / 2) + n[1] * (h / 2 - y)) / f)
  const foot = y + (d - floor) / (scale * (n[1] - n[0] * sx) / f - sd)
  const top = track[0].y + 0.5, bottom = track[track.length - 1].y + 0.5
  if (!(foot > bottom && foot < h && foot - bottom < bottom - top)) return
  const point = (j: number): Vec3 => {
    const z = 1 / (d + sd * (j - y))
    return [(x + sx * (j - y) - w / 2) * z / f, (h / 2 - j) * z / f, -z]
  }
  const base = point(foot), tip = point(top)
  if (!(base[2] < 0 && tip[2] < 0 && Number.isFinite(base[2] + tip[2]))) return
  const axis = normalize(tip.map((c, k) => c - base[k]))
  if (dot(axis, n) < 0.975) return
  const radius = pole.width * 0.48 / scale
  let covered = 0, anchors = 0
  for (let i = 0; i < 20; i++) {
    const j = top + (foot - top) * i / 20
    const target = d + sd * (j - y)
    const cx = x + sx * (j - y)
    const r = radius * f * target
    const old = covered
    for (let k = -1; k <= 1; k++) {
      const col = Math.floor(cx + k * 0.65 * r)
      if (col < 0 || col >= w) continue
      if (Math.abs(s.depth[(j | 0) * w + col] + shift - target) < 0.04 * target) covered++
    }
    if (covered > old) anchors++
  }
  // 每个截面有任一点吻合记 2 分，另按 3 个点分别记 1 分，共 100 分。
  const confidence = (2 * anchors + covered) / 100
  if (confidence < 0.7) return
  return { base, tip, radius, confidence }
}

/** 相邻杆之间必须扫描到连续的实体截面。上边界须有一致深度、直线走向和前后落差，
 * 并在足够多的列中从横梁下沿重新看见后景，避免沿围墙顶部或树丛虚构横梁。 */
function crossbar(s: Scene, plane: Plane, shift: number, left: SunPost, right: SunPost): SunPost | undefined {
  const { width: w, height: h, depth } = s
  const { focal: f, scale } = plane
  const screen = (p: Vec3) => ({ x: w / 2 - f * p[0] / p[2], y: h / 2 + f * p[1] / p[2], d: -1 / p[2] })
  const a = screen(left.tip), b = screen(right.tip)
  const span = b.x - a.x
  if (a.x < 0 || b.x >= w || span < 14 || span > 0.28 * w || Math.max(a.d, b.d) > 2 * Math.min(a.d, b.d)) return
  const start = Math.floor(a.x), end = Math.floor(b.x), count = end - start + 1
  const edge = new Float64Array(count), weight = new Float64Array(count), rows = new Float64Array(2 * count)
  const widths: number[] = []
  let found = 0, gap = 0
  for (let x = start; x <= end; x++) {
    const t = (x + 0.5 - a.x) / span
    const d = a.d + t * (b.d - a.d), y = a.y + t * (b.y - a.y)
    const pixels = f * d / scale
    const index = x - start
    for (let j = Math.max(3, Math.floor(y - 0.25 * pixels)); j < Math.min(h - 2, y + 0.05 * pixels); j++) {
      const i = j * w + x
      if (Math.abs(depth[i] + shift - d) > 0.11 * d || depth[i - 3 * w] + shift > 0.77 * d || depth[i + 2 * w] + shift < 0.9 * d) continue
      rows[2 * index] = 1
      rows[2 * index + 1] = t
      edge[index] = j
      weight[index] = 1
      for (let k = 3; k < pixels * 0.13 && j + k < h; k++) {
        if (depth[i + k * w] + shift < 0.76 * d) {
          widths.push(k / pixels)
          break
        }
      }
      found++
      gap = 0
      break
    }
    if (!weight[index] && ++gap > 3) return
  }
  if (found < count * 0.85 || widths.length < count * 0.24) return
  const fit = robustLeastSquares(rows, edge, weight, 2, { iterations: 2 })
  if (!fit) return
  const [y, dy] = fit.beta
  const height = widths.sort((a, b) => a - b)[widths.length >> 1]
  const point = (x: number, d: number, y: number): Vec3 => [(x - w / 2) / (f * d), (h / 2 - y) / (f * d) - height / (2 * scale), -1 / d]
  if (Math.min(y, y + dy) < 0) return
  const base = point(a.x, a.d, y), tip = point(b.x, b.d, y + dy)
  if (Math.abs(dot(plane.n, normalize(tip.map((v, c) => v - base[c])))) > 0.16) return
  let supported = 0
  for (let k = 0; k < count; k++) {
    const t = (start + k + 0.5 - a.x) / span
    const d = a.d + t * (b.d - a.d)
    const j = Math.floor(y + dy * t + 0.5 * height * d * f / scale)
    if (Math.abs(depth[j * w + start + k] + shift - d) < 0.08 * d) supported++
  }
  if (supported < 0.92 * count) return
  // 连接点到现有杆顶的竖直截面也须连续，不能仅因画面上靠近就连上。
  const joined = (p: Vec3, anchor: Vec3) => {
    const a = screen(p), b = screen(anchor)
    for (let j = Math.floor(b.y); j <= Math.floor(a.y); j++) {
      if (!(Math.abs(depth[j * w + Math.floor(a.x)] + shift - a.d) < 0.1 * a.d)) return false
    }
    return true
  }
  if (!joined(left.tip, base) || !joined(right.tip, tip)) return
  return { base, tip, radius: height * 0.45 / scale, confidence: Math.min(found, supported) / count, kind: 'beam' }
}

function segments(scene: Scene, plane: Plane, shift: number, poles: Pole[]) {
  const posts = poles.flatMap((p) => p.post ? [p.post] : [])
    .sort((a, b) => b.tip[0] / b.tip[2] - a.tip[0] / a.tip[2])
  const beams = posts.slice(1).map((right, i) => crossbar(scene, plane, shift, posts[i], right))
  for (let i = 0; i < beams.length; i++) {
    const beam = beams[i]
    if (!beam) continue
    posts[i].tip[1] = Math.max(posts[i].tip[1], beam.base[1])
    posts[i + 1].tip[1] = Math.max(posts[i + 1].tip[1], beam.tip[1])
    posts.push(beam)
  }
  return posts
}

interface Match {
  /** 影长 / 柱高，末端受遮挡或裁切时为 0 */
  slope: number
  score: number
  /** 横向位置，用来排除不同柱子误用同一条影线 */
  across: number
  along: number
  offset: number
}

const slopeAt = (i: number) => 0.12 + i * 0.05

/** 地面坐标内沿 -t 寻找影线，允许足点横向微调。两侧都要有日照，防止把大片暗区
 * 当成细杆的投影。先由明暗剖面估取方向，再检查末端，避免从画面边界反推太阳高度。 */
function match(s: Scene, map: Int16Array, plane: Plane, pole: Pole, t: Vec3, across: number): Match {
  const { width: w, height: h } = s
  const { n, u, v, focal: f } = plane
  const x0 = u[0] * pole.u + v[0] * pole.v - n[0]
  const y0 = u[1] * pole.u + v[1] * pole.v - n[1]
  const z0 = u[2] * pole.u + v[2] * pole.v - n[2]
  const dx = t[0] * z0 - t[2] * x0, dy = t[2] * y0 - t[1] * z0
  // 平面透视投影的面积缩放为 f²/z³，沿线长度缩放为 f·hypot(dx,dy)/z²。
  // 二者之比是与影线垂直的像素宽度缩放，远处的斜影不能沿用柱身宽度。
  const inv = 1 / Math.max(1e-5, Math.hypot(dx, dy))
  const px = dy * inv, py = -dx * inv
  const transverse = [t[1] * n[2] - t[2] * n[1], t[2] * n[0] - t[0] * n[2], t[0] * n[1] - t[1] * n[0]]
  const probe = (i: number, shift: number, width: number) => {
    const length = slopeAt(i) * pole.height
    const z = t[2] * length - z0 - transverse[2] * shift
    if (z < 0.05) return
    const scale = f / z
    const x = w / 2 + (x0 + transverse[0] * shift - t[0] * length) * scale
    const y = h / 2 - (y0 + transverse[1] * shift - t[1] * length) * scale
    const r = clamp(pole.width * scale * inv * 1.35, w * 0.006, w * 0.028) * width
    if (x < r || y < r || x >= w - r || y >= h - r) return
    const a = map[(y - py * r | 0) * w + (x - px * r | 0)]
    const b = map[(y + py * r | 0) * w + (x + px * r | 0)]
    const c = map[(y | 0) * w + (x | 0)]
    return { a, b, c }
  }

  let score = 0, offset = 0, end = 0
  for (let k = -6; k <= 6; k++) {
    const shift = k * 0.015
    const weight = 1 - 0.01 * k * k
    let sum = 0, early = 0, dark = 0, litRun = 0
    for (let i = 0; i < 50; i++) {
      const p = probe(i, shift, 1)
      if (!p) break
      const { a, b, c } = p
      const ridge = Math.min(a, b, c) < 0 ? 0 : (0.7 * Math.min(a, b) + 0.15 * (a + b) - c) / 255
      if (c >= 0 && c < 100) {
        dark++
        // 前四个样本跨过 0.12 至 0.27 倍柱高。更远的暗带缺少与柱脚的接触证据。
        if (i < 4) early++
      }
      if (i === 3 && early < 2) break
      // 连续三处重新见到强直射时截断，树下多段方向相近的暗斑不能合成一根长影。
      litRun = dark > 0 && c > 180 ? litRun + 1 : 0
      if (litRun >= 3) break
      // 近足处有遮蔽、过半中心点处于暗区，并且长线段仍有连续对比。
      sum += Math.max(-0.3, ridge) - 0.16
      const value = sum * weight * (1 + i * 0.018) / (i + 8)
      if (i >= 7 && value > score && dark > 0.64 * i) {
        score = value
        end = i
        offset = shift
      }
    }
  }

  // 只有末端之后重新见光且两侧约一个柱宽处没有强遮挡，才把这根柱子当作仰角观测。
  let slope = 0, clear = 0
  if (score > MIN_SCORE) {
    for (let i = end + 1; i <= end + 10; i++) {
      const p = probe(i, offset, 0.75)
      if (!p) break
      clear = p.c > 140 && Math.min(p.a, p.b) > 100 ? clear + 1 : 0
      if (clear === 3) {
        slope = slopeAt(end) + Math.max(0, i - end - 4) * 0.025
        break
      }
    }
  }
  // 从柱脚反向查找。若两侧都能沿同一条细暗带持续前进，更可能是地面条纹。
  if (slope > 0) {
    let opposite = 0
    for (let i = -7; i >= -16; i--) {
      const p = probe(i, offset, 1)
      if (p && p.c >= 0 && p.c < 100 && Math.min(p.a, p.b) > 150) opposite++
    }
    if (opposite >= 4) slope = 0
  }
  return { slope, score, across, offset, along: t[0] * x0 + t[1] * y0 + t[2] * z0 }
}

/** 仅当至少三处相互分离的影线同时给出一致的方位和仰角时返回校准值。 */
export function fitCastSun(
  scene: Scene, solved: readonly Surface[], gain: Float32Array, projection: Uint8Array, prior: Vec3, shift: number,
): { direction: Vec3; posts: SunPost[] } | undefined {
  if (Math.min(scene.width, scene.height) < 64) return
  const ground = solved.filter((r) => r.region.normal[1] > 0.78 && r.gap > 1.25).sort((a, b) => b.weight - a.weight)[0]
  if (!ground || ground.weight < scene.width * scene.height * 0.06) return
  const plane = fitPlane(scene, ground, gain, shift)
  if (!plane) return
  const poles = posts(scene, plane, shift)
  if (poles.length < 3) return
  const map = new Int16Array(scene.width * scene.height).fill(-1)
  for (const i of ground.region.pixels) {
    if (gain[4 * i + 3] > 0.6 && projection[4 * i + 1] > 110) map[i] = projection[4 * i]
  }
  const { n, u, v } = plane
  const center = Math.atan2(dot(prior, v), dot(prior, u))
  const solutions = []
  for (let deg = -96; deg <= 96; deg += 2) {
    const a = center + deg * Math.PI / 180
    const x = Math.cos(a), y = Math.sin(a)
    const t: Vec3 = [x * u[0] + y * v[0], x * u[1] + y * v[1], x * u[2] + y * v[2]]
    const hits = poles.map((p) => match(scene, map, plane, p, t, p.v * x - p.u * y))
      .filter((m) => m.score > MIN_SCORE).sort((a, b) => b.score - a.score)
    const valid: Match[] = []
    for (const m of hits) if (!valid.some((v) => Math.abs(v.across - m.across) < 0.14)) valid.push(m)
    if (valid.length < 3) continue
    const score = valid.reduce((sum, m) => sum + m.score, 0) * (0.92 + 0.08 * Math.cos(a - center))
    solutions.push({ score, deg, t, valid })
  }
  const best = solutions.sort((a, b) => b.score - a.score)[0]
  if (!best || best.score < 1.08) return
  // 拒绝孤立尖峰和远方另一个近似同样好的解释。
  if (!solutions.some((m) => m !== best && Math.abs(m.deg - best.deg) <= 4 && m.score > best.score * 0.7)) return
  if (solutions.some((m) => Math.abs(m.deg - best.deg) > 15 && m.score > best.score * 0.7)) return
  // 方向按 2° 量化，一档之差可能把影线末端推入邻近遮挡。强峰允许相邻档给出长度，
  // 仍要量到三处独立末端，且明暗对比与最优方向相近。
  for (const candidate of solutions) {
    if (candidate !== best && (Math.abs(candidate.deg - best.deg) > 2 || candidate.score < Math.max(1.8, best.score * 0.85))) continue
    const tips = candidate.valid.filter((m) => m.slope > 0).sort((a, b) => a.slope - b.slope)
    if (tips.length < 3) continue
    const slope = tips[tips.length >> 1].slope
    const votes = tips.filter((m) => Math.abs(m.slope - slope) < 0.18 * slope)
    if (votes.length < 3 || votes.length < tips.length * 0.75) continue
    // 允许个别脚点有深度偏差，但每一条影线都依赖大幅横移才能匹配时放弃。
    if (candidate.valid.every((m) => Math.abs(m.offset) > 0.045)) continue
    // 如果所有柱子几乎沿光轴排成一直线，无法排除它们共用一条长影。
    const spread = (axis: 'along' | 'across') => {
      const xs = votes.map((m) => m[axis])
      return Math.max(...xs) - Math.min(...xs)
    }
    if (spread('along') > 2.2 * spread('across')) continue
    // 在地平面上，影长 / 柱高 = |L_parallel| / (n·L)。
    const t = candidate.t
    const direction = normalize([n[0] + slope * t[0], n[1] + slope * t[1], n[2] + slope * t[2]])
    if (dot(prior, direction) > 0.12 && direction[1] > 0.06) return { direction, posts: segments(scene, plane, shift, poles) }
  }
}
