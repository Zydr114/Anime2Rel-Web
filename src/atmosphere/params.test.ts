import { describe, expect, it } from 'vitest'
import type { Vec3 } from '@/algo/sh'
import { normalize, PSEUDO_SCALE } from '@/algo/camera'
import { LIGHT_TYPE_TAG, newAreaLight, newRimLight, newSpotLight } from '@/lighting/model'
import { initialDoc } from '@/state/store'
import { DEFAULT_DUST, DEFAULT_FOG } from './model'
import {
  atmosphereLightDirectionalAtten,
  atmosphereView,
  DUST_LAYERS,
  dustLayers,
  dustParams,
  fogLocalLightScatter,
  fogParams,
  fogTransmittance,
  opticalDepth,
  viewRay,
  type AtmosphereView,
} from './params'

const UP: Vec3 = [0, 1, 0]
const size = { width: 1600, height: 900 }
const view: AtmosphereView = { scale: { a: 1, b: 0.01, far: 100 }, height: 1.6, up: UP, focal: 1400, docLong: 1600, lights: [] }

/** 沿视线数值积分的光学厚度（浓度随离地高度指数衰减） */
function integrate(sigma: number, start: number, falloff: number, height: number, dir: Vec3, distance: number) {
  const n = 20000
  const dt = (distance - start) / n
  let sum = 0
  for (let i = 0; i < n; i++) {
    const t = start + (i + 0.5) * dt
    sum += sigma * Math.exp(-falloff * Math.max(height + t * dir[1], 0)) * dt
  }
  return sum
}

describe('fog', () => {
  it('accumulates σ per metre beyond the start distance when the density is uniform', () => {
    const fog = { sigma: 0.2, start: 5, falloff: 0 }
    expect(opticalDepth(fog, view, normalize([0.3, -0.1, -1]), 20)).toBeCloseTo(0.2 * 15)
    expect(opticalDepth(fog, view, normalize([0, 0, -1]), 3)).toBe(0)
  })

  it('matches numeric integration when the density falls off with height', () => {
    const fog = { sigma: 0.1, start: 2, falloff: 0.8 }
    for (const dir of [normalize([0, 0.3, -1]), normalize([0, -0.05, -1]), normalize([0.2, 0, -1])]) {
      expect(opticalDepth(fog, view, dir, 25)).toBeCloseTo(integrate(fog.sigma, fog.start, fog.falloff, view.height, dir, 25), 4)
    }
  })

  it('never makes the fog below the ground thicker than at the ground', () => {
    const fog = { sigma: 0.1, start: 0, falloff: 1.5 }
    const down = normalize([0, -1, -1])
    expect(opticalDepth(fog, { height: 0, up: UP }, down, 10)).toBeCloseTo(0.1 * 10)
    expect(opticalDepth(fog, view, down, 10)).toBeLessThanOrEqual(0.1 * 10)
  })

  it('lets less of the scene through the farther it is', () => {
    const fog = fogParams({ ...DEFAULT_FOG, density: 0.5, falloff: 0.3 }, [0.7, 0.7, 0.7])
    const p = { x: 800, y: 500 }
    const t = [0.9, 0.5, 0.2, 0.05].map((depth) => fogTransmittance(fog, view, p, depth, size))
    for (let i = 1; i < t.length; i++) expect(t[i]).toBeLessThan(t[i - 1])
    expect(t[0]).toBeLessThan(1)
  })
})

describe('dust', () => {
  const dust = dustParams({ ...DEFAULT_DUST, amount: 1, near: 0.3, far: 8 }, { blades: 0, rotation: 0 })
  const sharp = { focus: 0.5, aperture: 0, range: 0 }
  const blurred = { focus: 0.5, aperture: 0.1, range: 0 }

  it('splits near…far into contiguous layers that hold the requested number of particles', () => {
    const layers = dustLayers(dust, view, sharp)
    expect(layers).toHaveLength(DUST_LAYERS)
    expect(layers[0].near).toBeCloseTo(1 / dust.near)
    expect(layers[DUST_LAYERS - 1].far).toBeCloseTo(1 / dust.far)
    for (let k = 1; k < DUST_LAYERS; k++) expect(layers[k].near).toBeCloseTo(layers[k - 1].far)
    // 每个基础单元一个颗粒：总数 = 密度 × 视锥体积
    const count = layers.reduce((sum, l) => sum + (size.width * size.height) / (l.cell * l.cell), 0)
    const volume = (size.width * size.height * (dust.far ** 3 - dust.near ** 3)) / (3 * view.focal ** 2)
    expect(count / (dust.density * volume)).toBeCloseTo(1)
  })

  it('enlarges cells by powers of two for wide bokeh without moving the base grid', () => {
    const [a, b] = [dustLayers(dust, view, sharp), dustLayers(dust, view, blurred)]
    for (let k = 0; k < DUST_LAYERS; k++) {
      expect(b[k].cell).toBe(a[k].cell)
      expect(b[k].scale).toBeGreaterThanOrEqual(a[k].scale)
      expect(Math.log2(b[k].scale) % 1).toBe(0)
      expect(b[k].reach).toBeLessThanOrEqual(2)
    }
    // 最远一层颗粒最密，大光圈下散景比单元大
    expect(b[DUST_LAYERS - 1].scale).toBeGreaterThan(1)
    // 光圈稍有变化时多数层的放大倍数不变，颗粒不会整体跳动
    const nudged = dustLayers(dust, view, { ...blurred, aperture: blurred.aperture * 1.02 })
    expect(nudged.filter((l, k) => l.scale === b[k].scale).length).toBeGreaterThanOrEqual(DUST_LAYERS - 1)
  })
})

describe('atmosphere directional lights (spot & area)', () => {
  it('encodes direction and cone/area parameters so flipping by 180° attenuates back-side scattering', () => {
    const pos = { x: 800, y: 450, depth: 0.5 }
    const spotFront = newSpotLight(pos, [0, 0, -1], 1.5, 2.0)
    const spotFlipped = newSpotLight(pos, [0, 0, 1], 1.5, 2.0)
    const areaFront = newAreaLight(pos, [0, 0, -1], 1.5, 2.0)
    const areaFlipped = newAreaLight(pos, [0, 0, 1], 1.5, 2.0)
    const rim = newRimLight([0, 0.5, -0.8], 2.0)

    const vFront = atmosphereView(initialDoc.scene, size, view.scale, [spotFront, areaFront, rim])
    const vFlipped = atmosphereView(initialDoc.scene, size, view.scale, [spotFlipped, areaFlipped, rim])

    // 独立轮廓光不参与雾与尘埃散射
    expect(vFront.lights).toHaveLength(2)
    expect(vFlipped.lights).toHaveLength(2)

    const [sF, aF] = vFront.lights
    const [sB, aB] = vFlipped.lights
    expect(LIGHT_TYPE_TAG[sF.type]).toBe(LIGHT_TYPE_TAG.spot)
    expect(LIGHT_TYPE_TAG[aF.type]).toBe(LIGHT_TYPE_TAG.area)
    // 翻转 180° 后方向必须随之反向，参数不再相同
    expect(sF.direction[2]).toBeCloseTo(-1, 6)
    expect(sB.direction[2]).toBeCloseTo(1, 6)
    expect(aF.direction[2]).toBeCloseTo(-1, 6)
    expect(aB.direction[2]).toBeCloseTo(1, 6)
    expect(sF.param0).toBeCloseTo(Math.cos(spotFront.innerAngle), 6)
    expect(sF.param1).toBeCloseTo(Math.cos(spotFront.outerAngle), 6)
    expect(aF.param0).toBeCloseTo(areaFront.width, 6)
    expect(aF.param1).toBeCloseTo(areaFront.height, 6)

    // 位于光源正前方 -z 方向的采样点：正向为 1，翻转 180° 后衰减为 0
    const sampleInFront: Vec3 = [sF.vector[0], sF.vector[1], sF.vector[2] - 2]
    expect(atmosphereLightDirectionalAtten(sF, sampleInFront)).toBeCloseTo(1, 6)
    expect(atmosphereLightDirectionalAtten(sB, sampleInFront)).toBe(0)
    expect(atmosphereLightDirectionalAtten(aF, sampleInFront)).toBeCloseTo(1, 6)
    expect(atmosphereLightDirectionalAtten(aB, sampleInFront)).toBe(0)
  })

  it('preserves fog scattering when the closest ray point is outside a spotlight cone but the ray enters the cone farther along', () => {
    const docSize = { width: 800, height: 600 }
    const deg = Math.PI / 180
    const scene = { ...initialDoc.scene, fovDeg: 60 }
    const spot = {
      ...newSpotLight({ x: 400, y: 300, depth: 0.85 }, [0, 0, -1], 2.0, 2.5),
      innerAngle: 3 * deg,
      outerAngle: 5 * deg,
    }
    const v = atmosphereView(scene, docSize, PSEUDO_SCALE, [spot])
    const sLight = v.lights[0]
    const { dir } = viewRay({ x: 410, y: 300 }, docSize, v.focal)
    const P = sLight.vector
    const t0 = P[0] * dir[0] + P[1] * dir[1] + P[2] * dir[2]
    // 最近点约 1.053 m 落在 5° 光锥外，但 1.5、2、3 m 处均在光锥内
    expect(t0).toBeCloseTo(1.053, 2)
    expect(atmosphereLightDirectionalAtten(sLight, [dir[0] * t0, dir[1] * t0, dir[2] * t0])).toBe(0)
    for (const t of [1.5, 2, 3]) {
      expect(atmosphereLightDirectionalAtten(sLight, [dir[0] * t, dir[1] * t, dir[2] * t])).toBeCloseTo(1, 6)
    }
    // 雾段 [0, 3] 覆盖穿锥区域，分段采样必须产生正散射而不是被最近点清零
    const scatter = fogLocalLightScatter(sLight, dir, 0, 3, 0.1)
    expect(scatter).toBeGreaterThan(0)
    // 翻转 180°（朝向 +Z）后，雾段 [1.2, 3] 完全在灯背侧，散射为 0
    const flippedView = atmosphereView(scene, docSize, PSEUDO_SCALE, [{ ...spot, direction: [0, 0, 1] }])
    expect(fogLocalLightScatter(flippedView.lights[0], dir, 1.2, 3, 0.1)).toBe(0)
  })

  it('keeps transverse narrow spotlight fog scattering accurate and invariant once background depth passes the cone', () => {
    const docSize = { width: 800, height: 600 }
    const deg = Math.PI / 180
    const scene = { ...initialDoc.scene, fovDeg: 60 }
    const spot = {
      ...newSpotLight({ x: 200, y: 300, depth: 0.85 }, [1, 0, 0], 2.0, 2.5),
      innerAngle: 3 * deg,
      outerAngle: 5 * deg,
    }
    const v = atmosphereView(scene, docSize, PSEUDO_SCALE, [spot])
    const sLight = v.lights[0]
    const { dir } = viewRay({ x: 400, y: 300 }, docSize, v.focal)
    const sigma = 0.1

    // 密集数值积分对照（2000 段在 [1.0, 1.15] 上）
    const P = sLight.vector
    const far = Math.hypot(P[0], P[1], P[2])
    const r = far * 0.1
    const N = 2000
    const dt = (1.15 - 1.0) / N
    let ref = 0
    for (let i = 0; i < N; i++) {
      const t = 1.0 + (i + 0.5) * dt
      const pt: Vec3 = [dir[0] * t, dir[1] * t, dir[2] * t]
      const dx = pt[0] - P[0]
      const dy = pt[1] - P[1]
      const dz = pt[2] - P[2]
      const d2 = dx * dx + dy * dy + dz * dz
      const atten = atmosphereLightDirectionalAtten(sLight, pt)
      ref += ((sigma * far * r) / (r * r + d2)) * atten * Math.exp(-sigma * t) * dt
    }

    // 雾段终点越过光锥（1.5 m, 2 m, 3 m, 8 m）时，散射系数应高度稳定且与密集数值积分吻合
    const results = [1.5, 2, 3, 8].map((dist) => fogLocalLightScatter(sLight, dir, 0, dist, sigma))
    for (const val of results) {
      expect(val).toBeCloseTo(ref, 4)
      expect(val).toBeCloseTo(results[0], 8)
    }
  })
})
