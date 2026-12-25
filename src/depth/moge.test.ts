import { describe, expect, it } from 'vitest'
import { mogeOutputsToGeometry, recoverFocalShift, toMogeInput } from './moge'

describe('toMogeInput', () => {
  it('converts interleaved RGB [0,1] to NCHW without ImageNet normalization', () => {
    const guide = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6])
    const tensor = toMogeInput(guide, { width: 2, height: 1 })
    expect(Array.from(tensor).map((v) => Number(v.toFixed(4)))).toEqual([0.1, 0.4, 0.2, 0.5, 0.3, 0.6])
  })
})

describe('recoverFocalShift', () => {
  it('recovers exact focal, shift and FoV from synthetic pinhole affine point map', () => {
    const w = 32
    const h = 24
    const diag = Math.hypot(w, h)
    const trueFocal = 1.15
    const trueShift = 1.4
    const points = new Float32Array(w * h * 3)
    const mask = new Float32Array(w * h).fill(1)
    const spanX = (w / diag) * ((w - 1) / w)
    const spanY = (h / diag) * ((h - 1) / h)

    for (let y = 0; y < h; y++) {
      const v = -spanY + (2 * spanY * y) / (h - 1)
      for (let x = 0; x < w; x++) {
        const u = -spanX + (2 * spanX * x) / (w - 1)
        // 斜坡平面，确保深度有变化可解出 shift 和 focal
        const trueZ = 2.0 + 3.0 * (y / (h - 1)) + 0.8 * (x / (w - 1))
        const px = (u * trueZ) / trueFocal
        const py = (v * trueZ) / trueFocal
        const pz = trueZ - trueShift
        const i = (y * w + x) * 3
        points[i] = px
        points[i + 1] = py
        points[i + 2] = pz
      }
    }

    const res = recoverFocalShift(points, w, h, mask)
    expect(res.shift).toBeCloseTo(trueShift, 3)
    expect(res.focal).toBeCloseTo(trueFocal, 3)
    const expectedFovLong = (2 * Math.atan(w / diag / trueFocal) * 180) / Math.PI
    expect(res.fovLongDeg).toBeCloseTo(expectedFovLong, 2)
  })
})

describe('mogeOutputsToGeometry', () => {
  it('converts OpenCV normals to camera space, applies metric scale, and extracts sky mask', () => {
    const w = 16
    const h = 16
    const diag = Math.hypot(w, h)
    const focal = 1.0
    const shift = 0.5
    const metricScale = 2.5
    const span = (w / diag) * ((w - 1) / w)

    const points = new Float32Array(w * h * 3)
    const normal = new Float32Array(w * h * 3)
    const mask = new Float32Array(w * h)

    for (let y = 0; y < h; y++) {
      const v = -span + (2 * span * y) / (h - 1)
      for (let x = 0; x < w; x++) {
        const u = -span + (2 * span * x) / (w - 1)
        const idx = y * w + x
        const isSky = y < 4
        mask[idx] = isSky ? 0.05 : 0.98
        const zUnscaled = 1.5 + 1.0 * (y / (h - 1))
        points[idx * 3] = (u * zUnscaled) / focal
        points[idx * 3 + 1] = (v * zUnscaled) / focal
        points[idx * 3 + 2] = zUnscaled - shift
        // OpenCV 法线：朝上 (0, -1, 0) 或朝相机 (0, 0, -1)
        normal[idx * 3] = 0
        normal[idx * 3 + 1] = -Math.SQRT1_2
        normal[idx * 3 + 2] = -Math.SQRT1_2
      }
    }

    const geom = mogeOutputsToGeometry({ points, normal, mask, metricScale, width: w, height: h, maxDepth: 80 })
    // 天空像素：skyMask ≈ 1，深度钳制到 maxDepth，法线回退朝相机 (0, 0, 1)
    expect(geom.skyMask[0]).toBeGreaterThan(0.95)
    expect(geom.depthMeters[0]).toBe(80)
    expect(geom.normal[2]).toBeCloseTo(1, 3)

    // 底部实景像素：zUnscaled = 2.5，乘 metricScale 2.5 -> 6.25 米
    const bottomIdx = (h - 1) * w + 8
    expect(geom.skyMask[bottomIdx]).toBe(0)
    expect(geom.depthMeters[bottomIdx]).toBeCloseTo(6.25, 1)
    // OpenCV (0, -0.707, -0.707) -> Anime2Rel (0, +0.707, +0.707)
    expect(geom.normal[bottomIdx * 3]).toBeCloseTo(0, 3)
    expect(geom.normal[bottomIdx * 3 + 1]).toBeCloseTo(Math.SQRT1_2, 3)
    expect(geom.normal[bottomIdx * 3 + 2]).toBeCloseTo(Math.SQRT1_2, 3)
    expect(geom.confidence[bottomIdx]).toBeGreaterThan(0.9)
  })
})
