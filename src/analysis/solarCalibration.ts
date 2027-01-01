/** 用同一材质的两种受光状态校正全局拟合。只修改这次分析新建的灯，绝不改动工程灯表。 */
import { luminance } from '@/algo/cat'
import { normalizeColor } from '@/algo/color'
import { clamp } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { MAX_CANDIDATES, type FuseOutput } from './fuse'
import type { SunSamples } from './protocol'
import type { Scene } from './scene'
import { estimateSunField, type SunField } from './sunField'

const sat = (x: number) => clamp(x, 0, 1)
const logContrast = (v: number) => Math.log2(255 / clamp(v, 9, 216) - 1)

/**
 * 俯拍路面等单一平面无法靠形体明暗反推太阳，仍可能直接量到强烈、偏蓝的
 * 投影。只有同材质明暗对单独通过色度、面积、邻接检验才提供可编辑的参考灯。
 * 方位不可观测，单独标明来源，不把它报作高置信度的定向估计。
 */
export function detectDaylight(scene: Scene, fused: FuseOutput, samples?: SunSamples, shift?: number) {
  const diffuse = fused.diffuse
  const source = fused.candidates.find((l) => l.type === 'directional')
  if (!diffuse && source && source.direction[1] >= -0.1) return estimateSunField(scene, fused, samples, shift)
  // 云天拟合有时会把有直射的地面简化为一个很软的天顶灯。只有已有方向
  // 候选且大面积同材质的证据充分时才能推翻它，纯漫射无灯场景仍主动放弃。
  if (!samples && (diffuse ? !source : !!source)) return
  const test: FuseOutput = {
    ...fused, diffuse: false,
    candidates: [{
      type: 'directional', direction: [0, 0.8, 0.6], position: null, color: [1, 0.94, 0.85],
      intensity: 0.44, softness: 0.13, confidence: 0.24, sources: ['E'],
    }, ...fused.candidates.filter((l) => l.type !== 'directional')],
  }
  const field = estimateSunField(scene, test, samples, shift)
  if (!field || (!field.sampled && (field.coverage < (diffuse ? 0.18 : 0.075) || field.stops < (diffuse ? 1.46 : 1.15)))) return
  fused.diffuse = false
  fused.candidates = test.candidates.slice(0, MAX_CANDIDATES)
  return field
}

export function calibrateSun(fused: FuseOutput, field: SunField) {
  const l = fused.candidates[field.source]
  l.direction = field.direction
  const { ambient: sh } = fused
  const sky: Vec3 = [sh[0], sh[1], sh[2]]
  const ambient = 0.282095 * luminance(sky)
  const confidence = sat((field.coverage - 0.04) / 0.22) * sat((field.stops - 1) / 1.25)

  // 有大面积日照证据时，亮斑检测更容易拾取金属、漆面的日光反射。
  // 只降低弱候选的先验。保留灯位、手动启用能力和高置信度的实际灯具。
  for (const p of fused.candidates) {
    if (p.type === 'point') p.confidence *= 1 - 0.52 * confidence * sat((0.84 - p.confidence) / 0.15)
  }

  // 假设两处的环境项相同，T = A / (A + S)，因此 S / A = 1/T - 1。
  // 再除以绿色通道，未知的入射余弦和材质反照率都消掉。极暗和饱和值不参与。
  const measuredDisc = l.sources.includes('A') && !(l.weakSkySpot && field.posts?.length)
  if (confidence > 0 && !measuredDisc && Math.min(...sky) > 0.001 && Math.min(...l.color) > 0.015) {
    const t = field.transmission
    let mass = 0, r = 0, b = 0, second = 0
    for (let i = 0; i < t.length; i += 36) {
      const w = field.gain[i + 3]
      if (w < 0.54 || t[i + 1] < 8 || t[i + 1] > 150) continue
      const g = logContrast(t[i + 1])
      const dr = clamp(logContrast(t[i]) - g, -1.4, 1.4)
      const db = clamp(logContrast(t[i + 2]) - g, -1.4, 1.4)
      mass += w
      r += w * dr
      b += w * db
      second += w * (dr * dr + db * db)
    }
    if (mass > 0.008 * field.width * field.height) {
      const dr = r / mass, db = b / mass
      const variance = Math.max(0, second / mass - dr * dr - db * db)
      const residual = (d: number, c: number) => d - Math.log2((l.color[c] * sky[1]) / (l.color[1] * sky[c]))
      const er = residual(dr, 0), eb = residual(db, 2)
      const weight = confidence * sat((Math.hypot(er, eb) - 0.55) / 1.45)
        * (1 - 0.36 * l.confidence) / (1 + variance * 1.4)
      if (weight > 0.001) {
        // 有效光色差异在对数域分配给两种光源，保持各自的总亮度和照片白平衡。
        const delta = [er, 0, eb].map((v) => 2 ** (clamp(v, -2.5, 2.5) * weight * 0.5))
        const direct = normalizeColor(l.color.map((v, c) => v * delta[c]))
        l.intensity *= luminance(l.color) / luminance(direct)
        l.color = direct
        const adjusted = sky.map((v, c) => v / delta[c]) as Vec3
        const scale = luminance(sky) / luminance(adjusted)
        for (let k = 0; k < sh.length; k++) sh[k] *= scale / delta[k % 3]
      }
    }
  }
  // 仅靠法线拟合遇到大片同一平面时强度不可辨。将实测直射换算到环境 SH 的量纲。
  const estimate = (ambient + 0.04) * field.directRatio / Math.max(luminance(l.color), 0.55)
  const target = clamp(estimate, l.intensity, Math.max(l.intensity, Math.min(l.intensity * 4, 1.3)))
  l.intensity += confidence * (target - l.intensity)
}
