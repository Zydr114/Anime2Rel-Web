/**
 * 单张照片的日照分解。约束来自同一受光面上重复出现的明暗对，不把深度图当作
 * 完整的遮挡几何。即使树冠在画外，也能在墙面上测到它投下的影子。
 */
import { clamp } from '@/algo/geometry'
import { normalize } from '@/algo/camera'
import { boxMean } from '@/algo/raster'
import type { Vec3 } from '@/algo/sh'
import type { FuseOutput } from './fuse'
import { joinReceiverEdges } from './receiverEdges'
import type { SunSamples } from './protocol'
import { fitCastSun, type SunPost } from './sunFit'
import type { Scene } from './scene'
import {
  clippedPaint, estimatePair, materials, receivers, signals,
  type Endpoint, type Pair, type Receiver, type Signals,
} from './sunMaterials'

/** 只在 Worker 和 GPU 之间流转，不序列化到工程文件。 */
export interface SunField {
  width: number
  height: number
  /** 原照片启用的方向光在候选中的位置。 */
  source: number
  /** 用户标记的明暗对确实落在可分解的接收面上。 */
  sampled?: boolean
  sampleStops?: number
  /** 由至少三组成组结构及其影线独立支持的可见遮挡物。 */
  posts?: SunPost[]
  /** RGB 为从原片到漫射底图的 log2 增益，A 为同材质判断置信度。 */
  gain: Float32Array
  /** 通常 RGB 为原片的对数色值，A 为细化斜率。通道触底的高饱和涂层
   * 改存全日照底色的 log₂ 值和负的明暗差，以便在原分辨率重新判断标线。 */
  guide: Float32Array
  /** 同材质在阴影 / 全日照中的 RGB 比值，A 为纹理强度。 */
  transmission: Uint8Array
  /** 可迁移的可见率、邻域支持度、八面体编码的接收面法线。材质离群点不参与投影。 */
  projection: Uint8Array
  /** 角色沿光路查询的近邻透射色与有证据的遮蔽率。零支持区不挡光。 */
  beams: Uint8Array
  /** 多个接收面共同约束的光向。 */
  direction: Vec3
  coverage: number
  stops: number
  surfaces: number
  /** 在去掉旧直射的曝光基准上，太阳正入射照度相对漫射环境的实测倍率。 */
  directRatio: number
}

const sat = (x: number) => clamp(x, 0, 1)
const byte = (x: number) => Math.round(sat(x) * 255)
const smooth = (x: number) => {
  const t = sat(x)
  return t * t * (3 - 2 * t)
}

const DIFFUSE_EXPOSURE = 0.48

/**
 * 在单面内重建材质的中频纹理。将对数亮度梯度中大幅跳变或与光色同向的部分降权，
 * 再解带零均值先验的 screened Poisson 方程。未知区域作零边界，跨面不交换纹理。
 * 细于分析网格的部分另由 GPU 从原图恢复，这里不移动、补画或复制任何纹理。
 */
function materialResidual(scene: Scene, s: Signals, labels: Int32Array, region: Receiver, pair: Pair) {
  const { width: w, height: h } = scene
  const out = new Float32Array(w * h)
  if (pair.confidence < 0.35) return out
  const div = new Float32Array(w * h)
  const dr = pair.lit.r - pair.dark.r, db = pair.lit.b - pair.dark.b
  const span = dr * dr + db * db
  const chromatic = smooth((span - 0.08) / 0.32)
  const scale = clamp(pair.lit.y - pair.dark.y, 1.3, 3.1)
  const flux = (i: number, j: number) => {
    if (labels[i] !== labels[j]) return
    const d = s.low[i] - s.low[j]
    const chroma = ((s.red[i] - s.red[j]) * dr + (s.blue[i] - s.blue[j]) * db) / Math.max(span, 0.01)
    const edge = smooth((Math.abs(d) / scale - 0.033) / 0.068)
    const tint = chromatic * smooth((Math.sign(d) * chroma - 0.02) / 0.11)
    const g = d * (1 - Math.max(edge, tint))
    div[i] += g
    div[j] -= g
  }
  for (const i of region.pixels) {
    if (i % w !== w - 1) flux(i, i + 1)
    flux(i, i + w)
  }
  const nodes = region.pixels
  for (let pass = 0; pass < 16; pass++) {
    for (let k = 0; k < nodes.length; k++) {
      const i = nodes[pass % 2 ? k : nodes.length - 1 - k]
      const a = i % w ? out[i - 1] : 0
      const b = i % w < w - 1 ? out[i + 1] : 0
      out[i] = (div[i] + a + b + (out[i - w] ?? 0) + (out[i + w] ?? 0)) / 4.065
    }
  }
  return out
}

/**
 * 一条板缝可能比紧邻的木料暗一档，色度却相同。只从本材质、本光色的邻点
 * 恢复这种局部对比；跨日照边界的亮度差不带回底图。高频细节另在原图尺度恢复。
 */
function localDetail(s: Signals, labels: Int32Array, i: number, width: number) {
  const x = i % width
  const high = s.logY[i] - s.mean[i]
  if (Math.abs(high) < 0.14 || x < 2 || x >= width - 2) return 0
  let ridge = 0, valley = 0
  for (let k = 0; k < 4; k++) {
    const d = k === 0 ? 2 : 2 * width + (k - 2) * 2
    const a = i - d, b = i + d
    if (labels[a] !== labels[i] || labels[b] !== labels[i]) continue
    // 过渡边上的中心值介于两侧之间。只有同时低于或高于两侧才可能是窄纹理。
    const u = s.mean[a] - s.logY[i], v = s.mean[b] - s.logY[i]
    if (u * v <= 0) continue
    const ca = (s.red[i] - s.red[a]) ** 2 + (s.blue[i] - s.blue[a]) ** 2
    const cb = (s.red[i] - s.red[b]) ** 2 + (s.blue[i] - s.blue[b]) ** 2
    const w = 1 - smooth((Math.max(ca, cb) - 0.003) / 0.017)
    const detail = Math.min(Math.abs(u), Math.abs(v)) * w
    if (u > 0) valley = Math.max(valley, detail)
    else ridge = Math.max(ridge, detail)
  }
  const peak = high < 0 ? -Math.min(valley, -1.4 * high) : Math.min(ridge, high) * 0.36
  return clamp(peak, -1.05, 0.45) * smooth((Math.abs(high) - 0.14) / 0.29)
}

// 小直径遮挡物的两段半影可能相遇。只在同一材质中，两侧都变亮且一起
// 沿日光色轴偏移时，才降低“这是颗粒”的权重。避免只按暗线宽度判断。
function thinShadow(s: Signals, labels: Int32Array, i: number, width: number, dr: number, db: number) {
  if (i % width < 4 || i % width >= width - 4) return 0
  const evidence = (j: number) => {
    const d = s.mean[j] - s.mean[i]
    if (d < 0.075) return 0
    const r = s.red[j] - s.red[i], b = s.blue[j] - s.blue[i]
    const tint = (r * dr + b * db) / Math.max(0.1, dr * dr + db * db)
    return smooth((d - 0.075) / 0.135) * smooth((tint - 0.001) / 0.017)
  }
  let best = 0
  for (let k = 0; k < 4; k++) {
    const d = k === 0 ? 4 : 4 * width + 4 * (k - 2)
    if (labels[i - d] !== labels[i] || labels[i + d] !== labels[i]) continue
    best = Math.max(best, Math.min(evidence(i - d), evidence(i + d)))
  }
  return best
}

/**
 * 单平面上相当多的灰度变化来自路砖、标线、文字。只把颜色和明度都贴近
 * 明暗端点的像素作为种子，优先用最近一圈可靠证据估计同一受光状态的区域。
 * 阴影交界两端都有支持时返回 0，让光照边缘走原本的逐点分解。
 */
function uniformExposure(scene: Scene, s: Signals, { pixels }: Receiver, { dark, lit }: Pair) {
  const { width: w, height: h } = scene
  const mass = new Float32Array(w * h)
  const sum = new Float32Array(w * h)
  const area = new Float32Array(w * h)
  const support = (i: number, e: Endpoint) => {
    const d = (s.red[i] - e.r) ** 2 + (s.blue[i] - e.b) ** 2
    return (1 - smooth((d - 0.004) / 0.043)) * (1 - smooth((Math.abs(s.mean[i] - e.y) - 0.24) / 0.52))
  }
  for (const i of pixels) {
    const a = support(i, dark), b = support(i, lit)
    mass[i] = a + b
    sum[i] = b - a
  }
  for (const r of [32, 12, 5]) {
    const radius = Math.max(2, Math.round(r * Math.max(w, h) / 512))
    const total = boxMean(mass, w, h, radius)
    const difference = boxMean(sum, w, h, radius)
    for (const i of pixels) {
      const v = difference[i] / Math.max(0.001, total[i])
      const state = Math.sign(v) * smooth((Math.abs(v) - 0.72) / 0.26)
      area[i] += (state - area[i]) * smooth((total[i] - 0.032) / 0.38)
    }
  }
  return area
}

/**
 * 在稳定的明区或暗区里，邻域像素共用照度。只从同一受光状态里的像素估计
 * 缓慢变化的照度包络，保留相对包络的色差和纹理。局部对比强、混光或材质
 * 不确定时退回逐像素分解。输出不修改用于投影、光向估计和校色的证据。
 */
function steadyTexture(
  scene: Scene, s: Signals, region: Receiver, { dark, lit }: Pair, base: number[], exclude: Float32Array, gain: Float32Array, guide: Float32Array,
) {
  const { width: w, height: h } = scene
  const unit = Math.max(w, h) / 512
  const gap = lit.y - dark.y
  const radius = Math.max(3, Math.round(19 * unit))
  const shadow = boxMean(exclude, w, h, Math.max(1, Math.round(2 * unit)))
  for (const end of [dark, lit]) {
    const weight = new Float32Array(w * h)
    const active: number[] = []
    for (const i of region.pixels) {
      const d = (s.mean[i] - end.y) * (end === dark ? 1 : -1)
      const color = (s.red[i] - end.r) ** 2 + (s.blue[i] - end.b) ** 2
      const stable = 1 - smooth((s.contrast[i] / gap - 0.05) / 0.065)
      const light = 1 - smooth((Math.max(d, -d * 0.6) / gap - 0.12) / 0.18)
      const tint = 1 - smooth((color - 0.054) / 0.14)
      const transition = 1 - smooth((Math.max(0.72 * exclude[i], shadow[i]) - 0.03) / 0.19)
      const conf = stable * light * tint * gain[4 * i + 3] * transition
      if (conf > 0.001) {
        weight[i] = conf
        active.push(i)
      }
    }
    if (active.length < 128) continue
    const total = boxMean(weight, w, h, radius)
    const blend = boxMean(weight, w, h, Math.max(1, Math.round(2.6 * unit)))
    for (const i of active) {
      blend[i] = 0.98 * smooth((total[i] - 0.052) / 0.29) * smooth((blend[i] - 0.28) / 0.43) * Math.sqrt(weight[i])
      guide[4 * i + 3] *= 1 - blend[i]
    }
    const input = new Float32Array(w * h)
    for (let c = 0; c < 3; c++) {
      for (const i of active) input[i] = guide[4 * i + c] * weight[i]
      const average = boxMean(input, w, h, radius)
      for (const i of active) {
        const k = 4 * i + c
        const target = base[c] - average[i] / Math.max(total[i], 1e-5)
        gain[k] += (target - gain[k]) * blend[i]
      }
    }
  }
}

/**
 * 饱和色下有的通道会整片落入黑位，log 增益无法从零还原颜色。
 * 在同材质亮端上拟合一阶空间趋势，估计渐变底色。坐标中心化后
 * 只需求解 2×2 矩阵，岭项限制向小块采样区外的外推。
 */
function paintTrend(scene: Scene, s: Signals, { pixels }: Receiver, lit: Endpoint) {
  const { width, height } = scene
  let total = 0, x = 0, y = 0, z = 0, xx = 0, xy = 0, yy = 0, xz = 0, yz = 0
  for (const i of pixels) {
    const a = (i % width) / width, b = Math.floor(i / width) / height
    const e = s.mean[i] - lit.y
    if (Math.abs(e) > 0.72) continue
    const dc = (s.red[i] - lit.r) ** 2 + (s.blue[i] - lit.b) ** 2
    const w = (1 - (e / 0.72) ** 2) ** 2 / (1 + 15 * s.variance[i] + 32 * dc)
    x += w * a
    y += w * b
    z += w * e
    xx += w * a * a
    yy += w * b * b
    xy += w * a * b
    xz += w * a * e
    yz += w * b * e
    total += w
  }
  total = Math.max(total, 1e-5)
  x /= total
  y /= total
  const a = xx - total * x * x + 0.002 * total, b = xy - total * x * y, d = yy - total * y * y + 0.002 * total
  const u = xz - x * z, v = yz - y * z, det = a * d - b * b
  const dx = clamp((d * u - b * v) / det, -1.2, 1.2), dy = clamp((a * v - b * u) / det, -1.2, 1.2)
  return (i: number) => clamp(dx * (i % width / width - x) + dy * (Math.floor(i / width) / height - y), -0.48, 0.48)
}

/**
 * 只用于同一平面内有充分日光和色度证据的高饱和涂层。投影仍来自原片，
 * 纹理和异色标线交给 GPU 在原分辨率分离。这里的增益供邻域间接光和校准使用。
 */
function solvePaint(
  scene: Scene, s: Signals, region: Receiver, { dark, lit, confidence }: Pair,
  gain: Float32Array, guide: Float32Array, transmission: Uint8Array, projection: Uint8Array,
) {
  const gap = lit.y - dark.y
  const scale = (r: number, b: number) => Math.log2(0.2126 * 2 ** r + 0.7152 + 0.0722 * 2 ** b)
  const green = lit.y - scale(lit.r, lit.b)
  const tg = 2 ** (dark.y - scale(dark.r, dark.b) - green)
  const dr = lit.r - dark.r, db = lit.b - dark.b
  const span = Math.max(1e-4, dr * dr + db * db)
  const tr = byte(tg * 2 ** -dr), tb = byte(tg * 2 ** -db)
  const trend = paintTrend(scene, s, region, lit)
  const bright = [green + lit.r, green, green + lit.b]
  const exposure = (DIFFUSE_EXPOSURE - 1) * gap
  const ratio = 2 ** gap - 1
  const quality = smooth(confidence / 0.74)
  for (const i of region.pixels) {
    const k = i * 4
    const g = scene.linear[3 * i + 1] + 0.003
    const u = Math.log2((scene.linear[3 * i] + 0.003) / g) - dark.r
    const v = Math.log2((scene.linear[3 * i + 2] + 0.003) / g) - dark.b
    const c = sat((u * dr + v * db) / span)
    const dist = Math.hypot(u - dr * c, v - db * c)
    const support = 1 - smooth((dist - 0.54) / 0.45)
    const offset = trend(i)
    const y = s.logY[i] - offset
    const litFraction = sat((y - dark.y) / gap)
    const visibility = (2 ** (litFraction * gap) - 1) / ratio
    const mix = support * smooth((0.98 - litFraction) / 0.12)
    for (let j = 0; j < 3; j++) {
      const high = bright[j] + offset
      gain[k + j] = exposure + (high - guide[k + j]) * mix
      guide[k + j] = high
    }
    gain[k + 3] = quality
    guide[k + 3] = -gap
    transmission[k] = tr
    transmission[k + 1] = byte(tg)
    transmission[k + 2] = tb
    transmission[k + 3] = 0
    projection[k] = byte(1 - support * (1 - visibility))
    projection[k + 1] = byte(support)
  }
  return quality * region.pixels.length
}

function solveReceiver(
  scene: Scene, s: Signals, labels: Int32Array, region: Receiver, pair: Pair,
  gain: Float32Array, guide: Float32Array, transmission: Uint8Array, projection: Uint8Array, planar: boolean,
) {
  if (pair.saturated) return solvePaint(scene, s, region, pair, gain, guide, transmission, projection)
  const { dark, lit, confidence } = pair
  const { logY, low, contrast, red, blue } = s
  const gap = lit.y - dark.y
  const ratio = 2 ** gap - 1
  const dr = lit.r - dark.r, db = lit.b - dark.b
  const span = dr * dr + db * db
  const useChroma = smooth((span - 0.19) / 0.51)
  const separate = smooth((span - 0.09) / 0.29)
  const greenOf = (r: number, b: number) => Math.log2(0.2126 * 2 ** r + 0.7152 + 0.0722 * 2 ** b)
  const tg = 2 ** (-gap + greenOf(lit.r, lit.b) - greenOf(dark.r, dark.b))
  const tr = byte(tg * 2 ** -dr), tb = byte(tg * 2 ** -db)
  const baseR = dark.r + dr * 0.62, baseB = dark.b + db * 0.62
  const baseGreen = greenOf(baseR, baseB)
  const ref = dark.y + DIFFUSE_EXPOSURE * gap
  // 遮挡边缘本身会产生很细的高频信号。先在平缓处判断整个面有多少真实纹理，
  // 大片光洁的墙上，不能把一小簇叶影的轮廓当作材质起伏。
  let count = 0, total = 0
  for (const i of region.pixels) {
    if (contrast[i] > 0.16) continue
    total += s.grain[i]
    count++
  }
  const textured = count > 10 ? smooth((total / count - 0.08) / 0.34) : 1
  const texture = textured ? materialResidual(scene, s, labels, region, pair) : null
  const area = planar && confidence > 0.25 ? uniformExposure(scene, s, region, pair) : null
  const texturedFloor = !planar && region.normal[1] > 0.65 && confidence > 0.58 && textured > 0.25
    && region.pixels.length > 0.022 * scene.width * scene.height
  const exclude = texturedFloor ? new Float32Array(scene.width * scene.height) : undefined
  let coverage = 0
  for (const i of region.pixels) {
    // 对照平缓的低频分量估照明。边缘强度取局部均值的方差，因而不会把沥青颗粒、
    // 墙面粉刷纹等高频反差误判成阴影；只有在明暗交界处才跟随单像素的亮度。
    const grain = (0.82 + 0.18 * s.grain[i]) * textured
    const thin = separate && grain > 0.05 && contrast[i] > 0.04 && s.mean[i] < low[i]
      ? separate * thinShadow(s, labels, i, scene.width, dr, db) : 0
    const edge = Math.max(1 - grain, thin, smooth((contrast[i] - 0.05) / (0.06 + 0.044 * gap)))
    const y = low[i] + edge * (logY[i] - low[i])
    const green = scene.linear[3 * i + 1] + 0.003
    const r = red[i] + edge * (Math.log2((scene.linear[3 * i] + 0.003) / green) - red[i])
    const b = blue[i] + edge * (Math.log2((scene.linear[3 * i + 2] + 0.003) / green) - blue[i])
    const position = ((r - dark.r) * dr + (b - dark.b) * db) / Math.max(span, 1e-4)
    const c = sat(position)
    const t = (y - dark.y) / gap
    const distance = Math.hypot(r - dark.r - c * dr, b - dark.b - c * db)
    // 更深的环境阴影可能沿同一光色轨迹继续偏色。允许有限的外推，但仍保留超出的固有色。
    const limit = 0.49 / Math.max(Math.sqrt(span), 0.2)
    const extended = clamp(position, t < 0.12 ? -limit : 0, t > 0.88 ? 1 + limit : 1)
    const mismatch = Math.hypot(r - dark.r - extended * dr, b - dark.b - extended * db)
    const similar = 1 - smooth((mismatch - 0.35) / 0.63)
    // 高反照率标线即使处在阴影内也可能与高亮路面一样亮。色度与曝光明显冲突时，
    // 用光色色度推断日照，保留超出的材质亮度；极深物体和异色物体则回退。
    const chroma = useChroma * similar * Math.max(smooth(((t - c) * gap - 1) / 1.1), smooth(((c - t) * gap - 1.9) / 1.35))
    const outside = Math.max(dark.y - y, y - lit.y, 0)
    const range = 1 - smooth((outside - 1.83) / 1.34)
    const trust = smooth(confidence) * similar * Math.max(range, chroma)
    const fraction = sat(t + (c - t) * chroma)
    const visibility = (2 ** (fraction * gap) - 1) / ratio
    // 保留离开两端后的低频明度。斜率上限为 1，免得把木纹的轻微变化拉成深浅条带。
    const excess = Math.max(0, outside - 0.73)
    const tail = excess * excess / (0.45 + excess)
    const darkBoost = smooth((ref - y - 0.21) / 0.96) * separate
    const detail = separate * edge * grain * (1 - 0.44 * darkBoost)
    // 部分遮挡有很深的亮度谷，却未必达到背阴的蓝色。用线性光叠加
    // 估计混合带内的日照色占比 (1 − D/Y) / (1 − D/L)，避免把电线等
    // 窄半影认作木板缝。两端同色的明暗变化、离开光色轴的颜料仍保留纹理。
    const predicted = (1 - 2 ** (-fraction * gap)) / (1 - 2 ** -gap)
    const penumbra = separate * smooth((Math.min(c, 1 - c) - 0.025) / 0.12)
      * (1 - smooth((Math.abs(predicted - position) - 0.1) / 0.16))
      * (1 - smooth((distance - 0.12) / 0.2))
    const structure = (y < dark.y ? -tail : tail)
      + (detail > 0.02 ? 0.88 * detail * localDetail(s, labels, i, scene.width) : 0)
      + 0.86 * (texture?.[i] ?? 0) * grain * (1 - 0.78 * useChroma) * (1 - smooth(outside / 0.6))
    if (exclude) exclude[i] = Math.max(penumbra, thin) * smooth((c - 0.07) / 0.31)
    const material = structure * (1 - 0.96 * Math.max(penumbra, thin))
    const albedo = material + (y - dark.y - fraction * gap - material) * chroma
    const exposure = ref + albedo - y
    // 只收敛与明暗对同色的部分，保留超出光色轨迹的偏色。抑制混合半影里的蓝橙斑。
    const adapt = (0.996 - 0.22 * grain / (1 + 8 * span)) * (1 - smooth((distance - 0.17) / 0.49))
    const adjR = dark.r + dr * fraction
    const adjB = dark.b + db * fraction
    const k = 4 * i
    // 低照度下用于稳定分类的黑电平会改变色度。应用增益时逐渐回到实际的
    // 对数色比，避免木板在旧栏杆影子下面留下冷色带。
    const match = darkBoost * edge * adapt
    const photoR = adjR + adapt * (r - adjR) + match * (guide[k] - guide[k + 1] - r)
    const photoB = adjB + adapt * (b - adjB) + match * (guide[k + 2] - guide[k + 1] - b)
    const g = exposure + greenOf(photoR, photoB) - baseGreen
    gain[k] = g + baseR - photoR
    gain[k + 1] = g
    gain[k + 2] = g + baseB - photoB
    gain[k + 3] = trust
    guide[k + 3] = (edge + (1 - edge) * darkBoost * 0.45) * (1 - chroma)
    transmission[k] = tr
    transmission[k + 1] = byte(tg)
    transmission[k + 2] = tb
    transmission[k + 3] = byte((1 - 0.36 * darkBoost) * Math.max(grain, 0.67 * (1 - smooth((contrast[i] - 0.018) / 0.084))))
    // 分离材质时宁可多保留纹理；平移影子时判据反过来，错误的材质会产生第二个物体。
    const conflict = useChroma * smooth((Math.abs(t - c) * gap - 0.68) / 1.05)
    const support = (1 - conflict) * (1 - smooth((distance - 0.125) / 0.26))
      * (1 - smooth((outside - 0.55) / 0.75))
    projection[k] = byte(sat((visibility - 0.035) / 0.81))
    projection[k + 1] = byte(support)
    if (area) {
      const local = smooth((c - 0.58) / 0.27) * smooth((t - 0.62) / 0.24)
        - smooth((0.48 - c) / 0.28) * smooth((0.36 - t) / 0.24)
      const state = area[i] + 0.36 * local * (1 - Math.abs(area[i]))
      const sunny = state > 0
      const endpoint = sunny ? lit : dark
      const weight = Math.abs(state)
      const greenGain = ref - endpoint.y + greenOf(endpoint.r, endpoint.b) - baseGreen
      gain[k] += (greenGain + baseR - endpoint.r - gain[k]) * weight
      gain[k + 1] += (greenGain - gain[k + 1]) * weight
      gain[k + 2] += (greenGain + baseB - endpoint.b - gain[k + 2]) * weight
      gain[k + 3] += (smooth(confidence) - trust) * weight
      guide[k + 3] *= 1 - weight
      projection[k] += Math.round(((sunny ? 255 : 0) - projection[k]) * weight)
      projection[k + 1] = Math.max(projection[k + 1], byte(weight))
    }
    coverage += gain[k + 3]
  }
  if (exclude) {
    const green = ref - baseGreen
    steadyTexture(scene, s, region, pair, [green + baseR, green, green + baseB], exclude, gain, guide)
  }
  return coverage
}

/**
 * 对无把握的网格做归一化卷积。半径从大到小，邻近的可靠观测覆盖远处估计；
 * 最后恢复可信的硬边。每个接收面分开运算，墙后的颜色不会沿深度边缘流到地面。
 */
function filterProjection(scene: Scene, region: Receiver, projection: Uint8Array) {
  let left = scene.width, right = 0, top = scene.height, bottom = 0
  for (const i of region.pixels) {
    const x = i % scene.width, y = Math.floor(i / scene.width)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  const w = right - left + 1, h = bottom - top + 1
  const index = (i: number) => (Math.floor(i / scene.width) - top) * w + (i % scene.width) - left
  const energy = new Float32Array(w * h)
  const weight = new Float32Array(w * h)
  const visibility = new Float32Array(w * h)
  const quality = new Float32Array(w * h)
  for (const i of region.pixels) {
    const j = index(i)
    weight[j] = projection[i * 4 + 1] / 255
    energy[j] = weight[j] * projection[i * 4] / 255
  }
  for (const r of [14, 5, 1]) {
    const radius = Math.max(1, Math.round(r * Math.max(scene.width, scene.height) / 512))
    const a = boxMean(energy, w, h, radius)
    const b = boxMean(weight, w, h, radius)
    for (const i of region.pixels) {
      const j = index(i)
      const support = smooth((b[j] - 0.055) / 0.38)
      visibility[j] += (a[j] / Math.max(b[j], 0.001) - visibility[j]) * (r === 14 ? 1 : support)
      if (r === 14) quality[j] = smooth((b[j] - 0.12) / 0.58)
    }
  }
  const [x, y, z] = region.normal
  const length = Math.abs(x) + Math.abs(y) + Math.abs(z)
  const oct = (v: number, u: number) => byte(0.5 + 0.5 * (z >= 0 ? v / length : (1 - Math.abs(u) / length) * (v >= 0 ? 1 : -1)))
  const nx = oct(x, y), ny = oct(y, x)
  for (const i of region.pixels) {
    const j = index(i), k = 4 * i
    const raw = projection[k] / 255
    projection[k] = byte(visibility[j] + 0.84 * weight[j] * (raw - visibility[j]))
    projection[k + 1] = byte(quality[j])
    projection[k + 2] = nx
    projection[k + 3] = ny
  }
}

/**
 * 墙脚、窗框边缘缺少一两个像素的材质样本。把它们当作全光或全暗，沿斜射光
 * 反投到人物上都会被透视放大成锯齿。仅对光路使用归一化卷积，不补写照片增益。
 * 取样半径由分析尺度决定，视口缩放和分块导出下保持一致。
 */
function beamField(w: number, h: number, gain: Float32Array, t: Uint8Array, projection: Uint8Array) {
  const result = new Uint8Array(w * h * 4)
  const weight = new Float32Array(w * h)
  const values = new Float32Array(w * h)
  const radius = Math.max(1, Math.round(Math.max(w, h) / 245))
  const blur = (v: Float32Array) => boxMean(boxMean(v, w, h, radius), w, h, radius)
  for (let i = 0; i < weight.length; i++) {
    const k = 4 * i
    values[i] = smooth(projection[k + 1] / 110)
    weight[i] = values[i] * gain[k + 3]
  }
  const mass = blur(weight)
  const area = blur(values)
  for (let c = 0; c < 4; c++) {
    for (let i = 0; i < weight.length; i++) {
      values[i] = weight[i] * (c < 3 ? t[4 * i + c] : 255 - projection[4 * i])
    }
    const total = blur(values)
    for (let i = 0; i < weight.length; i++) {
      if (mass[i] < 0.015) continue
      const visibility = c < 3 ? 1 : smooth((area[i] - 0.04) / 0.44) * mass[i] / Math.max(area[i], 1e-5)
      result[4 * i + c] = Math.min(255, Math.round(total[i] * visibility / mass[i]))
    }
  }
  return result
}

/** 同面两点的局部中值，避免一次点到噪声。亮度差太小或跨面时不应用。 */
function fromSamples(scene: Scene, s: Signals, labels: Int32Array, samples: SunSamples) {
  const { width: w, height: h } = scene
  if (samples.some(({ x, y }) => !(x >= 0 && x <= 1 && y >= 0 && y <= 1))) return
  const ids = samples.map(({ x, y }) => Math.min(h - 1, Math.floor(y * h)) * w + Math.min(w - 1, Math.floor(x * w)))
  const id = labels[ids[0]]
  if (!(id > 0) || id !== labels[ids[1]]) return
  const median = (v: Float32Array, i: number) => {
    const values: number[] = []
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
      const j = i + y * w + x
      if (labels[j] === id && Math.abs(j % w - i % w) <= 2) values.push(v[j])
    }
    values.sort((a, b) => a - b)
    return values[values.length >> 1]
  }
  const [dark, lit] = ids.map((i) => ({ y: median(s.logY, i), r: median(s.red, i), b: median(s.blue, i) }))
    .sort((a, b) => a.y - b.y)
  const delta = lit.y - dark.y
  if (!(delta >= 0.48 && delta <= 5) || Math.hypot(lit.r - dark.r, lit.b - dark.b) > 2.3) return
  return { id, pair: { dark, lit, confidence: 1, saturated: clippedPaint(dark, lit) } }
}

export function estimateSunField(scene: Scene, fused: FuseOutput, samples?: SunSamples, shift = 0.1): SunField | undefined {
  const source = fused.candidates.findIndex((c) => c.type === 'directional')
  const sun = fused.candidates[source]
  if (fused.diffuse || !sun || sun.direction[1] < -0.1 || sun.intensity < 0.005) return
  const requireSun = sun.sources.includes('E')
  const { width, height } = scene
  const { labels, regions } = receivers(scene)
  if (!regions.length) return
  const s = signals(scene)
  const picked = samples && fromSamples(scene, s, labels, samples)
  const gain = new Float32Array(4 * width * height)
  const guide = new Float32Array(4 * width * height)
  const transmission = new Uint8Array(4 * width * height)
  const projection = new Uint8Array(4 * width * height)
  for (let i = 0; i < s.logY.length; i++) {
    for (let c = 0; c < 3; c++) guide[4 * i + c] = Math.log2(Math.max(scene.linear[3 * i + c], 1 / 1024))
  }
  let coverage = 0, stops = 0, direct = 0
  const solved: { region: Receiver; gap: number; weight: number }[] = []
  for (const region of regions) {
    const usePick = picked && picked.id === labels[region.pixels[0]]
    const pair = usePick ? picked.pair : estimatePair(scene, s, labels, region, requireSun)
    if (!pair) continue
    let weight = 0, exposure = 0
    const parts = usePick && !pair.saturated ? [{ region, pair }]
      : materials(scene, s, labels, region, pair, requireSun || !!usePick, !!usePick)
    for (const part of parts) {
      const area = solveReceiver(scene, s, labels, part.region, part.pair, gain, guide, transmission, projection, requireSun || !!usePick)
      exposure += area * (part.pair.lit.y - part.pair.dark.y)
      weight += area
    }
    filterProjection(scene, region, projection)
    coverage += weight
    const gap = exposure / Math.max(weight, 1e-6)
    stops += exposure
    solved.push({ region, gap, weight })
  }
  if (coverage < (picked ? 0.003 : 0.015) * width * height) return
  joinReceiverEdges(scene, { gain, transmission, projection })
  // 轮廓估计只知道像平面方位，z 原本仅为一个常数。当多个面支持直射时，
  // 在保持方位不变的条件下约束入射余弦，避免投射出指向墙背面的窗光。
  let d = sun.direction
  if (requireSun) {
    // 缺乏方位证据时取主接收面与画面上方的折中，给交互提供可见的初始照射。
    const n = solved.reduce((a, b) => a.weight > b.weight ? a : b).region.normal
    d = normalize([n[0], Math.max(0, n[1]) + 0.4, Math.max(0.28, n[2])])
  }
  const strong = solved.filter(({ weight, gap }) => weight > 0.09 * width * height && gap > 1.16)
  if (strong.length > 1 && sun.sources.every((s) => s === 'C' || s === 'D')) {
    for (const { region: { normal: n } } of strong) {
      if (n[2] < 0.65) continue
      for (let i = 0; i < 15 && d[2] < 0.82 && d[0] * n[0] + d[1] * n[1] + d[2] * n[2] < 0.32; i++) {
        d = normalize([d[0], d[1], d[2] + 0.075])
      }
    }
  }
  // 能从照片中同时量出多个可见遮挡物和对应投影时，用真实几何校正方位及仰角。
  const fit = !sun.sources.includes('A') || sun.weakSkySpot ? fitCastSun(scene, solved, gain, projection, d, shift) : undefined
  if (fit) d = fit.direction
  for (const { region, gap, weight } of solved) {
    const n = region.normal
    const cosine = (n[0] * d[0] + n[1] * d[1] + n[2] * d[2] + sun.softness) / (1 + sun.softness)
    // 斜入射面上的小法线误差会被余弦校正放大。保守限制校正，避免由一个面把整张图拉爆。
    direct += weight * (2 ** (gap * (1 - DIFFUSE_EXPOSURE)) - 1) / Math.max(0.45, cosine)
  }
  return {
    width, height, source, gain, guide, transmission, projection, direction: d, posts: fit?.posts,
    sampled: !!picked, sampleStops: picked && picked.pair.lit.y - picked.pair.dark.y,
    beams: beamField(width, height, gain, transmission, projection),
    coverage: coverage / (width * height), stops: stops / coverage, surfaces: solved.length, directRatio: direct / coverage,
  }
}
