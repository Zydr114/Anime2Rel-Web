/**
 * 从相机看得到的表面构造投影网格，供方向光与局部灯共同使用。
 * 网格坐标采用相机空间，和立绘、背景材质中的米制坐标相同。
 */
import { Matrix4, Vector3 } from 'three/webgpu'
import type { DepthScale } from '@/algo/camera'
import { clamp, type Size } from '@/algo/geometry'
import { fromHalf } from '@/algo/half'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { projectionGrid } from '@/depth/windowEvidence'
import { appendPosts, preparePosts, type PostField } from './sunPosts'

export type SurfaceDepth = Pick<DepthResult, 'guideSize' | 'depth' | 'normal' | 'sky' | 'auxHalf' | 'windows'>

export interface SurfaceCamera {
  document: Size
  focal: number
  scale: DepthScale
  /** 仅当标定器确认了柱影才保留，用于细杆和连通横梁的静态几何约束。 */
  postField?: PostField
}

export interface SurfaceBounds {
  near: number
  far: number
  /** 视锥横纵半角的正切 */
  halfX: number
  halfY: number
}

export interface SunSurface extends SurfaceBounds {
  position: Float32Array
  /** 几何与透光不确定度，接收端按遮挡距离衰减。 */
  uncertainty: Float32Array
  /** RGB 是模型法线，A 是法线与几何斜率不一致的程度乘以法线置信度。 */
  sourceNormal: Uint8Array
  index: Uint32Array
}

// 远处投影对深度风险的权重。透光开口额外按其透射率削弱远投影。
export const DISTANT_LOSS = 0.78
const MAX_DEPTH_JUMP = 0.042
const SIDE_THRESHOLD = 0.018
// 深度平滑区域弃用图像引导中的高频起伏，断层处保留对齐后的轮廓。着色端需使用相同权重。
export const ALIGN_START = 0.02
export const ALIGN_END = 0.05

/**
 * 同一小片图像中，若原始深度和边缘对齐深度持续分歧，常见原因是树叶等亚像素层混叠。
 * 以 7×7 邻域的平均相对误差估计风险，截断极端值以保护单条清晰的建筑轮廓。
 */
function filterUncertainty(error: Float32Array, width: number, height: number) {
  const stride = width + 1
  const sums = new Float32Array(stride * (height + 1))
  for (let y = 0; y < height; y++) {
    let row = 0
    for (let x = 0; x < width; x++) {
      row += Math.min(error[y * width + x], 0.07)
      const i = y * stride + x + 1
      sums[i + stride] = sums[i] + row
    }
  }
  for (let y = 0; y < height; y++) {
    const t = Math.max(0, y - 3) * stride
    const b = Math.min(height, y + 4) * stride
    for (let x = 0; x < width; x++) {
      const l = Math.max(0, x - 3)
      const r = Math.min(width, x + 4)
      const mean = (sums[b + r] - sums[b + l] - sums[t + r] + sums[t + l]) / ((b - t) / stride * (r - l))
      error[y * width + x] = clamp((mean - 0.003) / 0.007, 0, 1)
    }
  }
}

export function buildSunSurface(depth: SurfaceDepth, camera: SurfaceCamera): SunSurface | null {
  const { width, height } = depth.guideSize
  const { focal, scale, document } = camera
  if (width < 2 || height < 2 || !(focal > 0 && document.width > 0 && document.height > 0)) return null
  const grid = projectionGrid(width, height)
  const { stride, columns, rows } = grid
  const posts = preparePosts(depth, camera, grid)
  const replaced = posts?.mask
  const reserve = posts?.reserve ?? 0
  const count = columns * rows
  const texel = (stride * document.width) / (width * focal)
  const texelY = (stride * document.height) / (height * focal)
  const distances = new Float32Array(count)
  const jump = new Float32Array(count)
  // 一格至多两个常规三角形，另预留每两个顶点一个侧面。树冠等高频轮廓不会无限增大缓冲区。
  const position = new Float32Array((count * 2 + reserve) * 3)
  const uncertainty = new Float32Array(count * 2 + reserve)
  const sourceNormal = new Uint8Array((count * 2 + reserve) * 4)
  const disagreement = new Float32Array(count)
  const elements = new Uint32Array(count * 9 + reserve * 6)
  const index = elements.subarray(0, count * 9)
  let vertices = count
  let indices = 0
  const sample: number[] = []
  const normals = depth.normal
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const x = Math.min(i * stride, width - 1)
      const y = Math.min(j * stride, height - 1)
      const pixel = y * width + x
      if (depth.sky && depth.sky[pixel] > 0.5) continue
      const inverse = scale.a * depth.depth[pixel] + scale.b
      if (!(inverse > 1 / scale.far)) continue
      const raw = scale.a * fromHalf(depth.auxHalf[4 * pixel]) + scale.b
      const delta = raw / inverse - 1
      const blend = clamp((ALIGN_END - Math.abs(delta)) / (ALIGN_END - ALIGN_START), 0, 1)
      const z = 1 / (inverse * (1 + delta * blend))
      if (!(z > 0 && z < scale.far)) continue
      const v = j * columns + i
      const rx = (((x + 0.5) / width - 0.5) * document.width) / focal
      const ry = ((0.5 - (y + 0.5) / height) * document.height) / focal
      position[v * 3] = rx * z
      position[v * 3 + 1] = ry * z
      position[v * 3 + 2] = -z
      distances[v] = z
      uncertainty[v] = Math.abs(delta)
      // 斜面上允许的相对深差与 |n·ray| 成反比。正面上的大跳变多为遮挡边界，不连成长三角形。
      const n = pixel * 4
      for (let k = 0; k < 4; k++) sourceNormal[4 * v + k] = normals[n + k]
      const nx = normals[n] / 127.5 - 1
      const ny = normals[n + 1] / 127.5 - 1
      const nz = normals[n + 2] / 127.5 - 1
      const slope = nx * rx + ny * ry - nz
      const incidence = Math.abs(slope)
      // 平面上逆深度与 n·ray 成正比。比较局部导数，跳过明显断层，给 RGBA8 法线留出量化余量。
      if (x + stride < width && y + stride < height) {
        const dx = scale.a * (depth.depth[pixel + stride] - depth.depth[pixel]) / inverse
        const dy = scale.a * (depth.depth[pixel + stride * width] - depth.depth[pixel]) / inverse
        if (Math.abs(dx) < 0.02 && Math.abs(dy) < 0.02) {
          const mismatch = Math.max(Math.abs(dx * slope / texel - nx), Math.abs(dy * slope / texelY + ny))
          disagreement[v] = Math.min(0.03, Math.max(0, mismatch - 0.008) * 0.4)
        }
      }
      jump[v] = Math.min(MAX_DEPTH_JUMP, 0.004 + (2.25 * texel) / Math.max(incidence, 0.04))
      if (count < 4096 || (i + 11 * j) % 47 === 0) sample.push(z)
    }
  }

  if (!sample.length) return null
  filterUncertainty(uncertainty, columns, rows)
  filterUncertainty(disagreement, columns, rows)
  for (let v = 0; v < count; v++) {
    sourceNormal[4 * v + 3] = Math.round(sourceNormal[4 * v + 3] * disagreement[v])
    jump[v] *= 1 - 0.55 * uncertainty[v]
  }
  sample.sort((a, b) => a - b)
  // 剔除极少数离群点与过远景物，避免远山或残留的天空深度占去整张阴影图的精度。
  const near = sample[Math.floor(sample.length * 0.005)] * 0.89
  const far = Math.min(sample[Math.floor(sample.length * 0.993)] * 1.06, near * 15)

  // 相机几乎擦过梁底或台面时，相邻样点也可能相差很远。检验两端法线是否吻合，
  // 并验证两点连线确实落在切平面上。三条边都通过才允许保留高深差的三角形。
  function tangent(a: number, b: number) {
    if (!distances[a] || !distances[b]) return false
    const da = distances[a], db = distances[b]
    if (Math.abs(da - db) > Math.min(da, db) * 0.19) return false
    if (sourceNormal[4 * a + 3] > 127 || sourceNormal[4 * b + 3] > 127) return false
    const ka = normalIndex(a), kb = normalIndex(b)
    if (normals[ka + 3] < 138 || normals[kb + 3] < 138) return false
    const nx = (normals[ka] + normals[kb]) / 255 - 1
    const ny = (normals[ka + 1] + normals[kb + 1]) / 255 - 1
    const nz = (normals[ka + 2] + normals[kb + 2]) / 255 - 1
    if (nx * nx + ny * ny + nz * nz < 0.99) return false
    const dx = position[3 * a] - position[3 * b]
    const dy = position[3 * a + 1] - position[3 * b + 1]
    const dz = position[3 * a + 2] - position[3 * b + 2]
    return Math.abs(nx * dx + ny * dy + nz * dz) < 0.13 * texel * Math.min(da, db) + 0.01 * Math.abs(dz)
  }

  function triangle(a: number, b: number, c: number) {
    if (replaced && (replaced[a] || replaced[b] || replaced[c])) return
    const lo = Math.min(distances[a], distances[b], distances[c])
    const hi = Math.max(distances[a], distances[b], distances[c])
    if (lo <= 0 || lo > far) return
    if (hi > lo * (1 + Math.min(jump[a], jump[b], jump[c])) && !(tangent(a, b) && tangent(b, c) && tangent(a, c))) return
    index[indices++] = a
    index[indices++] = b
    index[indices++] = c
  }

  function quad(a: number, b: number, c: number, d: number) {
    index[indices++] = a
    index[indices++] = b
    index[indices++] = c
    index[indices++] = c
    index[indices++] = b
    index[indices++] = d
  }

  function normalIndex(v: number) {
    const x = Math.min((v % columns) * stride, width - 1)
    const y = Math.min(Math.floor(v / columns) * stride, height - 1)
    return 4 * (y * width + x)
  }

  /**
   * 从轮廓向物体内部找相邻的近正交面。例如从台阶顶面越过折角看到前脸，便能
   * 用前脸在顶面法向上的跨度估计台阶厚度。只在反面仍被前景挡住时采用这条证据。
   */
  function measuredSide(a: number, b: number, step: number, limit: number, minimum: number): Vec3 | null {
    const ka = normalIndex(a - step)
    const kb = normalIndex(b - step)
    if (normals[ka + 3] < 125 || normals[kb + 3] < 125) return null
    const nx = (normals[ka] + normals[kb]) / 255 - 1
    const ny = (normals[ka + 1] + normals[kb + 1]) / 255 - 1
    const nz = (normals[ka + 2] + normals[kb + 2]) / 255 - 1
    if (nx * nx + ny * ny + nz * nz < 0.97) return null
    const z = distances[a]
    const qx = nx + nz * position[3 * a] / z
    const qy = -ny - nz * position[3 * a + 1] / z
    const horizontal = Math.abs(step) === 1
    const along = (horizontal ? qx : qy) * Math.sign(step)
    if (along < 0.12 || Math.abs(horizontal ? qy : qx) > along * 0.7) return null
    const plane = (v: number) => nx * position[3 * v] + ny * position[3 * v + 1] + nz * position[3 * v + 2]
    const offset = plane(a)
    if (offset > -z * 0.08) return null
    const alignment = (v: number) => {
      const k = normalIndex(v)
      return Math.abs(nx * (normals[k] / 127.5 - 1) + ny * (normals[k + 1] / 127.5 - 1) + nz * (normals[k + 2] / 127.5 - 1))
    }
    let extent = 0, face = 0, adjacent = 0, corner = 0
    for (let i = 1; i < limit && i <= 128; i++) {
      const v = a - i * step
      const w = b - i * step
      if (!distances[v] || !distances[w] || Math.abs(distances[v] - distances[w]) > z * jump[v]) break
      if (Math.abs(distances[v + step] - distances[v]) > z * 1.3 * Math.max(0.015, jump[v], jump[v + step])) break
      const t = offset - plane(v)
      if (t < -z * 0.025 || t > z * 0.4) break
      const dot = alignment(v)
      if (!adjacent && dot > 0.83 && t < z * 0.022) {
        face++
        continue
      }
      if (face < 2) break
      if (!adjacent && dot > 0.5 && t < z * 0.045 && corner++ < 4) continue
      if (dot > 0.57 || alignment(w) > 0.62 || Math.abs(offset - plane(w) - t) > z * 0.022 || t < extent - z * 0.004) break
      extent = Math.max(extent, t)
      adjacent++
    }
    extent = Math.min(extent, z * 2.5 * face * texel / Math.max(0.14, Math.abs(offset / z)))
    if (adjacent < 3 || extent < Math.max(minimum, z * texel * 1.5)) return null
    for (let i = 1; i <= 3; i++) {
      const t = extent * i / 3
      const end = z + nz * t
      const x = Math.round(a % columns - qx * t / (end * texel))
      const y = Math.round(Math.floor(a / columns) - qy * t / (end * texelY))
      if (x < 0 || x >= columns || y < 0 || y >= rows) return null
      const front = distances[y * columns + x]
      if (!front || front > end * 1.013) return null
    }
    return [nx * extent, ny * extent, nz * extent]
  }

  // 对掠射轮廓在最后一个样点外补半个采样格。由逆深度平面约束推算位置。
  function grazingEdge(a: number, b: number, step: number, limit: number) {
    if (limit < 2 || vertices + 2 > count * 2 || indices + 6 > index.length) return
    const horizontal = Math.abs(step) === 1
    const uvScale = horizontal ? texel : texelY
    const pa = normalIndex(a), pb = normalIndex(b)
    if (normals[pa + 3] < 144 || normals[pb + 3] < 144 || Math.max(uncertainty[a], uncertainty[b]) > 0.5) return
    const nx = (normals[pa] + normals[pb]) / 255 - 1
    const ny = (normals[pa + 1] + normals[pb + 1]) / 255 - 1
    const nz = (normals[pa + 2] + normals[pb + 2]) / 255 - 1
    if (nx * nx + ny * ny + nz * nz < 0.986) return
    if ((horizontal ? nx : -ny) * Math.sign(step) < 0.06) return
    const plane = (v: number) => nx * position[3 * v] + ny * position[3 * v + 1] + nz * position[3 * v + 2]
    const offset = plane(a)
    const incidence = -offset / distances[a]
    if (incidence < 0.018 || incidence > 0.35) return
    if (incidence > 0.08 && (!tangent(a, a - step) || !tangent(b, b - step))) return
    if (Math.abs(plane(b) - offset) > distances[a] * 0.0015) return

    for (let i = 0; i < 2; i++) {
      const v = i ? b : a
      const z = distances[v]
      const q = vertices + i
      // 网格隔点采样时再查一次原分辨率，分辨轮廓落在前半格还是后半格。
      let extent = 0.5
      if (stride === 2) {
        const raw = (normalIndex(v) >> 2) + Math.sign(step) * (horizontal ? 1 : width)
        const observed = 1 / (scale.a * depth.depth[raw] + scale.b)
        const d = (horizontal ? nx : -ny) * Math.sign(step) * uvScale * 0.5
        const predicted = z * incidence / (incidence - d)
        extent += Math.abs(observed / predicted - 1) < 0.008 ? 0.25 : -0.25
      }
      const shift = uvScale * Math.sign(step) * extent
      const x = position[3 * v] / z + (horizontal ? shift : 0)
      const y = position[3 * v + 1] / z - (horizontal ? 0 : shift)
      const depth2 = plane(v) / (nx * x + ny * y - nz)
      if (!(depth2 > z && depth2 < z * 1.17)) return
      position[3 * q] = x * depth2
      position[3 * q + 1] = y * depth2
      position[3 * q + 2] = -depth2
      uncertainty[q] = uncertainty[v]
    }
    quad(a, b, vertices, vertices + 1)
    vertices += 2
  }

  /** 缺少可信的折角时，按局部宽度补一小段沿视线的厚度，不把细杆连到远墙。 */
  function side(a: number, b: number, c: number, d: number, delta: number, limit: number) {
    if (replaced && (replaced[a] || replaced[b])) return
    if (vertices + 2 > count * 2) return
    const za = distances[a]
    const zb = distances[b]
    if (za <= 0 || zb <= 0 || Math.abs(zb / za - 1) > Math.min(jump[a], jump[b])) return
    // 天空或无效深度视作无限远，仅由局部宽度和轴深限制厚度。
    const gap = Math.min(distances[c] ? distances[c] / za : Infinity, distances[d] ? distances[d] / zb : Infinity) - 1
    if (gap < Math.max(SIDE_THRESHOLD, jump[a], jump[b])) return
    if (tangent(a, c) && tangent(b, d)) return
    grazingEdge(a, b, delta, limit)
    if (vertices + 2 > count * 2) return
    let span = 1
    while (span < limit && span < 32 && Math.abs(distances[a - span * delta] / za - 1) < 0.035 && Math.abs(distances[b - span * delta] / zb - 1) < 0.035) span++
    if (span < 2) return
    const factor = 1 + Math.min(0.075, 0.8 * gap, 0.83 * span * texel)
    const back = measuredSide(a, b, delta, limit, 1.15 * za * (factor - 1))
    for (let k = 0; k < 3; k++) {
      position[3 * vertices + k] = back ? position[3 * a + k] - back[k] : position[3 * a + k] * factor
      position[3 * (vertices + 1) + k] = back ? position[3 * b + k] - back[k] : position[3 * b + k] * factor
    }
    uncertainty[vertices] = uncertainty[a]
    uncertainty[vertices + 1] = uncertainty[b]
    quad(a, b, vertices, vertices + 1)
    vertices += 2
  }

  const discontinuities: number[] = []
  for (let j = 0; j + 1 < rows; j++) {
    for (let i = 0; i + 1 < columns; i++) {
      const a = j * columns + i
      const b = a + 1
      const c = a + columns
      const d = c + 1
      const lo = Math.min(distances[a], distances[b], distances[c], distances[d])
      const hi = Math.max(distances[a], distances[b], distances[c], distances[d])
      if (hi > lo * (1 + SIDE_THRESHOLD)) {
        if (lo > 0 && hi > lo * 1.035) discontinuities.push(a)
        side(a, c, b, d, 1, i + 1)
        side(b, d, a, c, -1, columns - i - 1)
        side(a, b, c, d, columns, j + 1)
        side(c, d, a, b, -columns, rows - j - 1)
      }
      // 选取跨越深差较小的对角线，使单个无效顶点只影响半格。
      if (Math.abs(distances[a] - distances[d]) < Math.abs(distances[b] - distances[c])) {
        triangle(a, c, d)
        triangle(d, b, a)
      } else {
        triangle(a, c, b)
        triangle(b, c, d)
      }
    }
  }

  // 从下半幅高可信的地面共识中估计支撑面。候选太少或不一致时不采用。
  function supportPlane() {
    const samples: number[][] = []
    const interval = Math.max(1, Math.floor(Math.max(rows, columns) / 64))
    let total = 0
    for (let j = Math.floor(rows * 0.56); j < rows; j += interval) {
      for (let i = 0; i < columns; i += interval) {
        total++
        const v = j * columns + i
        const z = distances[v]
        if (!z || uncertainty[v] > 0.38) continue
        const k = normalIndex(v)
        const ny = normals[k + 1] / 127.5 - 1
        if (ny < 0.85 || normals[k + 3] < 150) continue
        const nx = normals[k] / 127.5 - 1
        const nz = normals[k + 2] / 127.5 - 1
        const d = -nx * position[3 * v] - ny * position[3 * v + 1] + nz * z
        if (d > 0.07 * z && d < 0.85 * z) samples.push([nx, ny, nz, d])
      }
    }
    if (samples.length < Math.max(32, total * 0.14)) return null
    samples.sort((a, b) => a[3] - b[3])
    const [nx, ny, nz, d] = samples[Math.floor(samples.length * 0.55)]
    let votes = 0
    for (const s of samples) {
      if (s[0] * nx + s[1] * ny + s[2] * nz > 0.989 && Math.abs(s[3] - d) < d * 0.055) votes++
    }
    if (votes < samples.length * 0.56) return null
    return { nx, ny, nz, d }
  }
  const support = supportPlane()

  /**
   * 一根近柱会在相机深度的远墙上留下同形空洞，逆光时容易形成漏光条纹。
   * 在断层处沿行或列寻找同一平面的另一端。中间必须全是较近的实物，
   * 两端各两个顶点的法线与平面方程都要吻合。仅补后层，绝不把近柱连到墙上。
   */
  const maxSpan = Math.min(128, Math.floor(0.4 / texel))
  function bridge(a: number, step: number, down: number, span: number, visible: number) {
    if (replaced && (replaced[a] || replaced[a + down])) return
    if (indices + 6 > index.length) return
    const z = distances[a]
    if (Math.abs(distances[a + down] - z) > jump[a] * z) return
    if (Math.min(distances[a + step], distances[a + step + down]) > z * 0.964) return
    const k = normalIndex(a)
    if (normals[k + 3] < 120) return
    const nx = normals[k] / 127.5 - 1
    const ny = normals[k + 1] / 127.5 - 1
    const nz = normals[k + 2] / 127.5 - 1
    const plane = (v: number) => nx * position[3 * v] + ny * position[3 * v + 1] + nz * position[3 * v + 2]
    const offset = plane(a)
    if (offset > -z * 0.07) return
    const parallel = (v: number) => {
      const j = normalIndex(v)
      const dot = nx * (normals[j] / 127.5 - 1) + ny * (normals[j + 1] / 127.5 - 1) + nz * (normals[j + 2] / 127.5 - 1)
      return normals[j + 3] >= 120 && dot >= 0.965
    }
    const tolerance = z * 0.012
    if (!parallel(a + down) || Math.abs(plane(a + down) - offset) > tolerance) return
    let hidden = 0
    for (let i = 1; i <= span && i <= maxSpan; i++) {
      const b = a + i * step
      const d = b + down
      if (!distances[b] || !distances[d]) break
      const eb = plane(b) - offset
      const ed = plane(d) - offset
      if (Math.min(eb, ed) < -tolerance) break
      if (hidden === i - 1 && Math.min(eb, ed) > z * 0.055) hidden = i
      if (Math.max(eb, ed) > tolerance) continue
      if (i === 1 || Math.abs(distances[b] - distances[d]) > jump[b] * distances[b]) return
      if (!parallel(b) || !parallel(d)) continue
      if (step > 0) quad(a, a + down, b, d)
      return
    }

    // 只看见一端时（例如柱脚被矮台遮住），沿已验证的平面短距离延续。
    // 只补到前景后方。缺少地面证据时长度不超过可见段的 60%，随距离降低可信度。
    const vertical = support && step === columns && Math.abs(nx * support.nx + ny * support.ny + nz * support.nz) < 0.22
    if (hidden < 5 || offset > -z * (vertical ? 0.12 : 0.32) || uncertainty[a] > 0.65 || vertices + 2 > count * 2) return
    const cap = Math.min(128, Math.floor(0.13 / texel))
    let seen = 0
    for (let i = 1; i <= visible && i <= 2 * cap; i++) {
      const v = a - i * step
      if (Math.abs(plane(v) - offset) > tolerance || Math.abs(plane(v + down) - offset) > tolerance || !parallel(v)) break
      seen = i
    }
    let run = Math.min(hidden, Math.floor(seen * 0.6), cap)
    let risk = 0.75
    // 支撑面清楚且垂直面连续时，求当前像素列与两平面交线的投影交点。
    // 避免截断柱脚，也不能穿过地板或越过相机可见的轮廓。
    if (support && vertical && seen >= 12) {
      const h = position[3 * a] * support.nx + position[3 * a + 1] * support.ny - z * support.nz + support.d
      const denom = offset * support.ny + support.d * ny
      const foot = Math.floor(offset * h / (z * texelY * denom))
      if (foot >= 0 && foot <= Math.min(hidden + 1, Math.floor(seen * 0.75), cap * 1.8)) {
        run = Math.min(hidden, foot)
        risk = 0.38
      }
    }
    if (run < 5) return
    for (let k = 0; k < 2; k++) {
      const v = a + k * down + run * step
      const s = offset / plane(v)
      if (!(s > 1.02 && Math.abs(distances[v] * s / z - 1) < 0.18)) return
      const p = vertices + k
      for (let c = 0; c < 3; c++) position[3 * p + c] = position[3 * v + c] * s
      uncertainty[p] = risk
    }
    quad(a, a + down, vertices, vertices + 1)
    vertices += 2
  }
  for (const v of discontinuities) {
    const x = v % columns
    const y = Math.floor(v / columns)
    bridge(v, 1, columns, columns - 1 - x, x)
    bridge(v + 1, -1, columns, x + 1, columns - 2 - x)
    bridge(v, columns, 1, rows - 1 - y, y)
    bridge(v + columns, -columns, 1, y + 1, rows - 2 - y)
  }

  if (posts) {
    const end = appendPosts({ position, uncertainty, index: elements }, posts.bars, vertices, indices)
    vertices = end.vertices
    indices = end.indices
  }
  if (!indices) return null
  // 仅削弱开口对远处的遮挡，不改网格连接、实际深度和天空判定。
  const transmission = depth.windows?.transmission
  if (transmission?.length === count) {
    for (let v = 0; v < count; v++) {
      uncertainty[v] = Math.max(uncertainty[v], transmission[v] / (255 * DISTANT_LOSS))
    }
  }

  return {
    position: position.subarray(0, vertices * 3),
    uncertainty: uncertainty.subarray(0, vertices),
    sourceNormal: sourceNormal.subarray(0, vertices * 4),
    index: elements.subarray(0, indices),
    near, far,
    halfX: document.width / (2 * focal),
    halfY: document.height / (2 * focal),
  }
}

/**
 * 轴向为 −L 的太阳相机。用 w = 1 + k·(P·v) 提高近处的纹素密度，v 与光线正交，
 * 所以沿光线移动时 w 和 UV 恒定，深度仍是线性的。视锥可能跨过奇点时用正交投影。
 */
export function sunProjection(direction: Vec3, bounds: SurfaceBounds) {
  const { halfX, halfY, near, far } = bounds
  const light = new Vector3(...direction).normalize()
  const u = new Vector3(-light.y, light.x, 0)
  if (u.lengthSq() < 1e-12) u.set(1, 0, 0).cross(light)
  u.normalize()
  const v = u.clone().cross(light).normalize()
  const beta = -v.z - Math.abs(v.x) * halfX - Math.abs(v.y) * halfY
  const warp = (0.8 * Math.max(0, beta)) / near
  const axes = [u, v, light.clone().negate()]
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (const z of [near, far]) {
    for (const x of [-halfX, halfX]) {
      for (const y of [-halfY, halfY]) {
        const p = new Vector3(x * z, y * z, -z)
        const w = 1 + warp * p.dot(v)
        axes.forEach((axis, i) => {
          const q = p.dot(axis) / w
          lo[i] = Math.min(lo[i], q)
          hi[i] = Math.max(hi[i], q)
        })
      }
    }
  }
  // 视锥八角映到 UVZ 的 [0,1]，留 2% 边距给滤波。
  const range = hi.map((value, i) => (value - lo[i]) * 1.04) as Vec3
  const matrix = new Matrix4()
  const e = matrix.elements
  axes.forEach((axis, i) => {
    const offset = 0.5 - (lo[i] + hi[i]) / (2 * range[i])
    const row = axis.clone().divideScalar(range[i]).addScaledVector(v, offset * warp)
    e[i] = row.x
    e[4 + i] = row.y
    e[8 + i] = row.z
    e[12 + i] = offset
  })
  e[3] = warp * v.x
  e[7] = warp * v.y
  e[11] = warp * v.z
  return { u, v, light, warp, matrix, range }
}
