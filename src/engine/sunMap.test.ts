import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three/webgpu'
import { fromAngles } from '@/algo/camera'
import { fromHalf } from '@/algo/half'
import type { Vec3 } from '@/algo/sh'
import { MOMENT_2_SCALE, MOMENT_3_SCALE, packDepthAux } from '@/depth/auxiliary'
import { backgroundRelightParams } from '@/fusion/bgRelight'
import { packFusionLight } from '@/fusion/params'
import { DEFAULT_LIGHTING, newAreaLight, newDirectionalLight, newPointLight, newRimLight, newSpotLight, type Light } from '@/lighting/model'
import { atlasLayout, castSceneWeight, sceneLights, type Projector } from './lightAtlas'
import { createSunMap, type SunMapFrame } from './sunMap'
import { buildSunSurface, sunProjection, type SurfaceDepth } from './sunSurface'

function plane(width = 8, height = 4): SurfaceDepth {
  const depth = new Float32Array(width * height).fill(0.25)
  const sky = new Float32Array(depth.length)
  const normal = new Uint8Array(depth.length * 4)
  for (let i = 0; i < depth.length; i++) normal.set([128, 128, 255, 255], i * 4)
  return { depth, normal, sky, guideSize: { width, height }, auxHalf: packDepthAux(depth, sky) }
}

const scale = { a: 1, b: 0, far: 50 }
const camera = { document: { width: 800, height: 400 }, scale, focal: 700 }
const direction: Vec3 = fromAngles(1.2, 0.2)
const lamp: Projector = { local: false, vector: direction, softness: 0.1 }
const frame: SunMapFrame = { depth: plane(), ...camera, lights: [lamp], background: 1, receiver: 0, maxEdge: 8192 }

describe('辅助深度的滤波矩', () => {
  it('不改变原始深度、天空和立绘采样通道，远处的背景矩不会下溢', () => {
    const depth = Float32Array.of(1, 0.25, 1 / 1024)
    const sky = Float32Array.of(0, 0.5, 1)
    const bg = packDepthAux(depth, sky)
    const ch = packDepthAux(depth, null)
    for (let i = 0; i < depth.length; i++) {
      expect(fromHalf(bg[i * 4])).toBe(depth[i])
      expect(fromHalf(bg[i * 4 + 1])).toBe(sky[i])
      expect(fromHalf(bg[i * 4 + 2]) / MOMENT_2_SCALE).toBe(depth[i] ** 2)
      expect(fromHalf(bg[i * 4 + 3]) / MOMENT_3_SCALE).toBe(depth[i] ** 3)
      expect(ch.slice(i * 4, i * 4 + 4)).toEqual(Uint16Array.of(bg[i * 4], 0, 0, 0))
    }
  })
})

describe('太阳投影几何', () => {
  it('按原图像素焦距重建，与文档等比缩放无关，纯天空、无效深度、无面积的网格不投影', () => {
    const source = plane()
    const a = buildSunSurface(source, camera)!
    const b = buildSunSurface(source, { ...camera, document: source.guideSize, focal: 7 })!
    expect(a.position).toEqual(b.position)
    expect(a.index.length).toBe((8 - 1) * (4 - 1) * 6)
    expect(a.position[0]).toBeCloseTo(-2)
    expect(a.position[2]).toBe(-4)
    source.sky!.fill(1)
    expect(buildSunSurface(source, camera)).toBeNull()
    source.sky!.fill(0)
    source.depth.fill(0)
    expect(buildSunSurface(source, camera)).toBeNull()
    expect(buildSunSurface(plane(1, 7), camera)).toBeNull()
  })

  it('没有折角证据时不跨前景与远墙连三角形，补的侧面保留轮廓并且有厚度上限', () => {
    const source = plane()
    for (let i = 0; i < source.depth.length; i++) if (i % 8 < 4) source.depth[i] *= 2
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const { position, index } = buildSunSurface(source, camera)!
    expect(position.length / 3).toBeGreaterThan(source.depth.length)
    for (let j = 0; j < index.length; j += 3) {
      const zs = [...index.slice(j, j + 3)].map((v) => -position[3 * v + 2])
      expect(Math.max(...zs)).toBeLessThanOrEqual(Math.min(...zs) * 1.076)
    }
    for (let v = source.depth.length; v < position.length / 3; v++) {
      const z = -position[v * 3 + 2]
      expect(z).toBeGreaterThan(2)
      expect(z).toBeLessThanOrEqual(2 * 1.076)
      expect(position[v * 3] / z).toBeCloseTo(-0.5 / 7)
    }
  })

  it('由可见正交面估计另一侧的厚度，补出的表面仍在相机可见轮廓之后', () => {
    const source = plane(256, 16)
    const focal = 168
    for (let i = 0; i < source.depth.length; i++) {
      const ray = (i % 256 + 0.5 - 128) / focal
      // 柱子前脸在 z = -4，右面 x = -1.5，深度到 z = -5.25。左面被前脸挡住。
      if (ray * 4 >= -2.8 && ray * 4 <= -1.5) source.depth[i] = 1 / 4
      else if (ray < 0 && ray * 4 > -1.5 && ray * 5.25 < -1.5) {
        source.depth[i] = -ray / 1.5
        source.normal.set([255, 128, 128, 255], 4 * i)
      } else source.depth[i] = 1 / 8
    }
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const mesh = buildSunSurface(source, { scale, focal, document: source.guideSize })!
    const sides = mesh.position.subarray(source.depth.length * 3)
    let measured = 0
    for (let i = 0; i < sides.length; i += 3) {
      const z = -sides[i + 2]
      if (sides[i] > -2.7 || z > 6) continue
      expect(z).toBeGreaterThan(4.9)
      expect(z).toBeLessThanOrEqual(5.3)
      const x = Math.floor(128 + focal * sides[i] / z)
      expect(z).toBeGreaterThan(1 / source.depth[x])
      measured++
    }
    expect(measured).toBeGreaterThan(0)
  })

  it('单端平面只向遮挡物背后有限延续，端点降低可信度', () => {
    const source = plane(128, 16)
    for (let y = 0; y < 16; y++) source.depth.fill(0.5, y * 128 + 64, (y + 1) * 128)
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const mesh = buildSunSurface(source, { scale, focal: 128, document: source.guideSize })!
    const end = mesh.uncertainty.findIndex((value) => value > 0.7)
    expect(end).toBeGreaterThanOrEqual(source.depth.length)
    expect(mesh.position[3 * end]).toBeGreaterThan(0)
    expect(mesh.position[3 * end]).toBeLessThanOrEqual(4 * 0.13)
    expect(mesh.position[3 * end + 2]).toBeCloseTo(-4)
  })

  it('网格在高分辨率下有界，所有侧面的索引均落在顶点内', () => {
    const depth = plane(1024, 512)
    for (let i = 0; i < depth.depth.length; i++) if ((i >> 3) % 2) depth.depth[i] = 0.5
    const mesh = buildSunSurface(depth, camera)!
    const grid = 513 * 257
    expect(mesh.position.length / 3).toBeLessThanOrEqual(grid * 2)
    expect(mesh.index.length).toBeLessThanOrEqual(grid * 9)
    expect(mesh.index.every((v) => v < mesh.position.length / 3)).toBe(true)
    expect(mesh.uncertainty.length).toBe(mesh.position.length / 3)
    expect(mesh.sourceNormal.length).toBe(mesh.uncertainty.length * 4)
  })

  it('只跨较近的实物补齐同一平面的后层，遇到天空、异面或不同深度的背板则保留空洞', () => {
    const source = plane(48, 16)
    for (let y = 0; y < 16; y++) source.depth.fill(0.5, 48 * y + 20, 48 * y + 24)
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const spans = () => {
      const mesh = buildSunSurface(source, camera)!
      const { index } = mesh
      const rows = new Set<number>()
      for (let i = 0; i < index.length; i += 3) {
        const a = index[i], b = index[i + 2]
        if (a % 48 === 19 && b === a + 5 && a < 48 * 16) rows.add(Math.floor(a / 48))
      }
      return rows.size
    }
    expect(spans()).toBe(15)
    for (let y = 0; y < 16; y++) source.sky![48 * y + 21] = 1
    expect(spans()).toBe(0)
    source.sky!.fill(0)
    for (let y = 0; y < 16; y++) source.depth.fill(0.2, 48 * y + 24, 48 * (y + 1))
    expect(spans()).toBe(0)
    for (let y = 0; y < 16; y++) {
      source.depth.fill(0.25, 48 * y + 24, 48 * (y + 1))
      for (let x = 24; x < 48; x++) source.normal.set([255, 128, 128, 255], 4 * (48 * y + x))
    }
    expect(spans()).toBe(0)
  })

  it('分散在邻域内的深度分歧降低远投影可信度，单个离群点不污染整个物体', () => {
    const source = plane(40, 16)
    const raw = source.depth.slice()
    for (let y = 0; y < 16; y++) raw.fill(0.26, y * 40, y * 40 + 20)
    raw[8 * 40 + 30] = 0.6
    source.auxHalf = packDepthAux(raw, source.sky)
    const { uncertainty } = buildSunSurface(source, camera)!
    expect(uncertainty[8 * 40 + 10]).toBe(1)
    expect(uncertainty[8 * 40 + 30]).toBe(0)
  })

  it('区分真实平面与法线不支持的深度起伏，只在法线可信时标记掠射自影风险', () => {
    const d = plane(64, 32)
    const v = 16 * 64 + 32
    expect(buildSunSurface(d, camera)!.sourceNormal[4 * v + 3]).toBe(0)
    for (let i = 0; i < d.depth.length; i++) d.depth[i] += (i % 64) * 0.002
    d.auxHalf = packDepthAux(d.depth, d.sky)
    const mesh = buildSunSurface(d, camera)!
    expect(mesh.sourceNormal[4 * v + 3]).toBe(255)
    expect(mesh.uncertainty[v]).toBe(0)
    d.normal[4 * v + 3] = 0
    expect(buildSunSurface(d, camera)!.sourceNormal[4 * v + 3]).toBe(0)
  })

  it('相机擦过台面时允许较大的相邻深差，但两点连线必须切于同一表面', () => {
    const source = plane(64, 16)
    const camera = { scale, focal: 120, document: source.guideSize }
    for (let i = 0; i < source.depth.length; i++) {
      const y = Math.floor(i / 64)
      source.sky![i] = Number(y < 14)
      source.depth[i] = Math.max(0, (y + 0.5 - 8) / (120 * 0.2))
      source.normal.set([128, 255, 128, 255], i * 4)
    }
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const mesh = buildSunSurface(source, camera)!
    expect(mesh.index.length).toBeGreaterThanOrEqual(63 * 6)
    for (let i = 0; i < source.depth.length; i++) source.normal.set([128, 128, 255, 255], i * 4)
    const invalid = buildSunSurface(source, camera)
    if (invalid) {
      const rows = Array.from(invalid.index, (i) => Math.floor(i / 64))
      for (let i = 0; i < rows.length; i += 3) {
        const triangle = rows.slice(i, i + 3)
        expect(triangle.includes(14) && triangle.includes(15)).toBe(false)
      }
    }
  })

  it('竖直面被挡住时，可信地面能补到柱脚但不会穿过地面', () => {
    const source = plane(160, 100)
    const camera = { scale, focal: 140, document: source.guideSize }
    for (let i = 0; i < source.depth.length; i++) {
      const x = i % 160, y = Math.floor(i / 160)
      const floorZ = 1.5 * 140 / (y + 0.5 - 50)
      const floor = floorZ > 0 && floorZ < 8
      let z = floor ? floorZ : 8
      const slab = y >= 69 && x >= 55 && x <= 72
      if (x >= 60 && x <= 66 && y >= 22 && y < 69) z = 4.9
      if (slab) z = 3
      if (floor && !slab) source.normal.set([128, 255, 128, 255], i * 4)
      source.depth[i] = 1 / z
    }
    source.auxHalf = packDepthAux(source.depth, source.sky)
    const mesh = buildSunSurface(source, camera)!
    const bottom = []
    for (let i = source.depth.length; i < mesh.uncertainty.length; i++) {
      if (Math.abs(mesh.uncertainty[i] - 0.38) > 0.01 || Math.abs(mesh.position[i * 3 + 2] + 4.9) > 0.1) continue
      bottom.push(mesh.position[i * 3 + 1])
    }
    expect(bottom.length).toBeGreaterThan(0)
    expect(Math.min(...bottom)).toBeGreaterThan(-1.53)
    expect(Math.min(...bottom)).toBeLessThan(-1.4)
  })

  it('视锥八角均在贴图内，从受影点向光源移动时 UV 不变、深度单调减少', () => {
    const bounds = { halfX: 0.85, halfY: 0.49, near: 1.5, far: 18 }
    const axes: Vec3[] = [[0, 0, -1], [0, 0, 1], [0, 1, 0], [1, 0, 0], direction, fromAngles(-2, 0.05)]
    for (const axis of axes) {
      const { matrix, light, range } = sunProjection(axis, bounds)
      for (const z of [bounds.near, bounds.far]) {
        for (const x of [-bounds.halfX, bounds.halfX]) {
          for (const y of [-bounds.halfY, bounds.halfY]) {
            const p = new THREE.Vector4(x * z, y * z, -z, 1)
            const a = p.clone().applyMatrix4(matrix)
            const b = p.add(new THREE.Vector4(light.x, light.y, light.z, 0)).applyMatrix4(matrix)
            expect(a.w).toBeGreaterThan(0)
            for (const q of [a.x, a.y, a.z]) expect(q / a.w).toBeGreaterThan(0)
            for (const q of [a.x, a.y, a.z]) expect(q / a.w).toBeLessThan(1)
            expect(a.w).toBeCloseTo(b.w, 8)
            expect(a.x).toBeCloseTo(b.x, 8)
            expect(a.y).toBeCloseTo(b.y, 8)
            expect((a.z - b.z) * range[2]).toBeCloseTo(1, 8)
          }
        }
      }
    }
  })
})

describe('场景投影共享与缓存', () => {
  const sun = { ...newDirectionalLight(1), direction }
  const strong = { ...newDirectionalLight(4), direction: fromAngles(-1, 0.2) }
  const position = { x: 200, y: 100, depth: 0.2 }
  const point = newPointLight(position, 20)
  const area = newAreaLight(position, [0, 0, -1], 2)
  const rim = newRimLight(direction, 100)
  const pack = (l: Light) => packFusionLight(l, camera.document, 60, scale, 4)
  const params = (lights: Light[], mode: 'replace' | 'newOnly' = 'replace') => backgroundRelightParams({
    backgroundRelight: { enabled: true, mode, strength: 1, shadow: 1, specular: 0 },
    lighting: { ...DEFAULT_LIGHTING, lights },
    size: camera.document, fovDeg: 60, depthScale: scale, ambient: undefined,
  })

  it('先排背景投影灯，角色接受相同的方向或位置；不同灯可用空槽，三槽已满则回退', () => {
    const bg = params([point, rim, sun])
    const a = sceneLights(bg, pack(sun))
    expect(a.background).toBe(2)
    expect(a.lights[a.receiver].vector).toEqual(direction)
    const b = sceneLights(bg, pack(point))
    expect(b.lights[b.receiver].vector).toEqual(pack(point).position)
    const c = sceneLights(bg, pack(area))
    expect(c.receiver).toBe(2)
    expect(c.lights[2].radius).toBeGreaterThan(0)
    expect(sceneLights(params([point, sun, strong]), pack(area)).receiver).toBe(-1)
    expect(sceneLights({ ...bg, shadow: 0 }, pack(strong))).toMatchObject({ background: 0, receiver: 0 })
    expect(sceneLights(null, pack(sun)).lights).toHaveLength(1)
    expect(sceneLights(null)).toEqual({ lights: [], background: 0, receiver: -1 })
  })

  it('偏轴光束可使用空槽，不因光锥没有照到参考点而整幅漏影，也不挤掉已选中的灯', () => {
    const lamp = newSpotLight(position, [-1, 0, 0], 3)
    expect(params([lamp]).shadowLightIndices).toEqual([0, -1, -1])
    expect(params([lamp, sun, area]).shadowLightIndices).toEqual([1, 2, 0])
    expect(params([lamp, sun, strong, point]).shadowLightIndices).not.toContain(0)
    expect(params([{ ...lamp, intensity: 0 }]).shadowLightIndices).toEqual([-1, -1, -1])
  })

  it('仅扣除相同灯已经被遮住的分量，排除轮廓光、已关闭的灯和原光复现的权重', () => {
    const lights = [point, rim, { ...strong, enabled: false }, sun]
    const bg = params(lights)
    const a = bg.shadowLightIndices.indexOf(0)
    const b = bg.shadowLightIndices.indexOf(1)
    expect(castSceneWeight(bg, lights, 0)).toEqual([1, a])
    expect(castSceneWeight(bg, lights, 1)).toEqual([0, 0])
    expect(castSceneWeight(bg, lights, 2)).toEqual([1, b])
    expect(castSceneWeight(bg, lights, -1)).toEqual([0, 0])
    const source = { characterIndex: 2, index: 1, alignment: 0.75, original: direction, current: direction, projection: 0, ratio: [1, 1, 1] as Vec3 }
    expect(castSceneWeight({ ...bg, shadow: 0.5, sun: source }, lights, 2)).toEqual([0.125, b])
    expect(castSceneWeight({ ...bg, enabled: false }, lights, 2)).toEqual([0, 0])
    const reordered = [{ ...strong, origin: { confidence: 1, sources: [] } }, rim, point]
    const added = params(reordered, 'newOnly')
    expect(castSceneWeight(added, reordered, 0)).toEqual([0, 0])
    expect(castSceneWeight(added, reordered, 2)).toEqual([1, 0])
  })

  it('首盏方向光优先，局部灯双半球并排，小纹理上限按比例缩放且无重叠', () => {
    const local = { ...lamp, local: true }
    const slots = [local, lamp, lamp]
    const a = atlasLayout(slots, 4096)
    expect([a.width, a.height]).toEqual([1024, 2048])
    expect(a.slots.map((s) => s.size)).toEqual([512, 1024, 512])
    expect(a.slots.map((s) => s.width)).toEqual([1, 1, 0.5])
    expect(a.slots.map((s) => s.y)).toEqual([0, 0.25, 0.75])
    const b = atlasLayout([local, local, local], 256)
    expect(b.height).toBeLessThanOrEqual(256)
    expect(b.slots.every((s) => s.size === b.width / 2)).toBe(true)
  })

  it('分块与同向灯复用，改变太阳时只重投，换深度或改焦距时重新建网格。失败后恢复清屏状态并可重试', () => {
    const map = createSunMap()
    const draw = vi.fn()
    const setClearColor = vi.fn()
    const renderer = {
      render: draw,
      getRenderTarget: () => null,
      setRenderTarget: vi.fn(),
      getClearColor: (out: THREE.Color) => out.setHex(0x105020),
      getClearAlpha: () => 0.8,
      setClearColor,
    } as unknown as THREE.WebGPURenderer
    try {
      map.render(renderer, frame)
      const original = draw.mock.calls[0][0].geometry
      map.render(renderer, null)
      expect(map.sampling.active.value).toBe(0)
      map.render(renderer, { ...frame, lights: [{ ...lamp, vector: [...direction] }] })
      expect(map.sampling.active.value).toBe(1)
      expect(draw).toHaveBeenCalledTimes(1)
      expect(map.sampling.map.value.image).toMatchObject({ width: 1024 })
      const before = new THREE.Vector4(0.2, 0.5, -4, 1).applyMatrix4(map.sampling.frames[0])
      const range = map.sampling.params[2].clone()
      map.render(renderer, { ...frame, worldScale: 2 })
      expect(draw).toHaveBeenCalledTimes(1)
      expect(new THREE.Vector4(0.4, 1, -8, 1).applyMatrix4(map.sampling.frames[0])).toEqual(before)
      expect(map.sampling.params[2]).toEqual(range.multiplyScalar(2).setW(lamp.softness))
      map.render(renderer, { ...frame, lights: [{ ...lamp, vector: [1, 0, 0] }] })
      expect(draw.mock.calls[1][0].geometry).toBe(original)
      map.render(renderer, { ...frame, focal: 630 })
      expect(draw.mock.calls[2][0].geometry).not.toBe(original)
      map.render(renderer, { ...frame, focal: 630, depth: plane() })
      expect(draw.mock.calls[3][0].geometry).not.toBe(draw.mock.calls[2][0].geometry)
      draw.mockImplementationOnce(() => { throw new Error('GPU error') })
      expect(() => map.render(renderer, frame)).toThrow('GPU error')
      expect(setClearColor).toHaveBeenLastCalledWith(new THREE.Color(0x105020), 0.8)
      expect(renderer.setRenderTarget).toHaveBeenLastCalledWith(null)
      expect(map.sampling.active.value).toBe(0)
      map.render(renderer, frame)
      expect(draw).toHaveBeenCalledTimes(6)
      expect(map.sampling.active.value).toBe(1)
      map.render(renderer, { ...frame, maxEdge: 256 })
      expect(map.sampling.map.value.image).toMatchObject({ width: 256 })
      map.render(renderer, null)
      expect(map.sampling.active.value).toBe(0)
      expect(map.sampling.count.value).toBe(0)
      expect(map.sampling.receive.value).toBe(-1)
      const local: Projector = { local: true, vector: [1, 2, -3], softness: 0.1 }
      const mixed = { ...frame, lights: [local, lamp, { ...local, radius: 0.5 }], background: 2, receiver: 2 }
      map.render(renderer, mixed)
      expect(draw.mock.lastCall![0].geometry.instanceCount).toBe(5)
      expect(map.sampling.count.value).toBe(2)
      expect(map.sampling.receive.value).toBe(2)
      expect(map.sampling.map.value.image).toMatchObject({ height: 2048 })
      const version = map.sampling.version
      map.render(renderer, { ...mixed, lights: mixed.lights.map((l) => ({ ...l, softness: 0.8, radius: 0.4 })) })
      expect(map.sampling.version).toBe(version)
      expect(map.sampling.params[2].x).toBe(0.4)
      expect(map.sampling.params[2].w).toBe(0.8)
      map.render(renderer, { ...mixed, lights: [local, lamp, { ...local, vector: [2, 3, -4] }] })
      expect(map.sampling.version).toBe(version + 1)
      const previous = draw.mock.lastCall![0].geometry
      const disposed = vi.fn()
      previous.addEventListener('dispose', disposed)
      map.clear()
      expect(disposed).toHaveBeenCalledTimes(1)
      map.render(renderer, frame)
      expect(draw.mock.lastCall![0].geometry).not.toBe(previous)
    } finally {
      map.dispose()
    }
  })
})
