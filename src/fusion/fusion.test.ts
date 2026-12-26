import { describe, expect, it } from 'vitest'
import { inverseDepth, normalize, pixelToRay, PSEUDO_SCALE, unproject } from '@/algo/camera'
import { kelvinToRgb, nearestKelvin } from '@/algo/kelvin'
import { oklabImage } from '@/algo/oklab'
import type { Vec3 } from '@/algo/sh'
import {
  DEFAULT_LIGHTING,
  LIGHT_TYPE_TAG,
  newAreaLight,
  newDirectionalLight,
  newRimLight,
  newSpotLight,
  type Light,
} from '@/lighting/model'
import type { DepthResult } from '@/depth/protocol'
import { initialDoc, type DocState } from '@/state/store'
import { DEFAULT_FUSION } from './model'
import { characterNormals, inflateNormals, lineArtMask, RIM_DIST_RANGE, RIM_WIDTH, rimMap } from './normals'
import { effectiveFusionLight, fusionParams, packFusionLight, toneCurve } from './params'
import { characterBox, characterDepth, characterGround } from './placement'
import { ROW_BINS, type CharacterInfo } from './protocol'
import { shadowParams } from './shadow'
import { labStats, noiseSigma, whitePoint, type LabStats } from './stats'

/** 可复现的伪随机数（xorshift）与近似正态分布 */
function rng(seed: number) {
  let s = seed >>> 0 || 1
  const u = () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
  return { u, normal: () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u()) }
}

describe('character normals', () => {
  it('inflates a disk so that normals point outward near the silhouette and toward the camera inside', () => {
    const w = 64
    const alpha = new Float32Array(w * w).map((_, i) => (Math.hypot((i % w) - 31.5, Math.floor(i / w) - 31.5) < 25 ? 1 : 0))
    const n = inflateNormals(alpha, w, w, 10)
    const at = (x: number, y: number) => [n[(y * w + x) * 3], n[(y * w + x) * 3 + 1], n[(y * w + x) * 3 + 2]]
    // 右侧边缘朝右，上侧边缘朝上（图像 y 向下），中心朝向相机
    expect(at(55, 32)[0]).toBeGreaterThan(0.6)
    expect(at(32, 8)[1]).toBeGreaterThan(0.6)
    expect(at(32, 32)[2]).toBeGreaterThan(0.99)
  })

  it('detects dark thin lines as line art and marks them in the alpha channel', () => {
    const w = 48
    const rgb = new Float32Array(w * w * 3).fill(0.8)
    const alpha = new Float32Array(w * w).fill(1)
    for (let y = 0; y < w; y++) for (let c = 0; c < 3; c++) rgb[(y * w + 24) * 3 + c] = 0.05
    const luma = Float32Array.from({ length: w * w }, (_, i) => rgb[i * 3])
    const line = lineArtMask(luma, alpha, w, w)
    expect(line[10 * w + 24]).toBe(1)
    expect(line[10 * w + 10]).toBe(0)
    const packed = characterNormals({ width: w, height: w, rgb, alpha, depthNormal: null, weights: { depth: 0.5, inflate: 0.4, detail: 0.1 }, inflateRadius: 6 })
    expect(packed[(10 * w + 24) * 4 + 3]).toBe(0)
    expect(packed[(10 * w + 10) * 4 + 3]).toBe(255)
  })

  // 浅色圆盘（半径 40）带 2 像素深色外描边，左侧伸出一条半宽 6 的细条
  function outlined() {
    const w = 128
    const rgb = new Float32Array(w * w * 3)
    const alpha = new Float32Array(w * w)
    for (let y = 0; y < w; y++)
      for (let x = 0; x < w; x++) {
        const disk = Math.hypot(x + 0.5 - 80, y + 0.5 - 64) - 40
        const bar = Math.max(Math.abs(y + 0.5 - 64) - 6, Math.abs(x + 0.5 - 25) - 25)
        const d = Math.min(disk, bar)
        alpha[y * w + x] = d < 0 ? 1 : 0
        rgb.fill(d > -2 ? 0.08 : 0.8, (y * w + x) * 3, (y * w + x) * 3 + 3)
      }
    return { w, rgb, alpha }
  }

  it('finds the outer outline next to transparent pixels', () => {
    const { w, rgb, alpha } = outlined()
    const line = lineArtMask(Float32Array.from({ length: w * w }, (_, i) => rgb[i * 3]), alpha, w, w)
    // 圆盘最右侧的描边：x = 118、119
    for (let x = 118; x < 120; x++) expect(line[64 * w + x]).toBe(1)
    expect(line[64 * w + 100]).toBe(0)
  })

  it('starts the rim band inside the outline and narrows it on thin parts', () => {
    const { w, rgb, alpha } = outlined()
    const rim = rimMap({ width: w, height: w, rgb, alpha })
    // r 通道按同一局部带宽编码 [0, RIM_DIST_RANGE] 倍距离
    const t = (x: number, y: number) => (rim[(y * w + x) * 4] / 255) * RIM_DIST_RANGE
    // 描边内侧紧挨着的像素靠近带的起点，往里很快出带：带宽为长边的 2%（2.6 像素）
    expect(t(117, 64)).toBeLessThan(0.3)
    expect(t(115, 64)).toBeGreaterThan(0.9)
    // 细条半宽 6，带宽按局部半宽变窄：同样紧挨描边内侧的像素，在细条上比在圆盘上更靠近带外
    expect(t(20, 60)).toBeGreaterThan(t(80, 26) + 0.15)
    // 描边处 g / b 为 0，内部为 1
    expect(rim[(64 * w + 118) * 4 + 1]).toBe(0)
    expect(rim[(64 * w + 100) * 4 + 1]).toBe(255)
    // r 通道在 1× 与 2× 局部带宽之间保持连续梯度，支持独立轮廓光宽度 > 1
    const maxW = RIM_WIDTH * w
    const dist1x = t(Math.round(118 - maxW), 64)
    const dist2x = t(Math.round(118 - maxW * 2), 64)
    expect(dist1x).toBeGreaterThan(0.7)
    expect(dist1x).toBeLessThan(1.3)
    expect(dist2x).toBeGreaterThan(dist1x + 0.6)
    expect(dist2x).toBeGreaterThan(1.5)
    // a 通道独立保留剪影全局距离（按 maxWidth 归一化）
    expect(rim[(64 * w + 119) * 4 + 3]).toBeGreaterThan(0)
    expect(rim[(64 * w + 100) * 4 + 3]).toBe(255)
  })

  it('decays 2x wide standalone rim edge weight to zero at the center of a thin vertical strip', () => {
    const w = 512
    const rgb = new Float32Array(w * w * 3).fill(0.8)
    const alpha = new Float32Array(w * w)
    // 居中 20 像素宽的不透明竖条：x ∈ [246, 265]
    for (let y = 0; y < w; y++) {
      for (let x = 246; x < 266; x++) alpha[y * w + x] = 1
    }
    const rim = rimMap({ width: w, height: w, rgb, alpha })
    const rimW = 2
    const edgeWeight = (x: number, y: number) => {
      const dist = (rim[(y * w + x) * 4] / 255) * RIM_DIST_RANGE
      const u = Math.min(1, Math.max(0, dist / rimW))
      return (1 - u) ** 2
    }
    // 最外边缘有亮边，往竖条中心衰减至 0，不再出现恒定 0.25 亮带
    expect(edgeWeight(246, 256)).toBeGreaterThan(0.5)
    expect(edgeWeight(255, 256)).toBe(0)
    expect(edgeWeight(256, 256)).toBe(0)
  })
})

describe('statistics', () => {
  it('computes weighted Oklab quantiles and means', () => {
    const n = 1000
    const linear = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) linear.fill((i / (n - 1)) ** 2.2, i * 3, i * 3 + 3)
    const s = labStats(oklabImage(linear), new Float32Array(n).fill(1))!
    expect(s.quantiles[1]).toBeCloseTo(0.5 ** (2.2 / 3), 2)
    expect(Math.abs(s.mean[0]) + Math.abs(s.mean[1])).toBeLessThan(1e-3)
    expect(s.chromaP90).toBeLessThan(2e-3)
    // 只统计后一半
    const half = labStats(oklabImage(linear), Float32Array.from({ length: n }, (_, i) => (i >= n / 2 ? 1 : 0)))!
    expect(half.quantiles[0]).toBeGreaterThan(s.quantiles[1] - 0.01)
  })

  it('finds a tinted white point and pulls green casts toward the Planckian locus', () => {
    const n = 500
    const r = rng(3)
    const warm = kelvinToRgb(3500)
    const linear = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const g = r.u()
      for (let c = 0; c < 3; c++) linear[i * 3 + c] = g * warm[c]
    }
    const wp = whitePoint(linear, new Uint8Array(n).fill(1))
    expect(Math.abs(nearestKelvin(wp) - 3500)).toBeLessThan(250)
    const green = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) green.set([0.3, 0.6, 0.25], i * 3)
    const gw = whitePoint(green, new Uint8Array(n).fill(1))
    expect(gw[1] - Math.max(gw[0], gw[2])).toBeLessThan(0.25)
  })

  it('estimates the noise level of a textured image', () => {
    const w = 128
    const sigma = 0.02
    const r = rng(7)
    const rgb = new Float32Array(w * w * 3)
    for (let y = 0; y < w; y++)
      for (let x = 0; x < w; x++) {
        // 平滑渐变 + 一条硬边 + 噪声
        const base = 0.3 + 0.3 * (x / w) + (x > 80 ? 0.3 : 0)
        for (let c = 0; c < 3; c++) rgb[(y * w + x) * 3 + c] = base + sigma * r.normal()
      }
    for (const s of noiseSigma(rgb, w, w)) expect(Math.abs(s - sigma) / sigma).toBeLessThan(0.15)
  })
})

describe('fusion parameters', () => {
  const stats = (q: [number, number, number], chromaP90 = 0.1): LabStats => ({ quantiles: q, mean: [0, 0], cov: [0, 0, 0], chromaP90, weight: 1 })

  it('matches black level and midtones, lets highlights follow the exposure, and limits the contrast change', () => {
    const full = toneCurve(stats([0.2, 0.6, 0.9]), stats([0.1, 0.4, 0.7]), 1)
    expect(full.ys.map((y) => +y.toFixed(3))).toEqual([0.1, 0.4, 0.6])
    // 背景很平时，斜率被限制在下限，立绘的暗部不会被压成一片
    const flat = toneCurve(stats([0.2, 0.6, 0.9]), stats([0.45, 0.5, 0.52]), 1)
    expect(flat.ys[1] - flat.ys[0]).toBeCloseTo(0.4 * 0.4)
  })

  it('normalizes relighting to the frontal hemisphere average and only adds rim light for back lights', () => {
    const base = {
      fusion: DEFAULT_FUSION,
      fovDeg: 60,
      size: { width: 800, height: 600 },
      background: null,
      stats: null,
      ambient: undefined,
      center: { x: 400, y: 300 },
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    }
    const light = (direction: Vec3): Light => ({ ...newDirectionalLight(), direction, color: [1, 1, 1], intensity: 1, softness: 0 })
    const front = fusionParams({ ...base, lighting: { ...DEFAULT_LIGHTING, lights: [light([0, 0, 1])] } })
    // 正面光照下，朝向相机的法线 S(N) = 1，半球平均为 2/3
    expect(1 / front.inverseReference[0]).toBeCloseTo(2 / 3, 1)
    const unlit = fusionParams({ ...base, lighting: DEFAULT_LIGHTING })
    expect(unlit.relight).toBe(0)
    expect(unlit.rim).toBe(0)

    // 独立轮廓光不得参与 S_ref 归一化分母计算，加入极强轮廓光后正面曝光分母保持完全不变
    const strongRim = newRimLight([0, 0.3, -0.95], 5.0)
    const frontWithRim = fusionParams({ ...base, lighting: { ...DEFAULT_LIGHTING, lights: [light([0, 0, 1]), strongRim] } })
    expect(frontWithRim.inverseReference[0]).toBeCloseTo(front.inverseReference[0], 6)
    expect(frontWithRim.lights.map((l) => l.typeTag)).toEqual([LIGHT_TYPE_TAG.directional, LIGHT_TYPE_TAG.rim])

    // 聚光灯与矩形面光源可正确打包并贡献正的 S_ref 照度
    const spot = newSpotLight({ x: 400, y: 120, depth: 0.5 }, [0, -1, 0], 1.5, 2.5)
    const area = newAreaLight({ x: 200, y: 300, depth: 0.5 }, [1, 0, 0], 1.5, 2.5)
    const mixed = fusionParams({ ...base, lighting: { ...DEFAULT_LIGHTING, lights: [spot, area] } })
    expect(mixed.relight).toBeGreaterThan(0)
    expect(mixed.lights.map((l) => l.typeTag)).toEqual([LIGHT_TYPE_TAG.spot, LIGHT_TYPE_TAG.area])
  })

  it('keeps relighting active with stable reference when a narrow spotlight hits the face but misses the character center', () => {
    const base = {
      fusion: { ...DEFAULT_FUSION, relight: { ...DEFAULT_FUSION.relight, specular: 0.5 } },
      fovDeg: 60,
      size: { width: 800, height: 600 },
      background: null,
      stats: null,
      ambient: undefined,
      center: { x: 400, y: 300 },
      bounds: { x0: 300, y0: 120, x1: 500, y1: 480 },
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    }
    const deg = Math.PI / 180
    // 立绘中心位于 (400, 300)，脸部位于 (400, 180)；窄聚光灯（3°/5°）严格对准脸部三维位置，使中心完全落在光锥外
    const lampPos = { x: 400, y: 180, depth: 0.85 }
    const lampCam = unproject(lampPos, lampPos.depth, base.size, base.fovDeg, base.depthScale)
    const faceCam = unproject({ x: 400, y: 180 }, base.depth, base.size, base.fovDeg, base.depthScale)
    const centerCam = unproject(base.center, base.depth, base.size, base.fovDeg, base.depthScale)
    const dirToFace = normalize([faceCam[0] - lampCam[0], faceCam[1] - lampCam[1], faceCam[2] - lampCam[2]])
    const narrowSpot: Light = {
      ...newSpotLight(lampPos, dirToFace, 2.0, 2.5),
      color: [1, 1, 1],
      innerAngle: 3 * deg,
      outerAngle: 5 * deg,
    }
    // 严格验证：脸部有效光照为正（约 1.883），立绘中心落在光锥外（为 0）
    const packed = packFusionLight(narrowSpot, base.size, base.fovDeg, base.depthScale, Math.hypot(...centerCam))
    const atFace = effectiveFusionLight(packed, faceCam)
    const atCenter = effectiveFusionLight(packed, centerCam)
    expect(atFace.color[0]).toBeGreaterThan(1.5)
    expect(atCenter.color[0]).toBe(0)

    const p = fusionParams({ ...base, lighting: { lights: [narrowSpot], ambient: 0, analyzedFor: null } })
    expect(p.relight).toBeCloseTo(DEFAULT_FUSION.relight.strength, 6)
    expect(p.rim).toBeGreaterThan(0)
    expect(p.specular).toBeGreaterThan(0)
    expect(p.inverseReference[0]).toBeGreaterThan(0)
    expect(Number.isFinite(p.inverseReference[0])).toBe(true)

    // 光锥瞄准立绘中心时同样保持激活且参考亮度稳定
    const dirToCenter = normalize([centerCam[0] - lampCam[0], centerCam[1] - lampCam[1], centerCam[2] - lampCam[2]])
    const centeredSpot: Light = { ...narrowSpot, direction: dirToCenter }
    const pCenter = fusionParams({ ...base, lighting: { lights: [centeredSpot], ambient: 0, analyzedFor: null } })
    expect(pCenter.relight).toBeCloseTo(DEFAULT_FUSION.relight.strength, 6)
    expect(Number.isFinite(pCenter.inverseReference[0])).toBe(true)

    // 即便聚光灯完全背离立绘，开启重光照后仍保持启用（压暗而非突然关闭重光照）
    const awaySpot: Light = { ...narrowSpot, direction: [0, 0, 1] }
    const pAway = fusionParams({ ...base, lighting: { lights: [awaySpot], ambient: 0, analyzedFor: null } })
    expect(pAway.relight).toBeCloseTo(DEFAULT_FUSION.relight.strength, 6)
    expect(Number.isFinite(pAway.inverseReference[0])).toBe(true)
  })

  it('does not darken the character when ambient is present and a spotlight completely misses character bounds', () => {
    const ambient = new Array<number>(27).fill(0)
    // 恒定环境光 0.2（SH L0 系数：c0 * 0.282095 * 0.886227 = 0.2）
    for (let c = 0; c < 3; c++) ambient[c] = 0.2 / (0.282095 * 0.886227)
    const base = {
      fusion: DEFAULT_FUSION,
      fovDeg: 60,
      size: { width: 800, height: 600 },
      background: null,
      stats: null,
      ambient,
      center: { x: 400, y: 300 },
      bounds: { x0: 350, y0: 200, x1: 450, y1: 400 },
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    }
    const deg = Math.PI / 180
    const offSpot: Light = {
      ...newSpotLight({ x: 600, y: 300, depth: 0.85 }, [0, 0, -1], 2.0, 2.5),
      color: [1, 1, 1],
      innerAngle: 3 * deg,
      outerAngle: 5 * deg,
    }
    // 确认聚光灯在整个 100×200 立绘矩形内的直射贡献为 0
    const packed = packFusionLight(offSpot, base.size, base.fovDeg, base.depthScale, 1.5)
    for (let y = 200; y <= 400; y += 20) {
      for (let x = 350; x <= 450; x += 20) {
        const pt = unproject({ x, y }, base.depth, base.size, base.fovDeg, base.depthScale)
        expect(effectiveFusionLight(packed, pt).color[0]).toBe(0)
      }
    }
    const withoutSpot = fusionParams({ ...base, lighting: { lights: [], ambient: 1, analyzedFor: null } })
    const withSpot = fusionParams({ ...base, lighting: { lights: [offSpot], ambient: 1, analyzedFor: null } })
    expect(withSpot.relight).toBeCloseTo(withoutSpot.relight, 6)
    expect(withSpot.inverseReference[0]).toBeCloseTo(withoutSpot.inverseReference[0], 6)
    expect(withSpot.inverseReference[1]).toBeCloseTo(withoutSpot.inverseReference[1], 6)
    expect(withSpot.inverseReference[2]).toBeCloseTo(withoutSpot.inverseReference[2], 6)
  })

  it('keeps outside-cone exposure stable when a narrow spotlight sweeps across grid points', () => {
    const ambientVal = 0.03
    const ambient = new Array<number>(27).fill(0)
    // 恒定环境光（evalSh L0 系数：c0 * 0.282095 = ambientVal）
    for (let c = 0; c < 3; c++) ambient[c] = ambientVal / 0.282095
    const size = { width: 800, height: 600 }
    const fovDeg = 60
    const depth = 0.5
    const base = {
      fusion: DEFAULT_FUSION,
      fovDeg,
      size,
      background: null,
      stats: null,
      ambient,
      center: { x: 400, y: 300 },
      bounds: { x0: 200, y0: 50, x1: 600, y1: 550 },
      depth,
      depthScale: PSEUDO_SCALE,
    }
    const deg = Math.PI / 180
    const lampPos = { x: 400, y: 300, depth: 0.55 }
    const lampCam = unproject(lampPos, lampPos.depth, size, fovDeg, PSEUDO_SCALE)
    const multipliers: number[] = []
    for (const aimX of [400, 402, 403, 404, 405, 406, 408]) {
      const targetCam = unproject({ x: aimX, y: 300 }, depth, size, fovDeg, PSEUDO_SCALE)
      const dir = normalize([targetCam[0] - lampCam[0], targetCam[1] - lampCam[1], targetCam[2] - lampCam[2]])
      const spot: Light = {
        ...newSpotLight(lampPos, dir, 2.0, 2.5),
        color: [1, 1, 1],
        innerAngle: 3 * deg,
        outerAngle: 5 * deg,
      }
      const p = fusionParams({ ...base, lighting: { lights: [spot], ambient: 1, analyzedFor: null } })
      // 光锥外仅受恒定环境光照亮，漫反射倍率 = 1 + relight * (ambientVal * inverseReference[0] - 1)
      const mult = 1 + p.relight * (ambientVal * p.inverseReference[0] - 1)
      multipliers.push(mult)
      expect(mult).toBeGreaterThan(0.99)
      expect(mult).toBeLessThanOrEqual(1.0)
    }
    const spread = Math.max(...multipliers) - Math.min(...multipliers)
    expect(spread).toBeLessThan(0.002)
  })

  it('ignores empty AABB corners of a rotated character when computing spotlight reference exposure', () => {
    const ambientVal = 0.2
    const ambient = new Array<number>(27).fill(0)
    for (let c = 0; c < 3; c++) ambient[c] = ambientVal / 0.282095
    const size = { width: 800, height: 600 }
    const fovDeg = 60
    const depth = 0.5
    const deg = Math.PI / 180
    const lampPos = { x: 480, y: 380, depth: 0.85 }
    const lampCam = unproject(lampPos, lampPos.depth, size, fovDeg, PSEUDO_SCALE)
    const rayDir = normalize(lampCam)
    const spot: Light = {
      ...newSpotLight(lampPos, rayDir, 2.0, 2.5),
      color: [1, 1, 1],
      innerAngle: 3 * deg,
      outerAngle: 5 * deg,
    }

    for (const rotation of [0, Math.PI / 4]) {
      const doc: DocState = {
        ...initialDoc,
        background: { id: 'bg', name: 'bg', width: size.width, height: size.height, sourceWidth: size.width, sourceHeight: size.height, hasTransparency: false },
        character: { id: 'ch', name: 'ch', width: 100, height: 200, sourceWidth: 100, sourceHeight: 200, hasTransparency: true },
        charTransform: { x: 400, y: 300, scale: 1, rotation, flipX: false },
      }
      const corners = characterBox(doc)
      expect(corners).toHaveLength(4)
      const base = {
        fusion: DEFAULT_FUSION,
        fovDeg,
        size,
        background: null,
        stats: null,
        ambient,
        center: { x: 400, y: 300 },
        box: [corners[0], corners[1], corners[2], corners[3]] as const,
        depth,
        depthScale: PSEUDO_SCALE,
      }
      const withoutSpot = fusionParams({ ...base, lighting: { lights: [], ambient: 1, analyzedFor: null } })
      const withSpot = fusionParams({ ...base, lighting: { lights: [spot], ambient: 1, analyzedFor: null } })
      const mult = 1 + withSpot.relight * (ambientVal * withSpot.inverseReference[0] - 1)
      expect(mult).toBeCloseTo(1, 5)
      expect(withSpot.inverseReference[0]).toBeCloseTo(withoutSpot.inverseReference[0], 5)
    }
  })

  describe('per-light highlight normalization', () => {
    const size = { width: 800, height: 600 }
    const center = { x: 400, y: 300 }
    const params = (lights: Light[], ambient = 0.05) => fusionParams({
      fusion: { ...DEFAULT_FUSION, relight: { ...DEFAULT_FUSION.relight, specular: 0.5, rim: 0.6 } },
      size, center, fovDeg: 60, depth: 0.5, depthScale: PSEUDO_SCALE,
      bounds: { x0: 200, y0: 50, x1: 600, y1: 550 },
      background: null, stats: null,
      ambient: new Float64Array(27).fill(ambient / 0.282095, 0, 3),
      lighting: { ...DEFAULT_LIGHTING, lights },
    })
    const narrow = (x: number, depth: number, dir: Vec3) => ({
      ...newSpotLight({ x, y: 300, depth }, dir, 2, 2.5),
      innerAngle: 3 * Math.PI / 180,
      outerAngle: 5 * Math.PI / 180,
    })

    it('keeps a fixed light stable as a narrow spot moves off the right edge', () => {
      const front: Light = { ...newDirectionalLight(0.2), direction: [0, 0, 1] }
      const fixed = params([front])
      const at = unproject(center, 0.5, size, 60, PSEUDO_SCALE)
      for (const x of [602, 603, 604, 605]) {
        const edge = narrow(400 + (x - 400) * 0.65 / 0.6, 0.55, [0, 0, -1])
        const p = params([front, edge])
        expect(effectiveFusionLight(p.lights[1], at).color[0]).toBe(0)
        expect(p.lights[0].highlightScale).toBe(1)
        expect(p.specular / fixed.specular).toBeCloseTo(1, 3)
        expect(p.rim / fixed.rim).toBeCloseTo(1, 3)
        // 中心的漫反射未触及着色器的 4 倍上限，实际亮度也应稳定。
        const ratio = (0.05 + front.intensity) * p.inverseReference[0]
        expect(ratio).toBeLessThan(4)
        expect(ratio).toBeCloseTo(0.25 * fixed.inverseReference[0], 3)
      }
    })

    it('limits disjoint spots individually and preserves slots around an independent rim', () => {
      const spot = (x: number) => narrow(x, 0.85, pixelToRay({ x, y: 300 }, size, 60))
      const left = spot(300)
      const right = spot(500)
      const one = params([left], 0.2)
      const both = params([right, newRimLight(), left], 0.2)
      const at = unproject({ x: 300, y: 300 }, 0.5, size, 60, PSEUDO_SCALE)
      expect(effectiveFusionLight(both.lights[0], at).color[0]).toBe(0)
      expect(both.lights[1].highlightScale).toBe(1)
      expect(both.lights[2].highlightScale).toBeLessThan(1)
      for (const key of ['specular', 'rim'] as const) {
        expect(both[key] * both.lights[2].highlightScale).toBeCloseTo(one[key] * one.lights[0].highlightScale, 6)
      }
    })

    it('retains hemisphere normalization for a legacy directional backlight', () => {
      const p = params([{ ...newDirectionalLight(1), direction: [0, 0, -1] }])
      expect(p.lights[0].highlightScale).toBe(1)
      expect(p.rim).toBeCloseTo(11.496, 2)
    })
  })

  it('has no exposure or highlight jump across UI intensity and distance steps for a narrow spotlight without ambient', () => {
    const size = { width: 800, height: 600 }
    const fovDeg = 60
    const charDepth = 0.5
    const deg = Math.PI / 180
    const charCenterCam = unproject({ x: 400, y: 300 }, charDepth, size, fovDeg, PSEUDO_SCALE)
    const base = {
      fusion: { ...DEFAULT_FUSION, relight: { ...DEFAULT_FUSION.relight, specular: 0.5 } },
      fovDeg,
      size,
      background: null,
      stats: null,
      ambient: undefined,
      center: { x: 400, y: 300 },
      bounds: { x0: 200, y0: 50, x1: 600, y1: 550 },
      depth: charDepth,
      depthScale: PSEUDO_SCALE,
    }

    const evalSpot = (intensity: number, lampDepth: number) => {
      const spot: Light = {
        ...newSpotLight({ x: 400, y: 300, depth: lampDepth }, [0, 0, -1], intensity, 2.5),
        color: [1, 1, 1],
        innerAngle: 3 * deg,
        outerAngle: 5 * deg,
      }
      const p = fusionParams({ ...base, lighting: { lights: [spot], ambient: 0, analyzedFor: null } })
      const direct = effectiveFusionLight(p.lights[0], charCenterCam).color[0]
      // 与着色器一致：ratio = clamp(irradiance * inverseReference, 0, 4)，默认法线朝向相机 (0, 0, 1)
      const ratio = Math.min(Math.max(direct * p.inverseReference[0], 0), 4)
      const diffuseMult = 1 + p.relight * (ratio - 1)
      const specScaled = direct * p.lights[0].highlightScale * p.specular
      const rimScaled = direct * p.lights[0].highlightScale * p.rim
      return { diffuseMult, specScaled, rimScaled, p }
    }

    // 1. 按 UI 强度步长 0.02 连续扫描 0.02..3.00（包含原跳变点 0.56 -> 0.58）
    let prev = evalSpot(0.02, 0.55)
    for (let step = 2; step <= 150; step++) {
      const intensity = Number((step * 0.02).toFixed(2))
      const cur = evalSpot(intensity, 0.55)
      expect(Math.abs(cur.diffuseMult - prev.diffuseMult)).toBeLessThan(0.05)
      expect(Math.abs(cur.specScaled - prev.specScaled)).toBeLessThan(0.1)
      expect(Math.abs(cur.rimScaled - prev.rimScaled)).toBeLessThan(0.1)
      expect(Number.isFinite(cur.p.specular)).toBe(true)
      expect(Number.isFinite(cur.p.rim)).toBe(true)
      prev = cur
    }

    // 2. 固定强度 0.58，按 UI 距离步长 0.02 m 连续扫描 0.50 m..1.62 m（包含原跳变点 1.52 m -> 1.54 m）
    let prevDist = evalSpot(0.58, inverseDepth(0.5, PSEUDO_SCALE))
    for (let m = 52; m <= 162; m += 2) {
      const meters = m / 100
      const cur = evalSpot(0.58, inverseDepth(meters, PSEUDO_SCALE))
      expect(Math.abs(cur.diffuseMult - prevDist.diffuseMult)).toBeLessThan(0.05)
      expect(Math.abs(cur.specScaled - prevDist.specScaled)).toBeLessThan(0.1)
      expect(Math.abs(cur.rimScaled - prevDist.rimScaled)).toBeLessThan(0.1)
      prevDist = cur
    }
  })
})

describe('placement', () => {
  it('stands the character on the ground point and reads the median background depth around it', () => {
    const doc: DocState = {
      ...initialDoc,
      background: { id: 'bg', name: 'bg', width: 100, height: 100, sourceWidth: 100, sourceHeight: 100, hasTransparency: false },
      character: { id: 'ch', name: 'ch', width: 20, height: 40, sourceWidth: 20, sourceHeight: 40, hasTransparency: true },
      charTransform: { x: 50, y: 50, scale: 1, rotation: 0, flipX: false },
    }
    const bbox = { x0: 0.25, y0: 0, x1: 0.75, y1: 0.9 }
    // 自动：包围盒底边中点；手动：用户设置的立绘 UV
    expect(characterGround(doc, doc.background!, bbox)).toEqual({ x: 50, y: 66 })
    const manual = { ...doc, fusion: { ...doc.fusion, ground: { u: 0.5, v: 0.5 } } }
    expect(characterGround(manual, doc.background!, bbox)).toEqual({ x: 50, y: 50 })

    // 背景深度为 0.6，接地点处有一个噪点，中位数不受影响
    const depth = Float32Array.from({ length: 100 }, (_, i) => (i === 6 * 10 + 5 ? 0 : 0.6))
    const result = { guideSize: { width: 10, height: 10 }, depth } as DepthResult
    expect(characterDepth(doc, result, bbox)).toBeCloseTo(0.6)
  })
})

describe('standing shadow', () => {
  const doc: DocState = {
    ...initialDoc,
    background: { id: 'bg', name: 'bg', width: 100, height: 100, sourceWidth: 100, sourceHeight: 100, hasTransparency: false },
    character: { id: 'ch', name: 'ch', width: 20, height: 40, sourceWidth: 20, sourceHeight: 40, hasTransparency: true },
    charTransform: { x: 50, y: 50, scale: 1, rotation: 0, flipX: false },
  }
  const background = { guideSize: { width: 10, height: 10 }, depth: new Float32Array(100).fill(0.6) } as DepthResult
  // 不透明区域：脚部（底部几行）横跨 u = 0.4–0.6
  const rows = new Float32Array(ROW_BINS * 2).fill(-1)
  for (let b = 0; b < ROW_BINS * 0.9; b++) rows.set([0.4, 0.6], b * 2)
  const info: CharacterInfo = { bbox: { x0: 0.25, y0: 0, x1: 0.75, y1: 0.9 }, reliefMedian: 0.5, cut: false, rows, rowSpan: [0, 1] }
  const sun = { ...newDirectionalLight(1), direction: [-0.5, 0.7, 0.5] as Vec3, softness: 0 }
  const lighting = { ...DEFAULT_LIGHTING, lights: [sun] }
  const ambient = new Array(27).fill(0)
  for (let c = 0; c < 3; c++) ambient[c] = 0.3 / 0.282095 / 0.886227

  it('casts away from the light, sized from the feet and tinted by the remaining light', () => {
    const p = shadowParams({ doc: { ...doc, lighting }, background, info, ambient })!
    // 光从左前上方来：影子朝右、朝画面深处
    expect(p.cast.along[0]).toBeGreaterThan(0.5)
    expect(p.cast.along[2]).toBeLessThan(-0.5)
    expect(p.cast.lateral[0]).toBeGreaterThan(0)
    expect(p.cast.tanElevation).toBeCloseTo(0.7 / Math.hypot(0.5, 0.5), 1)
    // 接触阴影宽度来自脚部跨度（4 px 的一半 × 1.15）
    expect(p.contact.axes[0]).toBeCloseTo(2 * 1.15)
    for (const c of p.cast.tint) {
      expect(c).toBeGreaterThan(0.2)
      expect(c).toBeLessThan(0.9)
    }
  })

  it('does not draw shadows for a cut-off half-body character unless the ground point is set', () => {
    const cut = { ...info, bbox: { ...info.bbox, y1: 1 }, cut: true }
    expect(shadowParams({ doc, background, info: cut, ambient })).toBeNull()
    expect(shadowParams({ doc: { ...doc, fusion: { ...doc.fusion, ground: { u: 0.5, v: 0.9 } } }, background, info: cut, ambient })).not.toBeNull()
  })

  it('ignores standalone rim lights when selecting the main shadow-casting light', () => {
    const rim = newRimLight([0, 0.8, 0.6], 5.0)
    const rimOnly = shadowParams({ doc: { ...doc, lighting: { ...DEFAULT_LIGHTING, lights: [rim] } }, background, info, ambient })!
    expect(rimOnly.cast.strength).toBe(0)
    expect(rimOnly.map).toBeNull()
  })
})
