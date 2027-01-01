/**
 * 立绘 → 场景的一次间接光、环境遮蔽及非水体地面反射。在线性空间合成，按可见接收点积分。
 * 立绘辐亮度由 Engine 在完整的立绘纹理空间渲染一次，复用正常受光、自影、实景受影和颜色匹配。
 * 查询没有任何基于视口或导出分块的地址，画外的腿、伸出的手同样可以反射到画面内。
 */
import * as THREE from 'three/webgpu'
import { abs, Break, dot, exp, float, Fn, If, length, log2, Loop, max, min, mix, normalize, pow, saturate, smoothstep, sqrt, uniform, uniformArray, vec2, vec3 } from 'three/tsl'
import { MAX_PATCHES, type InfluenceParams } from '@/fusion/influence'
import { sampleLevel } from './dof'
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from './nodes'
import type { Placement } from './passes'
import type { ShadowUniforms } from './shadow'

export function createInfluenceUniforms() {
  const sole = () => ({ span: uniform(new THREE.Vector2()), depth: uniform(new THREE.Vector3()) })
  return {
    enabled: uniform(0),
    occlusion: uniform(0),
    bounce: uniform(0),
    reflection: uniform(0),
    roughness: uniform(0.35),
    ambientShare: uniform(1),
    illumination: uniform(1),
    incident: uniform(1),
    height: uniform(1),
    /** 完整立绘辐亮度图密度，纹素 / 米。 */
    density: uniform(1),
    /** 去掉辐亮度图透明边框后，立绘 UV 矩形所占比例。 */
    uvScale: uniform(new THREE.Vector2(1, 1)),
    soles: [sole(), sole()],
    count: uniform(0, 'int'),
    patches: uniformArray(Array.from({ length: MAX_PATCHES }, () => new THREE.Vector4()), 'vec4'),
  }
}

type InfluenceUniforms = ReturnType<typeof createInfluenceUniforms>

export function applyInfluenceParams(u: InfluenceUniforms, input: InfluenceParams | null, height: number): void {
  u.enabled.value = input ? 1 : 0
  if (!input) return
  u.height.value = Math.max(height, 1e-4)
  u.occlusion.value = input.occlusion
  u.bounce.value = input.bounce
  u.reflection.value = input.reflection
  u.roughness.value = input.roughness
  u.ambientShare.value = input.ambientShare
  u.illumination.value = input.illumination
  u.incident.value = input.incident
  u.soles.forEach(({ span, depth }, i) => {
    const arc = input.soles[i]
    span.value.set(arc?.center ?? 0, arc?.radius ?? 0)
    depth.value.set(...(arc?.depth ?? [0, 0, 0] as const))
  })
  u.count.value = input.patches.length
  const patches = u.patches.array as THREE.Vector4[]
  input.patches.forEach(({ center, radius2 }, i) => patches[i].set(...center, radius2))
}

interface Receiver {
  /** 背景调整后、加雾前的线性颜色，含投影的结果另传。 */
  base: Vec3Node
  shaded: Vec3Node
  contact: FloatNode
  ray: Vec3Node
  /** 视线与标定平面交点的深度、吸附到标定平面后的接收点。 */
  planeZ: FloatNode
  point: Vec3Node
  normal: Vec3Node
  ground: Vec3Node
  floor: FloatNode
  conf: FloatNode
  notSky: FloatNode
  aux: THREE.TextureNode
  photo?: THREE.TextureNode
  wet: FloatNode
  hasPuddles: FloatNode
}

const LUMA = vec3(0.2126, 0.7152, 0.0722)

/** 反射线在鞋底附近与局部支撑曲线相交，随高度平滑回到立绘平面。 */
function soleDepth(u: ShadowUniforms, p: Vec2Node) {
  const m = u.influence
  const h = max(m.height.mul(u.focal).div(u.groundZ), 1)
  const x = dot(p.sub(u.ground), u.contactDir)
  const y = dot(p.sub(u.ground), vec2(u.contactDir.y.negate(), u.contactDir.x)).div(h)
  const diffuse = smoothstep(-0.01, 0.225, y)
  const feather = mix(0.006, 0.18, smoothstep(-0.01, 0.1, y))
  const arc = ({ span, depth }: InfluenceUniforms['soles'][number]) => {
    const delta = x.sub(span.x)
    const dx = delta.div(max(span.y, 1)).clamp(-1, 1)
    const gap = abs(delta).sub(span.y).div(h)
    const curve = sqrt(dx.mul(dx).add(0.04)).sub(0.2)
    const z = depth.x.add(dx.mul(depth.y).add(curve.mul(depth.z)).mul(diffuse.oneMinus()).mul(0.92))
    return { gap, z: z.mul(smoothstep(0, feather, gap).oneMinus()) }
  }
  const a = arc(m.soles[0]), b = arc(m.soles[1])
  const seam = mix(0.002, 0.17, smoothstep(0, 0.14, y))
  const useB = smoothstep(0, 1, m.soles[1].span.y).mul(smoothstep(seam.negate(), seam, a.gap.sub(b.gap)))
  const fade = smoothstep(0.07, 0.31, y).oneMinus()
  return mix(a.z, b.z, useB).mul(fade)
}

/** 保留地砖缝、石粒等微对比。取原照片的小邻域，不让新投影和灯色被当成材质。
 * 亮度梯度只是微表面的弱证据，扰动始终限于反射锥内；完美镜面完全不扰动。 */
function floorDetail(placement: Placement, photo: THREE.TextureNode) {
  const tile = placement.tile
  const texel = vec2(1.5).div(placement.uniforms.docSize.mul(tile.uniforms.bgTexel))
  const tap = (x: number, y: number) => dot(sampleLevel(photo, tile.toBackground(tile.uv.add(texel.mul(vec2(x, y))))).rgb, LUMA)
  const center = tap(0, 0)
  const left = tap(-1, 0), right = tap(1, 0), above = tap(0, -1), below = tap(0, 1)
  const average = left.add(right).add(above).add(below).mul(0.25)
  const scale = float(1).div(center.add(average).add(0.04))
  const residual = min(abs(center.sub(average)).mul(scale), 0.35)
  const slope = vec2(right.sub(left), below.sub(above)).mul(scale).clamp(-0.35, 0.35)
  return { residual, slope }
}

export function transferLight(
  u: ShadowUniforms,
  placement: Placement,
  radiance: THREE.TextureNode,
  r: Receiver,
): Vec3Node {
  const m = u.influence
  const half = placement.uniforms.docSize.mul(0.5)
  const project = (x: Vec3Node) => half.add(x.xy.mul(vec2(1, -1)).mul(u.focal).div(max(x.z.negate(), 1e-4)))
  const sample = (p: Vec2Node, level: FloatNode) => {
    const uv = placement.toCharUV(p).sub(0.5).mul(m.uvScale).add(0.5)
    const edge = min(min(uv.x, uv.y), min(uv.x.oneMinus(), uv.y.oneMinus()))
    return sampleLevel(radiance, uv, level).mul(smoothstep(-0.002, 0.002, edge))
  }
  // 单层深度只提供第一处可见表面。远远位于光路前方的前景没有厚度证据，不能当作无限厚的墙。
  const blocked = (q: Vec3Node, spread: FloatNode) => {
    const uv = project(q).div(placement.uniforms.docSize)
    const edge = min(min(uv.x, uv.y), min(uv.x.oneMinus(), uv.y.oneMinus()))
    const sample = sampleLevel(r.aux, uv)
    const confidence = sample.g.oneMinus().mul(smoothstep(0, 0.01, edge))
    const inverse = sample.r.mul(u.depthScale.x).add(u.depthScale.y)
    const gap = q.z.negate().sub(float(1).div(max(inverse, max(u.depthScale.z, 1e-6))))
    const bias = max(q.z.mul(-0.0035), m.height.mul(0.009))
    const width = bias.add(spread)
    const near = smoothstep(bias, bias.add(width), gap)
    const far = smoothstep(m.height.mul(0.25), m.height.mul(0.55), gap).oneMinus()
    return near.mul(far).mul(confidence)
  }

  return Fn(() => {
    // 三条光路共用接收点。TSL 会在第一次用到中间表达式的分支内生成赋值，
    // 必须先求出地面权重，避免关闭投影或选用平面模式时镜面及回光读到零。
    const floor = r.floor.toVar()
    const p = r.point.toVar()
    const n = r.normal.toVar()
    const color = r.shaded.toVar()
    If(m.enabled.greaterThan(0.5).and(r.notSky.greaterThan(0.001)), () => {
      const { conf } = r
      const energy = smoothstep(0, 0.12, m.incident)
      // 只积分距离角色高度范围足够近的表面，远处平滑衰减，避免整张照片承担循环开销。
      const rel = p.sub(r.ground).div(m.height)
      const axis = u.normal.mul(saturate(dot(rel, u.normal)))
      const range = smoothstep(0.75, 1.35, length(rel.sub(axis))).oneMinus().mul(conf).mul(r.notSky)
      If(m.count.greaterThan(0).and(range.greaterThan(0.001)), () => {
        const coverage = float(0).toVar()
        const irradiance = vec3(0).toVar()
        Loop(m.count, ({ i }) => {
          const patch = m.patches.element(i) as unknown as Vec4Node
          const delta = patch.xyz.sub(p)
          const d2 = max(dot(delta, delta), 1e-8)
          const direction = delta.div(sqrt(d2))
          // 圆盘对接收半球的投影立体角 / π。用有限面积核限制近场奇异点。
          // 角色有体积，掠射时使用圆柱近似，避免纸片在正下方的投影面积为零。
          const facing = mix(0.52, 1, abs(direction.z))
          // 每个面片提供一条不同的路径。用中点的深度证据检测隔板，圆盘越大半影越宽。
          const visibility = blocked(mix(p, patch.xyz, 0.5), sqrt(patch.w).mul(0.8)).oneMinus()
          const weight = patch.w.div(d2.add(patch.w)).mul(max(dot(n, direction), 0)).mul(facing).mul(visibility)
          coverage.addAssign(weight)
          If(m.bounce.greaterThan(0).and(weight.greaterThan(1e-5)), () => {
            const lod = log2(max(sqrt(patch.w).mul(m.density).mul(1.55), 1))
            const source = sample(project(patch.xyz), lod)
            const outgoing = min(source.rgb.div(max(source.a, 0.15)), vec3(1.5))
            // 角色着色允许曝光补偿和美术提亮，二次漫反射不能复制这部分增益。
            const albedoLimit = min(1, m.incident.mul(0.88).div(max(dot(outgoing, LUMA), 1e-4)))
            irradiance.addAssign(outgoing.mul(weight).mul(albedoLimit))
          })
        })
        // 相互遮挡的面片在近处会重叠。对总立体角做饱和映射，并以相同比例归一化反射能量。
        const omega = exp(coverage.negate()).oneMinus()
        const normalization = omega.div(max(coverage, 1e-5))
        const lit = max(dot(r.base, LUMA), 1e-4)
        const directShadow = saturate(dot(r.shaded, LUMA).div(lit)).oneMinus()
        const ambient = mix(m.ambientShare, 1, directShadow)
        const loss = exp(coverage.mul(-1.65)).oneMinus().mul(m.occlusion).mul(range).mul(mix(0.32, 1, ambient))
        // 用当前受光颜色近似接收材质的反照率，黑材质保留纹理。关掉全部光源时不凭空产生色溢。
        const reflectance = min(r.base.div(max(m.illumination.add(0.06), 0.14)), vec3(0.9))
        const free = r.contact.mul(0.85).oneMinus()
        const bounce = irradiance.mul(normalization).mul(reflectance).mul(m.bounce).mul(energy).mul(range).mul(free)
        color.assign(mix(color, color.mul(loss.oneMinus()).add(bounce), r.wet.mul(0.72).oneMinus()))
      })

      If(m.reflection.greaterThan(0).and(floor.greaterThan(0.001)), () => {
        // 从地面交点沿镜面反射射线追到立绘平面。按射程和粗糙度计算锥足迹，鞋底紧贴倒影。
        const reflected = r.ray.sub(u.normal.mul(dot(r.ray, u.normal).mul(2)))
        const travel = u.groundZ.add(soleDepth(u, placement.p)).sub(r.planeZ).div(max(reflected.z.negate(), 1e-4))
        If(travel.greaterThanEqual(0).and(reflected.z.lessThan(-1e-4)), () => {
          const origin = r.ray.mul(r.planeZ)
          const intersection = origin.add(reflected.mul(travel))
          const doc = project(intersection)
          const path = travel.mul(length(reflected))
          const cos = saturate(dot(normalize(r.ray).negate(), u.normal))
          // 掠射时微表面法线的扰动在竖直方向上更明显。用 mip 覆盖短轴，
          // 沿投影到立绘平面的法线方向积分长轴，避免人物倒影糊成一块色斑。
          const spread = path.mul(m.roughness.mul(m.roughness)).mul(0.13)
          const detail = r.photo ? floorDetail(placement, r.photo) : null
          const grain = detail ? detail.residual.mul(smoothstep(0, 0.16, m.roughness)) : float(0)
          const cone = spread.mul(grain.mul(0.65).add(1))
          const texelScale = u.focal.div(u.groundZ)
          const displacement = min(spread.mul(0.7), m.height.mul(0.007)).mul(texelScale)
          const center = detail ? doc.add(detail.slope.mul(displacement)) : doc
          const short = mix(0.39, 1, cos)
          const lod = log2(max(cone.mul(m.density).mul(short), 1))
          const axis = u.normal.xy.sub(reflected.xy.mul(u.normal.z.div(reflected.z)))
          const offset = axis.mul(vec2(1, -1)).mul(cone).mul(texelScale).mul(0.56)
          const mirror = sample(center, lod).mul(0.5)
            .add(sample(center.add(offset), lod).mul(0.25)).add(sample(center.sub(offset), lod).mul(0.25))
          If(mirror.a.greaterThan(1e-4), () => {
            const obstruction = float(0).toVar()
            Loop(7, ({ i }) => {
              const f = float(i).add(1).div(8)
              const q = mix(origin, intersection, f)
              const hit = blocked(q, cone.mul(f))
              obstruction.assign(max(obstruction, hit))
              If(obstruction.greaterThan(0.995), () => { Break() })
            })
            // 光滑表面掠射时镜面比例增大，预乘 alpha 同时扣除被挡住的环境反射。
            const f0 = mix(0.04, 0.44, m.reflection.mul(m.reflection))
            const fresnel = mix(f0, 1, pow(cos.oneMinus(), 5))
            // 已有清晰倒影时，挡住的天空也要从原图中扣除。普通地面只增加菲涅耳项。
            const pool = smoothstep(0.075, 0.76, r.wet).mul(max(fresnel, m.reflection.mul(0.92)))
            const strength = mix(fresnel, pool, r.hasPuddles).mul(m.reflection).mul(floor).mul(conf).mul(mix(1, 0.56, m.roughness))
              .mul(obstruction.oneMinus()).mul(grain.mul(0.55).oneMinus())
            color.assign(color.mul(mirror.a.mul(strength).oneMinus()).add(mirror.rgb.mul(strength).mul(energy)))
          })
        })
      })
    })
    return color
  })()
}
