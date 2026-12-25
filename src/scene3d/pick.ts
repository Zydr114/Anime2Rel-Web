/**
 * 3D 视图中点选表面与立绘本体：沿视线步进，在原相机的米制深度中找到第一处从表面前方穿到后方的位置。
 * 背景按校准后的物理深度，立绘按浮雕起伏（含可选深度修正）；照片外退回到参考地面 y = gridY。
 */
import { sceneDepth, type DepthScale } from '@/algo/camera'
import type { Point, Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { reliefDepth } from '@/focus/dof'
import { characterRelief } from '@/focus/params'
import { sampleEdit, type DepthEditRaster } from '@/fusion/depthEdit'
import { characterUV } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import { assetPixels, sampleDepth } from '@/lighting/sampling'
import { projectCameraPoint } from '@/spatial/calibration'
import { worldToCamera, type SceneSpatialDoc } from '@/spatial/camera'
import { depthShiftFor } from '@/spatial/depthScale'
import type { DocState } from '@/state/store'
import { directionToCamera, type Ray3 } from './space'

export interface SurfaceModel {
  scene: SceneSpatialDoc
  size: Size
  gridY: number
  /** 背景距离（米），天空为 Infinity */
  background: (p: Point) => number
  /** 立绘距离（米），不透明区域外为 null */
  character: (p: Point) => number | null
}

export interface SurfaceHit {
  point: Vec3
  /** 所在的文档像素；落在照片之外的地面上时为 null */
  doc: Point | null
  on: 'background' | 'character' | 'ground'
}

const STEP = 0.01
const JUMP = 0.25
const REFINE = 20
const SKY = 0.5
const OPAQUE = 128

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]

export function surfaceModel(
  doc: DocState,
  scale: DepthScale,
  gridY: number,
  background: DepthResult | undefined,
  character: DepthResult | undefined,
  info: CharacterInfo | undefined,
  edit: DepthEditRaster | null = null,
): SurfaceModel | null {
  const bg = doc.background
  if (!bg) return null
  const relief = characterRelief({ doc, background, character, info })
  const depthShift = depthShiftFor(scale)
  const k = sceneDepth(relief.plane, scale) * (relief.plane + depthShift)
  const pixels = doc.character ? assetPixels(doc.character.id) : null
  return {
    scene: doc.scene,
    size: bg,
    gridY,
    background: (p) => {
      const s = sampleDepth(background, p, bg)
      return s.sky > SKY ? Infinity : sceneDepth(s.depth, scale)
    },
    character: (p) => {
      if (!pixels) return null
      const { point: uv, inside } = characterUV(doc, p)
      if (!inside) return null
      const x = Math.min(pixels.width - 1, Math.max(0, Math.floor(uv.x * pixels.width)))
      const y = Math.min(pixels.height - 1, Math.max(0, Math.floor(uv.y * pixels.height)))
      if (pixels.data[(y * pixels.width + x) * 4 + 3] < OPAQUE) return null
      const r = character
        ? sampleDepth(character, uv, { width: 1, height: 1 }).depth + (edit ? sampleEdit(edit, uv.x, uv.y) : 0)
        : relief.reference
      return k / (reliefDepth(relief.plane, r, relief.reference, relief.scale) + depthShift)
    },
  }
}

/**
 * 视线（世界坐标，dir 为单位向量）在 [near, far] 内碰到的第一个表面；未命中返回 null。
 */
export function pickSurface(m: SurfaceModel, ray: Ray3, near: number, far: number): SurfaceHit | null {
  const pixel = (point: Vec3) => {
    const x = worldToCamera(m.scene, point)
    const doc = projectCameraPoint(x, m.size, m.scene.fovDeg)
    return {
      x,
      doc: doc && doc.x >= 0 && doc.y >= 0 && doc.x <= m.size.width && doc.y <= m.size.height ? doc : null,
    }
  }
  const probe = (t: number) => {
    const point = add(ray.origin, ray.dir, t)
    const { x, doc } = pixel(point)
    if (!doc) return null
    const b = m.background(doc)
    const c = m.character(doc)
    const on: SurfaceHit['on'] = c !== null && c < b ? 'character' : 'background'
    const s = on === 'character' ? c! : b
    return { t, point, doc, on, surface: s, gap: -x[2] - s }
  }
  const ground = ray.dir[1] !== 0 ? (m.gridY - ray.origin[1]) / ray.dir[1] : -1
  const limit = ground > near ? Math.min(far, ground) : far
  let front: number | null = null
  for (let t = near; t < limit; t *= 1 + STEP) {
    const q = probe(t)
    if (!q || !Number.isFinite(q.surface)) {
      front = q ? t : null
      continue
    }
    if (q.gap < 0) {
      front = t
      continue
    }
    if (front !== null && q.gap <= JUMP * q.surface) {
      let lo = front
      let hi = t
      for (let i = 0; i < REFINE; i++) {
        const mid = (lo + hi) / 2
        const r = probe(mid)
        if (r && Number.isFinite(r.surface) && r.gap >= 0) hi = mid
        else lo = mid
      }
      const hit = probe(hi) ?? q
      return { point: hit.point, doc: hit.doc, on: hit.on }
    }
    front = null
  }
  if (ground <= near || ground >= far) return null
  const point = add(ray.origin, ray.dir, ground)
  return { point, doc: pixel(point).doc, on: 'ground' }
}

/** 视线方向在原相机画面中的位置（远处的天空）；不在原相机前方时为 null */
export function skyPixel(scene: SceneSpatialDoc, size: Size, dir: Vec3): Point | null {
  const camDir = directionToCamera(scene, dir)
  // projectCameraPoint 期望指向相机前方（z < 0）；dir 指向远处天空即与视线同向
  return projectCameraPoint(camDir, size, scene.fovDeg)
}
