/**
 * 无法形成平面的碎片表面（如叶簇）。只估计局部明暗是否与实测日光的色温变化相关，
 * 不能把每片叶子当成一小块墙，也不能从这里推断可平移的树影。
 */
import { clamp } from '@/algo/geometry'
import { boxMean } from '@/algo/raster'
import type { Scene } from './scene'
import type { SunField } from './sunField'

function ramp(x: number) {
  const t = clamp(x, 0, 1)
  return t * t * (3 - 2 * t)
}

/** 在可靠日照面上取光色变化的主方向，拒绝暖阴影、室内灯以及近中性的弱证据。 */
function daylightAxis(field: SunField) {
  if (field.stops < 1.35 || field.coverage < 0.05) return
  let r = 0, b = 0, mass = 0
  const t = field.transmission
  for (let k = 0; k < t.length; k += 16) {
    const confidence = field.gain[k + 3]
    if (confidence < 0.55 || !t[k + 1]) continue
    const dr = Math.log2((t[k + 1] + 1) / (t[k] + 1))
    const db = Math.log2((t[k + 1] + 1) / (t[k + 2] + 1))
    if (dr < 0.12 || db > -0.12) continue
    r += dr * confidence
    b += db * confidence
    mass += confidence
  }
  const length = Math.hypot(r, b)
  if (mass < 0.012 * field.width * field.height || length < 0.36 * mass) return
  return { r: r / length, b: b / length }
}

export function scatteredEvidence(scene: Scene, field: SunField, w: number, h: number) {
  const axis = daylightAxis(field)
  if (!axis) return
  const y = new Float32Array(w * h)
  const r = new Float32Array(w * h), b = new Float32Array(w * h)
  const valid = new Float32Array(w * h), depth = new Float32Array(w * h)
  const grain = new Float32Array(w * h)
  const { linear, luma } = scene
  for (let j = 0; j < y.length; j++) {
    const x = Math.floor(((j % w) + 0.5) * scene.width / w)
    const row = Math.floor(((j / w | 0) + 0.5) * scene.height / h)
    const i = row * scene.width + x
    if (scene.sky[i] > 0.25 || !(scene.depth[i] > 0) || field.gain[4 * i + 3] > 0.4) continue
    const g = linear[3 * i + 1] + 0.001
    y[j] = Math.log2(Math.max(luma[i], 1 / 1024))
    r[j] = Math.log2((linear[3 * i] + 0.001) / g)
    b[j] = Math.log2((linear[3 * i + 2] + 0.001) / g)
    valid[j] = 1
    depth[j] = scene.depth[i]
    const right = x + 1 < scene.width ? i + 1 : i - 1
    const below = row + 1 < scene.height ? i + scene.width : i - scene.width
    const detail = Math.abs(luma[i] - luma[right]) + Math.abs(luma[i] - luma[below])
    grain[j] = detail / (luma[i] + luma[right] + luma[below] + 0.012)
  }
  const votes = new Float32Array(w * h)
  for (let i = 0; i < y.length; i++) {
    if (!valid[i]) continue
    let support = 0
    for (let k = 0; k < 16; k++) {
      const x = (i % w) + ((k % 4) - 1.5) * 2
      const row = (i / w | 0) + ((k >> 2) - 1.5) * 2
      const j = x + row * w
      if (x < 0 || x >= w || !valid[j] || Math.abs(depth[i] - depth[j]) > 0.06 + 0.25 * depth[i]) continue
      const dy = y[i] - y[j]
      if (Math.abs(dy) < 0.8 || Math.abs(dy) > 5.8) continue
      const dr = (r[i] - r[j]) * Math.sign(dy)
      const db = (b[i] - b[j]) * Math.sign(dy)
      const along = dr * axis.r + db * axis.b
      const across = dr * axis.b - db * axis.r
      support += ramp((along - 0.04) / 0.48) / (1 + across * across)
    }
    votes[i] = support / 16
  }
  const structure = boxMean(grain, w, h, 3)
  const agreement = boxMean(votes, w, h, 4)
  return agreement.map((a, i) => valid[i] * ramp((a - 0.026) / 0.115) * ramp((structure[i] - 0.048) / 0.19))
}
