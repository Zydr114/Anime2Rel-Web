import { describe, expect, it } from 'vitest'
import { normalize, PSEUDO_SCALE, unproject } from '@/algo/camera'
import { docToScreen, fitView, screenToDoc, type Point, type ViewTransform } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { newAreaLight, newSpotLight } from '@/lighting/model'
import {
  dragTargetPlacement,
  MIN_HANDLE_SEPARATION,
  POSITION_HANDLE_RADIUS,
  projectCamPoint,
  resolveLightPlacement,
  TARGET_HIT_RADIUS,
  unprojectAtZ,
} from './lightPlacement'

const doc = { width: 1000, height: 800 }
const fovDeg = 55
const identityScreen = (p: { x: number; y: number }) => p

/** 复现 LightOverlay 目标手柄拖拽：以 projectedAt + (ptr - ptrDown) 做反投影 */
function dragTargetAt(
  light: ReturnType<typeof newSpotLight> | ReturnType<typeof newAreaLight>,
  projectedAt: Point,
  targetZ: number,
  ptrDown: Point,
  ptrNow: Point,
  view: ViewTransform,
): Vec3 {
  const offset = { x: projectedAt.x - ptrDown.x, y: projectedAt.y - ptrDown.y }
  const targetScreen = { x: ptrNow.x + offset.x, y: ptrNow.y + offset.y }
  const targetDoc = screenToDoc(view, targetScreen)
  const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
  const targetPt = unprojectAtZ(targetDoc, targetZ, doc, fovDeg)
  return normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])
}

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
      const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, identityScreen, doc)
      expect(place?.kind).toBe('position')
      if (place?.kind !== 'position') continue
      expect(place.target).toBeDefined()
      const target = place.target!

      const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
      const targetPt = unprojectAtZ(target.projectedAt, target.z, doc, fovDeg)
      const recovered = normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])

      expect(recovered[0]).toBeCloseTo(dir[0], 3)
      expect(recovered[1]).toBeCloseTo(dir[1], 3)
      expect(recovered[2]).toBeCloseTo(dir[2], 3)
    }
  })

  it('keeps aim handles visible inside the viewport and preserves 3D direction when the nominal aim point would cross behind the camera plane', () => {
    const dir: Vec3 = [0.6, 0, 0.8]
    const center = { x: doc.width / 2, y: doc.height / 2, depth: 0.5 }
    const spot = newSpotLight(center, dir, 1.5, 5.0)
    const area = newAreaLight(center, dir, 1.5, 5.0)

    for (const light of [spot, area]) {
      const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, identityScreen, doc)
      expect(place?.kind).toBe('position')
      if (place?.kind !== 'position') continue
      expect(place.target).toBeDefined()
      const target = place.target!

      // 手柄必须落在文档可见范围内，不能飞出视口
      expect(target.at.x).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
      expect(target.at.x).toBeLessThanOrEqual(doc.width - TARGET_HIT_RADIUS)
      expect(target.at.y).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
      expect(target.at.y).toBeLessThanOrEqual(doc.height - TARGET_HIT_RADIUS)

      const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
      const targetPt = unprojectAtZ(target.projectedAt, target.z, doc, fovDeg)
      const recovered = normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])

      expect(recovered[0]).toBeCloseTo(dir[0], 3)
      expect(recovered[1]).toBeCloseTo(dir[1], 3)
      expect(recovered[2]).toBeCloseTo(dir[2], 3)
    }
  })

  it('preserves 3D depth direction when the light sits at or near the far depth boundary and aims away', () => {
    const dir: Vec3 = [0.6, 0, -0.8]
    for (const depth of [0, 0.0001]) {
      const center = { x: doc.width / 2, y: doc.height / 2, depth }
      const spot = newSpotLight(center, dir, 1.5, 5.0)
      const area = newAreaLight(center, dir, 1.5, 5.0)

      for (const light of [spot, area]) {
        const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, identityScreen, doc)
        expect(place?.kind).toBe('position')
        if (place?.kind !== 'position') continue
        expect(place.target).toBeDefined()
        const target = place.target!

        expect(target.at.x).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.x).toBeLessThanOrEqual(doc.width - TARGET_HIT_RADIUS)
        expect(target.at.y).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.y).toBeLessThanOrEqual(doc.height - TARGET_HIT_RADIUS)

        const origin = unproject(light.position, light.position.depth, doc, fovDeg, PSEUDO_SCALE)
        const targetPt = unprojectAtZ(target.projectedAt, target.z, doc, fovDeg)
        const recovered = normalize([targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]])

        expect(recovered[0]).toBeCloseTo(dir[0], 3)
        expect(recovered[1]).toBeCloseTo(dir[1], 3)
        expect(recovered[2]).toBeCloseTo(dir[2], 3)
      }
    }
  })

  it('keeps aim handles clickable inside viewport bounds near all four edges and corners under scaled and panned transforms', () => {
    const viewport = { width: 1000, height: 800 }
    const fitted = fitView(doc, viewport, 0.07)
    const zoomedPanned: ViewTransform = { zoom: 1.35, panX: -120, panY: -90 }

    // 复现用例 + 四边与四角（灯位于视口内、朝向外侧边缘）
    const cases: { view: ViewTransform; pos: { x: number; y: number; depth: number }; dir: Vec3 }[] = [
      // 审阅复现用例：fitView(doc, viewport, 0.07), (940, 400), dir=[0.6, 0, 0.8]
      { view: fitted, pos: { x: 940, y: 400, depth: 0.5 }, dir: [0.6, 0, 0.8] },
      // 四边（右/左/上/下）
      { view: fitted, pos: { x: 990, y: 400, depth: 0.5 }, dir: [0.6, 0, 0.8] },
      { view: fitted, pos: { x: 10, y: 400, depth: 0.5 }, dir: [-0.6, 0, 0.8] },
      { view: fitted, pos: { x: 500, y: 10, depth: 0.5 }, dir: [0, 0.6, 0.8] },
      { view: fitted, pos: { x: 500, y: 790, depth: 0.5 }, dir: [0, -0.6, 0.8] },
      // 四角（含缩放+平移后贴近视口边缘的位置）
      { view: zoomedPanned, pos: { x: 105, y: 80, depth: 0.5 }, dir: normalize([-0.7, 0.7, 0.5]) },
      { view: zoomedPanned, pos: { x: 815, y: 80, depth: 0.5 }, dir: normalize([0.7, 0.7, 0.5]) },
      { view: zoomedPanned, pos: { x: 105, y: 645, depth: 0.5 }, dir: normalize([-0.7, -0.7, 0.5]) },
      { view: zoomedPanned, pos: { x: 815, y: 645, depth: 0.5 }, dir: normalize([0.7, -0.7, 0.5]) },
    ]

    for (const c of cases) {
      const toScreen = (p: Point) => docToScreen(c.view, p)
      const lightScreen = toScreen(c.pos)
      // 确认测试用例的灯本身位于视口内
      expect(lightScreen.x).toBeGreaterThanOrEqual(0)
      expect(lightScreen.x).toBeLessThanOrEqual(viewport.width)
      expect(lightScreen.y).toBeGreaterThanOrEqual(0)
      expect(lightScreen.y).toBeLessThanOrEqual(viewport.height)

      for (const light of [newSpotLight(c.pos, c.dir, 1.5, 5.0), newAreaLight(c.pos, c.dir, 1.5, 5.0)]) {
        const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, toScreen, viewport)
        expect(place?.kind).toBe('position')
        if (place?.kind !== 'position') continue
        const target = place.target!
        expect(target).toBeDefined()

        // 目标手柄命中区完整落在视口内且与位置手柄分离可点击
        expect(target.at.x).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.x).toBeLessThanOrEqual(viewport.width - TARGET_HIT_RADIUS)
        expect(target.at.y).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.y).toBeLessThanOrEqual(viewport.height - TARGET_HIT_RADIUS)
        expect(Math.hypot(target.at.x - place.at.x, target.at.y - place.at.y)).toBeGreaterThanOrEqual(
          MIN_HANDLE_SEPARATION - 1e-3,
        )

        // 按下后原位反投影保持三维朝向不变
        const recovered = dragTargetAt(light, target.projectedAt, target.z, target.at, target.at, c.view)
        expect(recovered[0]).toBeCloseTo(c.dir[0], 3)
        expect(recovered[1]).toBeCloseTo(c.dir[1], 3)
        expect(recovered[2]).toBeCloseTo(c.dir[2], 3)
      }
    }
  })

  it('keeps the displayed handle under the pointer while the projected aim crosses the light', () => {
    const view = fitView(doc, doc, 0.07)
    const toScreen = (p: Point) => docToScreen(view, p)
    const center = { x: 500, y: 400, depth: 0.5 }
    for (const create of [newSpotLight, newAreaLight]) {
      const light = create(center, [0, 0, -1], 1, 5)
      const start = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, toScreen, doc)
      if (start?.kind !== 'position' || !start.target) throw new Error('Missing aim target')
      const target = start.target
      const moved = dragTargetPlacement(target, { x: 498, y: 400 }, doc)
      expect(moved.at.x).toBeCloseTo(target.at.x - 2, 5)
      expect(moved.at.y).toBeCloseTo(target.at.y, 5)
      const direction = dragTargetAt(light, target.projectedAt, target.z, target.at, moved.at, view)
      const released = resolveLightPlacement({ ...light, direction }, doc, fovDeg, PSEUDO_SCALE, toScreen, doc)
      if (released?.kind !== 'position' || !released.target) throw new Error('Missing released target')
      expect(Math.hypot(released.target.at.x - moved.at.x, released.target.at.y - moved.at.y)).toBeLessThan(3)
      const outside = dragTargetPlacement(target, { x: -200, y: 1200 }, doc)
      expect(outside.at.x).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
      expect(outside.at.y).toBeLessThanOrEqual(doc.height - TARGET_HIT_RADIUS)
      expect(outside.projectedAt).toEqual({ x: -200, y: 1200 })
      expect(outside.z).toBe(target.z)
    }
  })

  it('decouples display and projected aim handles for exact and near-collinear rays so both handles stay independently clickable without drag jump', () => {
    const viewport = { width: 1000, height: 800 }
    const view: ViewTransform = { zoom: 1, panX: 0, panY: 0 }
    const toScreen = (p: Point) => docToScreen(view, p)
    const center = { x: 500, y: 400, depth: 0.5 }
    const selectedPosRadius = POSITION_HANDLE_RADIUS + 2

    const directions: Vec3[] = [
      // 精确共线（背向相机与朝向相机）
      [0, 0, -1],
      [0, 0, 1],
      // 近共线（投影间距小于两个命中半径之和）
      normalize([0.01, 0, -1]),
      normalize([0.008, -0.006, -1]),
    ]

    for (const dir of directions) {
      for (const light of [newSpotLight(center, dir, 1.5, 2.5), newAreaLight(center, dir, 1.5, 2.5)]) {
        const place = resolveLightPlacement(light, doc, fovDeg, PSEUDO_SCALE, toScreen, viewport)
        expect(place?.kind).toBe('position')
        if (place?.kind !== 'position') continue
        const target = place.target!
        expect(target).toBeDefined()
        expect(target.offset).toBe(true)

        // 两个手柄的命中圆互不重叠，均可单独命中
        const sep = Math.hypot(target.at.x - place.at.x, target.at.y - place.at.y)
        expect(sep).toBeGreaterThan(selectedPosRadius + TARGET_HIT_RADIUS)

        // 偏移手柄在视口内可见
        expect(target.at.x).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.x).toBeLessThanOrEqual(viewport.width - TARGET_HIT_RADIUS)
        expect(target.at.y).toBeGreaterThanOrEqual(TARGET_HIT_RADIUS)
        expect(target.at.y).toBeLessThanOrEqual(viewport.height - TARGET_HIT_RADIUS)

        // 原位按下松开（零位移）保持方向完全不变
        const held = dragTargetAt(light, target.projectedAt, target.z, target.at, target.at, view)
        expect(held[0]).toBeCloseTo(dir[0], 4)
        expect(held[1]).toBeCloseTo(dir[1], 4)
        expect(held[2]).toBeCloseTo(dir[2], 4)

        // 拖动目标手柄仅平滑改变方向（无首次移动跳变），且不改变灯的位置
        const posBefore = { ...light.position }
        const nudged = dragTargetAt(
          light,
          target.projectedAt,
          target.z,
          target.at,
          { x: target.at.x + 2, y: target.at.y },
          view,
        )
        const dragged = dragTargetAt(
          light,
          target.projectedAt,
          target.z,
          target.at,
          { x: target.at.x + 40, y: target.at.y },
          view,
        )
        // 微小移动不会产生剧烈方向跳变
        const dotNudged = nudged[0] * dir[0] + nudged[1] * dir[1] + nudged[2] * dir[2]
        expect(dotNudged).toBeGreaterThan(0.995)
        // 明显拖动确实改变了朝向，而灯位置保持不变
        expect(dragged[0]).toBeGreaterThan(dir[0] + 0.02)
        expect(light.position).toEqual(posBefore)
      }
    }
  })
})
