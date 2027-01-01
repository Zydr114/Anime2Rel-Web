/**
 * 把照片中可见、但相机深度没有捕获的遮挡当作一层局部平行的稀疏遮光面。
 * 原来 P₀ + L₀·h/(N·L₀) 的遮挡点，在新光向下投到 P₁。逆查 P₀ 时做
 * 深度一致性和视野检验，避免把墙上的影子平移到花盆或地上。
 */
import * as THREE from 'three/webgpu'
import { abs, dot, Fn, If, length, max, min, mix, normalize, sign, smoothstep, uniform, vec2, vec3 } from 'three/tsl'
import type { BackgroundRelightParams } from '@/fusion/bgRelight'
import { LIGHT_TYPE_TAG } from '@/lighting/model'
import { sampleLevel } from './dof'
import type { Vec2Node, Vec3Node } from './nodes'

export function motionUniforms() {
  return {
    start: uniform(new THREE.Vector3(0, 1, 0)),
    end: uniform(new THREE.Vector3(0, 1, 0)),
    scale: uniform(new THREE.Vector3(1, 0, 0)),
    focal: uniform(1),
    path: uniform(0),
    amount: uniform(0),
    alignment: uniform(0),
    softness: uniform(0.3),
  }
}

type Motion = ReturnType<typeof motionUniforms>

export function applyMotion(m: Motion, params: BackgroundRelightParams | null) {
  const source = params?.sun
  m.amount.value = 0
  m.alignment.value = source?.alignment ?? 0
  if (!source || !params || params.mode !== 'replace' || source.index < 0) return
  const { a, b, far } = params.depthScale
  m.start.value.set(...source.original)
  m.end.value.set(...source.current)
  m.softness.value = params.baseLights.find((l) => l.typeTag === LIGHT_TYPE_TAG.directional)?.params[0] ?? 0.3
  m.focal.value = params.focal
  m.scale.value.set(a, b, 1 / far)
  // 单张照片无法观测画外遮挡物距离，用画幅中景深度的一部分作为先验。
  m.path.value = params.parallax * 0.28 / Math.max(a * 0.5 + b, 1 / far)
  m.amount.value = params.parallax > 0 && params.recovery > 0 ? source.projection * Math.min(1, params.shadow / 0.8) : 0
}

interface SourceMaps {
  motion: Motion
  projection: THREE.TextureNode
}

function receiverNormal(packed: Vec2Node) {
  const xy = packed.mul(2).sub(1)
  const nz = abs(xy.x).add(abs(xy.y)).oneMinus()
  return normalize(vec3(xy.add(sign(xy).mul(min(nz, 0))), nz))
}

/** 返回重投影可见率、入射余弦变化倍率、有效权重。 */
export function projectedSun(maps: SourceMaps, aux: THREE.TextureNode, p: Vec3Node, target: Vec2Node, size: Vec2Node) {
  return Fn(() => {
    const result = vec3(1, 1, 0).toVar()
    const m = maps.motion
    If(m.amount.greaterThan(0.001), () => {
      const receiver = sampleLevel(maps.projection, target)
      const n = receiverNormal(receiver.ba)
      const before = dot(n, m.start)
      const after = dot(n, m.end)
      const ratio = max(before, 0.08).div(max(after, 0.08))
      const q = p.add(m.end.mul(ratio).sub(m.start).mul(m.path))
      const z = max(q.z.negate(), 0.001)
      const uv = q.xy.mul(vec2(1, -1)).mul(m.focal.div(z)).div(size).add(0.5)
      const border = min(uv, uv.oneMinus())
      const source = sampleLevel(aux, uv)
      const proj = sampleLevel(maps.projection, uv)
      const iz = max(source.r.mul(m.scale.x).add(m.scale.y), m.scale.z)
      const plane = smoothstep(0.026, 0.11, abs(z.mul(iz).sub(1))).oneMinus()
      const dn = proj.ba.sub(receiver.ba)
      const samePlane = smoothstep(0.002, 0.035, dot(dn, dn)).oneMinus()
      // 超出视野或落在另一受光面时，沿同一位移方向退回局部低频可见度。
      // 全部查找都只使用照明图，不会把木纹、窗框或前景物体拉长。
      const delta = uv.sub(target)
      const anchor = sampleLevel(maps.projection, target, 3)
      const fallback = (t: number, lod: number, base: typeof proj.r) => {
        const q = target.add(delta.mul(t))
        const edge = min(q, q.oneMinus())
        const other = sampleLevel(maps.projection, q, lod)
        const dn = other.ba.sub(receiver.ba)
        const valid = smoothstep(0.002, 0.045, dot(dn, dn)).oneMinus().mul(smoothstep(0, 0.04, min(edge.x, edge.y)))
        return mix(base, other.r, valid)
      }
      const coarse = fallback(0.58, 2.6, fallback(0.22, 3, anchor.r))
      const support = plane.mul(source.g.oneMinus()).mul(smoothstep(0.03, 0.89, proj.g)).mul(samePlane)
        .mul(smoothstep(0, 0.045, min(border.x, border.y)))
      const visible = mix(coarse, proj.r, support)
      const trust = m.amount.mul(smoothstep(0.10, 0.29, min(before, after)))
        .mul(smoothstep(0.075, 0.215, length(delta)).oneMinus())
      const cosine = after.add(m.softness).div(max(before.add(m.softness), 0.05)).clamp(0.22, 1.8)
      result.assign(vec3(visible, cosine, trust))
    })
    return result
  })()
}
