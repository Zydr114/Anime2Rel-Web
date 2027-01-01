/**
 * 站立阴影及角色对环境的影响。输出有符号线性差值（rgb），参数由 src/fusion/shadow.ts 换算。
 * 所有位置都在文档像素空间计算，预览和导出的分辨率不影响结果。
 *
 * 判断影子是否落在地面上、以及贴合表面的受影点，都用引导分辨率的平滑深度：边缘对齐的深度带着地面纹理的起伏，
 * 会让影子边缘出现斑点（M8.8d）。
 */
import * as THREE from 'three/webgpu'
import { Break, Fn, If, Loop, abs, cos, dot, float, int, length, log2, max, min, mix, normalize, select, sin, smoothstep, step, uniform, vec2, vec3, vec4 } from 'three/tsl'
import { CONTACT_OCCLUSION, MIN_SHADOW, type ShadowParams } from '@/fusion/shadow'
import { sampleLevel } from './dof'
import { applyInfluenceParams, createInfluenceUniforms, transferLight } from './influence'
import { applyTaggedLightUniforms, createTaggedLightUniforms, evalTaggedLight } from './lightEval'
import { material, type FloatNode, type Vec2Node, type Vec3Node, type Vec4Node } from './nodes'
import type { Placement } from './passes'
import { shadowLookup, type ShadowMapUniforms } from './shadowMap'
import { sampleSunMap, type SunMapSampling } from './sunMap'

/** 贴合表面：受影点的深度与地面平面的相对偏差在这个范围内从平面过渡到深度 */
const SNAP = [0.08, 0.25] as const
/** 贴合表面的偏移（相对人物高度）：受影点要比遮挡点离光源远出这么多才算被挡 */
const SURFACE_BIAS = 0.004

export function createShadowUniforms() {
  return {
    /** 0 时合成不使用阴影（阴影关闭、前后对比、法线视图） */
    enabled: uniform(0),
    ground: uniform(new THREE.Vector2()),
    groundZ: uniform(1),
    hasDepth: uniform(0),
    /** 深度校准 1/z = a·d + b 的 a、b 与最远距离的倒数 */
    depthScale: uniform(new THREE.Vector3(1, 0, 0)),
    focal: uniform(1),
    normal: uniform(new THREE.Vector3(0, 1, 0)),
    contactStrength: uniform(0),
    contactCenter: uniform(new THREE.Vector2()),
    contactDir: uniform(new THREE.Vector2(1, 0)),
    contactAxes: uniform(new THREE.Vector2(1, 1)),
    /** xy 第二只脚的中心，zw 为半轴，z=0 时跳过。 */
    contactSecond: uniform(new THREE.Vector4(0, 0, 0, 0)),
    contactSoftness: uniform(0.5),
    traceScale: uniform(0),
    contactTint: uniform(new THREE.Vector3(1, 1, 1)),
    castStrength: uniform(0),
    along: uniform(new THREE.Vector3(0, 0, -1)),
    lateral: uniform(new THREE.Vector3(1, 0, 0)),
    tanElevation: uniform(1),
    castBlur: uniform(0.03),
    castTint: uniform(new THREE.Vector3(1, 1, 1)),
    caster: createTaggedLightUniforms(),
    rest: uniform(new THREE.Vector3()),
    /** 0 平面，1 贴合表面 */
    surface: uniform(0),
    influence: createInfluenceUniforms(),
  }
}

export type ShadowUniforms = ReturnType<typeof createShadowUniforms>

/**
 * @param character 立绘纹理（立绘 UV，带 mipmap），投影按离脚的高度选用 mip 做半影模糊
 * @param background 背景的平滑深度（引导分辨率的归一化逆深度）、天空遮罩与法线（rgb 编码）：
 *   平面方式的阴影只落在与地面平面深度一致、不是天空的地方；贴合表面落在任何可见的表面上
 * @param map 阴影贴图与它的参数（贴合表面）
 */
export function createShadowPass(
  u: ShadowUniforms,
  placement: Placement,
  character: THREE.TextureNode,
  background: {
    aux: THREE.TextureNode; sky: FloatNode; normal: Vec4Node; color: THREE.TextureNode; photo?: THREE.TextureNode
    puddle?: Vec2Node; hasPuddles?: FloatNode
  },
  map: { uniforms: ShadowMapUniforms; texture: THREE.TextureNode },
  radiance: THREE.TextureNode,
  /** 原光方向有效且有照片证据时，按同一区域的明暗比修正直射光透过率。 */
  photoTint?: (fallback: Vec3Node, position: Vec3Node) => Vec3Node,
  sunMap?: SunMapSampling,
) {
  const pu = placement.uniforms
  const p = placement.p

  // 双脚各自软化，再合并覆盖率。相交处只应用一次阴影颜色。
  const ellipses = Fn(() => {
    const falloff = (center: Vec2Node, axes: Vec2Node) => {
      const d = p.sub(center)
      const r = length(vec2(dot(d, u.contactDir), dot(d, vec2(u.contactDir.y.negate(), u.contactDir.x))).div(axes))
      return smoothstep(float(1).sub(mix(0.25, 1, u.contactSoftness)), 1, r)
    }
    const visible = falloff(u.contactCenter, u.contactAxes).toVar()
    If(u.contactSecond.z.greaterThan(0), () => {
      visible.mulAssign(falloff(u.contactSecond.xy, u.contactSecond.zw))
    })
    return float(1).sub(visible)
  })()

  // 当前像素的视线与地面平面的交点（沿光轴的距离 t，单位与 groundZ 一致）
  const half = pu.docSize.mul(0.5)
  const ray = vec3(p.x.sub(half.x).div(u.focal), half.y.sub(p.y).div(u.focal), -1)
  const g3 = vec3(u.ground.x.sub(half.x).div(u.focal).mul(u.groundZ), half.y.sub(u.ground.y).div(u.focal).mul(u.groundZ), u.groundZ.negate())
  const denom = dot(u.normal, ray)
  const t = dot(u.normal, g3).div(min(denom, -1e-5))
  const hit = step(denom, -1e-5).mul(step(0, t))

  // 交点相对接地点：沿背离光源方向的距离换算为立绘上的高度，横向距离保持不变
  const delta = ray.mul(t).sub(g3)
  const unit = u.focal.div(u.groundZ)
  const height = dot(delta, u.along).mul(u.tanElevation).mul(unit)
  const side = dot(delta, u.lateral).mul(unit)
  const c = cos(pu.charRotation)
  const s = sin(pu.charRotation)
  const onCharacter = u.ground.add(vec2(c, s).mul(side)).add(vec2(s, c.negate()).mul(height))
  const uv = placement.toCharUV(onCharacter)
  const insideUV = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1))
  const blur = height.mul(u.castBlur)
  const lod = log2(max(blur.div(pu.charScale), 1))
  const planeCast = sampleLevel(character, uv, lod).a.mul(insideUV).mul(step(0, height))

  const inverse = background.aux.r.mul(u.depthScale.x).add(u.depthScale.y)
  const zBackground = float(1).div(max(inverse, max(u.depthScale.z, 1e-6)))
  const deviation = abs(zBackground.sub(t)).div(max(t, 1e-4))
  const notSky = float(1).sub(background.sky)
  const surface = normalize(background.normal.rgb.mul(2).sub(1).add(vec3(0, 0, 1e-5)))
  const conf = smoothstep(0.02, 0.42, background.normal.a)
  const upward = smoothstep(0.45, 0.85, dot(surface, u.normal))
  const measured = smoothstep(0.2, 0.45, deviation).oneMinus().mul(notSky).mul(mix(1, upward, conf))
  const valid = hit.mul(mix(1, measured, u.hasDepth))

  // 贴合表面：与地面平面一致的地方直接取视线与平面的交点，偏差大的地方取深度重建的位置；法线随之从地面法线过渡到背景法线
  const mu = map.uniforms
  const vertical = abs(dot(ray.mul(zBackground).sub(g3), u.normal)).div(max(mu.height, 1e-4))
  const snap = smoothstep(SNAP[0], SNAP[1], deviation).oneMinus().mul(smoothstep(0.045, 0.18, vertical).oneMinus())
  const floor = valid.mul(mix(1, snap, u.hasDepth))
  const x = ray.mul(mix(zBackground, t, floor))
  const n = normalize(mix(surface, u.normal, floor))
  const toLight = select(mu.projection.greaterThan(0.5), normalize(mu.light.sub(x)), mu.forward.negate())
  // 背朝主光源的表面本来没有直射光，不再加深。
  const facing = smoothstep(0, 0.15, dot(n, toLight))
  // far 是深度分位数，不是几何裁剪面。贴近分位数的真实远墙仍能接到地面
  // 折上来的影子，反深度明显低于此范围时才逐渐退出。天空另由遮罩排除。
  const near = smoothstep(0.9, 0.995, inverse.div(max(u.depthScale.z, 1e-6)))
  const cast = Fn(() => {
    const result = float(0).toVar()
    If(u.castStrength.greaterThan(0), () => {
      If(u.surface.greaterThan(0.5), () => {
        const visible = facing.mul(notSky).mul(near)
        If(visible.greaterThan(0), () => {
          result.assign(shadowLookup(mu, map.texture, x, mu.height.mul(SURFACE_BIAS), true).mul(visible))
        })
      }).Else(() => { result.assign(planeCast.mul(valid)) })
    })
    return result.mul(u.castStrength)
  })()

  const contact = Fn(() => {
    const result = ellipses.toVar()
    If(u.traceScale.greaterThan(0).and(u.contactStrength.greaterThan(0)), () => {
      // 透视下，同一只鞋的脚尖和后跟通常不在同一行。沿地平线的法向找局部下轮廓，
      // 搜索高度由俯视角和支撑区限定，悬起的腿不应在脚下投第二块接触阴影。
      const scale = max(1, mu.height.mul(unit))
      const up = vec2(u.contactDir.y, u.contactDir.x.negate())
      const view = abs(dot(u.normal, normalize(g3))).clamp(0.08, 0.65)
      const width = max(1.25, scale.mul(view).mul(mix(0.022, 0.072, u.contactSoftness)).mul(u.traceScale))
      const reach = max(0.8, scale.mul(view.mul(0.055).add(0.009)))
      const support = (center: Vec2Node, radius: FloatNode) => {
        const dx = abs(dot(p.sub(center), u.contactDir))
        const halfWidth = radius.div(u.traceScale)
        return smoothstep(halfWidth, halfWidth.add(scale.mul(0.045)), dx).oneMinus()
      }
      const a = support(u.contactCenter, u.contactAxes.x)
      const b = support(u.contactSecond.xy, u.contactSecond.z).mul(step(1e-4, u.contactSecond.z))
      const primary = dot(u.contactCenter.sub(u.ground), up)
      const secondary = dot(u.contactSecond.xy.sub(u.ground), up)
      const shift = primary.mul(a).add(secondary.mul(b)).div(max(a.add(b), 1))
      const foot = max(a, b)
      const lift = dot(p.sub(u.ground), up).sub(shift)
      const touches = lift.greaterThan(width.negate().sub(1)).and(lift.lessThan(reach.add(width)))
      result.mulAssign(0.69)
      If(touches.and(floor.greaterThan(0.001)), () => {
        const base = p.sub(up.mul(lift))
        const stepHeight = reach.div(6)
        const lod = log2(max(1, stepHeight.mul(1.5).div(pu.charScale)))
        const coverage = float(0).toVar()
        const bottom = float(0).toVar()
        Loop(7, ({ i }) => {
          const y = float(i).mul(stepHeight)
          const uv = placement.toCharUV(base.add(up.mul(y)))
          const edge = min(min(uv.x, uv.y), min(uv.x.oneMinus(), uv.y.oneMinus()))
          const alpha = sampleLevel(character, uv, lod).a.mul(step(0, edge))
          // 按覆盖率增量插值边界，避免逐行步进的锯齿，也保留指尖等细小轮廓。
          const next = max(coverage, alpha)
          bottom.addAssign(y.mul(next.sub(coverage)))
          coverage.assign(next)
          If(coverage.greaterThan(0.99), () => { Break() })
        })
        const contour = bottom.div(max(coverage, 1e-4)).sub(stepHeight.mul(0.55))
        const raised = smoothstep(reach.mul(0.22), reach, contour)
        const local = contour.mul(raised.mul(0.25).oneMinus())
        const certainty = raised.mul(foot.mul(0.3).oneMinus()).oneMinus()
        const near = smoothstep(0, width, abs(lift.sub(local))).oneMinus()
        result.assign(max(result, coverage.mul(near).mul(certainty).mul(floor)))
      })
    })
    return result.mul(u.contactStrength).mul(valid)
  })()
  // 鞋底和身体挡住的是同一束直射光。两者重叠时只再衰减接触处的环境光。
  const directCast = Fn(() => {
    const remaining = cast.toVar()
    // 移动光源后，建筑投影中的地面只剩部分直射光。使用背景实际表面，
    // 以免地面吸附产生二次位移。保留脚底接触遮蔽和墙面的回光。
    if (sunMap) {
      If(sunMap.cast.x.greaterThan(0).and(sunMap.count.greaterThan(int(sunMap.cast.y))).and(cast.greaterThan(0)), () => {
        const blocked = sampleSunMap(sunMap, int(sunMap.cast.y), ray.mul(zBackground), surface)
        remaining.mulAssign(blocked.occlusion.mul(sunMap.cast.x).oneMinus())
      })
    }
    return remaining
  })()
  const fallback = Fn(() => {
    const tint = u.castTint.toVar()
    const local = u.caster.typeTag.greaterThan(0.5)
    const sloped = u.surface.greaterThan(0.5).and(floor.lessThan(0.999))
    If(local.or(sloped).and(directCast.greaterThan(0)), () => {
      // 斜墙掠射时不能扣去整束地面直射光。点光源照到远墙时只扣除实际抵达的能量，
      // 光锥之外的表面保留原亮度。照片中可测的局部透过率随后优先于模型值。
      const ev = evalTaggedLight(u.caster, x, n, normalize(ray.negate()))
      const cosine = max(dot(n, ev.dir), 0)
      const softness = u.caster.params.x.mul(floor)
      const lambert = cosine.add(softness).div(softness.add(1))
      const incoming = u.caster.color.mul(ev.atten).mul(lambert)
      const share = incoming.div(max(incoming.add(u.rest), vec3(1e-5)))
      tint.assign(max(share.oneMinus(), vec3(MIN_SHADOW)))
    })
    return tint
  })()
  // 天空倒影在相机路径上，不随脚下漫射直射光一起消失。
  const wet = background.puddle ?? vec2(0)
  const direct = mix(vec3(1), photoTint?.(fallback, ray.mul(zBackground)) ?? fallback, directCast.mul(wet.g.mul(0.87).oneMinus()))
  const mult = min(mix(vec3(1), u.contactTint, contact), direct.mul(contact.mul(CONTACT_OCCLUSION).oneMinus()))
  const base = background.color.rgb
  const influenced = transferLight(u, placement, radiance, {
    base, shaded: base.mul(mult), contact, ray, planeZ: t, point: x, normal: n, ground: g3, floor, conf, notSky,
    aux: background.aux, photo: background.photo,
    wet: wet.r, hasPuddles: background.hasPuddles ?? float(0),
  })
  return material(vec4(influenced.sub(base), 1))
}

export function applyShadowParams(u: ShadowUniforms, params: ShadowParams): void {
  u.ground.value.set(params.ground.x, params.ground.y)
  u.groundZ.value = params.groundZ
  u.hasDepth.value = params.hasDepth ? 1 : 0
  u.depthScale.value.set(params.depthScale.a, params.depthScale.b, 1 / params.depthScale.far)
  u.focal.value = params.focal
  u.normal.value.set(...params.normal)
  const { contact, cast } = params
  u.contactStrength.value = contact.strength
  u.contactCenter.value.set(contact.center.x, contact.center.y)
  u.contactDir.value.set(contact.dir.x, contact.dir.y)
  u.contactAxes.value.set(...contact.axes)
  const second = contact.secondary
  if (second) u.contactSecond.value.set(second.center.x, second.center.y, ...second.axes)
  else u.contactSecond.value.set(0, 0, 0, 0)
  u.contactSoftness.value = contact.softness
  u.traceScale.value = contact.traceScale
  u.contactTint.value.set(...contact.tint)
  u.castStrength.value = cast.strength
  u.along.value.set(...cast.along)
  u.lateral.value.set(...cast.lateral)
  u.tanElevation.value = cast.tanElevation
  u.castBlur.value = cast.blur
  u.castTint.value.set(...cast.tint)
  applyTaggedLightUniforms(u.caster, cast.light, 1)
  u.rest.value.set(...cast.rest)
  u.surface.value = params.mode === 'surface' && params.map ? 1 : 0
  applyInfluenceParams(u.influence, params.influence, params.figure.height)
}
