/** 立绘在背景中的位置：不透明区域的包围盒、接地点、物理米制距离与归一化逆深度。 */
import { docToLayerUV, layerToDoc, type Point, type Size } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'
import { waterActive } from '@/focus/model'
import { sampleDepthMedian } from '@/lighting/sampling'
import { metersToInverseDepth, resolveCharacterMeters } from '@/spatial/character'
import { depthScaleFor, isMetricDepth } from '@/spatial/depthScale'
import type { DocState } from '@/state/store'
import type { CharacterInfo } from './protocol'
import { unwarpPoint, warpPoint } from './warp'

const FULL_BOX: CharacterInfo['bbox'] = { x0: 0, y0: 0, x1: 1, y1: 1 }

export function layerUVToDoc(doc: DocState, uv: Point): Point {
  const ch = doc.character
  if (!ch) return uv
  return layerToDoc(doc.charTransform, { x: (uv.x - 0.5) * ch.width, y: (uv.y - 0.5) * ch.height })
}

export function characterPoint(doc: DocState, uv: Point): Point {
  return layerUVToDoc(doc, warpPoint(doc.charWarp, uv))
}

export function characterUV(doc: DocState, p: Point): { point: Point; inside: boolean } {
  const ch = doc.character
  if (!ch) return { point: { x: 0.5, y: 0.5 }, inside: false }
  return unwarpPoint(doc.charWarp, docToLayerUV(doc.charTransform, ch, p))
}

export function characterOutline(doc: DocState, perEdge = 16, bbox: CharacterInfo['bbox'] = FULL_BOX): Point[] {
  const edge = (from: Point, to: Point) => Array.from({ length: perEdge }, (_, k) => ({ x: from.x + ((to.x - from.x) * k) / perEdge, y: from.y + ((to.y - from.y) * k) / perEdge }))
  const corners = [
    { x: bbox.x0, y: bbox.y0 },
    { x: bbox.x1, y: bbox.y0 },
    { x: bbox.x1, y: bbox.y1 },
    { x: bbox.x0, y: bbox.y1 },
  ]
  return corners.flatMap((c, i) => edge(c, corners[(i + 1) % 4])).map((uv) => characterPoint(doc, uv))
}

export function characterBox(doc: DocState, bbox: CharacterInfo['bbox'] = FULL_BOX): Point[] {
  if (!doc.character) return []
  return [
    { x: bbox.x0, y: bbox.y0 },
    { x: bbox.x1, y: bbox.y0 },
    { x: bbox.x1, y: bbox.y1 },
    { x: bbox.x0, y: bbox.y1 },
  ].map((uv) => layerUVToDoc(doc, uv))
}

export function characterHeight(doc: DocState, bbox: CharacterInfo['bbox'] = FULL_BOX): number {
  return (bbox.y1 - bbox.y0) * (doc.character?.height ?? 0) * doc.charTransform.scale
}

/** 米制场景即使关闭自动吸附，深度、定位器和投影也要落在同一只脚上。手动接地点总是优先。 */
export function groundUV(doc: DocState, bbox: CharacterInfo['bbox'] = FULL_BOX, depth?: DepthResult): { u: number; v: number } {
  const useFoot = (doc.automation?.placement || isMetricDepth(depth)) && !waterActive(doc.focus)
  const g = doc.fusion.ground ?? (useFoot ? bbox.anchor : undefined)
  if (!g) return { u: (bbox.x0 + bbox.x1) / 2, v: bbox.y1 }
  const p = warpPoint(doc.charWarp, { x: g.u, y: g.v })
  return { u: p.x, v: p.y }
}

export function characterGround(doc: DocState, size: Size, bbox: CharacterInfo['bbox'] = FULL_BOX, depth?: DepthResult): Point {
  if (!doc.character) return { x: size.width / 2, y: size.height / 2 }
  const { u, v } = groundUV(doc, bbox, depth)
  return layerUVToDoc(doc, { x: u, y: v })
}

/** 立绘所在的真实物理距离（米） */
export function characterMeters(doc: DocState, depth: DepthResult | undefined, bbox?: CharacterInfo['bbox']): number {
  const bg = doc.background
  if (!bg) return 1.5
  return resolveCharacterMeters(doc.fusion.depthMeters, depth, characterGround(doc, bg, bbox, depth), bg, doc.scene.scaleFactor)
}

/** 立绘所在的归一化逆深度（供 GPU 管线使用）：手动模式由物理米换算，自动模式取接地点附近背景深度的中位数 */
export function characterDepth(doc: DocState, depth: DepthResult | undefined, bbox?: CharacterInfo['bbox']): number {
  const scale = depthScaleFor(depth, doc.scene.scaleFactor)
  if (doc.fusion.depthMeters !== null) return metersToInverseDepth(doc.fusion.depthMeters, scale)
  const bg = doc.background
  if (!bg) return 0.5
  return sampleDepthMedian(depth, characterGround(doc, bg, bbox, depth), bg)
}
