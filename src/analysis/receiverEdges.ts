/** 仅对两个已测面相交时因法线过渡留下的窄缝插值，不跨越深度断层或整块未知材质。 */
import { clamp } from '@/algo/geometry'
import type { Scene } from './scene'
import type { SunField } from './sunField'

export function joinReceiverEdges(scene: Scene, maps: Pick<SunField, 'gain' | 'transmission' | 'projection'>) {
  const { width: w, height: h, sky, linear, luma, depth, normal } = scene
  const { gain, transmission, projection } = maps
  // 判据冻结在插值以前，避免从一处补出的值继续向外扩散。
  const valid = new Uint8Array(w * h)
  for (let i = 0; i < valid.length; i++) valid[i] = +(gain[4 * i + 3] > 0.53 && projection[4 * i + 1] > 50)
  const span = Math.max(2, Math.round(Math.max(w, h) / 130))
  const search = (i: number, step: number, maxDistance: number) => {
    for (let k = 1; k <= maxDistance; k++) {
      const j = i + step * k
      if (sky[j] > 0.25 || Math.abs(depth[i] - depth[j]) > 0.018 + 0.075 * depth[i]) break
      if (valid[j]) return j
    }
    return -1
  }
  const join = (i: number, dir: number, left: number, right: number) => {
    const a = search(i, -dir, Math.min(left, span - 1))
    if (a < 0) return false
    const b = search(i, dir, Math.min(right, span - (i - a) / dir))
    if (b < 0) return false
    let dot = 0, numerator = 0, denominator = 0
    for (let c = 0; c < 3; c++) {
      dot += normal[3 * a + c] * normal[3 * b + c]
      const delta = linear[3 * b + c] - linear[3 * a + c]
      numerator += delta * (linear[3 * i + c] - linear[3 * a + c])
      denominator += delta * delta
    }
    if (dot > 0.85 || dot < -0.25) return false
    // 原片像素近似是两种颜色按覆盖率混合。先在线性域混合两侧的漫射颜色，
    // 再转回对数增益。小亮度差时退回像素距离，以保留墙脚的材质与暗接触。
    const reg = (0.04 + 0.1 * luma[i]) ** 2
    const t = clamp((numerator + reg * (i - a) / (b - a)) / (denominator + reg), 0, 1)
    const mix = (x: number, y: number) => x + (y - x) * t
    const expected = mix(luma[a], luma[b])
    if (luma[i] < 0.32 * expected || luma[i] > 2.5 * expected) return false
    for (let c = 0; c < 3; c++) {
      const ca = linear[3 * a + c] + 0.001, cb = linear[3 * b + c] + 0.001
      const result = mix(ca * 2 ** gain[4 * a + c], cb * 2 ** gain[4 * b + c])
      gain[4 * i + c] = Math.log2(result / mix(ca, cb))
    }
    gain[4 * i + 3] = mix(gain[4 * a + 3], gain[4 * b + 3])
    for (let c = 0; c < 4; c++) {
      transmission[4 * i + c] = Math.round(mix(transmission[4 * a + c], transmission[4 * b + c]))
      projection[4 * i + c] = c < 2 ? Math.round(mix(projection[4 * a + c], projection[4 * b + c])) : projection[4 * (t < 0.5 ? a : b) + c]
    }
    return true
  }
  for (let i = 0; i < valid.length; i++) {
    if (sky[i] > 0.25 || !(depth[i] > 0) || gain[4 * i + 3] > 0.001 || projection[4 * i + 2] || projection[4 * i + 3]) continue
    const x = i % w, y = i / w | 0
    if (!join(i, w, y, h - 1 - y)) join(i, 1, x, w - 1 - x)
  }
}
