import { describe, expect, it } from 'vitest'
import { normalize } from '@/algo/camera'
import { luminance } from '@/algo/cat'
import { focalLength } from '@/algo/normals'
import type { Vec3 } from '@/algo/sh'
import { lightsFromCandidates } from '@/lighting/model'
import type { FuseOutput } from './fuse'
import { prepareScene, type Scene } from './scene'
import { scatteredEvidence } from './scatteredLight'
import { calibrateSun, detectDaylight } from './solarCalibration'
import { estimateSunField } from './sunField'
import { estimateTransport } from './transport'

const width = 216, height = 144
const count = width * height
const pixel = (x: number, y: number) => y * width + x
const lit: Vec3 = [221, 209, 184]
const shade: Vec3 = [86, 95, 110]

function light(direction: Vec3 = [0, 0.8, 0.6]): FuseOutput {
  return {
    diffuse: false, ambient: new Float64Array(27),
    candidates: [{
      type: 'directional', direction, intensity: 0.6, confidence: 0.8, sources: ['C'],
      softness: 0.2, position: null, color: [1, 1, 1],
    }],
  }
}

function sheet(color: (x: number, y: number) => Vec3): Scene {
  const rgba = new Uint8ClampedArray(count * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    rgba.set([...color(x, y), 255], 4 * pixel(x, y))
  }
  const normal = Float32Array.from({ length: count * 3 }, (_, i) => +(i % 3 === 2))
  return prepareScene(rgba, width, height, new Float32Array(count).fill(0.4), null, 60, 0, {
    normal, confidence: new Float32Array(count).fill(1),
  })
}

const daylight = () => sheet((x, y) => x + 0.4 * y < width / 2 ? shade : lit)

describe('同面明暗分解', () => {
  it('无定向线索的路面要求强日光色差，漫射光、无色涂装均不自动设灯', () => {
    const empty = (): FuseOutput => ({ candidates: [], diffuse: false, ambient: new Float64Array(27) })
    const fused = empty()
    const field = detectDaylight(daylight(), fused)
    expect(field?.coverage).toBeGreaterThan(0.9)
    expect(fused.candidates[0].sources).toEqual(['E'])
    expect(Math.hypot(...field!.direction)).toBeCloseTo(1)
    expect(detectDaylight(daylight(), { ...empty(), diffuse: true })).toBeUndefined()
    const uncertain = { ...light(), diffuse: true }
    expect(detectDaylight(daylight(), uncertain)?.coverage).toBeGreaterThan(0.9)
    expect(uncertain.diffuse).toBe(false)
    expect(uncertain.candidates[0].sources).toEqual(['E'])
    const paint = sheet((x) => x < 110 ? [83, 83, 83] : [188, 188, 188])
    expect(detectDaylight(paint, { ...light(), diffuse: true })).toBeUndefined()
    const negative = empty()
    expect(detectDaylight(paint, negative)).toBeUndefined()
    expect(negative.candidates).toEqual([])
  })

  it('手动测光允许任意顺序并抑制单点噪声。无效、跨表面或同等曝光取样不标记成功', () => {
    const scene = daylight()
    const a = { x: 0.15, y: 0.35 }, b = { x: 0.79, y: 0.35 }
    const manual = (x: typeof a, y: typeof a) => detectDaylight(scene,
      { candidates: [], diffuse: true, ambient: new Float64Array(27) }, [x, y])
    const f = manual(a, b)!
    expect(f.sampled).toBe(true)
    scene.luma[pixel(32, 50)] = 1
    const reversed = manual(b, a)!
    expect(reversed.sampleStops).toBeCloseTo(f.sampleStops!, 5)
    expect(manual(a, a)?.sampled).toBeFalsy()
    expect(manual({ x: -0.01, y: 0.35 }, b)?.sampled).toBeFalsy()
    for (let y = 0; y < height; y++) scene.sky[pixel(92, y)] = 1
    expect(manual(a, b)?.sampled).toBeFalsy()
  })

  it('高饱和材质的暗部通道触底时，可按同面亮端恢复，细标线不参与遮挡', () => {
    const scene = sheet((x, y) => Math.abs(y - 78) < 2 ? [247, 246, 244]
      : x + 0.23 * y < 80 ? [0, 27, 73] : [76, 132, 213])
    const blank = (): FuseOutput => ({ diffuse: false, candidates: [], ambient: new Float64Array(27) })
    const sampled = detectDaylight(scene, blank(), [{ x: 0.14, y: 0.2 }, { x: 0.7, y: 0.2 }])
    expect(sampled?.sampled).toBe(true)
    for (const f of [detectDaylight(scene, blank()), sampled]) {
      const field = f!
      expect(field.coverage).toBeGreaterThan(0.9)
      expect(field.stops).toBeGreaterThan(3)
      const shadow = 4 * pixel(22, 53), sunny = 4 * pixel(164, 53)
      expect(field.guide[shadow + 3]).toBeLessThan(-3)
      expect(field.guide[shadow]).toBeCloseTo(field.guide[sunny], 1)
      expect(field.projection[shadow]).toBeLessThan(15)
      expect(field.projection[sunny]).toBeGreaterThan(230)
      expect(field.projection[4 * pixel(22, 78)]).toBeLessThan(80)
      expect(field.gain.every(Number.isFinite)).toBe(true)
    }
  })

  it('零星强蓝色图案无法代表整面墙的曝光', () => {
    const scene = sheet((x, y) => (x > 31 && x < 71 && y > 45 && y < 67)
      ? x < 51 ? [0, 27, 73] : [76, 132, 213] : [164, 164, 164])
    expect(detectDaylight(scene, { diffuse: false, candidates: [], ambient: new Float64Array(27) })).toBeUndefined()
  })

  it('保留无色木缝，同时削弱沿日光色度方向变暗的窄半影', () => {
    const scene = sheet((x) => x < 80 ? shade
      : Math.abs(x - 123) <= 1 ? [145, 145, 155]
        : Math.abs(x - 166) <= 1 ? [148, 140, 123] : lit)
    const field = estimateSunField(scene, light())!
    const after = (x: number) => {
      const i = pixel(x, 66)
      return Math.log2(scene.luma[i]) + field.gain[4 * i + 1]
    }
    expect(after(147) - after(123)).toBeLessThan(0.3)
    expect(after(147) - after(166)).toBeGreaterThan(after(147) - after(123))
  })

  it('强烈日光下孤立的反光不自动点灯，明确的灯具候选保留，弱证据不干预', () => {
    const scene = daylight()
    const field = estimateSunField(scene, light())!
    const run = (coverage: number) => {
      const fused = light()
      for (const confidence of [0.64, 0.93]) fused.candidates.push({
        ...fused.candidates[0], type: 'point', position: { u: 0.3, v: 0.6, depth: 0.5 }, sources: ['A'], confidence,
      })
      calibrateSun(fused, { ...field, coverage })
      return lightsFromCandidates(fused.candidates, { width, height }).map((l) => l.enabled)
    }
    expect(run(field.coverage)).toEqual([true, false, true])
    expect(run(0.03)).toEqual([true, true, true])
  })

  it('同一材质的日照与阴影恢复到相同曝光、颜色，原图与候选不被修改', () => {
    const scene = daylight()
    const sun = light()
    const field = estimateSunField(scene, sun)!
    const a = pixel(32, 80), b = pixel(164, 80)
    expect(field.coverage).toBeGreaterThan(0.97)
    expect(field.stops).toBeCloseTo(Math.log2(scene.luma[b] / scene.luma[a]), 1)
    expect(field.projection[4 * a]).toBeLessThan(5)
    expect(field.projection[4 * b]).toBeGreaterThan(250)
    expect(field.beams[4 * a + 3]).toBeGreaterThan(250)
    expect(field.beams[4 * b + 3]).toBeLessThan(5)
    const linear = (i: number, c: number) => scene.linear[3 * i + c] * 2 ** field.gain[4 * i + c]
    for (let c = 0; c < 3; c++) {
      expect(linear(a, c)).toBeCloseTo(linear(b, c), 2)
      expect(field.transmission[4 * a + c] / 255).toBeCloseTo(scene.linear[3 * a + c] / scene.linear[3 * b + c], 1)
    }
    expect(sun).toEqual(light())
    expect(scene.luma[a]).toBeLessThan(scene.luma[b] / 4)
    expect(field.gain.every(Number.isFinite)).toBe(true)
    expect(field.guide.every(Number.isFinite)).toBe(true)
  })

  it('逆向查找窗影时跨过狭窄的未知带，较大缺口保留回退，照片退光本身不越界', () => {
    const scene = daylight()
    for (let y = 51; y < 100; y++) {
      scene.confidence[pixel(21, y)] = 0
      for (let x = 34; x < 45; x++) scene.confidence[pixel(x, y)] = 0
    }
    const field = estimateSunField(scene, light())!
    const narrow = 4 * pixel(21, 73), gap = 4 * pixel(39, 73)
    expect(field.gain[narrow + 3]).toBe(0)
    expect(field.gain[gap + 3]).toBe(0)
    expect(field.beams[narrow + 3]).toBeGreaterThan(235)
    expect(field.beams[narrow + 2]).toBeGreaterThan(field.beams[narrow])
    expect(field.beams[gap + 3]).toBe(0)
  })

  it('着色金属嵌件本身很暗，平移树影时不复制一块暗嵌件', () => {
    const scene = sheet((x, y) => x < 80 ? shade : Math.abs(x - 158) < 4 && Math.abs(y - 70) < 3 ? [75, 29, 18] : lit)
    const field = estimateSunField(scene, light())!
    const j = 4 * pixel(158, 70)
    expect(field.gain[j + 3]).toBeLessThan(0.15)
    expect(field.projection[j]).toBeGreaterThan(218)
  })

  it('碎片表面需要实测户外日光色差和细节，两者缺一时不压暗材质', () => {
    const trial = (bright: Vec3, dim: Vec3, solid = false) => {
      const scene = sheet((x, y) => {
        if (y > 67) return x < 95 ? shade : lit
        return solid || ((x + 2 * y) % 5 < 2) ? bright : dim
      })
      scene.confidence.fill(0, 0, width * 68)
      const field = estimateSunField(scene, light())!
      const w = width / 3, h = height / 3
      const evidence = scatteredEvidence(scene, field, w, h)!
      expect(evidence[w * (h - 5) + 10]).toBe(0)
      return evidence[9 * w + 31]
    }
    expect(trial([129, 163, 55], [31, 62, 41])).toBeGreaterThan(0.65)
    expect(trial([94, 94, 94], [211, 211, 211])).toBe(0)
    expect(trial(lit, shade, true)).toBe(0)
  })

  it('黑白棋盘砖交点的明暗顺序反转，窗格和横向投影不会反转', () => {
    const tiles = sheet((x, y) => ((x / 18 | 0) + (y / 18 | 0)) % 2 ? [80, 80, 80] : [200, 200, 200])
    expect(estimateSunField(tiles, light())).toBeUndefined()
    const window = sheet((x, y) => x % 43 < 10 || y % 46 < 12 ? shade : lit)
    expect(estimateSunField(window, light())?.coverage).toBeGreaterThan(0.7)
    const paint = sheet((x, y) => x > 20 && x < 192 && y > 42 && y < 61 ? [191, 191, 191] : [132, 132, 132])
    expect(estimateSunField(paint, light())).toBeUndefined()
  })

  it('同一个墙面上两种漆分别退光，门另一侧只见阳光的同色漆沿用测量结果', () => {
    const red: Vec3 = [184, 81, 53], dim: Vec3 = [68, 31, 26]
    const scene = sheet((x, y) => {
      if (x >= 158 && x < 184) return [25, 60, 113]
      const sunny = x > 72 || (x > 20 && x < 32)
      return y > 89 ? sunny ? red : dim : sunny ? lit : shade
    })
    const f = estimateSunField(scene, light())!
    const at = (x: number, y: number) => 4 * pixel(x, y)
    for (const y of [55, 111]) {
      const recovered = (x: number) => scene.luma[pixel(x, y)] * 2 ** f.gain[at(x, y) + 1]
      expect(f.gain[at(51, y) + 3]).toBeGreaterThan(0.9)
      expect(f.gain[at(195, y) + 3]).toBeGreaterThan(0.9)
      expect(f.gain[at(51, y) + 1]).toBeGreaterThan(0.75)
      expect(f.gain[at(113, y) + 1]).toBeLessThan(-0.7)
      expect(recovered(113)).toBeCloseTo(recovered(195), 2)
    }
    expect(f.gain[at(170, 57) + 3]).toBeLessThan(0.1)
  })

  it('材质造成的假色差由实测透射率约束，保留环境亮度与可见日盘色彩', () => {
    const sun = light(), field = estimateSunField(daylight(), sun)!
    const candidate = sun.candidates[0]
    candidate.color = [0.32, 0.6, 1]
    sun.ambient.set([1, 0.45, 0.25])
    const luma = () => luminance([sun.ambient[0], sun.ambient[1], sun.ambient[2]])
    const before = luma()
    calibrateSun(sun, field)
    expect(luma()).toBeCloseTo(before, 5)
    expect(candidate.color[0] / candidate.color[2]).toBeGreaterThan(0.95)
    candidate.sources = ['A']
    candidate.color = [0.32, 0.6, 1]
    calibrateSun(sun, field)
    expect(candidate.color).toEqual([0.32, 0.6, 1])
  })

  it('不跨天空、无效深度、平面边界拟合，不在漫射、无日照与低对比图上硬造原光', () => {
    const scene = daylight()
    expect(estimateSunField(scene, { ...light(), diffuse: true })).toBeUndefined()
    expect(estimateSunField(scene, { ...light(), candidates: [] })).toBeUndefined()
    expect(estimateSunField(scene, light([0, -1, 0]))).toBeUndefined()
    expect(estimateSunField(sheet((x) => [140 + x / 20, 140, 140]), light())).toBeUndefined()
    for (const key of ['confidence', 'sky', 'depth', 'normal'] as const) {
      const s = sheet((x) => x < width / 2 ? shade : lit)
      for (let i = 0; i < count; i++) {
        if (i % width >= width / 2) continue
        if (key === 'normal') s.normal.set([1, 0, 0], i * 3)
        else s[key][i] = key === 'confidence' ? 0 : key === 'depth' ? 0.9 : 1
      }
      expect(estimateSunField(s, light()), key).toBeUndefined()
    }
  })

  it('多面共同支持时只修正轮廓估计的前后分量，实际日盘方向优先', () => {
    const s = daylight()
    const wall = normalize([0.54, 0, 0.84])
    for (let i = 0; i < count; i++) s.normal.set(i < count / 2 ? wall : [0, 1, 0], 3 * i)
    const sun = light(normalize([-0.82, 0.48, 0.3]))
    const before = sun.candidates[0].direction
    const d = estimateSunField(s, sun)!.direction
    expect(d[2]).toBeGreaterThan(before[2])
    expect(d[0] / d[1]).toBeCloseTo(before[0] / before[1])
    expect(Math.hypot(...d)).toBeCloseTo(1)
    sun.candidates[0].sources = ['A', 'C']
    expect(estimateSunField(s, sun)!.direction).toEqual(before)
  })
})

describe('可见表面间接光', () => {
  it('平面无遮挡，凸出的红墙增加邻接位置的环境遮蔽并向地面反射红光', () => {
    const scene = sheet((x) => x < width / 4 ? [226, 39, 24] : [170, 170, 170])
    const flat = estimateTransport(scene, undefined, 0)
    expect(flat.geometry.some((v, i) => i % 4 === 3 && v > 0)).toBe(false)
    // 正对相机的底面 z = -2.5，左侧垂直墙朝右，与底面交于画面 1/4 处。
    const focal = focalLength(width, height, scene.fovDeg)
    const distance = width / 4 * 2.5 / focal
    for (let i = 0; i < count; i++) {
      const x = i % width + 0.5
      if (x >= width / 4) continue
      scene.normal.set([1, 0, 0], i * 3)
      scene.depth[i] = (width / 2 - x) / (focal * distance)
    }
    const transfer = estimateTransport(scene, undefined, 0)
    const at = (x: number) => 4 * (24 * transfer.width + x)
    expect(transfer.geometry[at(19) + 3]).toBeGreaterThan(transfer.geometry[at(60) + 3] + 10)
    expect(transfer.reflectance[at(19)]).toBeGreaterThan(transfer.reflectance[at(19) + 1] + 5)
    expect(transfer.geometry[at(19)]).toBeGreaterThan(180)
  })
})
