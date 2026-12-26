import { describe, expect, it } from 'vitest'
import { normalize, PSEUDO_SCALE, unproject } from '@/algo/camera'
import { isDirectionalLight, isPointLight, newAreaLight, newLightAt, newRimLight, newSpotLight } from './model'
import { effectiveLight } from './preview'

describe('effectiveLight', () => {
  const size = { width: 800, height: 600 }

  it('points a point light from the ball towards its 2.5D position and attenuates it', () => {
    const at = unproject({ x: 400, y: 300 }, 0.5, size, 60, PSEUDO_SCALE)
    const left = newLightAt({ x: 100, y: 300 }, size, 60, { depth: 0.5, sky: 0 }, 1)
    expect(isPointLight(left)).toBe(true)
    if (!isPointLight(left)) return
    const near = effectiveLight(left, at, size, 60, PSEUDO_SCALE)
    expect(near.direction[0]).toBeLessThan(-0.9)
    const far = effectiveLight({ ...left, position: { x: -2000, y: 300, depth: 0.5 } }, at, size, 60, PSEUDO_SCALE)
    expect(far.color[0]).toBeLessThan(near.color[0])
  })

  it('creates directional lights in the sky along the camera ray', () => {
    const sun = newLightAt({ x: 600, y: 50 }, size, 60, { depth: 0, sky: 1 })
    expect(isDirectionalLight(sun)).toBe(true)
    if (!isDirectionalLight(sun)) return
    expect(sun.direction[0]).toBeGreaterThan(0)
    expect(sun.direction[1]).toBeGreaterThan(0)
    expect(sun.direction[2]).toBeLessThan(0)
  })

  it('evaluates spot light cone attenuation inside vs outside outerAngle', () => {
    const at = unproject({ x: 400, y: 300 }, 0.5, size, 60, PSEUDO_SCALE)
    const lightPos = { x: 400, y: 120, depth: 0.5 }
    const lightCam = unproject(lightPos, 0.5, size, 60, PSEUDO_SCALE)
    const aimAt = normalize([at[0] - lightCam[0], at[1] - lightCam[1], at[2] - lightCam[2]])
    const aimed = newSpotLight(lightPos, aimAt, 1, 2.0)
    const away = newSpotLight(lightPos, [-aimAt[0], -aimAt[1], -aimAt[2]], 1, 2.0)

    const inside = effectiveLight(aimed, at, size, 60, PSEUDO_SCALE)
    const outside = effectiveLight(away, at, size, 60, PSEUDO_SCALE)
    expect(inside.color[0]).toBeGreaterThan(0.1)
    expect(outside.color[0]).toBe(0)
  })

  it('evaluates area light front-side illumination and suppresses back-side emission', () => {
    const at = unproject({ x: 400, y: 300 }, 0.5, size, 60, PSEUDO_SCALE)
    const lightPos = { x: 250, y: 260, depth: 0.5 }
    const lightCam = unproject(lightPos, 0.5, size, 60, PSEUDO_SCALE)
    const toTarget = normalize([at[0] - lightCam[0], at[1] - lightCam[1], at[2] - lightCam[2]])
    const front = newAreaLight(lightPos, toTarget, 1, 2.0)
    const back = newAreaLight(lightPos, [-toTarget[0], -toTarget[1], -toTarget[2]], 1, 2.0)

    expect(effectiveLight(front, at, size, 60, PSEUDO_SCALE).color[0]).toBeGreaterThan(0.1)
    expect(effectiveLight(back, at, size, 60, PSEUDO_SCALE).color[0]).toBe(0)
  })

  it('excludes rim light from diffuse gray-ball energy', () => {
    const at = unproject({ x: 400, y: 300 }, 0.5, size, 60, PSEUDO_SCALE)
    const rim = newRimLight([0, 0.5, -0.866], 2.0)
    const eff = effectiveLight(rim, at, size, 60, PSEUDO_SCALE)
    expect(eff.color).toEqual([0, 0, 0])
  })
})
