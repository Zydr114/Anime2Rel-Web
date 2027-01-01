import { describe, expect, it, vi } from 'vitest'
import { focusParams, type FocusParams } from '@/focus/params'
import { backgroundRelightParams } from '@/fusion/bgRelight'
import { DEFAULT_LIGHTING, newDirectionalLight, newPointLight } from '@/lighting/model'
import { initialDoc } from '@/state/store'
import { backgroundRelightKey } from './bgRelight'
import { createDofUniforms } from './dof'
import { Engine } from './Engine'
import { createTileMapping } from './nodes'
import { motionUniforms } from './sunMotion'

function scene(radius?: number) {
  const light = radius != null ? newPointLight({ x: 200, y: 200, depth: 0.6 }, 0.5, radius) : newDirectionalLight()
  return backgroundRelightParams({
    backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
    lighting: { ...DEFAULT_LIGHTING, lights: [light] },
    size: { width: 1000, height: 800 },
    fovDeg: 60,
    depthScale: { a: 1, b: 0, far: 100 },
    ambient: undefined,
  })
}

describe('背景缓存', () => {
  it('方向光忽略无效的参考半径，点光源半径、SH、基准与灯位变化正常失效', () => {
    const params = scene()
    const key = backgroundRelightKey(params)
    expect(key).not.toBe('')
    expect(backgroundRelightKey({ ...params, referenceDistance: 20 })).toBe(key)
    expect(backgroundRelightKey(scene(2))).not.toBe(backgroundRelightKey(scene(5)))
    expect(backgroundRelightKey({ ...params, strength: 0.25 })).not.toBe(key)
    expect(backgroundRelightKey({ ...params, shadowLightIndices: [-1, -1, -1] })).not.toBe(key)
    expect(backgroundRelightKey({ ...params, baseLights: params.lights })).not.toBe(key)
    params.lights[0].direction[0] += 0.01
    const moved = backgroundRelightKey(params)
    expect(moved).not.toBe(key)
    params.ambient[15] += 0.1
    expect(backgroundRelightKey(params)).not.toBe(moved)
    expect(backgroundRelightKey({ ...params, enabled: false })).toBe(backgroundRelightKey(null))
  })

  it('相同的同步不刷新背景，关灯和重新启用景深时刷新', () => {
    // 只测试引擎调度，无 GPU 和 DOM 依赖。
    const engine: Pick<Engine, 'setBackgroundRelight' | 'setFocus'> & {
      backgroundDirty: boolean
      focus: FocusParams | null
    } = Object.assign(Object.create(Engine.prototype), {
      dof: createDofUniforms(), sunlight: { motion: motionUniforms() }, syncDisplay() {},
    })
    engine.setBackgroundRelight(scene())
    expect(engine.backgroundDirty).toBe(true)
    engine.backgroundDirty = false
    engine.setBackgroundRelight(scene())
    expect(engine.backgroundDirty).toBe(false)
    engine.setBackgroundRelight(null)
    expect(engine.backgroundDirty).toBe(true)
    engine.backgroundDirty = false
    const f = focusParams({ doc: initialDoc, background: undefined, character: undefined, info: undefined })
    engine.setFocus({ ...f, dof: false, aperture: 0, focus: 0.7 })
    expect(engine.backgroundDirty).toBe(false)
    expect(engine.focus?.focus).toBe(0.7)
    engine.setFocus({ ...f, dof: true, aperture: 0.02 })
    expect(engine.backgroundDirty).toBe(true)
    engine.backgroundDirty = false
    engine.setFocus({ ...f, dof: false, aperture: 0 })
    expect(engine.backgroundDirty).toBe(true)
  })
})

describe('导出图层复用', () => {
  it('同尺寸导出复用中间图层，失败后仍可重试并只应用最后一次场景更新', async () => {
    const size = { width: 80, height: 60 }
    const dispose = vi.fn()
    const layers = { graded: { dispose }, character: { dispose } }
    const renderDocument = vi.fn()
    const engine: Pick<Engine, 'renderExport' | 'syncWhenAvailable'> = Object.assign(Object.create(Engine.prototype), {
      doc: { background: { sourceWidth: size.width, sourceHeight: size.height } },
      docSize: size, docRT: size, layers, tile: createTileMapping(),
      effects: () => ({ local: {} }), encode: { source: {} }, backgroundNode: {},
      renderDocument, syncDisplay() {}, bindLayers() {},
      readEncoded: async () => new Uint8Array(size.width * size.height * 4),
    })
    const outdated = vi.fn()
    const latest = vi.fn()
    await expect(engine.renderExport({
      onBand: async () => {
        engine.syncWhenAvailable(outdated)
        engine.syncWhenAvailable(latest)
        expect(latest).not.toHaveBeenCalled()
        await expect(engine.renderExport({ onBand: vi.fn() })).rejects.toThrow('正在导出')
        throw new Error('写入失败')
      },
    })).rejects.toThrow('写入失败')
    expect(outdated).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledOnce()
    await expect(engine.renderExport({ onBand: vi.fn() })).resolves.toEqual(size)
    expect(renderDocument).toHaveBeenCalledTimes(2)
    for (const [targets, output] of renderDocument.mock.calls) {
      expect(targets).toBe(layers)
      expect(output).toBe(layers.graded)
    }
    expect(dispose).not.toHaveBeenCalled()
  })
})
