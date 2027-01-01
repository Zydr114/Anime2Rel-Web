import { describe, expect, it } from 'vitest'
import { lightsFromCandidates } from '@/lighting/model'
import type { Vec3 } from '@/algo/sh'
import { projectionGrid } from '@/depth/windowEvidence'
import { fuse, type FuseOutput } from './fuse'
import { findPuddles } from './puddles'
import { prepareScene } from './scene'
import { estimateTransport } from './transport'
import { windowLight, type Aperture } from './windowLight'

const width = 168, height = 120
function square(mode: 'sky' | 'roof' | 'paint' | 'river' = 'sky') {
  const sky = new Float32Array(width * height)
  const rgba = new Uint8ClampedArray(sky.length * 4)
  const normal = new Float32Array(sky.length * 3)
  const depth = new Float32Array(sky.length)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x
    const floor = y > height * 0.4
    const dry = x < 44 || x > 128
    const varying = mode !== 'paint'
    const g = mode === 'river' ? 71 : (x + y) % 2 ? 48 : 128
    const rgb = !floor ? [130, 190, 252] : dry ? [g, g, g]
      : varying && x > 92 && x < 104 ? [202, 212, 221] : [72, 122, 152].map((v) => varying ? v * (1.35 - 0.69 * y / height) : v)
    depth[i] = floor ? y / height : 0
    normal[3 * i + (floor ? 1 : 2)] = 1
    sky[i] = +(!floor && mode !== 'roof')
    rgba.set([...rgb, 255], 4 * i)
  }
  return prepareScene(rgba, width, height, depth, sky, 65, 0, { normal, confidence: sky.map(() => 1) })
}

describe('沿视线看到的窗外和地面倒影', () => {
  it('有蓝天及粗糙岸边才估计浅积水，保留水中亮云，排除均匀涂装及垂直表面', () => {
    const scene = square()
    const water = findPuddles(scene)!
    const at = (x: number, y: number) => water.mask[(y * width + x) * 4]
    expect(at(60, 80)).toBeGreaterThan(0.8 * 255)
    expect(at(98, 90)).toBeGreaterThan(0.8 * 255)
    expect(at(18, 110)).toBe(0)
    expect(at(90, 21)).toBe(0)
    for (const mode of ['roof', 'paint', 'river'] as const) expect(!!findPuddles(square(mode)), mode).toBe(false)
    scene.normal.set(scene.normal.map((_, i) => +(i % 3 === 2)))
    expect(findPuddles(scene)).toBeUndefined()
  })

  it('已确认窗户的宽天光来自开口并抑制蓝白高光，强灯和有方向依据的太阳不受影响', () => {
    const scene = square('roof')
    const { columns, rows } = projectionGrid(width, height)
    const transmission = Uint8Array.from({ length: columns * rows }, (_, i) =>
      i % columns < columns * 0.42 && i < columns * rows * 0.35 ? 220 : 0)
    const aperture: Aperture = { guideSize: { width, height }, windows: { bounds: [0, 0, 0.42, 0.35], confidence: 0.95, transmission } }
    const point = (confidence: number) => ({
      type: 'point' as const, direction: [0, 0, 1] as Vec3, position: { u: 0.25, v: 0.12, depth: 0.1 },
      color: [0.8, 0.9, 1] as Vec3, confidence, intensity: 0.6, softness: 0.3, sources: ['A' as const],
    })
    const fused: FuseOutput = { candidates: [point(0.68), point(0.92)], ambient: new Float64Array(27), diffuse: true }
    const sample = windowLight(scene, fused, aperture)!
    const l = fused.candidates[0]
    expect(l.sources).toEqual(['F'])
    expect(l.direction[0]).toBeLessThan(-0.1)
    expect(l.direction[1]).toBeGreaterThan(0.2)
    expect(l.direction[2]).toBeLessThan(-0.4)
    expect(lightsFromCandidates(fused.candidates, scene).map((v) => v.enabled)).toEqual([true, false, true])
    expect(sample(0.25, 0.15)).toBeGreaterThan(0.8)
    expect(sample(0.75, 0.15)).toBe(0)
    const transport = estimateTransport(scene, undefined, 0, sample)
    expect(transport.reflectance[3]).toBeGreaterThan(180)
    expect(transport.reflectance.at(-1)).toBe(0)
    l.sources = ['A']
    expect(windowLight(scene, fused, aperture)).toBeUndefined()
    aperture.windows.confidence = 0.1
    expect(windowLight(scene, { ...fused, candidates: [] }, aperture)).toBeUndefined()
  })

  it('只有独立地平线和可见天空同时成立，才排除地面上被当作太阳的高光', () => {
    const scene = square()
    const src = {
      x: 18, y: 82, radius: 4, inSky: true, depth: 0.1, confidence: 0.89, color: [1, 0.9, 0.8] as Vec3,
    }
    const args = {
      scene, sky: { fraction: 0.2, variation: 1, luma: 0.32, color: [1, 1, 1] as Vec3 },
      contrast: 7, visible: [src], shading: null, contour: null, skyGradient: null,
    }
    expect(fuse(args).candidates).toHaveLength(1)
    expect(fuse({ ...args, up: [0, 1, 0] }).candidates).toHaveLength(0)
    expect(fuse({ ...args, up: [0, 1, 0], visible: [{ ...src, y: 14 }] }).candidates[0].sources).toEqual(['A'])
    expect(fuse({ ...args, up: [0, 1, 0], sky: { ...args.sky, fraction: 0 } }).candidates).toHaveLength(1)
  })
})
