import { describe, expect, it } from 'vitest'
import type { DepthResult } from '@/depth/protocol'
import { colormapCssGradient, DEFAULT_DEPTH_COLORMAP, DEPTH_COLORMAPS, fillColormapData, isDepthColormapId } from './depthColormap'
import { extractDepthContourLabels, formatContourMeters } from './depthContours'
import { depthDisplayIsLog, depthDisplayTicks } from './depthScale'

function makeLinearDepth(width: number, height: number, minZ: number, maxZ: number, skyRows = 0): DepthResult {
  const n = width * height
  const depth = new Float32Array(n)
  const sky = new Float32Array(n)
  const a = 1 / minZ
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(1, height - 1)
    // 上远下近（模拟房间地面到远墙）
    const z = maxZ - (maxZ - minZ) * t
    const inv = Math.min(1, Math.max(0, 1 / z / a))
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (y < skyRows) {
        sky[i] = 1
        depth[i] = 0
      } else {
        sky[i] = 0
        depth[i] = inv
      }
    }
  }
  return {
    kind: 'background',
    modelId: 'moge-2-vits-normal',
    depthType: 'metric',
    normalSource: 'model',
    device: 'webgpu',
    precision: 'fp16',
    model: { width, height },
    guideSize: { width, height },
    depth,
    normal: new Uint8Array(n * 4),
    sky,
    metricScale: { a, b: 0, far: 80 },
    metricRange: { min: minZ, max: maxZ },
    coefHalf: new Uint16Array(n * 4),
    auxHalf: new Uint16Array(n * 4),
    timings: { prepare: 0, inference: 0, post: 0 },
  }
}

describe('depthContours', () => {
  it('在室内 0.62–2.76 m 深度场中准确找到 1m 与 2m 等深线标注位置', () => {
    const res = makeLinearDepth(160, 120, 0.62, 2.76)
    const labels = extractDepthContourLabels(res, 1)
    const meters = [...new Set(labels.map((l) => l.meters))]
    expect(meters).toEqual([1, 2])

    const l1 = labels.find((l) => l.meters === 1)!
    const l2 = labels.find((l) => l.meters === 2)!
    // 上远 (2.76m) 下近 (0.62m)，1m 位于 v ≈ (2.76-1)/(2.76-0.62) ≈ 0.822，2m 位于 v ≈ 0.355
    expect(l1.v).toBeCloseTo((2.76 - 1) / (2.76 - 0.62), 1)
    expect(l2.v).toBeCloseTo((2.76 - 2) / (2.76 - 0.62), 1)
    expect(l1.text).toBe('1m')
    expect(l2.text).toBe('2m')
    expect(l1.major).toBe(true)
    expect(l2.major).toBe(true)
  })

  it('忽略天空区域且非米制深度返回空数组', () => {
    const res = makeLinearDepth(120, 90, 0.8, 3.2, 40)
    const labels = extractDepthContourLabels(res, 1)
    for (const l of labels) {
      expect(l.v).toBeGreaterThan(40 / 90 - 0.02)
    }
    const relative: DepthResult = { ...res, depthType: 'relative', metricScale: undefined, metricRange: undefined }
    expect(extractDepthContourLabels(relative, 1)).toEqual([])
  })

  it('支持尺度修正倍率 scaleFactor 并正确格式化距离文本', () => {
    const res = makeLinearDepth(160, 120, 0.62, 2.76)
    // scaleFactor = 2 => 范围变成 1.24m – 5.52m，应包含 2m、4m 等
    const labels = extractDepthContourLabels(res, 2)
    const meters = new Set(labels.map((l) => l.meters))
    expect(meters.has(2)).toBe(true)
    expect(meters.has(4)).toBe(true)
    expect(meters.has(1)).toBe(false)
    expect(formatContourMeters(0.5)).toBe('0.5m')
    expect(formatContourMeters(0.25)).toBe('0.25m')
    expect(formatContourMeters(4)).toBe('4m')
  })

  it('深度视图刻度在线性与对数模式间自动切换并与两端范围对齐', () => {
    expect(depthDisplayIsLog({ min: 0.62, max: 2.76 })).toBe(false)
    const linTicks = depthDisplayTicks({ min: 0.62, max: 2.76 }, 5)
    expect(linTicks[0]).toBeCloseTo(2.76, 4)
    expect(linTicks[2]).toBeCloseTo((2.76 + 0.62) / 2, 4)
    expect(linTicks[4]).toBeCloseTo(0.62, 4)

    expect(depthDisplayIsLog({ min: 1, max: 16 })).toBe(true)
    const logTicks = depthDisplayTicks({ min: 1, max: 16 }, 5)
    expect(logTicks[0]).toBeCloseTo(16, 4)
    expect(logTicks[1]).toBeCloseTo(8, 4)
    expect(logTicks[2]).toBeCloseTo(4, 4)
    expect(logTicks[3]).toBeCloseTo(2, 4)
    expect(logTicks[4]).toBeCloseTo(1, 4)
  })

  it('深度图配色预设默认使用 Google Turbo 且支持全部三套方案与梯度生成', () => {
    expect(DEFAULT_DEPTH_COLORMAP).toBe('turbo')
    expect(DEPTH_COLORMAPS.map((c) => c.id)).toEqual(['turbo', 'cool-warm', 'ocean-gold'])
    expect(isDepthColormapId('turbo')).toBe(true)
    expect(isDepthColormapId('cool-warm')).toBe(true)
    expect(isDepthColormapId('ocean-gold')).toBe(true)
    expect(isDepthColormapId('unknown')).toBe(false)

    for (const spec of DEPTH_COLORMAPS) {
      const lut = new Uint8Array(256 * 4)
      fillColormapData(spec.id, lut)
      expect(lut[3]).toBe(255)
      expect(lut[255 * 4 + 3]).toBe(255)
      expect(colormapCssGradient(spec.id)).toMatch(/^linear-gradient\(90deg,(#[0-9a-f]{6},){8}#[0-9a-f]{6}\)$/)
    }
  })
})
