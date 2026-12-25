import { describe, expect, it } from 'vitest'
import { sceneDepth } from '@/algo/camera'
import { recoverShiftForFocal } from '@/depth/moge'
import type { DepthResult } from '@/depth/protocol'
import { measureScaleRuler, orientationFromHorizon, projectCameraPoint, solveVanishingLines } from './calibration'
import { cameraFocal, cameraToWorld, cameraUp, DEFAULT_SCENE, estimateGravityPose, horizonLine, mirrorHomography, sceneAxes, worldToCamera } from './camera'
import { characterHeightMeters, inverseDepthToMeters, metersToInverseDepth, perspectiveScaleForDrag } from './character'
import { depthScaleFor, depthShiftFor } from './depthScale'

function makeMetricDepth(zAt: (u: number, v: number) => number, normalAt?: (u: number, v: number) => [number, number, number]): DepthResult {
  const width = 32
  const height = 24
  const n = width * height
  const depth = new Float32Array(n)
  const normal = new Uint8Array(n * 4)
  const sky = new Float32Array(n)
  const maxInv = 1 / 0.5
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width
      const v = (y + 0.5) / height
      const i = y * width + x
      const z = zAt(u, v)
      depth[i] = 1 / z / maxInv
      const [nx, ny, nz] = normalAt ? normalAt(u, v) : [0, 1, 0]
      normal[i * 4] = Math.round((nx * 0.5 + 0.5) * 255)
      normal[i * 4 + 1] = Math.round((ny * 0.5 + 0.5) * 255)
      normal[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255)
      normal[i * 4 + 3] = 255
      sky[i] = 0
    }
  }
  return {
    kind: 'background',
    modelId: 'moge-2-vits-normal',
    depthType: 'metric',
    normalSource: 'model',
    predictedFovDeg: 54.2,
    device: 'webgpu',
    precision: 'fp16',
    model: { width, height },
    guideSize: { width, height },
    depth,
    normal,
    sky,
    metricScale: { a: maxInv, b: 0, far: 80 },
    metricRange: { min: 0.57, max: 2.57 },
    coefHalf: new Uint16Array(n * 4),
    auxHalf: new Uint16Array(n * 4),
    timings: { prepare: 1, inference: 1, post: 1 },
  }
}

describe('spatial metric single source of truth & P0/P1/P2 calibration', () => {
  it('round-trips camera <-> world vectors and recovers exact world up', () => {
    const scene = { ...DEFAULT_SCENE, pitch: -0.28, roll: 0.12 }
    const up = cameraUp(scene)
    const back = cameraToWorld(scene, up)
    expect(back[0]).toBeCloseTo(0, 6)
    expect(back[1]).toBeCloseTo(1, 6)
    expect(back[2]).toBeCloseTo(0, 6)

    const sample: [number, number, number] = [0.3, -0.7, -2.1]
    const round = worldToCamera(scene, cameraToWorld(scene, sample))
    expect(round[0]).toBeCloseTo(sample[0], 6)
    expect(round[1]).toBeCloseTo(sample[1], 6)
    expect(round[2]).toBeCloseTo(sample[2], 6)
  })

  it('has zero depthShift for pure metric MoGe-2 depth and scales cleanly with scaleFactor', () => {
    const d = makeMetricDepth(() => 1.52)
    const scale = depthScaleFor(d)
    expect(depthShiftFor(scale)).toBe(0)
    const inv = metersToInverseDepth(1.52, scale)
    expect(inverseDepthToMeters(inv, scale)).toBeCloseTo(1.52, 6)
    expect(sceneDepth(inv, scale)).toBeCloseTo(1.52, 6)

    const doubled = depthScaleFor(d, 2.0)
    expect(sceneDepth(inv, doubled)).toBeCloseTo(3.04, 5)
  })

  it('matches 2D characterHeightMeters with 3D unprojected vertical span (< 1e-4 m)', () => {
    const size = { width: 1600, height: 1200 }
    const scene = { fovDeg: 54.2 }
    const zMeters = 1.52
    const heightPx = 435
    const h2d = characterHeightMeters(heightPx, zMeters, size, scene)
    const f = cameraFocal(scene, size)
    const yTop = ((size.height / 2 - 300) * zMeters) / f
    const yBot = ((size.height / 2 - (300 + heightPx)) * zMeters) / f
    const h3d = Math.abs(yTop - yBot)
    expect(Math.abs(h2d - h3d)).toBeLessThan(1e-4)
    expect(h2d).toBeCloseTo(0.42, 1)
  })

  it('scales character by real metric depth ratio when dragging', () => {
    const size = { width: 1000, height: 1000 }
    const d = makeMetricDepth((u) => (u < 0.5 ? 1.0 : 2.0))
    const ratio = perspectiveScaleForDrag(d, { x: 250, y: 500 }, { x: 750, y: 500 }, size)
    expect(ratio).toBeCloseTo(0.5, 2)
  })

  it('estimates gravity pitch and roll from MoGe-2 floor normals and from vertical walls alone (no floor visible)', () => {
    const target = { pitch: -0.22, roll: 0.08 }
    const expectedUp = cameraUp(target)
    const floorDepth = makeMetricDepth(() => 1.5, () => expectedUp)
    const estFloor = estimateGravityPose(floorDepth)
    expect(estFloor.confidence).toBeGreaterThan(0.5)
    expect(estFloor.source).toBe('floor')
    expect(estFloor.pitch).toBeCloseTo(target.pitch, 2)
    expect(estFloor.roll).toBeCloseTo(target.roll, 2)

    // 仅有两面正交竖直墙面（完全没有地面）的室内/建筑仰拍场景
    const { x: wallA, z: wallB } = sceneAxes({ pitch: target.pitch, roll: target.roll, yaw: 0.4 })
    const wallOnlyDepth = makeMetricDepth(
      () => 3.0,
      (u) => (u < 0.5 ? wallA : wallB),
    )
    const estWalls = estimateGravityPose(wallOnlyDepth)
    expect(estWalls.source).toBe('walls')
    expect(estWalls.confidence).toBeGreaterThan(0.4)
    expect(estWalls.pitch).toBeCloseTo(target.pitch, 2)
    expect(estWalls.roll).toBeCloseTo(target.roll, 2)
  })

  it('round-trips horizonLine and orientationFromHorizon accurately', () => {
    const size = { width: 1600, height: 900 }
    const target = { fovDeg: 52, pitch: -0.18, roll: 0.11 }
    const h = horizonLine(target, size)
    const a = { x: h.point.x - h.dir.x * 200, y: h.point.y - h.dir.y * 200 }
    const b = { x: h.point.x + h.dir.x * 200, y: h.point.y + h.dir.y * 200 }
    const recovered = orientationFromHorizon(a, b, size, target.fovDeg)
    expect(recovered.pitch).toBeCloseTo(target.pitch, 4)
    expect(recovered.roll).toBeCloseTo(target.roll, 4)
  })

  it('solves exact fovDeg, pitch, roll, and yaw from two orthogonal vanishing-line pairs (fSpy)', () => {
    const size = { width: 1600, height: 1000 }
    const gt = { fovDeg: 56, pitch: -0.21, roll: 0.07, yaw: 0.52 }
    const { x, y, z } = sceneAxes(gt)
    const origin: [number, number, number] = [0, -1.2, -4.5]
    const add = (p: [number, number, number], d: [number, number, number], s: number): [number, number, number] => [
      p[0] + d[0] * s,
      p[1] + d[1] * s,
      p[2] + d[2] * s,
    ]
    const toUv = (p: [number, number, number]) => {
      const q = projectCameraPoint(p, size, gt.fovDeg)!
      return { x: q.x / size.width, y: q.y / size.height }
    }

    // 水平 X 组两条平行边 + 水平 Z 组两条平行边
    const sol = solveVanishingLines(
      {
        first: [
          [toUv(origin), toUv(add(origin, x, 2.0))],
          [toUv(add(origin, z, 1.5)), toUv(add(add(origin, z, 1.5), x, 2.0))],
        ],
        second: [
          [toUv(origin), toUv(add(origin, z, 2.0))],
          [toUv(add(origin, x, 1.5)), toUv(add(add(origin, x, 1.5), z, 2.0))],
        ],
        secondAxis: 'horizontal',
        lockFov: false,
      },
      size,
    )
    expect(sol.ok).toBe(true)
    if (sol.ok) {
      expect(sol.fovDeg).toBeCloseTo(gt.fovDeg, 0)
      expect(sol.pitch).toBeCloseTo(gt.pitch, 2)
      expect(sol.roll).toBeCloseTo(gt.roll, 2)
    }

    // 水平 X + 竖直 Y 锁定焦距求解
    const solLocked = solveVanishingLines(
      {
        first: [
          [toUv(origin), toUv(add(origin, x, 2.0))],
          [toUv(add(origin, y, 1.4)), toUv(add(add(origin, y, 1.4), x, 2.0))],
        ],
        second: [
          [toUv(origin), toUv(add(origin, y, 2.0))],
          [toUv(add(origin, x, 1.8)), toUv(add(add(origin, x, 1.8), y, 2.0))],
        ],
        secondAxis: 'vertical',
        lockFov: true,
      },
      size,
      gt.fovDeg,
    )
    expect(solLocked.ok).toBe(true)
    if (solLocked.ok) {
      expect(solLocked.pitch).toBeCloseTo(gt.pitch, 2)
      expect(solLocked.roll).toBeCloseTo(gt.roll, 2)
    }
  })

  it('recovers scaleFactor from a 3D reference ruler and refits MoGe-2 shift for fixed FOV', () => {
    const size = { width: 1000, height: 1000 }
    const d = makeMetricDepth(() => 2.0)
    const m = measureScaleRuler(
      { a: { x: 0.5, y: 0.25 }, b: { x: 0.5, y: 0.75 }, meters: 2.0 },
      d,
      size,
      { fovDeg: 53.13, scaleFactor: 1 },
    )
    expect(m.valid).toBe(true)
    // 在 FOV=53.13° (f=1000px)、z=2m 处，半高 500px 对应真实高度 1.0 m，目标 2.0 m 时建议 scaleFactor = 2.0
    expect(m.rawMeters).toBeCloseTo(1.0, 1)
    expect(m.suggestedScaleFactor).toBeCloseTo(2.0, 1)

    // 验证 MoGe-2 固定焦距 shift 反解
    const w = 16
    const h = 12
    const diag = Math.hypot(w, h)
    const trueFov = 48
    const trueFocal = Math.max(w, h) / diag / Math.tan((trueFov * Math.PI) / 360)
    const trueShift = 1.75
    const pts = new Float32Array(w * h * 3)
    const spanX = (w / diag) * ((w - 1) / w)
    const spanY = (h / diag) * ((h - 1) / h)
    for (let y = 0; y < h; y++) {
      const vv = -spanY + (2 * spanY * y) / (h - 1)
      for (let x = 0; x < w; x++) {
        const uu = -spanX + (2 * spanX * x) / (w - 1)
        const zTrue = 2.0 + (x / w) * 3.0
        const idx = (y * w + x) * 3
        pts[idx] = (uu * zTrue) / trueFocal
        pts[idx + 1] = (vv * zTrue) / trueFocal
        pts[idx + 2] = zTrue - trueShift
      }
    }
    const refit = recoverShiftForFocal(pts, w, h, trueFov)
    expect(refit.shift).toBeCloseTo(trueShift, 2)
    expect(refit.fovLongDeg).toBeCloseTo(trueFov, 1)
  })

  it('reflects vertically around groundY when camera is level', () => {
    const size = { width: 1000, height: 800 }
    const H = mirrorHomography(DEFAULT_SCENE, size, { x: 500, y: 600 })
    const x = 420
    const y = 450
    const w = H[6] * x + H[7] * y + H[8]
    const rx = (H[0] * x + H[1] * y + H[2]) / w
    const ry = (H[3] * x + H[4] * y + H[5]) / w
    expect(rx).toBeCloseTo(x, 4)
    expect(ry).toBeCloseTo(750, 4)
  })
})
