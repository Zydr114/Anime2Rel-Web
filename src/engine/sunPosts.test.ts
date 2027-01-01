import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three/webgpu'
import type { Vec3 } from '@/algo/sh'
import type { SunPost } from '@/analysis/sunFit'
import { packDepthAux } from '@/depth/auxiliary'
import { projectionGrid } from '@/depth/windowEvidence'
import { createSunMap } from './sunMap'
import { appendPosts, preparePosts, type PostField } from './sunPosts'
import { buildSunSurface, type SurfaceDepth } from './sunSurface'

const width = 240, height = 160, focal = 200, count = width * height
const grid = projectionGrid(width, height)
const camera = { document: { width, height }, scale: { a: 1, b: 0, far: 50 }, focal }

/** 正面三根粗柱，两个实测小杆，远处一根独立柱。柱脚都在 Y = −0.655 的支撑面上。 */
function fixture(options: { gap?: boolean, clean?: boolean, skin?: boolean, extra?: boolean, shift?: number, widthScale?: number } = {}) {
  const { gap, extra = true, shift = 0, widthScale = 1 } = options
  const inverse = new Float32Array(count).fill(1 / 8)
  const normal = new Uint8Array(count * 4)
  const posts: SunPost[] = []
  const pt = (x: number, y: number, z = 2): Vec3 => [(x + 0.5 - width / 2) * z / focal, (height / 2 - y - 0.5) * z / focal, -z]
  const paint = (x0: number, y0: number, x1: number, y1: number, z = 2) => {
    for (let y = y0; y <= y1; y++) inverse.fill(1 / z, y * width + x0, y * width + x1 + 1)
  }
  for (const x of [40, 110, 190]) {
    paint(x - 3, 32, x + 3, 145)
    posts.push({ base: pt(x, 145), tip: pt(x, 35), radius: 0.035, confidence: 0.98 })
  }
  if (extra) {
    paint(221, 53, 225, 123, 3)
    posts.push({ base: pt(223, 79.5 + 131 / 3, 3), tip: pt(223, 55, 3), radius: 0.035, confidence: 0.98 })
  }
  paint(40, 32, 190, 38)
  for (const x of [40, 110]) posts.push({ base: pt(x, 35), tip: pt(x === 40 ? 110 : 190, 35), radius: 0.035, confidence: 0.94, kind: 'beam' })
  if (!gap) paint(40, 120, 190, 125)
  for (const x of [72, 151]) paint(x - 1, 39, x + 1, 121)
  const projection = new Uint8Array(count * 4), gain = new Float32Array(count * 4)
  const postField: PostField = { width, height, posts, gain, guide: new Float32Array(count * 4), projection, direction: [0, Math.SQRT1_2, Math.SQRT1_2] }
  for (let i = 0; i < count; i++) {
    normal.set([128, 128, 255, 255], i * 4)
    if (!shift) continue
    // 原灯从相机上方以 45° 照射。在解析支撑面上只生成两道梁影，不提供任何立柱影。
    const z = 0.655 * focal / (Math.floor(i / width) + 0.5 - height / 2)
    const hit = [35, 122].some((y) => {
      const [, h] = pt(0, y, 2 + shift)
      return Math.abs(z - (2 + shift + h + 0.655)) < 0.05
    })
    projection.set([hit ? 0 : 255, 255, 128, 255], i * 4)
    gain[i * 4 + 3] = 1
  }
  if (options.skin) paint(40, 32, 190, 38, 2 - 0.035)
  if (!options.clean) paint(37, 91, 43, 109, 2.035)
  if (widthScale !== 1) {
    for (const bar of posts) {
      bar.base = bar.base.map((x) => x * widthScale) as Vec3
      bar.tip = bar.tip.map((x) => x * widthScale) as Vec3
      bar.radius *= widthScale
    }
    for (let i = 0; i < count; i++) inverse[i] /= widthScale
  }
  const depth: SurfaceDepth = { guideSize: camera.document, depth: inverse, normal, sky: new Float32Array(count), auxHalf: packDepthAux(inverse, null) }
  return { depth, postField, ...camera, scale: { ...camera.scale, a: widthScale } }
}

describe('柱影约束的投影几何', () => {
  it('只恢复有双边截面的细杆和实测下梁，保留缝隙里的远景，不修改原始标定', () => {
    const frame = fixture()
    const original = structuredClone(frame.postField.posts)
    const result = preparePosts(frame.depth, frame, grid)!
    expect(result.bars).toHaveLength(8)
    expect(result.mask[85 * width + 72]).toBe(1)
    expect(result.mask[85 * width + 92]).toBe(0)
    expect(result.mask[123 * width + 92]).toBe(1)
    expect(frame.postField.posts).toEqual(original)
    const gap = fixture({ gap: true })
    const sparse = preparePosts(gap.depth, gap, grid)!
    expect(sparse.bars).toHaveLength(7)
    expect(sparse.mask[123 * width + 92]).toBe(0)
  })

  it('轴线完整且亚像素内近似精确的截面直接保留原始网格', () => {
    const clean = fixture({ clean: true })
    expect(preparePosts(clean.depth, clean, grid)).toBeUndefined()
  })

  it('前表皮不能作为梁的中心，只有深度证据时仍取上下边界的中线', () => {
    const frame = fixture({ skin: true })
    const { bars } = preparePosts(frame.depth, frame, grid)!
    expect(bars[4].base.z).toBeCloseTo(-2, 2)
    expect(bars[4].tip.z).toBeCloseTo(-2, 2)
    expect(bars[5].base.y).toBeCloseTo(-0.43, 1)
  })

  it('拒绝与深度不符、过低置信、退化或跨尺寸误配的输入', () => {
    const frame = fixture()
    const field = frame.postField
    const reject = () => expect(preparePosts(frame.depth, frame, grid)).toBeUndefined()
    field.width = 200
    reject()
    field.width = width
    field.posts![0].confidence = 0.15
    field.posts![1].tip[0] = NaN
    reject()
    const other = fixture()
    other.depth.depth.fill(0.5)
    expect(preparePosts(other.depth, other, grid)).toBeUndefined()
    other.postField.posts = []
    expect(preparePosts(other.depth, other, grid)).toBeUndefined()
  })

  it('米制等价输入得到同一轮廓，顶点与封口索引预算有界', () => {
    const original = fixture(), scaled = fixture({ widthScale: 2 })
    const a = preparePosts(original.depth, original, grid)!
    const b = preparePosts(scaled.depth, scaled, grid)!
    expect(a.bars).toEqual(b.bars)
    const mesh = buildSunSurface(original.depth, original)!
    expect(mesh.position.length / 3).toBeLessThanOrEqual(count * 2 + a.reserve)
    expect(mesh.index.length).toBeLessThanOrEqual(count * 9 + a.reserve * 6)
    expect(mesh.position.every(Number.isFinite)).toBe(true)
    expect(mesh.index.every((v) => v < mesh.position.length / 3)).toBe(true)
    const long = { base: new THREE.Vector3(0, 0, -1), tip: new THREE.Vector3(0, 0, -30), radius: 0.05, confidence: 1, edge: -1 as const }
    const n = a.reserve / a.bars.length
    const target = { position: new Float32Array(3 * n), uncertainty: new Float32Array(n), index: new Uint32Array(6 * n) }
    const end = appendPosts(target, [long], 0, 0)
    expect(end.vertices).toBe(n)
    expect(end.indices).toBeLessThanOrEqual(target.index.length)
    expect(target.index.every((v) => v < n)).toBe(true)
    expect(target.uncertainty[0]).toBeGreaterThan(1)
    expect(target.uncertainty[n - 1]).toBe(0)
  })

  it('两道有支持的影线只校准三维深度，缺乏单独支撑的共线柱脚和暗底不参与校正', () => {
    const frame = fixture({ shift: 0.12 })
    const solve = () => preparePosts(frame.depth, frame, grid)!.bars
    const bars = solve()
    expect(bars[4].base.z).toBeLessThan(-2.04)
    expect(bars[4].tip.z).toBeCloseTo(-2.12, 1)
    expect(bars[0].tip.x).toBeLessThan(bars[6].tip.x)
    expect(bars[6].tip.x).toBeLessThan(bars[1].tip.x)
    frame.postField.gain.fill(0)
    expect(solve()[4].base.z).toBeCloseTo(-2)
    const line = fixture({ shift: 0.12, extra: false })
    expect(preparePosts(line.depth, line, grid)!.bars[3].base.z).toBeCloseTo(-2)
  })

  it('相同标定下切换灯光只重投，撤销或更新标定会重建几何', () => {
    const frame = fixture()
    const map = createSunMap()
    const draw = vi.fn()
    const renderer = {
      render: draw, getRenderTarget: () => null, setRenderTarget: vi.fn(),
      getClearColor: (out: THREE.Color) => out.setHex(0), getClearAlpha: () => 0, setClearColor: vi.fn(),
    } as unknown as THREE.WebGPURenderer
    const light = { local: false, vector: [0, 1, 0] as Vec3, softness: 0.08 }
    const args = { ...frame, lights: [light], background: 1, receiver: 0, maxEdge: 2048 }
    try {
      map.render(renderer, args)
      const geometry = draw.mock.calls[0][0].geometry
      map.render(renderer, { ...args, lights: [{ ...light, vector: [1, 0, 0] }] })
      expect(draw.mock.calls[1][0].geometry).toBe(geometry)
      map.render(renderer, { ...args, postField: { ...args.postField } })
      expect(draw.mock.calls[2][0].geometry).not.toBe(geometry)
      map.render(renderer, { ...args, postField: undefined })
      expect(draw.mock.calls[3][0].geometry).not.toBe(draw.mock.calls[2][0].geometry)
    } finally {
      map.dispose()
    }
  })
})
