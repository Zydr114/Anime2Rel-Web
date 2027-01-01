import { describe, expect, it, vi } from 'vitest'
import {
  isAreaLight,
  isPointLight,
  isRimLight,
  isSpotLight,
  newAreaLight,
  newDirectionalLight,
  newPointLight,
  newRimLight,
  newSpotLight,
} from '@/lighting/model'
import {
  conformLightsWithWarnings,
  conformProject,
  isV2ManifestText,
  manifestPane,
  manifestSlots,
  PROJECT_FORMAT_VERSION,
  ProjectError,
  projectManifest,
  readManifest,
} from './project'
import { createInitialDoc } from './store'

describe('v2/v3/v4 project manifest serialization & migration', () => {
  const bgRef = { id: 'a1', name: 'street.jpg', width: 1920, height: 1080, sourceWidth: 1920, sourceHeight: 1080, hasTransparency: false }
  const chRef = { id: 'a2', name: 'hero.png', width: 900, height: 1400, sourceWidth: 900, sourceHeight: 1400, hasTransparency: true }

  it('restores a photo-only relight and preserves explicit primary, secondary and manual color metadata', () => {
    const doc = createInitialDoc()
    doc.background = bgRef
    doc.lighting.lights = [true, false].map((primary) => ({
      ...newDirectionalLight(0.8), origin: { primary, confidence: 0.8, sources: [primary ? 'E' : 'F'] }, manualColor: true, solar: true,
    }))
    doc.lighting.analyzedFor = bgRef.id
    doc.lighting.samples = [{ x: 0, y: 0.35 }, { x: 0.75, y: 1 }]
    Object.assign(doc.fusion.backgroundRelight, { recovery: 0.83, daylight: 0.4, parallax: 1.2 })
    doc.fusion.influence.hideCharacter = true
    const manifest = projectManifest(doc, 'fusion', {
      background: { key: 'bg', name: 'street.jpg', type: 'image/jpeg' }, character: null,
    })
    const parsed = readManifest(JSON.stringify(manifest))
    expect(manifestPane(parsed)).toBe('fusion')
    const restored = conformProject(parsed, { background: bgRef, character: null })
    expect(restored.character).toBeNull()
    expect(restored.lighting.lights.map((l) => l.origin?.primary)).toEqual([true, false])
    expect(restored.lighting.lights[0]).toMatchObject({ manualColor: true, solar: true })
    expect(restored.lighting.lights.map((l) => l.origin?.sources)).toEqual([['E'], ['F']])
    expect(restored.lighting.samples).toEqual(doc.lighting.samples)
    expect(restored.fusion.backgroundRelight).toEqual(doc.fusion.backgroundRelight)
    expect(restored.fusion.influence).toEqual(doc.fusion.influence)
    expect(restored.fusion.relight).toEqual(doc.fusion.relight)
  })

  it('round-trips v4 doc state with all 5 light types, relight mode, and creative wheels', () => {
    const doc = createInitialDoc()
    doc.automation = { placement: true, heightMeters: 1.65, localLight: true, receiveShadow: true }
    doc.background = bgRef
    doc.character = chRef
    doc.scene = {
      ...doc.scene,
      fovDeg: 42.5,
      fovAuto: false,
      fovSource: 'vanishing',
      pitch: 0.12,
      roll: -0.05,
      yaw: 0.3,
      poseAuto: false,
      scaleFactor: 1.45,
      localGroundNormal: true,
    }
    const sun = newDirectionalLight(0.9)
    const pt = newPointLight({ x: 320, y: 240, depth: 0.6 }, 1.4, 2.35)
    const spot = { ...newSpotLight({ x: 500, y: 120, depth: 0.55 }, [0, -0.8, -0.6], 1.5, 3.0), innerAngle: 0.25, outerAngle: 0.65 }
    const area = { ...newAreaLight({ x: 200, y: 300, depth: 0.5 }, [0.5, -0.2, -0.84], 1.2, 2.8), width: 1.8, height: 0.9 }
    const rim = { ...newRimLight([0.4, 0.5, -0.76], 1.3), width: 1.4, wrap: 0.65 }
    doc.lighting = {
      lights: [pt, sun, spot, area, rim],
      ambient: 0.75,
      analyzedFor: bgRef.id,
    }
    doc.fusion.backgroundRelight = { enabled: true, mode: 'newOnly', strength: 0.8, shadow: 0.5, specular: 0.35 }
    doc.grade.creative.wheels.lift = { hue: 215, amount: 0.4, luma: -0.15 }
    doc.grade.creative.split = { shadow: { hue: 220, amount: 0.25 }, highlight: { hue: 48, amount: 0.3 }, balance: 0.1 }

    const manifest = projectManifest(doc, 'post', {
      background: { key: 'hash-bg', name: 'street.jpg', type: 'image/jpeg' },
      character: { key: 'hash-ch', name: 'hero.png', type: 'image/png' },
    })

    const text = JSON.stringify(manifest)
    expect(isV2ManifestText(text)).toBe(true)
    const parsed = readManifest(text)
    expect(parsed.formatVersion).toBe(PROJECT_FORMAT_VERSION)
    expect(parsed.formatVersion).toBe(4)
    expect(parsed.app).toBe('Anime2Rel')
    expect(manifestPane(parsed)).toBe('post')
    expect(manifestSlots(parsed)).toEqual({ background: 'hash-bg', character: 'hash-ch' })

    const restored = conformProject(parsed, { background: bgRef, character: chRef })
    expect(restored.formatVersion).toBe(4)
    expect(restored.automation).toEqual(doc.automation)
    expect(restored.scene.fovDeg).toBeCloseTo(42.5)
    expect(restored.scene.fovSource).toBe('vanishing')
    expect(restored.scene.scaleFactor).toBeCloseTo(1.45)
    expect(restored.scene.localGroundNormal).toBe(true)
    expect(restored.lighting.lights).toHaveLength(5)

    const [rPt, rSun, rSpot, rArea, rRim] = restored.lighting.lights
    expect(isPointLight(rPt) && rPt.radius).toBeCloseTo(2.35)
    expect(rSun.type).toBe('directional')
    expect(isSpotLight(rSpot) && rSpot.innerAngle).toBeCloseTo(0.25)
    expect(isSpotLight(rSpot) && rSpot.outerAngle).toBeCloseTo(0.65)
    expect(isAreaLight(rArea) && rArea.width).toBeCloseTo(1.8)
    expect(isAreaLight(rArea) && rArea.height).toBeCloseTo(0.9)
    expect(isRimLight(rRim) && rRim.width).toBeCloseTo(1.4)
    expect(isRimLight(rRim) && rRim.wrap).toBeCloseTo(0.65)
    expect(isRimLight(rRim) && rRim.affectsBackground).toBe(false)

    expect(restored.fusion.backgroundRelight.mode).toBe('newOnly')
    expect(restored.grade.creative.wheels.lift).toEqual({ hue: 215, amount: 0.4, luma: -0.15 })
    expect(restored.grade.creative.split.highlight).toEqual({ hue: 48, amount: 0.3 })
  })

  it('losslessly migrates legacy v2 manifests to v4 in memory', () => {
    const v2Manifest = {
      formatVersion: 2,
      app: 'Anime2Rel',
      savedAt: '2026-01-01T00:00:00.000Z',
      pane: 'fusion',
      assets: [{ key: 'hash-bg', name: 'street.jpg', type: 'image/jpeg' }],
      slots: { background: 'hash-bg', character: null },
      luts: [],
      doc: {
        lighting: {
          ambient: 0.9,
          analyzedFor: 'a1',
          lights: [
            {
              id: 'sun-v2',
              type: 'directional',
              enabled: true,
              direction: [-0.5, 0.5, 0.70710678],
              position: { x: 0, y: 0, depth: 0.5 },
              color: [1, 0.95, 0.9],
              kelvin: 5200,
              intensity: 0.85,
              softness: 0.15,
              radius: null,
              origin: { sources: ['B'], confidence: 0.88 },
            },
            {
              id: 'lamp-v2',
              type: 'point',
              enabled: true,
              direction: [0, 1, 0],
              position: { x: 640, y: 360, depth: 0.62 },
              color: [1, 0.8, 0.5],
              kelvin: null,
              intensity: 1.2,
              softness: 0.4,
              radius: 1.75,
              origin: null,
            },
          ],
        },
      },
    }
    const text = JSON.stringify(v2Manifest)
    expect(isV2ManifestText(text)).toBe(true)
    const parsed = readManifest(text)
    expect(parsed.formatVersion).toBe(2)

    const restored = conformProject(parsed, { background: bgRef, character: null })
    expect(restored.formatVersion).toBe(4)
    expect(restored.fusion.backgroundRelight).toMatchObject({ recovery: 0, daylight: 0, parallax: 0, strength: 0.6, shadow: 0.45 })
    expect(restored.fusion.relight).toMatchObject({ sceneExposure: false, surfaceLight: 0, strength: 0.6 })
    expect(restored.fusion.influence).toMatchObject({ occlusion: 0, bounce: 0, reflection: 0, hideCharacter: false })
    expect(restored.lighting.lights).toHaveLength(2)
    expect(restored.lighting.lights[0].type).toBe('directional')
    expect(restored.lighting.lights[1].type).toBe('point')
    if (isPointLight(restored.lighting.lights[1])) {
      expect(restored.lighting.lights[1].position).toEqual({ x: 640, y: 360, depth: 0.62 })
      expect(restored.lighting.lights[1].radius).toBeCloseTo(1.75)
    }
  })

  it('keeps v3 projects opt-in and validates v4 automation settings', () => {
    const doc = createInitialDoc()
    const manifest = projectManifest(doc, 'place', { background: null, character: null })
    const refs = { background: bgRef, character: chRef }
    const raw = { ...manifest, doc: { ...manifest.doc, automation: { placement: true, heightMeters: -9, localLight: 1, receiveShadow: 'false' } } }
    const legacy = readManifest(JSON.stringify({ ...raw, formatVersion: 3 }))
    expect(conformProject(legacy, refs).automation).toEqual({ placement: false, heightMeters: null, localLight: false, receiveShadow: false })
    expect(conformProject(readManifest(JSON.stringify(raw)), refs).automation).toEqual({
      placement: true, heightMeters: 0.2, localLight: false, receiveShadow: false,
    })
  })

  it('sanitizes invalid light fields and warns instead of coercing unknown light types to directional', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = conformLightsWithWarnings([
      { id: 'bad-spot', type: 'spot', innerAngle: 1.2, outerAngle: 0.2, position: { x: 100, y: 200, depth: -5 } },
      { id: 'future-tube', type: 'tube', enabled: true, intensity: 1.5, color: [1, 0, 1] },
      { id: 'bad-rim', type: 'rim', width: 99, wrap: -2, affectsBackground: true },
    ])
    warnSpy.mockRestore()

    expect(result.lights).toHaveLength(2)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('tube')

    const [spot, rim] = result.lights
    expect(isSpotLight(spot)).toBe(true)
    if (isSpotLight(spot)) {
      expect(spot.outerAngle).toBeGreaterThan(spot.innerAngle)
      expect(spot.position.depth).toBeGreaterThanOrEqual(0)
    }
    expect(isRimLight(rim)).toBe(true)
    if (isRimLight(rim)) {
      expect(rim.width).toBeLessThanOrEqual(3)
      expect(rim.wrap).toBeGreaterThanOrEqual(0)
      expect(rim.affectsBackground).toBe(false)
    }
  })

  it('rejects legacy v1 project manifests with a clear error', () => {
    const v1 = JSON.stringify({ version: 1, step: 'fusion', assets: [], slots: { background: 'x', character: null }, doc: {} })
    expect(isV2ManifestText(v1)).toBe(false)
    expect(() => readManifest(v1)).toThrow(ProjectError)
    expect(() => readManifest(v1)).toThrow(/v1/)
  })
})
