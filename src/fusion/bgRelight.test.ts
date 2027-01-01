import { describe, expect, it } from 'vitest'
import { PSEUDO_SCALE } from '@/algo/camera'
import type { LightCandidate } from '@/analysis/protocol'
import {
  DEFAULT_LIGHTING,
  isDirectionalLight,
  LIGHT_TYPE_TAG,
  lightsFromCandidates,
  newAreaLight,
  newDirectionalLight,
  newPointLight,
  newRimLight,
  newSpotLight,
  type Light,
} from '@/lighting/model'
import { backgroundRelightParams } from './bgRelight'
import { DEFAULT_FUSION } from './model'
import { fusionParams } from './params'

describe('backgroundRelightParams', () => {
  const size = { width: 1000, height: 800 }
  const center = { x: 500, y: 400 }

  const makeAmbient = (v = 0.4) => {
    const sh = new Float64Array(27)
    sh[0] = v
    sh[1] = v
    sh[2] = v
    return sh
  }

  const sunCandidate: LightCandidate = {
    type: 'directional',
    direction: [0.5, 0.5, 0.70710678],
    position: null,
    color: [1, 0.92, 0.84],
    intensity: 0.85,
    softness: 0.2,
    confidence: 0.9,
    sources: ['B'],
  }

  it('自动半径在前景和背景间共享，移动角色只改变其入射方向和距离衰减', () => {
    const p = { x: 380, y: 110, depth: 0.44 }
    const lights = [newPointLight(p), newSpotLight(p, [0, -1, 0]), newAreaLight(p, [0, -1, 0])]
    const input = { lighting: { ...DEFAULT_LIGHTING, lights }, size, fovDeg: 65, depthScale: PSEUDO_SCALE, ambient: makeAmbient() }
    const world = backgroundRelightParams({ ...input, backgroundRelight: DEFAULT_FUSION.backgroundRelight })
    const foreground = (x: number, depth: number) => fusionParams({
      ...input, fusion: DEFAULT_FUSION, center: { x, y: 240 }, depth, stats: null, background: null,
    })
    const distance = world.referenceDistance
    for (const surface of [world, foreground(125, 0.75), foreground(815, 0.2)]) {
      expect(surface.lights.map((l) => l.params[1])).toEqual([distance, distance, distance])
    }
  })

  it('disables relighting when toggled off, strength is zero, or there is no illumination change', () => {
    const lamp = newPointLight({ x: 300, y: 250, depth: 0.6 }, 1.2, 1.8)
    const off = backgroundRelightParams({
      backgroundRelight: { enabled: false, mode: 'replace', strength: 0.8, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [lamp] },
      fovDeg: 60,
      size,
      ambient: undefined,
      depthScale: PSEUDO_SCALE,
    })
    expect(off.enabled).toBe(false)

    const noLight = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [] },
      fovDeg: 60,
      size,
      ambient: undefined,
      depthScale: PSEUDO_SCALE,
    })
    expect(noLight.enabled).toBe(false)
    expect(noLight.shadowLightIndices).toEqual([-1, -1, -1])

    const zeroStrength = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0, shadow: 0.5, specular: 0.2 },
      lighting: { ...DEFAULT_LIGHTING, lights: [lamp] },
      fovDeg: 60,
      size,
      ambient: undefined,
      depthScale: PSEUDO_SCALE,
    })
    expect(zeroStrength.enabled).toBe(false)
  })

  it('does not double-light the background when analyzed lights and ambient remain unchanged', () => {
    const analyzed = lightsFromCandidates([sunCandidate], size)
    const ambient = makeAmbient(0.5)
    const params = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: analyzed, ambient: 1 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })

    expect(params.enabled).toBe(false)
    expect(params.lights[0].deltaWeight).toBe(0)
    expect(params.shadowLightIndices).toEqual([-1, -1, -1])
  })

  it('锁定直射方向和颜色时仍响应天光变化', () => {
    const analyzed = lightsFromCandidates([sunCandidate], size)
    const params = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 1, shadow: 1, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: analyzed, ambient: 1 },
      fovDeg: 55, size, ambient: makeAmbient(0.5), baselineCandidates: [sunCandidate], depthScale: PSEUDO_SCALE,
      daylight: { direction: sunCandidate.direction, up: [0, 1, 0], dusk: 0.9, overcast: 0, outdoor: 1, skyScale: [0.4, 0.5, 0.7] },
    })
    expect(params.enabled).toBe(true)
    expect(params.ambient[0]).toBeCloseTo(0.2)
    expect(params.shadowLightIndices).toEqual([-1, -1, -1])
  })

  it('replaces analyzed lighting when modified or disabled without double-shadowing dimmed lights', () => {
    const analyzed = lightsFromCandidates([sunCandidate], size)
    const ambient = makeAmbient(0.5)

    // 仅调暗原图太阳：启用退光，但 deltaWeight 保持 0（不产生假高光或二次阴影）
    const dimmed = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [{ ...analyzed[0], intensity: 0.2 }], ambient: 1 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    expect(dimmed.enabled).toBe(true)
    expect(dimmed.baseLights).toHaveLength(1)
    expect(dimmed.lights[0].deltaWeight).toBe(0)
    expect(dimmed.shadowLightIndices).toEqual([-1, -1, -1])

    // 旋转原图太阳方向：退掉旧方向并用新方向取代，且新方向进入屏幕空间阴影槽位
    const sun0 = analyzed[0]
    if (!isDirectionalLight(sun0)) throw new Error('expected directional')
    const rotated = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [{ ...sun0, direction: [-0.6, 0.5, 0.6244998] }], ambient: 1 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    expect(rotated.enabled).toBe(true)
    expect(rotated.lights[0].deltaWeight).toBeGreaterThan(0.9)
    expect(rotated.shadowLightIndices[0]).toBe(0)

    // 关闭原图太阳：baseLights 仍保留原始太阳以执行退光
    const disabled = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [{ ...analyzed[0], enabled: false }], ambient: 1 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    expect(disabled.enabled).toBe(true)
    expect(disabled.baseLights).toHaveLength(1)
    expect(disabled.lights).toHaveLength(0)
  })

  it('in newOnly mode ignores edits to analyzed lights and relights only with newly added lights', () => {
    const analyzed = lightsFromCandidates([sunCandidate], size)
    const sun0 = analyzed[0]
    if (!isDirectionalLight(sun0)) throw new Error('expected directional')
    const tweakedAnalyzed: Light = { ...sun0, direction: [-0.7, 0.4, 0.59160798], intensity: 1.4 }
    const ambient = makeAmbient(0.45)

    // 仅微调分析光源、无手动新增光源时，newOnly 模式完全不改背景
    const onlyTweaked = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'newOnly', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [tweakedAnalyzed], ambient: 0.5 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    expect(onlyTweaked.enabled).toBe(false)

    // 添加手动点光源后，仅新光源 deltaWeight = 1 并投射背景深度阴影，分析光源在分母与分子中抵消
    const addedLamp = newPointLight({ x: 420, y: 360, depth: 0.55 }, 1.3, 1.5)
    const withNew = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'newOnly', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [tweakedAnalyzed, addedLamp], ambient: 0.5 },
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    expect(withNew.enabled).toBe(true)
    expect(withNew.lights[0].typeTag).toBe(LIGHT_TYPE_TAG.point)
    expect(withNew.lights[0].deltaWeight).toBe(1)
    expect(withNew.lights[0].params[1]).toBeCloseTo(1.5, 6)
    expect(withNew.lights[1].deltaWeight).toBe(0)
    expect(withNew.baseLights).toHaveLength(1)
    expect(withNew.shadowLightIndices).toEqual([0, -1, -1])
  })

  it('synchronizes per-light geometry and physical attenuation radius with character fusionParams and ranks up to 3 delta shadow lights', () => {
    const analyzed = lightsFromCandidates([sunCandidate], size)
    const lampA: Light = { ...newPointLight({ x: 480, y: 390, depth: 0.52 }, 1.6, 1.25), color: [1, 0.8, 0.6] }
    const lampB: Light = { ...newPointLight({ x: 250, y: 300, depth: 0.55 }, 0.9, 2.4), color: [0.6, 0.8, 1] }
    const addedSun: Light = { ...newDirectionalLight(0.45), direction: [-0.4, 0.6, 0.69282032] }
    const lighting = { ...DEFAULT_LIGHTING, lights: [analyzed[0], lampA, lampB, addedSun], ambient: 1 }
    const ambient = makeAmbient(0.4)

    const bg = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.7, shadow: 0.6, specular: 0.3 },
      lighting,
      fovDeg: 55,
      size,
      ambient,
      baselineCandidates: [sunCandidate],
      depthScale: PSEUDO_SCALE,
    })
    const ch = fusionParams({
      fusion: DEFAULT_FUSION,
      lighting,
      fovDeg: 55,
      size,
      background: null,
      stats: null,
      ambient,
      center,
      depth: 0.5,
      depthScale: PSEUDO_SCALE,
    })

    expect(bg.enabled).toBe(true)
    expect(bg.lights).toHaveLength(4)
    expect(bg.lights[0].deltaWeight).toBe(0) // 未改动的分析太阳不参与增量阴影
    expect(bg.lights[1].params[1]).toBeCloseTo(1.25, 6)
    expect(ch.lights[1].params[1]).toBeCloseTo(1.25, 6)
    expect(bg.lights[2].params[1]).toBeCloseTo(2.4, 6)
    expect(ch.lights[2].params[1]).toBeCloseTo(2.4, 6)
    expect(bg.lights[1].position).toEqual(ch.lights[1].position)
    expect(bg.shadowLightIndices).not.toContain(0)
    expect(bg.shadowLightIndices.every((idx) => idx > 0)).toBe(true)
    expect(bg.specular).toBeGreaterThan(0)
  })

  it('supports spot and area lights on the background while excluding standalone rim lights', () => {
    const rim = newRimLight([0.4, 0.5, -0.76], 2.0)
    const rimOnly = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [rim], ambient: 1 },
      fovDeg: 55,
      size,
      ambient: makeAmbient(0.4),
      depthScale: PSEUDO_SCALE,
    })
    expect(rimOnly.enabled).toBe(false)
    expect(rimOnly.lights).toHaveLength(0)

    const spot = newSpotLight({ x: 500, y: 150, depth: 0.5 }, [0, -1, 0], 1.5, 2.5)
    const area = newAreaLight({ x: 250, y: 350, depth: 0.5 }, [1, 0, 0], 1.2, 2.5)
    const mixed = backgroundRelightParams({
      backgroundRelight: { enabled: true, mode: 'replace', strength: 0.8, shadow: 0.6, specular: 0.3 },
      lighting: { ...DEFAULT_LIGHTING, lights: [spot, area, rim], ambient: 1 },
      fovDeg: 55,
      size,
      ambient: makeAmbient(0.4),
      depthScale: PSEUDO_SCALE,
    })
    expect(mixed.enabled).toBe(true)
    expect(mixed.lights).toHaveLength(2)
    expect(mixed.lights.map((l) => l.typeTag)).toEqual([LIGHT_TYPE_TAG.spot, LIGHT_TYPE_TAG.area])
  })
})
