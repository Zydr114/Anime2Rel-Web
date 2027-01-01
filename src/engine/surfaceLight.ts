/**
 * 背景 → 立绘的低频光传输。每帧只在人物包围盒内算一个小网格，四个相邻图块分别
 * 存可见背景辐亮度的零阶、三个一阶方向矩。RGB 存入射颜色，A 存占据的立体角。
 * 输入为本帧背景着色后的线性图，早于立绘投影和角色 → 场景反射，因而没有循环读写。
 */
import * as THREE from 'three/webgpu'
import {
  abs, cos, dot, float, floor, Fn, If, int, log2, Loop, max, min, normalize, pow, screenUV,
  select, sin, smoothstep, sqrt, textureSize, uniform, vec2, vec3, vec4,
} from 'three/tsl'
import type { FusionParams } from '@/fusion/params'
import { sampleLevel } from './dof'
import { material, type Vec2Node, type Vec3Node } from './nodes'

const COLUMNS = 9
const ROWS = 13
const SAMPLES = 80
export const SURFACE_GRID = { width: COLUMNS * 4, height: ROWS }

export function surfaceUniforms() {
  return {
    /** 文档像素中的矩形原点和尺寸。 */
    bounds: uniform(new THREE.Vector4(0, 0, 1, 1)),
    /** 焦距、立绘轴向距离。 */
    camera: uniform(new THREE.Vector2(1, 1)),
    scale: uniform(new THREE.Vector3(1, 0, 0)),
    strength: uniform(0),
  }
}

type Uniforms = ReturnType<typeof surfaceUniforms>

export function applySurfaceLight(u: Uniforms, params: FusionParams['surfaceLight']) {
  u.strength.value = params?.strength ?? 0
  if (!params) return
  const { bounds, depth, focal, scale } = params
  u.bounds.value.set(...bounds)
  u.camera.value.set(focal, depth)
  u.scale.value.set(scale.a, scale.b, 1 / scale.far)
}

/** 文档空间圆盘上的等角螺旋，近人物的样本更密。用投影像素面积反求光源立体角。 */
export function createSurfacePass(
  u: Uniforms, size: Vec2Node, color: THREE.TextureNode, depth: { aux: THREE.TextureNode; normal: THREE.TextureNode },
) {
  return material(Fn(() => {
    const block = screenUV.x.mul(4)
    const moment = floor(block).toVar()
    const pixel = vec2(block.sub(moment), screenUV.y).mul(u.bounds.zw).add(u.bounds.xy)
    const focal = max(u.camera.x, 1)
    const ray = (xy: Vec2Node) => vec3(xy.sub(size.mul(0.5)).mul(vec2(1, -1)).div(focal), -1)
    const origin = ray(pixel).mul(u.camera.y).toVar()
    const invDepth = (d: THREE.Node<'float'>) => max(d.mul(u.scale.x).add(u.scale.y), max(u.scale.z, 1e-5))
    const radius = max(u.bounds.z, u.bounds.w).mul(0.93).toVar()
    const reach = radius.mul(u.camera.y).div(focal)
    const resolution = vec2(textureSize(color, int(0)) as unknown as THREE.Node<'ivec2'>)
    const density = resolution.x.div(size.x)
    const sum = vec4(0).toVar()
    Loop(SAMPLES, ({ i }) => {
      const f = float(i).add(0.5).div(SAMPLES)
      const a = float(i).mul(2.39996323)
      const r = radius.mul(pow(f, 1.32))
      const sample = pixel.add(vec2(cos(a), sin(a)).mul(r))
      const uv = sample.div(size)
      const border = min(uv, uv.oneMinus())
      const meta = sampleLevel(depth.aux, uv)
      const n0 = sampleLevel(depth.normal, uv)
      const valid = smoothstep(0, 0.025, min(border.x, border.y)).mul(meta.g.oneMinus()).mul(smoothstep(0.08, 0.6, n0.a))
      const n = normalize(n0.rgb.mul(2).sub(1).add(vec3(0, 0, 1e-6)))
      const z = float(1).div(invDepth(meta.r))
      const q = ray(sample).mul(z)
      const delta = q.sub(origin)
      const d2 = max(dot(delta, delta), 1e-8)
      const dir = delta.div(sqrt(d2))
      const facing = max(dot(n, dir.negate()), 0)
      const projected = max(abs(dot(n, normalize(q))), 0.14)
      const area = radius.mul(radius).mul(2.64 / SAMPLES).mul(pow(f, 1.64))
      const patch = area.mul(z).mul(z).div(focal.mul(focal).mul(projected))
      // 两点间若另有可见表面，扣去被隔断的交换。接近平面的交点留出深度容差。
      const mid = origin.add(q).mul(0.5)
      const testUV = mid.xy.mul(vec2(1, -1)).mul(focal.div(max(mid.z.negate(), 1e-4))).div(size).add(0.5)
      const midDepth = invDepth(sampleLevel(depth.aux, testUV).r)
      const clear = smoothstep(1.035, 1.14, mid.z.negate().mul(midDepth)).oneMinus()
      const range = reach.mul(reach)
      const near = range.div(range.add(d2))
      const omega = patch.div(d2.add(patch)).mul(facing).mul(valid).mul(clear).mul(near)
      const axis = select(moment.lessThan(0.5), float(1),
        select(moment.lessThan(1.5), dir.x, select(moment.lessThan(2.5), dir.y, dir.z)))
      const lod = log2(max(sqrt(area).mul(density).mul(0.54), 1))
      const light = sampleLevel(color, uv, lod).rgb
      sum.addAssign(vec4(light, 1).mul(omega).mul(axis))
    })
    return sum
  })())
}

/** 用截断余弦核的前两阶近似积分。可见表面取代相应立体角的天空，避免只加不减。 */
export function surfaceAmbient(u: Uniforms, map: THREE.TextureNode, pixel: Vec2Node, n: Vec3Node, ambient: Vec3Node) {
  return Fn(() => {
    const out = ambient.toVar()
    If(u.strength.greaterThan(0.001), () => {
      const edge = vec2(0.5 / COLUMNS, 0.5 / ROWS)
      const pos = pixel.sub(u.bounds.xy).div(max(u.bounds.zw, vec2(1))).clamp(edge, edge.oneMinus())
      const term = (k: number) => sampleLevel(map, vec2(pos.x.add(k).mul(0.25), pos.y))
      const base = term(0)
      const linear = term(1).mul(n.x).add(term(2).mul(n.y)).add(term(3).mul(n.z))
      const incident = max(base.mul(0.25).add(linear.mul(0.5)), vec4(0))
      const weight = u.strength.mul(min(1, float(0.76).div(max(incident.a, 1e-4))))
      const radiance = min(incident.rgb, vec3(incident.a))
      out.assign(ambient.mul(incident.a.mul(weight).oneMinus()).add(radiance.mul(weight)))
    })
    return out
  })()
}
