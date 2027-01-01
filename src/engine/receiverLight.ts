/** 由实拍接收面推到角色的可见度。太阳以外的灯不共享这条光路。 */
import * as THREE from 'three/webgpu'
import { abs, Break, dot, float, Fn, If, Loop, max, min, mix, smoothstep, sqrt, step, uniform, vec2, vec3, vec4 } from 'three/tsl'
import type { FusionParams } from '@/fusion/params'
import { sampleLevel } from './dof'
import type { FloatNode, Vec2Node, Vec3Node } from './nodes'
import type { SunTextures } from './sunField'
import { projectedSun } from './sunMotion'

export interface ReceiverMaps {
  field: SunTextures
  aux: THREE.TextureNode
  surface: THREE.TextureNode
}

export function receiverUniforms() {
  const vector = () => uniform(new THREE.Vector3())
  return {
    index: uniform(-1), weight: uniform(0), focal: uniform(1),
    point: vector(), up: vector(), direction: vector(), scale: vector(),
  }
}

type Uniforms = ReturnType<typeof receiverUniforms>

export function applyReceiver(u: Uniforms, params: FusionParams['measured']) {
  u.weight.value = params?.energy ?? 0
  u.index.value = params?.index ?? -1
  if (!params) return
  const { point, up, focal, depthScale: scale } = params.ground
  u.point.value.set(...point)
  u.direction.value.set(...params.direction)
  u.up.value.set(...up)
  u.focal.value = focal
  u.scale.value.set(scale.a, scale.b, 1 / scale.far)
}

/**
 * 光线经角色投到照片里的第一个接收面。有可靠支撑面时用解析交点，避免地板深度
 * 抖动使窗棂弯曲。墙比地板近时，沿 -L 搜索深度过零点，二分后以割线细化交点。
 * 令 r = t / (z + t·Lz)，投影坐标和逆深度都对 r 线性。过零后的相对深差
 * 仍然很大说明遇到了前景轮廓，两侧都没有真实交点，此时不采信这个方向。
 */
function findReceiver(maps: ReceiverMaps, u: Uniforms, p: Vec3Node, size: Vec2Node, nl: FloatNode) {
  const z = max(p.z.negate(), 1e-4)
  const dir = u.direction
  const k = vec2(u.focal, u.focal.negate()).div(size)
  const xy = p.xy.div(z)
  const origin = xy.mul(k).add(0.5)
  const slope = dir.xy.add(xy.mul(dir.z)).negate().mul(k)
  const sampleGap = (r: FloatNode) => {
    const depth = sampleLevel(maps.aux, origin.add(slope.mul(r))).r
    return z.mul(max(depth.mul(u.scale.x).add(u.scale.y), u.scale.z)).add(r.mul(dir.z)).sub(1)
  }
  const h = max(dot(p.sub(u.point), u.up), 0)
  const t = h.div(max(nl, 0.04))
  const ground = t.div(max(z.add(t.mul(dir.z)), z.mul(0.01)))
  const groundError = abs(sampleGap(ground)).div(max(ground.mul(dir.z).oneMinus(), 0.1))
  const r = ground.toVar()
  const confidence = smoothstep(0.03, 0.14, groundError).oneMinus().mul(smoothstep(0.07, 0.25, nl)).toVar()
  If(h.greaterThan(z.mul(0.014)), () => {
    const edge = mix(origin, vec2(1).sub(origin), step(vec2(0), slope))
    const clip = edge.div(max(abs(slope), vec2(1e-6)))
    const reach = min(ground.mul(1.2), float(1.45).div(max(float(1).add(dir.z.mul(1.45)), 0.1)))
    const range = min(reach, min(clip.x, clip.y)).toVar()
    const lo = float(0).toVar(), hi = float(0).toVar()
    Loop(14, ({ i }) => {
      const q = float(i).add(1).mul(range).div(14)
      If(sampleGap(q).greaterThanEqual(0), () => {
        hi.assign(q)
        Break()
      })
      lo.assign(q)
    })
    If(hi.greaterThan(lo), () => {
      Loop(4, () => {
        const q = lo.add(hi).mul(0.5).toVar()
        If(sampleGap(q).greaterThanEqual(0), () => { hi.assign(q) }).Else(() => { lo.assign(q) })
      })
      const a = sampleGap(lo)
      const b = sampleGap(hi)
      const q = mix(lo, hi, a.negate().div(max(b.sub(a), 1e-5)).clamp(0, 1))
      const error = abs(sampleGap(q))
      const trust = smoothstep(0.009, 0.055, error).oneMinus().mul(smoothstep(0.028, 0.13, b.sub(a)).oneMinus())
      const wall = smoothstep(0.006, 0.024, abs(ground.sub(q)))
      If(trust.greaterThan(0.01), () => {
        r.assign(mix(ground, q, wall))
        confidence.assign(mix(confidence, trust, wall))
      })
    })
  })
  const distance = z.mul(r).div(max(r.mul(dir.z).oneMinus(), 0.01))
  const hit = p.sub(dir.mul(distance))
  const uv = origin.add(slope.mul(r))
  const border = min(uv, uv.oneMinus())
  const weight = confidence.mul(smoothstep(0, 0.035, min(border.x, border.y)))
    .mul(smoothstep(0.68, 1.36, distance.div(z)).oneMinus())
  return { hit, uv, weight }
}

/** 照片里的明暗仅调制原来的太阳，额外补光和角色自影保持独立。 */
export function receiverLight(maps: ReceiverMaps, u: Uniforms, position: Vec3Node, size: Vec2Node, alpha: FloatNode) {
  return Fn(() => {
    const response = vec4(1).toVar()
    const p = position.toVar()
    const nl = dot(u.up, u.direction).toVar()
    If(u.weight.mul(maps.field.active).greaterThan(0.001).and(nl.greaterThan(0.02)).and(alpha.greaterThan(0)), () => {
      const { uv, hit, weight } = findReceiver(maps, u, p, size, nl)
      const quality = u.weight.mul(weight).mul(sampleLevel(maps.aux, uv).g.oneMinus())
      const center = sampleLevel(maps.field.beams, uv)
      const y = max(dot(center.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.04)
      const tint = center.rgb.div(y).clamp(0.55, 1.9)
      // 深树影中的漫射天光也被部分遮挡。使用同一对材质样本的透射率修正明度与冷暖。
      const shade = mix(vec3(1), tint, 0.64).mul(sqrt(y).mul(1.24).clamp(0.5, 1))
      const moved = projectedSun(maps.field, maps.aux, hit, uv, size)
      const stationary = center.a.mul(maps.field.motion.alignment)
      const shifted = moved.r.oneMinus().mul(sampleLevel(maps.field.gain, uv).a)
      const lost = mix(stationary, shifted, moved.b).mul(quality)
      response.assign(vec4(mix(vec3(1), shade, lost), float(1).sub(lost.mul(0.98))))
    })
    return response
  })()
}
