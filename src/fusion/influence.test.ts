import { describe, expect, it } from 'vitest'
import { docToLayerUV } from '@/algo/geometry'
import type { AnalysisResult, LightCandidate } from '@/analysis/protocol'
import type { DepthResult } from '@/depth/protocol'
import { applyInfluenceParams, createInfluenceUniforms } from '@/engine/influence'
import { applyShadowParams, createShadowUniforms } from '@/engine/shadow'
import { lightsFromCandidates, newDirectionalLight, newPointLight, newRimLight, newSpotLight } from '@/lighting/model'
import { characterPlacementFromWorldGround } from '@/scene3d/layout'
import { docToWorld } from '@/scene3d/space'
import { cameraUp, fromGround } from '@/spatial/camera'
import { conformProject, projectManifest, readManifest } from '@/state/project'
import { createInitialDoc } from '@/state/store'
import { figurePatches, influenceParams, MAX_PATCHES, radianceFrame, radianceTransform } from './influence'
import { characterDepth, characterGround, characterMeters } from './placement'
import { ROW_BINS, type CharacterInfo } from './protocol'
import { shadowParams } from './shadow'

const background = { id: 'scene', name: 'scene', width: 1200, height: 900, sourceWidth: 1200, sourceHeight: 900, hasTransparency: false }
const character = { id: 'person', name: 'person', width: 200, height: 400, sourceWidth: 200, sourceHeight: 400, hasTransparency: true }

function setup() {
  const d = createInitialDoc()
  d.background = background
  d.character = character
  d.charTransform = { x: 600, y: 500, scale: 1, rotation: 0, flipX: false }
  return d
}

const metric = {
  guideSize: { width: 10, height: 10 },
  depth: new Float32Array(100).fill(0.5),
  metricScale: { a: 0.5, b: 0, far: 100 },
} as DepthResult
const figure: CharacterInfo = {
  bbox: { x0: 0, y0: 0, x1: 1, y1: 1, anchor: { u: 0.25, v: 1 } },
  contacts: [{ u: 0.25, v: 1, width: 0.1 }],
  patches: [{ u: 0.25, v: 0.8, area: 0.1 }],
  rows: new Float32Array(ROW_BINS * 2).fill(-1), rowSpan: [0, 1],
  reliefMedian: 0.5, cut: false,
}

describe('角色对环境的影响', () => {
  it('面片覆盖面积守恒，忽略透明间隙，并按变形后的 UV 区间缩放', () => {
    const alpha = new Float32Array(320 * 640)
    for (let i = 0; i < 640; i++) {
      alpha.fill(0.5, i * 320 + 20, i * 320 + 60)
      alpha.fill(1, i * 320 + 240, i * 320 + 300)
    }
    const patches = figurePatches(alpha, 320, 640)
    expect(patches.length).toBe(MAX_PATCHES)
    expect(patches.every((p) => p.area > 0 && (p.u < 0.21 || p.u >= 0.74))).toBe(true)
    expect(patches.reduce((acc, p) => acc + p.area, 0)).toBeCloseTo(80 / 320, 8)
    const warped = figurePatches(alpha, 320, 640, { x0: -0.1, y0: 0.25, x1: 1.1, y1: 0.75 })
    expect(warped.reduce((acc, p) => acc + p.area, 0)).toBeCloseTo(80 / 320 * 1.2 * 0.5, 8)
    expect(warped.every((p) => p.v > 0.25 && p.v < 0.75)).toBe(true)
    expect(figurePatches(new Float32Array(6), 3, 2)).toEqual([])
    expect(figurePatches(Float32Array.of(0.5), 1, 1)).toEqual([{ u: 0.5, v: 0.5, area: 0.5 }])
  })

  it('远近尺寸换算呈平方律，翻转不改变面积，镜面与漫反射开关互相独立', () => {
    const d = setup()
    const near = influenceParams(d, figure.patches, 3, 600, 0.2, 0.6)!
    expect(near.ambientShare).toBeCloseTo(0.25)
    expect(near.patches[0].center[0]).toBeCloseTo(-0.25)
    d.charTransform.flipX = true
    const far = influenceParams(d, figure.patches, 6, 600, 0, 0)!
    expect(far.illumination).toBe(0)
    expect(far.patches[0].center[0]).toBeCloseTo(0.5)
    expect(far.patches[0].radius2).toBeCloseTo(4 * near.patches[0].radius2)
    d.fusion.influence.occlusion = d.fusion.influence.bounce = 0
    expect(influenceParams(d, figure.patches, 5, 600, 0.15, 0.6)).toBeNull()
    d.fusion.influence.reflection = 1
    const mirror = influenceParams(d, [], 5, 600, 0.15, 0.6)!
    const u = createInfluenceUniforms()
    applyInfluenceParams(u, near, 1.65)
    expect(u.count.value).toBe(1)
    applyInfluenceParams(u, mirror, 1.65)
    expect(u.count.value).toBe(0)
    expect(u.reflection.value).toBe(1)
    applyInfluenceParams(u, null, 1.65)
    expect(u.enabled.value).toBe(0)
  })

  it('画外角色的完整辐亮度变换与文档采样互逆，覆盖翻转、旋转及变形后的包围盒', () => {
    const tr = { x: 25, y: 60, scale: 1.4, rotation: -0.72, flipX: true }
    const offset = { x: -21, y: 14 }
    const size = { width: 252, height: 375 }
    for (const glossy of [true, false]) {
      const frame = radianceFrame(size, glossy, glossy ? 1280 : 192)
      const M = radianceTransform(background, tr, frame, offset)
      for (const [u, v] of [[0, 0], [1, 1], [0.37, 0.7]]) {
        const x = background.width * (M[0] * u + M[1] * v + M[2])
        const y = background.height * (M[3] * u + M[4] * v + M[5])
        const uv = docToLayerUV(tr, size, { x, y })
        expect((uv.x - offset.x / size.width - 0.5) * frame.u + 0.5).toBeCloseTo(u)
        expect((uv.y - offset.y / size.height - 0.5) * frame.v + 0.5).toBeCloseTo(v)
      }
    }
  })

  it('辐亮度纹理保持等方密度、透明边界和尺寸上限，并对齐常用的 mip 级别', () => {
    for (const edge of [96, 192, 480, 1280]) {
      const frame = radianceFrame({ width: 1024, height: 1536 }, true, edge)
      expect(frame.target.width).toBeLessThanOrEqual(edge)
      expect(frame.target.height).toBeLessThanOrEqual(edge)
      expect(frame.target.width % 8).toBe(0)
      expect(frame.target.height % 8).toBe(0)
      expect(frame.width / frame.target.width).toBeCloseTo(frame.height / frame.target.height, 10)
      expect(frame.width).toBeGreaterThan(1024)
      expect(frame.height).toBeGreaterThan(1536)
    }
  })

  it('未开启自动摆放时仍从真实接触点投影，接地点覆盖、灯槽索引与深度回退正确', () => {
    const doc = setup()
    const sun = newDirectionalLight(0.7)
    doc.lighting.lights = [{ ...sun, enabled: false }, newRimLight([0, 1, 0]), sun]
    const params = () => shadowParams({ doc, ambient: undefined, background: metric, info: figure })!
    expect(doc.automation.placement).toBe(false)
    expect(params().contact.center.x).toBe(550)
    expect(params().contact.traceScale).toBe(1)
    expect(params().ground.x).toBe(550)
    expect(params().cast.lightIndex).toBe(1)
    expect(params().map?.lightIndex).toBe(1)
    expect(params().influence?.patches.length).toBe(1)
    doc.fusion.shadow.mode = 'plane'
    expect(params().cast.lightIndex).toBe(1)
    expect(params().map).toBeNull()
    doc.fusion.ground = { u: 0.8, v: 0.95 }
    expect(params().ground.x).toBe(660)
    expect(params().contact.center.x).toBe(660)
    expect(params().contact.traceScale).toBe(0)
    const noDepth = shadowParams({ doc, ambient: undefined, background: undefined, info: figure })!
    expect(noDepth.hasDepth).toBe(false)
    expect(noDepth.contact.center.x).toBe(660)
    doc.lighting.lights = []
    expect(params().cast.lightIndex).toBe(-1)
    expect(params().cast.strength).toBe(0)
    expect(shadowParams({ doc, ambient: undefined, background: undefined, info: figure })?.influence).toBeNull()
    doc.fusion.shadow.cast = doc.fusion.shadow.contact = 0
    expect(params().influence).not.toBeNull()
    expect(shadowParams({ doc, ambient: undefined, background: undefined, info: figure })).toBeNull()
  })

  it('跨台阶时从鞋底取景深，三维拖放、自动采深、手动回退和投影共用锚点', () => {
    const doc = setup()
    const depth = {
      ...metric, guideSize: { width: 120, height: 90 },
      depth: Float32Array.from({ length: 120 * 90 }, (_, i) => i % 120 < 58 ? 0.625 : 0.25),
    }
    const params = () => shadowParams({ doc, background: depth, info: figure, ambient: undefined })!
    expect(characterGround(doc, background, figure.bbox, depth)).toEqual({ x: 550, y: 700 })
    expect(characterDepth(doc, depth, figure.bbox)).toBe(0.625)
    expect(characterMeters(doc, depth, figure.bbox)).toBeCloseTo(3.2)
    expect(params().groundZ).toBeCloseTo(3.2)
    const world = docToWorld(doc.scene, background, params().ground, params().groundZ)
    const transform = characterPlacementFromWorldGround(doc, world, params().figure.height, figure.bbox, depth)!
    expect(transform.x).toBeCloseTo(doc.charTransform.x)
    expect(transform.y).toBeCloseTo(doc.charTransform.y)
    expect(transform.scale).toBeCloseTo(1)
    expect(characterDepth(doc, { ...depth, metricScale: undefined }, figure.bbox)).toBe(0.25)
    doc.fusion.ground = { u: 0.9, v: 0.9 }
    expect(params().groundZ).toBe(8)
    doc.fusion.depthMeters = 5
    expect(params().groundZ).toBeCloseTo(5)
  })

  it('局部主光源按实际距离和光锥打包，切回方向光不会沿用局部参数', () => {
    const doc = setup()
    const u = createShadowUniforms()
    const position = { x: 350, y: 115, depth: 0.65 }
    const params = () => shadowParams({ doc, ambient: undefined, background: metric, info: figure })!
    doc.lighting.lights = [newPointLight(position, 1.8, 1.2)]
    expect(params().map?.projection).toBe('perspective')
    applyShadowParams(u, params())
    expect(u.caster.typeTag.value).toBe(1)
    expect(u.caster.params.value.y).toBeCloseTo(1.2)
    doc.lighting.lights = [newSpotLight(position, [0, 1, 0])]
    expect(params().cast.light).toBeUndefined()
    expect(params().cast.strength).toBe(0)
    doc.lighting.lights = [newDirectionalLight()]
    applyShadowParams(u, params())
    expect(u.caster.typeTag.value).toBe(0)
    expect(u.caster.position.value.length()).toBe(0)
  })

  it('天顶光保留有厚度的投影，平面剪影则连续收缩，不沿退化方向拉伸', () => {
    const doc = setup()
    doc.scene = { ...doc.scene, pitch: -0.11, roll: 0.2 }
    const sun = newDirectionalLight()
    const params = () => shadowParams({ doc, ambient: undefined, background: metric, info: figure })!
    doc.lighting.lights = [{ ...sun, direction: cameraUp(doc.scene) }]
    expect(params().cast.strength).toBe(doc.fusion.shadow.cast)
    expect(params().map?.projection).toBe('ortho')
    doc.fusion.shadow.mode = 'plane'
    expect(params().cast.strength).toBe(0)
    doc.lighting.lights = [{ ...sun, direction: fromGround(doc.scene, [0, 1, 0.002]) }]
    const { cast, normal } = params()
    expect(cast.strength).toBeGreaterThan(0)
    expect(cast.strength).toBeLessThan(0.1)
    expect(cast.tanElevation).toBeCloseTo(500)
    expect(cast.along.reduce((sum, v, i) => sum + v * normal[i], 0)).toBeCloseTo(0, 8)
    doc.fusion.shadow.mode = 'surface'
    doc.lighting.lights = [newPointLight({ x: 600, y: 500, depth: 0.5 }, 1, 1)]
    expect(params().map).toBeNull()
    expect(params().cast.strength).toBe(0)
  })

  it('弱方向性的原光使用宽半影，实测日照、移动或手动调硬的灯不受影响', () => {
    const doc = setup()
    const source: LightCandidate = {
      type: 'directional', position: null, direction: [0, 0.6, 0.8], color: [1, 1, 1],
      intensity: 0.4, softness: 0.3, confidence: 0.8, sources: ['A', 'B'],
    }
    const photo: AnalysisResult = {
      candidates: [source], size: background, diffuse: false, ms: 0, ambient: [],
      report: { contrast: 2, skyVariation: 0, skyFraction: 0, sh: null, contour: null, skyGradient: null, visible: { count: 1, sky: 0 } },
    }
    const penumbra = (analysis?: AnalysisResult) =>
      shadowParams({ doc, ambient: undefined, background: metric, info: figure, analysis })!.map!.penumbra
    const [lamp] = lightsFromCandidates(photo.candidates, background)
    if (lamp.type !== 'directional') throw Error('missing directional')
    doc.lighting.lights = [newRimLight([0, 1, 0]), lamp]
    const sharp = penumbra()
    const soft = penumbra(photo)
    expect(soft).toBeGreaterThan(sharp + 0.2)
    const buffer = new Uint8Array(4)
    expect(penumbra({ ...photo, sunField: {
      width: 1, height: 1, gain: new Float32Array(4), projection: buffer, transmission: buffer, beams: buffer, guide: new Float32Array(4),
      source: 0, coverage: 0.35, stops: 2, surfaces: 1, directRatio: 2, direction: source.direction,
    } })).toBe(sharp)
    doc.lighting.lights = [{ ...lamp, color: [0.85, 0.5, 0.15] }]
    expect(penumbra(photo)).toBe(soft)
    doc.lighting.lights = [{ ...lamp, direction: [0.8, 0.6, 0] }]
    expect(penumbra(photo)).toBe(sharp)
    doc.lighting.lights = [{ ...lamp, origin: null }]
    expect(penumbra(photo)).toBe(sharp)
    doc.lighting.lights = [lamp]
    doc.fusion.shadow.castSoftness = 0
    expect(penumbra(photo)).toBe(penumbra())
  })

  it('项目读写保留仅显示环境影响，旧项目不添加新效果并清洗非法值', () => {
    const d = setup()
    d.fusion.influence = { occlusion: 0.64, bounce: 0.23, reflection: 0.77, roughness: 0.19, hideCharacter: true }
    const manifest = projectManifest(d, 'fusion', { background: null, character: null })
    const roundTrip = (value: unknown) => {
      const doc = { ...manifest.doc, fusion: { ...d.fusion, influence: value } }
      return conformProject(readManifest(JSON.stringify({ ...manifest, doc })), { background, character }).fusion.influence
    }
    expect(roundTrip(d.fusion.influence)).toEqual(d.fusion.influence)
    expect(roundTrip(undefined)).toMatchObject({ occlusion: 0, bounce: 0, reflection: 0, hideCharacter: false })
    const old = { ...manifest, doc: { ...manifest.doc, fusion: { shadow: { contact: 0.37 } } } }
    expect(conformProject(readManifest(JSON.stringify(old)), { background, character }).fusion.shadow)
      .toMatchObject({ contact: 0.37, cast: 0.6, castSoftness: 0.3, mode: 'plane', bodyDepth: 0.15 })
    expect(roundTrip({ bounce: 2, reflection: -1, roughness: '1', hideCharacter: 'true' })).toMatchObject({
      bounce: 1, reflection: 0, roughness: createInitialDoc().fusion.influence.roughness, hideCharacter: false,
    })
  })
})
