import { describe, expect, it } from 'vitest'
import { newPointLight } from '@/lighting/model'
import { conformProject, isV2ManifestText, manifestPane, manifestSlots, ProjectError, projectManifest, readManifest } from './project'
import { createInitialDoc } from './store'

describe('v2 project manifest serialization & validation', () => {
  const bgRef = { id: 'a1', name: 'street.jpg', width: 1920, height: 1080, sourceWidth: 1920, sourceHeight: 1080, hasTransparency: false }
  const chRef = { id: 'a2', name: 'hero.png', width: 900, height: 1400, sourceWidth: 900, sourceHeight: 1400, hasTransparency: true }

  it('round-trips v2 doc state including physical radius, relight mode, and creative wheels', () => {
    const doc = createInitialDoc()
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
    doc.lighting = {
      lights: [newPointLight({ x: 320, y: 240, depth: 0.6 }, 1.4, 2.35)],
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
    expect(parsed.formatVersion).toBe(2)
    expect(parsed.app).toBe('Anime2Rel')
    expect(manifestPane(parsed)).toBe('post')
    expect(manifestSlots(parsed)).toEqual({ background: 'hash-bg', character: 'hash-ch' })

    const restored = conformProject(parsed, { background: bgRef, character: chRef })
    expect(restored.scene.fovDeg).toBeCloseTo(42.5)
    expect(restored.scene.fovSource).toBe('vanishing')
    expect(restored.scene.scaleFactor).toBeCloseTo(1.45)
    expect(restored.scene.localGroundNormal).toBe(true)
    expect(restored.lighting.lights[0].radius).toBeCloseTo(2.35)
    expect(restored.fusion.backgroundRelight.mode).toBe('newOnly')
    expect(restored.grade.creative.wheels.lift).toEqual({ hue: 215, amount: 0.4, luma: -0.15 })
    expect(restored.grade.creative.split.highlight).toEqual({ hue: 48, amount: 0.3 })
  })

  it('rejects legacy v1 project manifests with a clear error', () => {
    const v1 = JSON.stringify({ version: 1, step: 'fusion', assets: [], slots: { background: 'x', character: null }, doc: {} })
    expect(isV2ManifestText(v1)).toBe(false)
    expect(() => readManifest(v1)).toThrow(ProjectError)
    expect(() => readManifest(v1)).toThrow(/v1/)
  })
})
