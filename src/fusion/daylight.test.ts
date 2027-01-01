import { describe, expect, it } from 'vitest'
import { fromAngles, PSEUDO_SCALE, toAngles } from '@/algo/camera'
import type { AnalysisResult, LightCandidate } from '@/analysis/protocol'
import { lightsFromCandidates, newDirectionalLight, newRimLight, type Light, type LightingDoc } from '@/lighting/model'
import { fromGround, toGround } from '@/spatial/camera'
import { daylightAmbient, daylightFor, sunPatch } from './daylight'
import { DEFAULT_FUSION } from './model'
import { fusionParams } from './params'
import { originalSun, photoSun } from './sun'

const size = { width: 1440, height: 960 }
const scene = { pitch: -0.26, roll: 0.21 }
const source: LightCandidate = {
  type: 'directional', direction: fromGround(scene, fromAngles(-1.8, 1.03)), position: null, intensity: 0.8,
  color: [1, 0.95, 0.87], softness: 0.08, confidence: 0.8, sources: ['B'],
}
const photo: AnalysisResult = {
  size, ambient: Array.from(new Float64Array(27).fill(0.35, 0, 3)), candidates: [source], diffuse: false, ms: 0,
  report: { contrast: 4, skyVariation: 1, skyFraction: 0.2, sh: null, contour: null, skyGradient: null, visible: { count: 0, sky: 0 } },
}
const lighting = (...lights: Light[]): LightingDoc => ({ lights, ambient: 1, analyzedFor: 'bg' })
const settings = DEFAULT_FUSION.backgroundRelight
const [first, second] = lightsFromCandidates([source, { ...source }], size)
if (first.type !== 'directional') throw Error('missing primary')
const sun = first
const preset = (key: Parameters<typeof sunPatch>[0]) => ({ ...sun, ...sunPatch(key, sun, source, scene) })

describe('photo sun identity and angle', () => {
  it('separates rim, manual, primary and secondary lights across reordering, disabling and removal', () => {
    const extra = [newRimLight(), newDirectionalLight(3), { ...second, enabled: true }]
    expect(photoSun(source, [...extra, sun])).toMatchObject({ index: 2, characterIndex: 3, ratio: [1, 1, 1], alignment: 1, projection: 0 })
    expect(photoSun(source, [preset('off'), ...extra])).toMatchObject({ index: -1, characterIndex: -1, ratio: [0, 0, 0] })
    expect(originalSun(source, extra)).toBeUndefined()
    const legacy = { ...sun, origin: { confidence: source.confidence, sources: source.sources } }
    expect(originalSun(source, [...extra, legacy])).toBe(legacy)
    expect(photoSun(source, [...extra, legacy])?.characterIndex).toBe(3)
  })

  it('limits off-camera evidence to nearby directions and preserves calibrated angles', () => {
    const at = (deg: number) => photoSun(source, [{ ...sun, direction: fromGround(scene, fromAngles(-1.8, 1.03 - deg * Math.PI / 180)) }])!
    expect(at(0.1).projection).toBe(0)
    expect(at(4).projection).toBe(1)
    expect(at(4).alignment).toBeLessThan(1)
    expect(at(16).projection).toBeCloseTo(0.5, 5)
    expect(at(26).projection).toBe(0)
    for (const key of ['noon', 'sunset'] as const) {
      const angle = toAngles(toGround(scene, preset(key).direction))
      expect(angle.azimuth).toBeCloseTo(-1.8)
      expect(angle.elevation * 180 / Math.PI).toBeCloseTo(key === 'noon' ? 66 : 9)
    }
  })

  it('restores the capture without drift, keeps manual color and never applies daylight in additive mode', () => {
    const evening = preset('sunset')
    const input = lighting(evening)
    const result = daylightFor(settings, input, scene, photo)
    expect(result.state!.dusk).toBeGreaterThan(0.8)
    expect(result.lighting.lights[0].color[2]).toBeLessThan(source.color[2] / 2)
    expect(evening.color).toEqual(source.color)
    const sh = daylightAmbient(photo.ambient, result.state)!
    expect(sh[2]).toBeGreaterThan(sh[0])
    expect(sh[2]).toBeLessThan(photo.ambient[2])
    for (const edit of [{ manualColor: true }, { kelvin: 6300 }]) {
      const manual = lighting({ ...evening, ...edit })
      expect(daylightFor(settings, manual, scene, photo).lighting).toBe(manual)
    }
    expect(daylightFor({ ...settings, mode: 'newOnly' }, input, scene, photo)).toEqual({ lighting: input })
    const indirect = lighting({ ...evening, solar: false })
    expect(daylightFor(settings, indirect, scene, { ...photo, diffuse: true })).toEqual({ lighting: indirect })
    expect(daylightFor(settings, lighting(preset('off')), scene, photo).state).toMatchObject({ overcast: 1, dusk: 0 })
    const restored = { ...evening, ...sunPatch('original', evening, source, scene) }
    expect(daylightFor(settings, lighting(restored), scene, photo).state).toBeUndefined()
    expect(photoSun(source, [restored])).toMatchObject({ alignment: 1, ratio: [1, 1, 1] })
  })

  it('keeps the measured sun as reference when an explicit preset moves it up from a spurious low angle', () => {
    for (const sources of [['F'], ['A'], ['B', 'D']] as const) {
      const diffuse = sources[0] === 'B'
      const measured: LightCandidate = {
        ...source, direction: fromGround(scene, fromAngles(-1, -0.07)),
        intensity: 0.08, softness: diffuse ? 1 : 0.68, sources: [...sources],
      }
      const shot = { ...photo, candidates: [measured], diffuse, report: { ...photo.report, skyFraction: 0 } }
      const original = { ...sun, ...sunPatch('original', sun, measured, scene) }
      const edit = { ...original, ...sunPatch('sunset', original, measured, scene) }
      const result = daylightFor(settings, lighting(edit), scene, shot)
      expect(result.state?.dusk).toBeGreaterThan(0.79)
      expect(result.state?.window).toBe(sources[0] === 'F')
      if (sources[0] === 'F' || diffuse) expect(edit).toMatchObject({ softness: 0.1, intensity: 0.54 })
      const custom = { ...original, softness: 0.26, intensity: 0.42 }
      expect(sunPatch('noon', custom, measured, scene)).toMatchObject({ softness: 0.26, intensity: 0.42 })
      expect(daylightFor(settings, lighting(original), scene, shot).state).toBeUndefined()
    }
  })

  it('keeps exposure anchored to the capture even in darkness or under an added lamp', () => {
    const params = (lights: Light[], ambient: number) => fusionParams({
      size, fovDeg: 60, depthScale: PSEUDO_SCALE, depth: 0.5, center: { x: 600, y: 550 },
      lighting: { ...lighting(...lights), ambient }, fusion: DEFAULT_FUSION, photoAnalysis: photo,
      ambient: photo.ambient, stats: null, background: null,
    })
    const captured = params([sun], 1)
    const night = params([], 0)
    const bright = params([sun, newDirectionalLight(4)], 1.3)
    expect(captured.sceneExposure).toBe(true)
    expect(night.inverseReference).toEqual(captured.inverseReference)
    expect(bright.inverseReference).toEqual(captured.inverseReference)
    expect(night.relight).toBe(DEFAULT_FUSION.relight.strength)
    expect(night.lights).toHaveLength(0)
    expect(night.ambient.every((v) => v === 0)).toBe(true)
  })
})
