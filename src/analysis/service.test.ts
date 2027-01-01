import { afterEach, expect, it, vi } from 'vitest'
import type { DepthResult } from '@/depth/protocol'
import { MAX_LIGHTS, newDirectionalLight } from '@/lighting/model'
import { clearAssets, registerAsset } from '@/state/assets'
import { clearDepthResults, setDepthResult } from '@/state/depth'
import { getAnalysis, useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import type { AnalysisResult, SunSamples } from './protocol'
import { reanalyze, setSunSamples, startAutoAnalysis } from './service'

const analyze = vi.hoisted(() => vi.fn())
vi.mock('comlink', () => ({ wrap: () => ({ analyze }), transfer: (x: unknown) => x }))

afterEach(() => {
  analyze.mockReset()
  useApp.getState().resetDocument()
  useLighting.setState({ analyses: {} })
  clearDepthResults()
  clearAssets()
  vi.unstubAllGlobals()
})

it('取样前验证明暗，取消不改文档，成功时给原光留一灯位且撤销后不丢补光', async () => {
  vi.stubGlobal('Worker', class {})
  const size = { width: 32, height: 24 }
  const bitmap = { ...size, close: vi.fn() } as unknown as ImageBitmap
  vi.stubGlobal('createImageBitmap', async () => bitmap)
  const bg = registerAsset(bitmap, new Blob(), { name: 'bg', hasTransparency: false, sourceHeight: 24, sourceWidth: 32 })
  const app = useApp.getState()
  app.setBackground(bg)
  setDepthResult(bg.id, { guideSize: size, depth: new Float32Array(32 * 24) } as DepthResult)
  const manual = Array.from({ length: MAX_LIGHTS - 1 }, () => newDirectionalLight())
  for (const light of manual) app.addLight(light)
  const before = useApp.getState().doc
  const samples: SunSamples = [{ x: 0.25, y: 0.75 }, { x: 0.87, y: 0.78 }]
  const candidates = [
    { type: 'point', position: { u: 0.2, v: 0.4, depth: 0.3 }, sources: ['A'], confidence: 0.9 },
    { type: 'directional', direction: [0, 1, 0], sources: ['E'], confidence: 0.3 },
  ]
  const result = { candidates, size, sunField: { sampled: true } }
  const controller = new AbortController()
  analyze.mockResolvedValueOnce({ candidates, size })
  await expect(setSunSamples(samples, controller.signal)).rejects.toThrow('同一平面')
  expect(useApp.getState().doc).toBe(before)
  expect(getAnalysis(bg.id)).toBeUndefined()
  analyze.mockImplementationOnce(async () => { controller.abort(); return result })
  await expect(setSunSamples(samples, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(useApp.getState().doc).toBe(before)
  analyze.mockImplementationOnce(async () => { app.setCharTransform({ x: 5 }); return result })
  await expect(setSunSamples(samples, new AbortController().signal)).rejects.toThrow('画面已改变')
  expect(getAnalysis(bg.id)).toBeUndefined()
  const initial = useApp.getState().doc
  analyze.mockResolvedValueOnce(result)
  await setSunSamples(samples, new AbortController().signal)
  const { lighting } = useApp.getState().doc
  expect(lighting.samples).toEqual(samples)
  expect(lighting.lights[0]).toMatchObject({ enabled: false, origin: { primary: true } })
  expect(lighting.lights.slice(1)).toEqual(manual)
  expect(getAnalysis(bg.id)).toBe(result)
  app.undo()
  expect(useApp.getState().doc).toBe(initial)
  app.redo()
  app.setBackground({ ...bg, id: 'another' })
  expect(useApp.getState().doc.lighting.samples).toBeUndefined()
})

it('标定结束时只分析一次，丢弃旧结果，后续拖动和重新分析保留手动灯', async () => {
  vi.stubGlobal('Worker', class {})
  const size = { width: 32, height: 24 }
  const bitmap = { ...size, close: vi.fn() } as unknown as ImageBitmap
  vi.stubGlobal('createImageBitmap', async () => bitmap)
  const bg = registerAsset(bitmap, new Blob(), { name: 'bg', hasTransparency: false, sourceHeight: 24, sourceWidth: 32 })
  const app = useApp.getState()
  app.setBackground(bg)
  const manual = newDirectionalLight()
  app.addLight(manual)
  const result = {
    candidates: [{ type: 'directional', direction: [0, 0, 1], color: [1, 1, 1], intensity: 1, softness: 0.1, confidence: 1, sources: ['B'] }],
    size, diffuse: false, ambient: Array(27).fill(0), ms: 1,
  } as AnalysisResult
  let resolveOld!: (r: AnalysisResult) => void
  analyze.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve }))
    .mockResolvedValue(result)
  const stop = startAutoAnalysis()
  try {
    setDepthResult(bg.id, { guideSize: size, depth: new Float32Array(32 * 24) } as DepthResult)
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce())
    app.beginGesture()
    app.patchScene({ fovDeg: 54 })
    app.patchScene({ fovDeg: 63 })
    expect(analyze).toHaveBeenCalledOnce()
    app.endGesture()
    await vi.waitFor(() => expect(getAnalysis(bg.id)).toBe(result))
    expect(analyze.mock.calls[1][0].fovDeg).toBe(63)
    resolveOld({ ...result, ms: 999 })
    await Promise.resolve()
    expect(getAnalysis(bg.id)).toBe(result)
    app.setCharTransform({ x: 96 })
    expect(analyze).toHaveBeenCalledTimes(2)
    const lights = () => useApp.getState().doc.lighting.lights
    expect(lights()).toHaveLength(2)
    expect(lights()[1]).toBe(manual)
    const first = lights()[0]
    reanalyze()
    await vi.waitFor(() => expect(lights()[0]).not.toBe(first))
    expect(lights()).toHaveLength(2)
    expect(lights()[1]).toBe(manual)
    app.undo()
    expect(lights()[0]).toBe(first)
    reanalyze()
    expect(useLighting.getState().analyses[bg.id]?.state).toBe('running')
    clearDepthResults()
    await Promise.resolve()
    expect(useLighting.getState().analyses[bg.id]).toBeUndefined()
    expect(lights()[0]).toBe(first)
  } finally {
    stop()
  }
})
