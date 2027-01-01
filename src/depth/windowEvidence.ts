/**
 * 透过开口看见的高亮远景并不一定是能收、投室内阴影的实墙。
 * 只在米制几何与原片颜色同时支持这一推断时降低遮挡可信度，不改变照片或天空遮罩。
 */
import type { DepthScale } from '@/algo/camera'
import type { Size } from './pipeline'

export interface WindowEvidence {
  /** 室内可见亮远景的整图置信度。 */
  confidence: number
  /** 远端正窗的框线范围，归一化文档坐标 [左, 上, 右, 下]。侧窗单独判断。 */
  bounds: [number, number, number, number]
  /** 每个投影网格点的透光估计，供光源空间投影使用。 */
  transmission: Uint8Array
}

interface BackgroundGuide {
  guideSize: Size
  depth: Float32Array
  normal: Uint8Array
  sky: Float32Array | null
  metricScale?: DepthScale
}

/** 首尾采样点均在画面内。网格最多 513 × 513 点，阴影几何必须采用同一采样格。 */
export function projectionGrid(width: number, height: number) {
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / 512))
  const columns = Math.ceil((width - 1) / stride) + 1
  const rows = Math.ceil((height - 1) / stride) + 1
  return { stride, columns, rows }
}

/** 在文档 UV 上查询透光置信度，供场景分析与环境光使用。稀疏网格的最后一格可能更窄。 */
export function windowSampler({ guideSize, windows }: { guideSize: Size, windows?: WindowEvidence }) {
  const { width, height } = guideSize
  const { columns, rows, stride } = projectionGrid(width, height)
  const data = windows?.transmission
  if (!data || columns < 2 || rows < 2 || data.length !== columns * rows) return () => 0
  return (u: number, v: number) => {
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return 0
    const x = Math.min(width - 1, Math.max(0, u * width - 0.5))
    const y = Math.min(height - 1, Math.max(0, v * height - 0.5))
    const i = Math.min(columns - 2, Math.floor(x / stride))
    const j = Math.min(rows - 2, Math.floor(y / stride))
    const tx = (x - i * stride) / Math.min(stride, width - 1 - i * stride)
    const ty = (y - j * stride) / Math.min(stride, height - 1 - j * stride)
    const k = j * columns + i
    const top = data[k] + tx * (data[k + 1] - data[k])
    const bottom = data[k + columns] + tx * (data[k + columns + 1] - data[k + columns])
    return (top + ty * (bottom - top)) / 255
  }
}

// 引导图采用 [0, 1] 的 sRGB，查表还原线性色，匹配着色端对亮度与色偏的判断。
const linear = Float32Array.from({ length: 256 }, (_, i) =>
  i < 11 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4)

function smooth(lo: number, hi: number, value: number) {
  const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)))
  return t * t * (3 - 2 * t)
}

/**
 * 暗框两边都是明亮远景，且边缘沿同一方向延续。要求横、竖两向都有支持，
 * 避免将完整的白墙、偏蓝的展板或地面反光当成透光结构。
 */
function frameSupport(input: BackgroundGuide, rgb: Float32Array, far: number, a: number, b: number) {
  const { width, height } = input.guideSize
  const { depth, normal, sky } = input
  const pitch = Math.max(2, Math.round(Math.max(width, height) / 128))
  const delta = Math.max(1, Math.floor(pitch / 2))
  const bright = (i: number) => rgb[3 * i + 1] > 0.53 && rgb[3 * i + 2] > rgb[3 * i] + 0.012
  const distant = (i: number) => normal[4 * i + 2] > 210 &&
    (a * depth[i] + b) * far < 1 / 0.68 && (!sky || sky[i] < 0.4)
  const stroke = (i: number, step: number) => {
    const lo = i - step, hi = i + step
    const contrast = Math.min(rgb[3 * lo + 1], rgb[3 * hi + 1]) - rgb[3 * i + 1]
    return contrast > 0.21 && bright(lo) && bright(hi)
  }
  let horizontal = 0, vertical = 0
  let left = width, right = 0, top = height, bottom = 0
  const crossbar = new Uint8Array(width)
  const dy = pitch * width
  for (let y = pitch; y < height - pitch; y++) {
    for (let x = pitch; x < width - pitch; x++) {
      const i = y * width + x
      if (stroke(i, pitch) && stroke(i + delta * width, pitch) && distant(i - pitch) && distant(i + pitch)) {
        vertical++
        top = Math.min(top, y)
        bottom = Math.max(bottom, y + delta)
      }
      if (stroke(i, dy) && stroke(i + delta, dy)) {
        if (distant(i - dy) && distant(i + dy)) {
          horizontal++
          left = Math.min(left, x)
          right = Math.max(right, x + delta)
        }
        crossbar[x] = 1
      }
    }
  }
  // 侧窗深度不一定远。只有本列附近也看得见横框，才允许偏冷的竖直亮面参与透光。
  const sideSupport = new Float32Array(width)
  for (let x = 0; x < width; x++) {
    let hits = 0
    for (let i = Math.max(0, x - pitch); i <= Math.min(width - 1, x + pitch); i++) hits += crossbar[i]
    sideSupport[x] = smooth(0.12, 0.75, hits / (2 * pitch + 1))
  }
  const bounds: WindowEvidence['bounds'] = [left / width, top / height, right / width, bottom / height]
  return { bounds, frame: smooth(0.00008, 0.0007, Math.min(horizontal, vertical) / (width * height)), sideSupport }
}

export function windowEvidence(input: BackgroundGuide, rgb: Float32Array): WindowEvidence | undefined {
  const { depth, normal, sky, metricScale } = input
  const { width, height } = input.guideSize
  if (!sky || !metricScale || metricScale.far <= 10 || rgb.length !== 3 * depth.length) return
  const { a, b, far } = metricScale
  const depths: number[] = []
  let ceiling = 0, floor = 0, opening = 0, total = 0

  // 粗采样确认顶面、地面、明显的远近分层及明亮的远端开口。普通浅色墙面本身不是证据。
  const step = Math.max(1, Math.floor(Math.max(width, height) / 80))
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = y * width + x
      total++
      if (sky[i] >= 0.4 || normal[4 * i + 3] < 145) continue
      const z = 1 / (a * depth[i] + b)
      if (!(z > 0 && z < far)) continue
      depths.push(z)
      const ny = normal[4 * i + 1] / 127.5 - 1
      if (y < height * 0.42 && ny < -0.6) ceiling++
      if (y > height * 0.56 && ny > 0.6) floor++
      if (z < far * 0.72 || normal[4 * i + 2] < 218) continue
      const r = rgb[i * 3], g = rgb[i * 3 + 1], blue = rgb[i * 3 + 2]
      opening += smooth(0.54, 0.78, g) * smooth(0.005, 0.07, blue - r)
    }
  }
  if (depths.length < 64 || ceiling < 0.018 * total || floor < 0.1 * total || opening < 0.002 * total) return
  depths.sort((x, y) => x - y)
  const median = depths[Math.floor(depths.length / 2)]
  const room = smooth(0.018, 0.077, ceiling / total) * smooth(0.1, 0.26, floor / total)
  const scale = smooth(10, 21, far) * smooth(1.9, 3.5, far / median)
  if (!(room * scale > 0.015)) return
  const { bounds, frame, sideSupport } = frameSupport(input, rgb, far, a, b)
  const confidence = room * scale * smooth(0.002, 0.016, opening / total) * frame
  if (!(confidence > 0.015)) return

  // 距离远、近似正面的亮远景通常只是深度模型推断出的背板。
  // 侧向候选还必须接近竖直且显著偏冷。暗窗框、梁柱与地面反射不应透光。
  const { stride, columns, rows } = projectionGrid(width, height)
  const transmission = new Uint8Array(columns * rows)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const i = Math.min(y * stride, height - 1) * width + Math.min(x * stride, width - 1)
      if (sky[i] > 0.5 || normal[4 * i + 3] < 128) continue
      const nx = normal[4 * i] / 127.5 - 1
      const ny = normal[4 * i + 1] / 127.5 - 1
      const nz = normal[4 * i + 2] / 127.5 - 1
      const z = 1 / (a * depth[i] + b)
      if (!(z > 0 && Number.isFinite(z))) continue
      const r = linear[Math.round(rgb[3 * i] * 255)]
      const g = linear[Math.round(rgb[3 * i + 1] * 255)]
      const blue = linear[Math.round(rgb[3 * i + 2] * 255)]
      const luma = r * 0.2126 + g * 0.7152 + blue * 0.0722
      const ratio = blue / Math.max(0.01, r)
      const front = smooth(0.66, 0.88, z / far) * smooth(0.55, 0.89, nz)
      // 同一房间里还可能有白墙或展板。只在有框线支持的范围附近弱化远端受影和投影。
      const u = (i % width + 0.5) / width, v = (Math.floor(i / width) + 0.5) / height
      const frameDistance = Math.min(u - bounds[0], v - bounds[1], bounds[2] - u, bounds[3] - v)
      const backdrop = front * smooth(-0.05, -0.012, frameDistance) * smooth(0.11, 0.36, luma) * (0.64 + 0.36 * smooth(0.62, 1.02, ratio))
      const side = smooth(0.13, 0.36, Math.abs(nx)) * (1 - smooth(0.1, 0.38, Math.abs(ny)))
      const depthSupport = smooth(0.5, 0.8, z / median)
      const glass = side * sideSupport[Math.min(width - 1, x * stride)] * depthSupport *
        smooth(1.025, 1.245, ratio) * smooth(0.12, 0.29, luma)
      transmission[y * columns + x] = Math.round(255 * confidence * Math.max(backdrop, 0.76 * glass))
    }
  }
  return { confidence, bounds, transmission }
}
