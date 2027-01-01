import { describe, expect, it } from 'vitest'
import { projectionGrid, windowEvidence, windowSampler } from './windowEvidence'

const width = 180, height = 120
const count = width * height
const pixel = (x: number, y: number) => y * width + x

function room(kind: 'window' | 'wall' | 'paint' | 'floor' = 'window') {
  const depth = new Float32Array(count).fill(0.25)
  const normal = new Uint8Array(4 * count)
  const sky = new Float32Array(count)
  const rgb = new Float32Array(3 * count).fill(0.24)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = pixel(x, y)
      normal.set(y < 16 ? [128, 0, 128, 255] : y > 80 ? [128, 255, 128, 255] : [128, 128, 255, 255], i * 4)
      if (x < 42 || x > 135 || y < 20 || y > 75) continue
      depth[i] = 1 / 29
      if (kind === 'floor') normal.set([128, 255, 128, 255], i * 4)
      const frame = kind !== 'paint' && (x === 89 || y === 48)
      const color = kind === 'wall' ? [0.95, 0.95, 0.95] : [0.7, 0.84, 0.96]
      rgb.set(frame ? [0.14, 0.15, 0.16] : color, i * 3)
    }
  }
  const metricScale = { a: 1, b: 0, far: 32 }
  return { rgb, guide: { depth, normal, sky, guideSize: { width, height }, metricScale } }
}

describe('亮远景的投影证据', () => {
  it('保留暗框和不透明近物，不改动天空与可见深度', () => {
    const { guide, rgb } = room()
    const foreground = pixel(53, 35)
    guide.depth[foreground] = 0.33
    const window = windowEvidence(guide, rgb)!
    expect(window.confidence).toBeCloseTo(1)
    expect(window.transmission[pixel(52, 35)]).toBeGreaterThan(240)
    expect(window.transmission[pixel(89, 35)]).toBe(0)
    expect(window.transmission[pixel(52, 48)]).toBe(0)
    expect(window.transmission[foreground]).toBe(0)
    expect(guide.sky.some(Boolean)).toBe(false)
    expect(guide.depth[foreground]).toBeCloseTo(0.33)
  })

  it('侧向亮面需要横框证据，孤立的蓝色物体不透光', () => {
    const { guide, rgb } = room()
    for (let y = 23; y < 62; y++) {
      for (let x = 3; x < 32; x++) {
        const i = pixel(x, y)
        guide.normal.set([255, 128, 128, 255], i * 4)
        rgb.set(y === 47 && x < 17 ? [0.18, 0.18, 0.18] : [0.64, 0.78, 0.93], i * 3)
      }
    }
    const evidence = windowEvidence(guide, rgb)!
    expect(evidence.transmission[pixel(9, 29)]).toBeGreaterThan(100)
    expect(evidence.transmission[pixel(9, 47)]).toBe(0)
    expect(evidence.transmission[pixel(25, 29)]).toBe(0)
  })

  it('房间已有窗时，单独一块亮远墙仍然保留遮挡', () => {
    const { guide, rgb } = room()
    for (let y = 28; y < 61; y++) for (let x = 5; x < 27; x++) {
      const i = pixel(x, y)
      guide.depth[i] = 1 / 29
      rgb.set([0.71, 0.84, 0.97], 3 * i)
    }
    const windows = windowEvidence(guide, rgb)!
    const sample = windowSampler({ ...guide, windows })
    expect(windows.bounds[0]).toBeGreaterThan(0.2)
    expect(sample(0.08, 0.28)).toBe(0)
    expect(sample(0.35, 0.28)).toBeGreaterThan(0.9)
    expect(sample(-0.1, 0.28)).toBe(0)
    expect(sample(0.35, 1.1)).toBe(0)
    expect(windowSampler(guide)(0.35, 0.28)).toBe(0)
  })

  it('由文档 UV 双线性读取透光量，最后一格按实际宽度插值', () => {
    const guideSize = { width: 1024, height: 5 }
    const { rows, columns } = projectionGrid(guideSize.width, guideSize.height)
    const transmission = new Uint8Array(columns * rows)
    transmission[transmission.length - 1] = 255
    const sample = windowSampler({ guideSize, windows: { transmission, confidence: 1, bounds: [0, 0, 1, 1] } })
    expect(sample(1022.5 / 1024, 0.9)).toBe(0)
    expect(sample(1023 / 1024, 0.9)).toBeCloseTo(0.5)
    expect(sample(1023 / 1024, 0.7)).toBeCloseTo(0.25)
    expect(sample(1023.5 / 1024, 0.9)).toBe(1)
    expect(sample(1, 1)).toBe(1)
  })

  it('明亮实墙、完整蓝墙和反光地面没有足够开口证据', () => {
    for (const kind of ['wall', 'paint', 'floor'] as const) {
      const { guide, rgb } = room(kind)
      expect(windowEvidence(guide, rgb)).toBeUndefined()
    }
  })

  it('没有米制深度、出现真实天空、房间景深浅或缺少顶面时回退为实物', () => {
    const { guide, rgb } = room()
    expect(windowEvidence({ ...guide, metricScale: undefined }, rgb)).toBeUndefined()
    expect(windowEvidence({ ...guide, metricScale: { a: 1, b: 0, far: 9 } }, rgb)).toBeUndefined()
    expect(windowEvidence({ ...guide, sky: new Float32Array(count).fill(1) }, rgb)).toBeUndefined()
    guide.normal.fill(0, 0, 16 * width * 4)
    expect(windowEvidence(guide, rgb)).toBeUndefined()
  })

  it('大图与长条图使用有界采样格', () => {
    expect(projectionGrid(1024, 683)).toEqual({ stride: 2, columns: 513, rows: 342 })
    expect(projectionGrid(45, 9000).rows).toBeLessThanOrEqual(513)
  })
})
