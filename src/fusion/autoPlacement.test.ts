import { describe, expect, it } from 'vitest'
import { angleBetween, inverseDepth } from '@/algo/camera'
import type { DepthResult } from '@/depth/protocol'
import { cameraFocal, cameraUp, DEFAULT_SCENE, type SceneSpatialDoc } from '@/spatial/camera'
import { characterHeightMeters } from '@/spatial/character'
import { FALLBACK_METRIC_SCALE } from '@/spatial/depthScale'
import { getSupportMap, supportIndex } from '@/spatial/support'
import { docToWorld } from '@/scene3d/space'
import { clearDepthResults, setDepthResult } from '@/state/depth'
import { useFusion } from '@/state/fusion'
import { applyPlacement, dragWorldGround, finishPlacement, placeAt, previewCandidates, usePlacement, watchPlacement } from '@/state/placement'
import { createInitialDoc, useApp, type DocState } from '@/state/store'
import { solvePlacement, suggestPlacements } from './autoPlacement'
import { characterGround, characterHeight } from './placement'
import { ROW_BINS, type CharacterInfo } from './protocol'

const asset = (id: string, width: number, height: number) => ({
  id, width, height, hasTransparency: true, name: id, sourceWidth: width, sourceHeight: height,
})
const bg = asset('bg', 1600, 1200)

function setup() {
  const doc: DocState = {
    ...createInitialDoc(),
    background: bg,
    character: asset('ch', 420, 900),
    charTransform: { x: 800, y: 600, scale: 0.85, rotation: 0, flipX: false },
  }
  doc.automation.placement = true
  const info: CharacterInfo = {
    bbox: { x0: 0.1, x1: 0.9, y0: 0, y1: 1, anchor: { u: 0.46, v: 1 } },
    contacts: [{ u: 0.28, v: 1, width: 0.1 }, { u: 0.64, v: 1, width: 0.1 }],
    rows: Float32Array.from({ length: ROW_BINS * 2 }, (_, i) => i % 2 ? 0.9 : 0.1),
    rowSpan: [0, 1],
    cut: false,
    reliefMedian: 0.5,
  }
  return { doc, info }
}

/** 真实相机射线求交生成平地，右半可选高一级台阶。 */
function floor(scene: SceneSpatialDoc = DEFAULT_SCENE, step = 0, width = 160): DepthResult {
  const height = 3 * width / 4
  const n = width * height
  const metricScale = { a: 1, b: 0, far: 80 }
  const depth = new Float32Array(n)
  const sky = new Float32Array(n)
  const normal = new Uint8Array(n * 4)
  const up = cameraUp(scene)
  const f = cameraFocal(scene, { width, height })
  const color = [...up.map((x) => Math.round((x + 1) * 127.5)), 255]
  for (let i = 0; i < n; i++) {
    const x = i % width + 0.5 - width / 2
    const y = height / 2 - Math.floor(i / width) - 0.5
    const dot = (up[0] * x + up[1] * y) / f - up[2]
    const z = ((x < 0 ? 0 : step) - 1.5) / dot
    if (!(z > 0 && z < 60)) sky[i] = 1
    else depth[i] = inverseDepth(z, metricScale)
    normal.set(color, 4 * i)
  }
  return {
    depth, sky, normal, metricScale,
    guideSize: { width, height }, model: { width, height },
    kind: 'background', modelId: 'moge-2-vits-normal', depthType: 'metric', normalSource: 'model',
    device: 'webgpu', precision: 'fp16', timings: { prepare: 0, inference: 0, post: 0 },
    coefHalf: new Uint16Array(), auxHalf: new Uint16Array(),
  }
}

describe('支撑面识别', () => {
  it('限制分辨率，恢复带俯仰、滚转的地面，并按深度与相机参数复用', () => {
    const scene = { ...DEFAULT_SCENE, pitch: -0.24, roll: 0.12 }
    const data = floor(scene, 0, 640)
    const map = getSupportMap(data, scene)
    expect(map.width).toBeLessThanOrEqual(512)
    expect(map.planes).toHaveLength(1)
    expect(angleBetween(map.planes[0].normal, cameraUp(scene))).toBeLessThan(3 * Math.PI / 180)
    expect(map.planes[0].offset).toBeCloseTo(-1.5, 4)
    expect(getSupportMap(data, { ...scene })).toBe(map)
    const scaled = getSupportMap(data, { ...scene, scaleFactor: 2 })
    expect(scaled).not.toBe(map)
    expect(scaled.planes[0].offset).toBeCloseTo(-3, 4)
  })

  it('拒绝天空、墙面和深度与法线矛盾的假地面', () => {
    const { doc, info } = setup()
    const data = floor()
    expect(solvePlacement(doc, data, info, { x: 500, y: 300 })).toBeNull()
    const wall = floor()
    for (let i = 0; i < wall.depth.length; i++) wall.normal.set([128, 128, 255, 255], i * 4)
    expect(suggestPlacements(doc, wall, info)).toEqual([])
    const flat = floor()
    flat.depth.fill(0.25)
    expect(suggestPlacements(doc, flat, info)).toEqual([])
  })
})

describe('点击、拖动与全图候选', () => {
  it('按原图坐标精确求交，保留旋转、翻转和原始 UV 手动锚点，身高不随位置漂移', () => {
    const { doc, info } = setup()
    const data = floor()
    doc.charTransform = { ...doc.charTransform, rotation: 0.18, flipX: true }
    doc.fusion.ground = { u: 0.6, v: 0.88 }
    doc.charWarp = { ...doc.charWarp, corners: doc.charWarp.corners.map((p) => ({ x: 0.1 + p.x * 0.9, y: p.y })) }
    doc.scene.scaleFactor = 1.33
    let current = doc
    for (const y of [1021.3, 801, 945]) {
      const point = { x: 734.2, y }
      const placed = solvePlacement(current, data, info, point, { heightMeters: current === doc ? 1.65 : null })!
      expect(placed.ground).toEqual(doc.fusion.ground)
      current = { ...current, charTransform: placed.transform, fusion: { ...current.fusion, depthMeters: placed.depthMeters } }
      const base = characterGround(current, bg, info.bbox)
      expect(Math.hypot(base.x - point.x, base.y - y)).toBeLessThan(1)
      expect(placed.depthMeters).toBeCloseTo((1.5 * doc.scene.scaleFactor * cameraFocal(doc.scene, bg)) / (y - bg.height / 2), 4)
      const h = characterHeightMeters(characterHeight(current, info.bbox), placed.depthMeters!, bg, doc.scene)
      expect(Math.abs(h / 1.65 - 1)).toBeLessThan(0.01)
    }
  })

  it('相邻台阶不合并，边界有迟滞，跨台阶时警告并从全图候选中排除', () => {
    const { doc, info } = setup()
    const data = floor(doc.scene, 0.18)
    const map = getSupportMap(data, doc.scene)
    expect(map.planes).toHaveLength(2)
    const at = (x: number, previousPlaneId?: number) =>
      solvePlacement(doc, data, info, { x, y: 1000 }, { heightMeters: 1.65, previousPlaneId, support: map })!
    const start = at(600)
    expect(start.warning).toBeNull()
    expect(at(801, start.planeId).planeId).toBe(start.planeId)
    expect(at(830, start.planeId).planeId).not.toBe(start.planeId)
    expect(at(800).warning).toContain('边界')
    expect(suggestPlacements(doc, data, info).every((p) => !p.warning)).toBe(true)
  })

  it('支持点击邻域吸附，拒绝画外点击，非米制只移动不缩放', () => {
    const { doc, info } = setup()
    const data = floor()
    const hole = { x: 805, y: 1005 }
    data.sky![100 * data.guideSize.width + 80] = 1
    data.metricScale = undefined
    data.depth = data.depth.map((d) => Math.max(0, inverseDepth(1 / d, FALLBACK_METRIC_SCALE)))
    expect(solvePlacement(doc, data, info, hole, { radiusPx: 0 })).toBeNull()
    expect(solvePlacement(doc, data, info, { x: -1, y: 1005 })).toBeNull()
    const result = solvePlacement(doc, data, info, hole, { heightMeters: 1.65 })!
    expect(result.point).not.toEqual(hole)
    expect(result.transform.scale).toBe(doc.charTransform.scale)
    expect(result.depthMeters).toBeNull()
  })

  it('缩小视图时限制吸附距离，原接地点在天空中时不猜测原始身高', () => {
    const { doc, info } = setup()
    const data = floor()
    doc.charTransform.y = 0
    expect(solvePlacement(doc, data, info, { x: 800, y: 100 }, { radiusPx: 1200 })).toBeNull()
    const result = solvePlacement(doc, data, info, { x: 800, y: 1100 })!
    expect(result.transform.scale).toBe(doc.charTransform.scale)
    expect(result.depthMeters).toBeGreaterThan(0)
  })

  it('推荐最多 3 个分散且可见的位置，避开严重遮挡，预览不写文档', () => {
    const { doc, info } = setup()
    const data = floor()
    const { width, height } = data.guideSize
    for (let y = 0; y < height * 0.75; y++) {
      for (let x = 0; x < width / 2; x++) {
        const i = y * width + x
        data.sky![i] = 0
        data.depth[i] = 0.8
        data.normal.set([128, 128, 255, 255], i * 4)
      }
    }
    const original = structuredClone(doc)
    const candidates = suggestPlacements(doc, data, info, { heightMeters: 1.7 })
    expect(candidates).toHaveLength(3)
    const support = getSupportMap(data, doc.scene)
    for (const candidate of candidates) {
      expect(candidate.point.x).toBeGreaterThanOrEqual(bg.width / 2)
      expect(support.ids[supportIndex(support, candidate.point, bg)]).toBe(candidate.planeId)
    }
    expect(doc).toEqual(original)
  })

  it('截断立绘与水面跳过自动接地，保留手动指定的接触点', () => {
    const { doc, info } = setup()
    const data = floor()
    expect(suggestPlacements(doc, data, { ...info, cut: true })).toEqual([])
    doc.focus.occlusion.mode = 'water'
    expect(suggestPlacements(doc, data, info)).toEqual([])
    doc.fusion.ground = { u: 0.5, v: 0.93 }
    expect(solvePlacement(doc, data, info, { x: 500, y: 1000 })?.ground).toBe(doc.fusion.ground)
  })
})

describe('工作台摆放与历史记录', () => {
  it('候选可取消，每次确认和整次拖动都只占一步，标定或深度变化后清空候选', () => {
    const { doc, info } = setup()
    doc.automation.heightMeters = 1.65
    const app = useApp.getState()
    app.loadDoc(doc)
    setDepthResult(bg.id, floor())
    useFusion.getState().setCharacter({ id: doc.character!.id, info })
    const stop = watchPlacement()
    const current = () => useApp.getState().doc
    const previews = () => usePlacement.getState().candidates
    try {
      previewCandidates()
      expect(previews().length).toBeGreaterThan(0)
      expect(current()).toBe(doc)
      expect(useApp.getState().past).toHaveLength(0)
      setDepthResult(bg.id, floor())
      expect(previews()).toHaveLength(0)
      previewCandidates()
      applyPlacement(previews()[0])
      expect(previews()).toHaveLength(0)
      const placed = current()
      expect(useApp.getState().past).toHaveLength(1)
      app.beginGesture()
      const drag = {}
      placeAt({ x: 410, y: 917 }, 10, drag)
      placeAt({ x: 450, y: 932 }, 10, drag)
      const target = { x: 820, y: 980 }
      dragWorldGround(docToWorld(doc.scene, bg, target, 5), 1.65, drag)
      finishPlacement(drag)
      const moved = current()
      expect(moved.scene).toBe(doc.scene)
      expect(characterGround(moved, bg, info.bbox).x).toBeCloseTo(target.x)
      expect(characterGround(moved, bg, info.bbox).y).toBeCloseTo(target.y)
      expect(useApp.getState().past).toHaveLength(2)
      app.undo()
      expect(current()).toBe(placed)
      app.redo()
      expect(current()).toBe(moved)
      previewCandidates()
      app.patchScene({ pitch: 0.15 })
      expect(previews()).toHaveLength(0)
    } finally {
      stop()
      app.resetDocument()
      useFusion.getState().setCharacter(null)
      clearDepthResults()
    }
  })
})
