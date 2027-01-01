import { describe, expect, it } from 'vitest'
import { PSEUDO_SCALE } from '@/algo/camera'
import type { Vec3 } from '@/algo/sh'
import type { FuseOutput } from '@/analysis/fuse'
import { estimateIllumination } from '@/analysis/illumination'
import type { AnalysisResult, LightCandidate } from '@/analysis/protocol'
import { prepareScene } from '@/analysis/scene'
import { lightsFromCandidates, newDirectionalLight, newRimLight } from '@/lighting/model'
import { computeBallPreview } from '@/lighting/preview'
import { createInitialDoc } from '@/state/store'
import { photoLightIndex, sampleCharacterLight, sampleLocalLight } from './localLighting'
import { DEFAULT_FUSION } from './model'
import { fusionParams, type FusionInputs } from './params'

const size = { width: 240, height: 240 }
const camera = { size, depthScale: PSEUDO_SCALE, depth: 0.5, fovDeg: 60 }
const sun: LightCandidate = {
  type: 'directional', direction: [0, 0, 1], position: null, intensity: 0.4,
  color: [1, 1, 1], softness: 0, confidence: 1, sources: ['B'],
}
const ambient = new Float64Array(27).fill(0.1 / 0.282095, 0, 3)
const fused: FuseOutput = { ambient, candidates: [sun], diffuse: false }
const box = [{ x: 80, y: 40 }, { x: 160, y: 40 }, { x: 160, y: 200 }, { x: 80, y: 200 }] as const

/** 均质正面，顶端全光、下方遮光。直接给出相机法线，测试不依赖估计器是否检出候选。 */
function plane(bottom = 89) {
  const n = size.width * size.height
  const rgba = new Uint8ClampedArray(4 * n).fill(188)
  rgba.fill(bottom, 2 * n)
  const normal = Float32Array.from({ length: 3 * n }, (_, i) => i % 3 === 2 ? 1 : 0)
  return prepareScene(rgba, size.width, size.height, new Float32Array(n).fill(0.5), null, 60, 0, {
    normal, confidence: new Float32Array(n).fill(1),
  })
}

function analysis(): AnalysisResult {
  return {
    ...fused, size, ambient: Array.from(ambient), illumination: estimateIllumination(plane(), fused), ms: 0,
    report: {
      contrast: 5, skyVariation: 0, skyFraction: 0, sh: null, contour: null, skyGradient: null,
      visible: { count: 0, sky: 0 },
    },
  }
}

describe('spatial illumination', () => {
  it('keeps the upper body lit while shading feet, interpolates continuously and rejects distant surfaces', () => {
    const grid = analysis().illumination!
    const at = (y: number, depth = 0.5) => sampleLocalLight(grid, { x: 120, y }, { ...camera, depth })
    expect(at(40)).toEqual([1, 1, 1, 1])
    expect(at(200)[3]).toBeLessThan(0.35)
    expect(at(200).slice(0, 3)).toEqual([1, 1, 1])
    expect(Math.abs(at(120)[3] - at(121)[3])).toBeLessThan(0.03)
    expect(at(200, 0.05)[3]).toBeGreaterThan(0.98)
    expect(at(500)).toEqual([1, 1, 1, 1])
  })

  it('rejects dark material, sky, clipped samples and depth discontinuities as shadow evidence', () => {
    const at = { x: 120, y: 200 }
    const dark = estimateIllumination(plane(40), fused)!
    expect(sampleLocalLight(dark, at, camera)).toEqual([1, 1, 1, 1])
    const discontinuity = plane()
    discontinuity.depth.fill(0.9, size.width * size.height / 2)
    const separate = estimateIllumination(discontinuity, fused)!
    expect(sampleLocalLight(separate, at, { ...camera, depth: 0.9 })[3]).toBe(1)
    for (const mask of ['sky', 'clipped', 'confidence'] as const) {
      const scene = plane()
      scene[mask].fill(mask === 'confidence' ? 0 : 1)
      expect(estimateIllumination(scene, fused)).toBeUndefined()
    }
  })

  it('adjusts ambient in diffuse light and adds a bounded tint from a nearby facing surface', () => {
    const scene = plane(115)
    // 窗边偏暖而室内深处偏暗。保持 Y 不变，独立验证反射色来自观测而非整体亮度。
    for (let i = 0; i < scene.luma.length / 2; i++) {
      scene.linear[i * 3] += 0.05
      scene.linear[i * 3 + 1] -= (0.2126 - 0.0722) * 0.05 / 0.7152
      scene.linear[i * 3 + 2] -= 0.05
    }
    const grid = estimateIllumination(scene, { ...fused, diffuse: true })!
    const lit = sampleLocalLight(grid, { x: 120, y: 40 }, camera)
    const shade = sampleLocalLight(grid, { x: 120, y: 200 }, camera)
    expect(lit[0]).toBeGreaterThan(shade[0])
    expect(shade[3]).toBe(1)
    const front = sampleLocalLight(grid, { x: 120, y: 40 }, { ...camera, depth: 0.55 })
    expect(front[0]).toBeGreaterThan(front[2])
    expect(front[0] - front[2]).toBeLessThan(0.2)
  })

  it('matches the original directional light after reordering and detaches the prior when moved', () => {
    const photo = analysis()
    const [auto] = lightsFromCandidates(photo.candidates, size)
    if (auto.type !== 'directional') throw Error('missing directional')
    const manual = { ...newDirectionalLight(), direction: auto.direction }
    expect(photoLightIndex(photo, [manual, auto])).toBe(1)
    expect(photoLightIndex(photo, [manual, { ...auto, direction: [0, 1, 0] }])).toBe(-1)
    const rotated = [box[1], box[2], box[3], box[0]] as const
    const local = sampleCharacterLight(photo, [auto], camera, rotated)!
    const project = ([a, b, c]: Vec3, i: number) => rotated[i].x * a + rotated[i].y * b + c
    expect(project(local.u, 1)).toBeCloseTo(1)
    expect(project(local.v, 1)).toBeCloseTo(0)
    expect(local.samples[0][3]).toBeGreaterThan(local.samples[2][3])
    const drag = sampleCharacterLight(photo, [auto], camera, box, true)!
    expect(drag.samples).toHaveLength(15)
    expect(drag.samples[0]).toEqual(drag.samples[2])
    expect(drag.samples[1][3]).toBeGreaterThan(drag.samples[13][3])
  })

  it('keeps reference exposure fixed and isolates manually added lights in the gray ball preview', () => {
    const photo = analysis()
    const doc = createInitialDoc()
    doc.background = { ...size, name: 'bg', id: 'bg', sourceWidth: 240, sourceHeight: 240, hasTransparency: false }
    doc.lighting.lights = [...lightsFromCandidates(photo.candidates, size), newDirectionalLight(0.6)]
    doc.automation.localLight = false
    const baseline = computeBallPreview(doc, photo, undefined)!
    doc.automation.localLight = true
    const ball = computeBallPreview(doc, photo, undefined)!
    expect(ball.lights[0].color[0]).toBeLessThan(baseline.lights[0].color[0])
    expect(ball.lights[1]).toEqual(baseline.lights[1])
    const input: FusionInputs = {
      ...camera, box, localAnalysis: photo, center: { x: 120, y: 120 }, ambient: photo.ambient,
      background: { meanColor: [0.4, 0.4, 0.4], noise: [0, 0, 0], whitePoint: [1, 1, 1] },
      stats: { localColor: [0.01, 0.01, 0.01], groundColor: null, local: null, character: null },
      fusion: DEFAULT_FUSION, lighting: doc.lighting,
    }
    const result = fusionParams(input)
    expect(result.localLighting?.lightIndex).toBe(0)
    expect(result.lights[1].color[0]).toBe(0.6)
    expect(result.inverseReference).toEqual(fusionParams({ ...input, stats: null, localAnalysis: undefined }).inverseReference)
    const legacy = { ...input, localAnalysis: undefined }
    expect(fusionParams(legacy).lights[1].color[0]).toBeCloseTo(0.24)
    expect(fusionParams({ ...legacy, receiveShadow: true }).lights[1].color[0]).toBeCloseTo(0.6)
    const rimOnly = { ...legacy, lighting: { ...doc.lighting, lights: [newRimLight()] } }
    expect(fusionParams({ ...rimOnly, receiveShadow: true })).toEqual(fusionParams(rimOnly))
  })
})
