import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { expose } from 'comlink'
import { IDENTITY3 } from '@/algo/cat'
import type { FusionWorkerApi, StatsRequest } from '@/fusion/protocol'
import './fusion.worker'

vi.mock('comlink', () => ({ expose: vi.fn() }))
const api = vi.mocked(expose).mock.calls[0][0] as FusionWorkerApi
const size = { width: 20, height: 20 }
const count = size.width * size.height
const draw = vi.fn()
const bitmap = () => ({ ...size, close: vi.fn() })
const stats: StatsRequest = {
  backgroundId: 'photo', characterId: 'person', cat: IDENTITY3, ground: null,
  region: { cx: 0.5, cy: 0.5, rx: 0.5, ry: 0.5 }, depth: 1,
}

// 上暖下冷的测试图，检查深度变化后的采样区域，不依赖浏览器画布。
beforeEach(() => {
  draw.mockClear()
  const data = new Uint8ClampedArray(count * 4)
  for (let i = 0; i < count; i++) data.set(i < count / 2 ? [200, 75, 25, 255] : [25, 75, 200, 255], i * 4)
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      return { drawImage: draw, getImageData: () => ({ data }) }
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

it('reads a photo and its noise tiles once, but updates sky, white point and local depth weights', async () => {
  const initial = { id: 'photo', bitmap: bitmap(), depthSize: size, depth: null, sky: null }
  const a = await api.setBackground(initial)
  const reads = draw.mock.calls.length
  expect(reads).toBeGreaterThan(1)
  const sky = new Float32Array(count).fill(1, 0, count / 2)
  const depth = new Float32Array(count).fill(1, count / 2)
  const next = { ...initial, bitmap: bitmap(), sky, depth }
  const b = await api.setBackground(next)
  expect(next.bitmap.close).toHaveBeenCalledOnce()
  expect(draw).toHaveBeenCalledTimes(reads)
  expect(b.noise).toEqual(a.noise)
  expect(b.meanColor[2]).toBeGreaterThan(a.meanColor[2])
  expect(b.whitePoint).not.toEqual(a.whitePoint)
  const lower = await api.stats(stats)
  expect(lower.localColor[2]).toBeGreaterThan(lower.localColor[0])
  const c = await api.setBackground({ ...initial, bitmap: null, depth: sky })
  expect(c).toEqual(a)
  const upper = await api.stats(stats)
  expect(upper.localColor[0]).toBeGreaterThan(upper.localColor[2])
  expect(draw).toHaveBeenCalledTimes(reads)
  await api.setBackground({ ...initial, bitmap: bitmap(), id: 'replacement' })
  expect(draw).toHaveBeenCalledTimes(2 * reads)
})

it('reuses character pixels at a fixed guide size while refreshing relief and adapted statistics', async () => {
  const input = { id: 'person', bitmap: bitmap(), depthNormal: null, depth: null }
  const a = await api.setCharacter(input)
  expect(a.cut).toBe(true)
  expect(a.contacts).toEqual([])
  const first = await api.stats(stats)
  const next = { ...input, bitmap: bitmap(), depth: new Float32Array(count).fill(0.75) }
  const b = await api.setCharacter(next)
  expect(b).toEqual({ ...a, reliefMedian: 0.75 })
  expect(next.bitmap.close).toHaveBeenCalledOnce()
  expect(draw).toHaveBeenCalledOnce()
  expect((await api.stats(stats)).character).toEqual(first.character)
  const darker = await api.stats({ ...stats, cat: IDENTITY3.map((v) => v / 2) })
  expect(darker.character!.quantiles[1]).toBeLessThan(first.character!.quantiles[1])
  await api.setCharacter({ ...input, bitmap: { ...bitmap(), height: size.height / 2 } })
  expect(draw).toHaveBeenCalledTimes(2)
})
