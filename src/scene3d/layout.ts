/**
 * 物理米制 3D 场景布局（无 1.6 m 假地板假设，与 2D 空间层 100% 一致）：
 * - 参考网格高度 gridY 自动对齐立绘接地点真实高度；
 * - 支持将 3D 中拖拽的点光源、太阳与立绘坐标无损映射回文档参数。
 */
import { inverseDepth, sceneDepth, type DepthScale } from '@/algo/camera'
import { clamp, type Point, type Size } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { characterBox, characterDepth, characterGround, characterHeight } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import { areaLightBasis, hasLightPosition, MAX_LIGHT_DEPTH, lightReferenceDistance, pointLightRadius, type LightType } from '@/lighting/model'
import { cameraFocal, type SceneSpatialDoc } from '@/spatial/camera'
import { characterHeightMeters, MAX_CHAR_METERS, MIN_CHAR_METERS } from '@/spatial/character'
import { depthScaleFor, depthShiftFor, sceneRangeMeters } from '@/spatial/depthScale'
import type { DocState } from '@/state/store'
import { directionToWorld, docToWorld, worldToDoc } from './space'

export interface Scene3dLight {
  id: string
  type: LightType
  enabled: boolean
  color: Vec3
  /** 空间光源（point/spot/area）世界位置（米）或方向/轮廓光在环绕球面上的世界位置（米） */
  position: Vec3
  /** 世界空间单位方向：directional/rim 为指向光源方向；spot 为照射方向；area 为发光面法线 */
  direction: Vec3
  /** 面光源世界空间右轴与上轴（单位向量） */
  right: Vec3
  up: Vec3
  /** 面光源物理尺寸（米） */
  width: number
  height: number
  /** 聚光灯内外锥半角（弧度） */
  innerAngle: number
  outerAngle: number
  /** 空间光源半衰半径（米） */
  radius: number
}

export interface SceneLayout {
  scale: DepthScale
  depthShift: number
  zMin: number
  zMax: number
  reference: number
  /** 方向光（太阳）在 3D 视图中环绕的球面半径（米） */
  sunRadius: number
  target: Vec3
  gridY: number
  ball: { center: Vec3; radius: number }
  character: {
    box: Point[]
    depthMeters: number
    plane: number
    heightMeters: number
    groundWorld: Vec3
  } | null
  lights: Scene3dLight[]
}

function lowestSurfaceY(doc: DocState, size: Size, depth: DepthResult | undefined, scale: DepthScale): number {
  if (!depth) return -0.8
  const { width: gw, height: gh } = depth.guideSize
  const step = Math.max(1, Math.floor(Math.max(gw, gh) / 48))
  const ys: number[] = []
  for (let y = Math.floor(gh * 0.45); y < gh; y += step) {
    for (let x = 0; x < gw; x += step) {
      const idx = y * gw + x
      if (depth.sky && depth.sky[idx] > 0.4) continue
      const z = sceneDepth(depth.depth[idx], scale)
      const p = { x: ((x + 0.5) * size.width) / gw, y: ((y + 0.5) * size.height) / gh }
      ys.push(docToWorld(doc.scene, size, p, z)[1])
    }
  }
  if (ys.length === 0) return -0.8
  ys.sort((a, b) => a - b)
  return ys[Math.floor(ys.length * 0.1)]
}

/** 将 3D 世界坐标的点光源转回文档像素与逆深度 */
export function lampFromWorld(
  scene: SceneSpatialDoc,
  size: Size,
  scale: DepthScale,
  worldPt: Vec3,
): { x: number; y: number; depth: number } | null {
  const mapped = worldToDoc(scene, size, worldPt)
  if (!mapped) return null
  const inv = clamp(inverseDepth(mapped.zMeters, scale), 0, MAX_LIGHT_DEPTH)
  return { x: mapped.point.x, y: mapped.point.y, depth: inv }
}

/**
 * 将 3D 视口中拖动后的接地点世界坐标映射回文档立绘变换与物理距离（米），
 * 保持立绘的真实物理身高（米）严格不变！
 */
export function characterPlacementFromWorldGround(
  doc: DocState,
  worldGround: Vec3,
  heightMeters: number,
  bbox: CharacterInfo['bbox'] | undefined,
  depth?: DepthResult,
): { x: number; y: number; scale: number; depthMeters: number } | null {
  const bg = doc.background
  const ch = doc.character
  if (!bg || !ch) return null
  const mapped = worldToDoc(doc.scene, bg, worldGround)
  if (!mapped) return null
  const zMeters = clamp(mapped.zMeters, MIN_CHAR_METERS, MAX_CHAR_METERS)
  const f = cameraFocal(doc.scene, bg)
  const boxHeightRatio = bbox ? Math.max(0.05, bbox.y1 - bbox.y0) : 1
  const targetHeightPx = (heightMeters * f) / zMeters
  const nextScale = clamp(targetHeightPx / Math.max(1, ch.height * boxHeightRatio), 0.04, 8)
  const prevGround = characterGround(doc, bg, bbox, depth)
  const offsetX = (doc.charTransform.x - prevGround.x) * (nextScale / Math.max(doc.charTransform.scale, 1e-4))
  const offsetY = (doc.charTransform.y - prevGround.y) * (nextScale / Math.max(doc.charTransform.scale, 1e-4))
  return {
    x: mapped.point.x + offsetX,
    y: mapped.point.y + offsetY,
    scale: nextScale,
    depthMeters: Number(zMeters.toFixed(3)),
  }
}

export function buildSceneLayout(doc: DocState, depth: DepthResult | undefined, info: CharacterInfo | undefined): SceneLayout | null {
  const bg = doc.background
  if (!bg) return null
  const scale = depthScaleFor(depth, doc.scene.scaleFactor)
  const depthShift = depthShiftFor(scale)
  const range = sceneRangeMeters(depth, doc.scene.scaleFactor)
  const bbox = info?.bbox

  let character: SceneLayout['character'] = null
  if (doc.character) {
    const plane = characterDepth(doc, depth, bbox)
    const depthMeters = sceneDepth(plane, scale)
    const groundDoc = characterGround(doc, bg, bbox, depth)
    const groundWorld = docToWorld(doc.scene, bg, groundDoc, depthMeters)
    const heightMeters = characterHeightMeters(characterHeight(doc, bbox), depthMeters, bg, doc.scene)
    character = {
      box: characterBox(doc, bbox),
      depthMeters,
      plane,
      heightMeters,
      groundWorld,
    }
  }

  const centerZ = character ? character.depthMeters : Math.sqrt(range.min * range.max)
  const target: Vec3 = character
    ? [character.groundWorld[0], character.groundWorld[1] + character.heightMeters * 0.45, character.groundWorld[2]]
    : docToWorld(doc.scene, bg, { x: bg.width / 2, y: bg.height / 2 }, centerZ)

  const gridY = character ? character.groundWorld[1] : lowestSurfaceY(doc, bg, depth, scale)
  const sunRadius = Math.max(0.45, character ? Math.max(character.heightMeters * 1.15, centerZ * 0.55) : centerZ * 0.6)

  const ballRadius = Math.max(0.05, character ? character.heightMeters * 0.14 : centerZ * 0.08)
  const ballCenter: Vec3 = character
    ? [target[0] + character.heightMeters * 0.42, target[1], target[2]]
    : [target[0], target[1], target[2]]

  const lights: Scene3dLight[] = doc.lighting.lights.map((l) => {
    if (hasLightPosition(l)) {
      const z = sceneDepth(l.position.depth, scale)
      const position = docToWorld(doc.scene, bg, l.position, z)
      const radius = pointLightRadius(l, lightReferenceDistance(scale))
      if (l.type === 'spot') {
        return {
          id: l.id,
          type: 'spot',
          enabled: l.enabled,
          color: l.color,
          position,
          direction: directionToWorld(doc.scene, l.direction),
          right: [1, 0, 0],
          up: [0, 1, 0],
          width: 0,
          height: 0,
          innerAngle: l.innerAngle,
          outerAngle: l.outerAngle,
          radius,
        }
      }
      if (l.type === 'area') {
        const basis = areaLightBasis(l.direction, l.up)
        return {
          id: l.id,
          type: 'area',
          enabled: l.enabled,
          color: l.color,
          position,
          direction: directionToWorld(doc.scene, basis.normal),
          right: directionToWorld(doc.scene, basis.right),
          up: directionToWorld(doc.scene, basis.up),
          width: l.width,
          height: l.height,
          innerAngle: 0,
          outerAngle: 0,
          radius,
        }
      }
      return {
        id: l.id,
        type: 'point',
        enabled: l.enabled,
        color: l.color,
        position,
        direction: [0, 1, 0],
        right: [1, 0, 0],
        up: [0, 1, 0],
        width: 0,
        height: 0,
        innerAngle: 0,
        outerAngle: 0,
        radius,
      }
    }
    const wDir = directionToWorld(doc.scene, l.direction)
    return {
      id: l.id,
      type: l.type,
      enabled: l.enabled,
      color: l.color,
      direction: wDir,
      position: [target[0] + wDir[0] * sunRadius, target[1] + wDir[1] * sunRadius, target[2] + wDir[2] * sunRadius],
      right: [1, 0, 0],
      up: [0, 1, 0],
      width: 0,
      height: 0,
      innerAngle: 0,
      outerAngle: 0,
      radius: centerZ,
    }
  })

  return {
    scale,
    depthShift,
    zMin: range.min,
    zMax: range.max,
    reference: centerZ,
    sunRadius,
    target,
    gridY,
    ball: { center: ballCenter, radius: ballRadius },
    character,
    lights,
  }
}
