import { describe, expect, it } from 'vitest'
import { normalize, PSEUDO_SCALE, unproject } from '@/algo/camera'
import type { Vec3 } from '@/algo/sh'
import { newAreaLight, newSpotLight } from '@/lighting/model'
import { projectCamPoint, resolveLightPlacement } from './lightPlacement'

const doc = { width: 1000, height: 800 }
const fovDeg = 55
const identityScreen = (p: { x: number; y: number }) => p

describe('LightOverlay 2D aim handle projection', () => {
  it('projects camera-space points in front of the camera and rejects points behind it', () => {
    const pt = unproject({ x: 620, y: 310 }, 0.5, doc, fovDeg, PSEUDO_SCALE)
    const proj = projectCamPoint(pt, doc, fovDeg)
    expect(proj).not.toBeNull()
    expect(proj!.x).toBeCloseTo(620, 4)
    expect(proj!.y).toBeCloseTo(310, 4)
    expect(projectCamPoint([0, 0, 1], doc, fovDeg)).toBeNull()
    expect(projectCamPoint([0, 0, 0], doc, fovDeg)).toBeNull()
  })

  it('preserves 3D depth direction when unprojecting spot and area aim handles from their initial positions', () => {
    const dir: Vec3 = [Math.SQRT1_2, 0, -Math.SQRT1_2]
    const spot = newSpotLight({ x: 420, y: 360, depth: 0.5 }, dir, 1.5, 2.0)
    const area = newAreaLight({ x: 420, y: 360, depth: 0.5 }, dir, 1.5, 2.0)

    for (const light of [spot, area]) {
      const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, identityScreen)
      expect(place?.kind).toBe('position')
      if (place?.kind !== 'position' || !place.target) continue

      const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
      const targetPt = unproject(place.target.at, place.target.depth, doc, fovDeg, PSEUDO_SCALE)
      const recovered = normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])

      expect(recovered[0]).toBeCloseTo(dir[0], 3)
      expect(recovered[1]).toBeCloseTo(dir[1], 3)
      expect(recovered[2]).toBeCloseTo(dir[2], 3)
    }
  })

  it('preserves 3D depth direction when the nominal aim point would cross behind the camera plane', () => {
    const dir: Vec3 = [0.6, 0, 0.8]
    const center = { x: doc.width / 2, y: doc.height / 2, depth: 0.5 }
    const spot = newSpotLight(center, dir, 1.5, 5.0)
    const area = newAreaLight(center, dir, 1.5, 5.0)

    for (const light of [spot, area]) {
      const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, identityScreen)
      expect(place?.kind).toBe('position')
      if (place?.kind !== 'position' || !place.target) continue

      const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
      const targetPt = unproject(place.target.at, place.target.depth, doc, fovDeg, PSEUDO_SCALE)
      const recovered = normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])

      expect(recovered[0]).toBeCloseTo(dir[0], 3)
      expect(recovered[1]).toBeCloseTo(dir[1], 3)
      expect(recovered[2]).toBeCloseTo(dir[2], 3)
    }
  })
})
