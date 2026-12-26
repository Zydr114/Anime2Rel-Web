/**
 * 共享 TSL 标签化光源求值节点（供 src/engine/fusion.ts 与 src/engine/bgRelight.ts 共用）：
 * 统一按整型标签 typeTag 分派 5 种光源：
 * - 0 = directional（方向光）
 * - 1 = point（点光源，平方反比衰减）
 * - 2 = spot（聚光灯，解析内外锥角 smoothstep + 平方反比衰减）
 * - 3 = area（矩形面光源，代表点近似 Closest Point on Rect + 镜面反射平面交点）
 * - 4 = rim（独立轮廓光，漫反射/高光衰减为 0，由立绘着色器直通轮廓光通道）
 */
import * as THREE from 'three/webgpu'
import { dot, float, length, max, min, normalize, reflect, select, smoothstep, uniform } from 'three/tsl'
import type { FusionLight } from '@/fusion/params'
import type { FloatNode, Vec3Node } from './nodes'

export function createTaggedLightUniforms() {
  return {
    typeTag: uniform(0),
    position: uniform(new THREE.Vector3()),
    direction: uniform(new THREE.Vector3(0, 0, 1)),
    right: uniform(new THREE.Vector3()),
    up: uniform(new THREE.Vector3()),
    color: uniform(new THREE.Vector3()),
    /** (softness, radius, cosInner/width, cosOuter/wrap) */
    params: uniform(new THREE.Vector4(0, 1, 0, 0)),
  }
}

export type TaggedLightUniforms = ReturnType<typeof createTaggedLightUniforms>

export function applyTaggedLightUniforms(node: TaggedLightUniforms, light: FusionLight | undefined, fallbackRadius: number): void {
  node.typeTag.value = light?.typeTag ?? 0
  node.position.value.set(...(light?.position ?? [0, 0, 0]))
  node.direction.value.set(...(light?.direction ?? [0, 0, 1]))
  node.right.value.set(...(light?.right ?? [0, 0, 0]))
  node.up.value.set(...(light?.up ?? [0, 0, 0]))
  node.color.value.set(...(light?.color ?? [0, 0, 0]))
  node.params.value.set(
    light?.params[0] ?? 0,
    Math.max(light?.params[1] ?? fallbackRadius, 1e-4),
    light?.params[2] ?? 0,
    light?.params[3] ?? 0,
  )
}

export interface EvaluatedLight {
  /** 从受照点 P 指向有效发光点的单位入射方向 */
  dir: Vec3Node
  /** 高光代表点入射方向（面光源沿反射射线求交得到，其余类型与 dir 相同） */
  specDir: Vec3Node
  /** 距离 × 光锥 / 朝向综合衰减（rim 恒为 0，跳过漫反射与背景重光照） */
  atten: FloatNode
  /** 到有效发光点的距离（米，方向光为 1e6） */
  dist: FloatNode
  /** 是否为空间局部光源（1 = point/spot/area，0 = directional/rim） */
  isLocal: FloatNode
  /** 是否为独立轮廓光（1 = rim，0 = 其他） */
  isRim: FloatNode
}

/** 统一标签化光源求值节点：与 CPU 侧 effectiveFusionLight 数学等价。 */
export function evalTaggedLight(l: TaggedLightUniforms, P: Vec3Node, N: Vec3Node, V: Vec3Node): EvaluatedLight {
  const isDir = l.typeTag.lessThan(0.5)
  const isPoint = l.typeTag.greaterThan(0.5).and(l.typeTag.lessThan(1.5))
  const isSpot = l.typeTag.greaterThan(1.5).and(l.typeTag.lessThan(2.5))
  const isArea = l.typeTag.greaterThan(2.5).and(l.typeTag.lessThan(3.5))
  const isRimTag = l.typeTag.greaterThan(3.5)

  // point / spot 公共向量与距离衰减
  const toPoint = l.position.sub(P)
  const dPoint = length(toPoint)
  const dirPoint = toPoint.div(max(dPoint, 1e-6))
  const rPoint = dPoint.div(max(l.params.y, 1e-4))
  const attenPoint = float(1).div(rPoint.mul(rPoint).add(1))

  // spot 解析光锥衰减：smoothstep(cosOuter, cosInner, dot(normalize(P - lightPos), spotDir))
  const spotCos = dot(dirPoint.negate(), normalize(l.direction))
  const spotCone = smoothstep(l.params.w, l.params.z, spotCos)

  // area 代表点近似（Closest Point on Rect）+ 反射射线平面交点高光
  const halfW = max(length(l.right), 1e-4)
  const halfH = max(length(l.up), 1e-4)
  const uAxis = l.right.div(halfW)
  const vAxis = l.up.div(halfH)
  const rel = P.sub(l.position)
  const pu = dot(rel, uAxis).clamp(halfW.negate(), halfW)
  const pv = dot(rel, vAxis).clamp(halfH.negate(), halfH)
  const closest = l.position.add(uAxis.mul(pu)).add(vAxis.mul(pv))
  const toArea = closest.sub(P)
  const dArea = length(toArea)
  const dirArea = toArea.div(max(dArea, 1e-6))
  const rArea = dArea.div(max(l.params.y, 1e-4))
  const areaNormal = normalize(l.direction)
  const areaFacing = smoothstep(-0.05, 0.15, dot(dirArea.negate(), areaNormal))
  const attenArea = areaFacing.div(rArea.mul(rArea).add(1))

  // 镜面反射代表点：将视线反射向量与面光源平面求交并裁剪到矩形内
  const R = reflect(V.negate(), N)
  const denom = dot(R, areaNormal)
  const hitT = dot(l.position.sub(P), areaNormal).div(min(denom, -1e-4))
  const hitPt = P.add(R.mul(max(hitT, 0)))
  const hitRel = hitPt.sub(l.position)
  const su = dot(hitRel, uAxis).clamp(halfW.negate(), halfW)
  const sv = dot(hitRel, vAxis).clamp(halfH.negate(), halfH)
  const specPt = l.position.add(uAxis.mul(su)).add(vAxis.mul(sv))
  const validSpecHit = denom.lessThan(-1e-4).and(hitT.greaterThan(0))
  const specDirArea = select(validSpecHit, normalize(specPt.sub(P)), dirArea)

  const dir = select(isArea, dirArea, select(isDir.or(isRimTag), normalize(l.direction), dirPoint))
  const specDir = select(isArea, specDirArea, dir)
  const atten = select(
    isRimTag,
    float(0),
    select(isDir, float(1), select(isPoint, attenPoint, select(isSpot, attenPoint.mul(spotCone), attenArea))),
  )
  const dist = select(isArea, dArea, select(isPoint.or(isSpot), dPoint, float(1e6)))
  const isLocal = select(isPoint.or(isSpot).or(isArea), float(1), float(0))
  const isRim = select(isRimTag, float(1), float(0))

  return { dir, specDir, atten, dist, isLocal, isRim }
}
