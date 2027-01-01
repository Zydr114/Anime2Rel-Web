/**
 * 投影的阴影贴图（docs/Plan.md M8.8d）的 TSL 实现，几何与参数见 src/fusion/shadowMap.ts、src/fusion/shadow.ts。
 *
 * 生成：每个纹素沿光线穿过立绘占据体积的包围盒，等间隔步进；每一步投影回文档像素、换算到立绘纹理坐标，
 * 判断是否在正面之后、身体厚度之内。身体从正面沿水平方向（与地面平行、背离相机）向后延伸，像一块立着的厚板：
 * 若沿视线延伸，画面下部向下倾斜的视线会让背面贴到脚后的地面上，脚后也有影子。
 * 厚度从地面向上逐渐增加（脚边 FEET、膝盖高度 LEGS 以上为设定值）：小腿和脚比躯干薄，等厚的板在脚后的地面上露出一块占地。
 * 立绘的 alpha 取与步长相当的 mip 级别，细的部分变淡而不会漏判。
 * 纹素记录覆盖率 C 与第一次被挡处沿光线的距离 s，存为 (C, C·s)，生成 mipmap 后按受影点到遮挡点的距离选取级别做半影。
 * 贴图只依赖立绘、摆放和主光源，与渲染目标无关：预览、整幅导出、分块导出用同一张。
 */
import * as THREE from 'three/webgpu'
import { Break, Fn, If, Loop, abs, dot, float, floor, fract, length, log2, max, min, normalize, screenUV, select, smoothstep, step, uniform, vec2, vec3, vec4 } from 'three/tsl'
import type { ShadowParams } from '@/fusion/shadow'
import { sampleLevel } from './dof'
import { material, type FloatNode, type Vec3Node, type Vec4Node } from './nodes'
import type { Placement } from './passes'

type TextureNode = THREE.TextureNode
type Vec2Node = THREE.Node<'vec2'>

/** 每个纹素沿光线的步数 */
export const SHADOW_MAP_STEPS = 64
/** 估计遮挡距离时所用 mip 级别的纹素大小（相对人物高度） */
const COARSE = 0.03
/** 身体厚度达到设定值的高度、脚边的厚度（相对人物高度） */
const LEGS = 0.25
const FEET = 0.03

export function createShadowMapUniforms() {
  const v3 = () => uniform(new THREE.Vector3())
  return {
    /** 投影模式枚举：0 = ortho（正交），1 = perspective（透视） */
    projection: uniform(0),
    /** 聚光灯外锥角余弦；非聚光灯为 -1（不裁剪） */
    coneCos: uniform(-1),
    /** 聚光灯真实照射方向（仅用于光锥裁剪，与可能回退的投影轴 forward 解耦） */
    coneDir: uniform(new THREE.Vector3(0, 0, -1)),
    light: v3(),
    e1: uniform(new THREE.Vector3(1, 0, 0)),
    e2: uniform(new THREE.Vector3(0, 1, 0)),
    forward: uniform(new THREE.Vector3(0, 0, -1)),
    rect: uniform(new THREE.Vector4(0, 0, 1, 1)),
    range: uniform(new THREE.Vector2(0, 1)),
    boxMin: v3(),
    boxMax: v3(),
    planeZ: uniform(1),
    relief: uniform(0),
    reference: uniform(0.5),
    body: uniform(0.25),
    height: uniform(1.6),
    focal: uniform(1),
    /** 贴图边长（纹素） */
    size: uniform(1),
    /** 单位遮挡距离的半影半径（ShadowMapInfo.penumbra） */
    softness: uniform(0.1),
    /** 立绘自身的投影强度；没有贴图时为 0 */
    self: uniform(0),
    /** 主光源在重光照光源中的序号，−1 为没有 */
    lightIndex: uniform(-1),
    /** 地面法线（相机空间）：身体沿与它垂直的方向向后延伸 */
    up: uniform(new THREE.Vector3(0, 1, 0)),
    /** 地面平面 dot(x, up) = floor：身体厚度按离地高度变化 */
    floor: uniform(0),
    /** 竖直投影体的深度变化率，见 uprightCorners。 */
    tilt: uniform(0),
  }
}

export type ShadowMapUniforms = ReturnType<typeof createShadowMapUniforms>

/** 立绘纹理坐标处的起伏 r：与立绘深度相同的计算，sample 为该处立绘的采样结果（引导图） */
export type ReliefAt = (uv: Vec2Node, sample: Vec4Node) => FloatNode

/**
 * 生成阴影贴图的材质，渲染到边长为 size 的正方形目标上（带 mipmap）。
 * @param character 立绘纹理（立绘纹理坐标，带 mipmap）
 */
export function createShadowMapPass(u: ShadowMapUniforms, placement: Placement, character: TextureNode, reliefAt: ReliefAt) {
  const pu = placement.uniforms
  const node = Fn(() => {
    const a = u.rect.x.add(screenUV.x.mul(u.rect.z))
    const b = u.rect.y.add(screenUV.y.mul(u.rect.w))
    const lateral = u.e1.mul(a).add(u.e2.mul(b))
    const isPerspective = u.projection.greaterThan(0.5)
    const origin = select(isPerspective, u.light, lateral)
    const dir = select(isPerspective, normalize(u.forward.add(lateral)), u.forward)

    // 光线与包围盒的交段；正交投影的起点在 s = 0 的平面上，参数 t 就是 s
    const nonZero = (v: FloatNode) => select(abs(v).lessThan(1e-6), float(1e-6), v)
    const safe = vec3(nonZero(dir.x), nonZero(dir.y), nonZero(dir.z))
    const ta = u.boxMin.sub(origin).div(safe)
    const tb = u.boxMax.sub(origin).div(safe)
    const near = min(ta, tb)
    const far = max(ta, tb)
    const t0 = max(max(near.x, near.y), max(near.z, select(isPerspective, float(0), float(-1e9))))
    const t1 = min(min(far.x, far.y), far.z)
    const stepLen = max(t1.sub(t0), 0).div(SHADOW_MAP_STEPS)
    // 相邻的 2×2 条光线分摊四个步进相位。固定在光源贴图上，分块和重复导出完全一致。
    const parity = fract(floor(screenUV.mul(u.size)).mul(0.5)).mul(2)
    const phase = fract(parity.x.mul(0.5).add(parity.y.mul(0.75)).add(0.125))
    // 一个纹素在光源空间中的宽度（米），灯的贴图坐标是正切，按距离换算
    const texel = u.rect.z.div(u.size)

    const coverage = float(0).toVar()
    const hit = float(0).toVar()
    If(t1.greaterThan(t0), () => {
      Loop(SHADOW_MAP_STEPS, ({ i }) => {
        const t = t0.add(float(i).add(phase).mul(stepLen))
        const x = origin.add(dir.mul(t))
        // 沿地面平移并不改变离地高度，因此确定高度后能直接与倾斜截面求交。
        const y = dot(x, u.up)
        const lift = y.sub(u.floor)
        const flat = x.sub(u.up.mul(y)).add(vec3(0, 0, -1e-4))
        const backward = normalize(flat)
        const depth = u.planeZ.sub(lift.mul(u.tilt))
        const lambda = x.z.negate().sub(depth).div(max(backward.z.negate(), 0.05))
        const moved = x.sub(backward.mul(lambda))
        const dist = moved.z.negate()
        const q = vec2(pu.docSize.x.mul(0.5).add(moved.x.div(max(dist, 1e-4)).mul(u.focal)), pu.docSize.y.mul(0.5).sub(moved.y.div(max(dist, 1e-4)).mul(u.focal)))
        const uv = placement.toCharUV(q)
        const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1)).mul(step(1e-3, dist))
        // 采样的范围取步长与纹素宽度中较大的一个，换算到立绘纹素
        const footprint = max(stepLen, texel.mul(select(isPerspective, t, float(1)))).mul(u.focal).div(max(dist, 1e-4))
        const sample = sampleLevel(character, uv, log2(max(footprint.div(pu.charScale), 1)))
        const alpha = sample.a.mul(inside)
        If(alpha.greaterThan(0.02), () => {
          // 透明边缘的深度会混入远景。仅收回低覆盖率处向后的位移，保留朝前伸出的肢体。
          const offset = reliefAt(uv, sample).sub(u.reference).mul(u.relief)
          const supported = max(offset, offset.mul(smoothstep(0.55, 0.98, alpha)))
          // 让脚底落在真实接地点上，避免边缘的深度噪声把鞋与地影拉开。
          const relief = supported.mul(smoothstep(0, u.height.mul(0.08), lift))
          // 起伏按米沿光轴量取。先恢复实际立绘平面，再叠加起伏，避免斜视放大细碎的深度噪声。
          const behind = lambda.add(relief.mul(dot(moved.div(max(dist, 1e-4)), backward)))
          // 前后边界按半个步长柔化，光线擦过时不会忽有忽无
          const soft = max(stepLen.mul(0.5), u.height.mul(0.005))
          // 以身体厚度为直径查看剪影的局部占比。手腕、发梢和裙角只挡住一部分深度。
          const footprint = u.body.mul(u.focal).div(max(dist.mul(pu.charScale), 1e-4))
          const fill = sampleLevel(character, uv, log2(max(footprint, 1))).a
          const thickness = u.body.mul(fill.mul(0.83).add(0.17))
          const body = max(thickness.mul(smoothstep(0, u.height.mul(LEGS), lift)), min(thickness, u.height.mul(FEET)))
          const within = smoothstep(soft.negate(), soft, behind).mul(float(1).sub(smoothstep(body.sub(soft), body.add(soft), behind)))
          const occ = smoothstep(0.3, 0.7, alpha).mul(within)
          If(occ.greaterThan(coverage), () => {
            coverage.assign(occ)
            hit.assign(t)
          })
        })
        If(coverage.greaterThan(0.99), () => {
          Break()
        })
      })
    })
    return vec4(coverage, coverage.mul(hit.sub(u.range.x).div(u.range.y)), 0, 1)
  })
  return material(node())
}

/**
 * 受影点 x（相机空间，米）被立绘挡住主光源的比例 [0,1]。
 * 先在较粗的 mip 上估计遮挡点的平均距离，按它与受影点的距离定半影半径，再在相应的 mip 上取覆盖率；
 * 比遮挡点更靠近光源（s 更小）的受影点不受影响。bias 为米。
 */
export function shadowLookup(u: ShadowMapUniforms, map: TextureNode, x: Vec3Node, bias: FloatNode, surface = false): FloatNode {
  const isPerspective = u.projection.greaterThan(0.5)
  const y = x.sub(u.light)
  const depth = max(dot(y, u.forward), 1e-6)
  const a = select(isPerspective, dot(y, u.e1).div(depth), dot(x, u.e1))
  const b = select(isPerspective, dot(y, u.e2).div(depth), dot(x, u.e2))
  const s = select(isPerspective, length(y), dot(x, u.forward))
  const uv = vec2(a.sub(u.rect.x).div(u.rect.z), b.sub(u.rect.y).div(u.rect.w))
  const sn = s.sub(u.range.x).div(u.range.y)
  const edge = min(min(uv.x, uv.y), min(uv.x.oneMinus(), uv.y.oneMinus()))
  // 聚光灯外锥角裁剪（coneCos <= -0.99 时恒为 1）；使用真实光锥轴 coneDir 避免回退投影方向误裁锥内受影点
  const coneCosVal = dot(normalize(y), u.coneDir)
  const inCone = select(u.coneCos.greaterThan(-0.99), smoothstep(u.coneCos, min(u.coneCos.add(0.05), 1.0), coneCosVal), float(1))
  // 贴图坐标 1 对应的米数：透视投影按受影点的距离换算
  const metres = max(u.rect.z.mul(select(isPerspective, s, float(1))), 1e-5)

  // 柔光或远墙的半影可能宽于原始剪影。按最远遮挡点估计 blocker 搜索范围，
  // 保留光源边缘也能照到的区域，避免大半影在离轮廓约 3% 身高处切断。
  const search = surface ? max(s.sub(u.range.x).mul(u.softness), u.height.mul(COARSE)) : u.height.mul(COARSE)
  const coarse = sampleLevel(map, uv, log2(max(min(search.div(metres), 0.3).mul(u.size), 1)))
  const blocker0 = coarse.g.div(max(coarse.r, 1e-4)).clamp(0, 1)
  const radius = max(sn.sub(blocker0), 0).mul(u.range.y).mul(u.softness).div(metres)
  const offset = bias.div(u.range.y)
  const border = max(float(1).div(max(u.size, 1)), min(radius, 0.24))
  const inside = smoothstep(0, border, edge)
  const gate = inside.mul(inCone).mul(step(1e-4, coarse.r))
  const compare = (q: Vec2Node, lod: FloatNode) => {
    const fine = sampleLevel(map, q, lod)
    const blocker = fine.g.div(max(fine.r, 1e-4)).clamp(0, 1)
    return fine.r.mul(smoothstep(blocker.add(offset), blocker.add(offset.mul(2)), sn))
  }
  if (!surface) return gate.mul(compare(uv, log2(max(radius.mul(u.size), 1))))
  // 轮廓附近的深度在鞋底、腿和地面间跳变，先做深度比较再平均。
  // 以世界尺寸规定最小足迹，让接触处的步进条纹不随预览缩放而变粗。
  return Fn(() => {
    const result = float(0).toVar()
    If(gate.greaterThan(0), () => {
      const width = max(radius, max(u.height.mul(0.004).div(metres), float(1.55).div(u.size)))
      const level = log2(max(width.mul(u.size).mul(0.68), 1))
      const a = vec2(0.39, 0.16).mul(width)
      const b = vec2(-0.16, 0.39).mul(width)
      const sum = compare(uv.add(a), level).add(compare(uv.sub(a), level))
        .add(compare(uv.add(b), level)).add(compare(uv.sub(b), level))
      // 足迹宽于可用贴图时，固定最后一级纹理会在整个矩形里产生相同浓度。按面积衰减。
      const coverage = min(float(0.3).div(max(radius, 1e-5)), 1)
      result.assign(sum.mul(0.25).mul(gate).mul(coverage.mul(coverage)))
    })
    return result
  })()
}

/** 立绘正面的位置（figure）总是设置，离地遮蔽与地面反光也用它；贴图边长（u.size）在渲染贴图时由引擎设置 */
export function applyShadowMapParams(u: ShadowMapUniforms, params: ShadowParams): void {
  const { map, figure } = params
  u.planeZ.value = figure.planeZ
  u.relief.value = figure.relief
  u.reference.value = figure.reference
  u.height.value = figure.height
  u.focal.value = params.focal
  u.up.value.set(...params.normal)
  u.self.value = map?.self ?? 0
  u.tilt.value = map?.tilt ?? 0
  u.lightIndex.value = map ? map.lightIndex : -1
  if (!map) return
  u.projection.value = map.projection === 'perspective' ? 1 : 0
  u.coneCos.value = map.coneCos
  u.coneDir.value.set(...map.coneDir)
  u.light.value.set(...map.light)
  u.e1.value.set(...map.e1)
  u.e2.value.set(...map.e2)
  u.forward.value.set(...map.forward)
  u.rect.value.set(...map.rect)
  u.range.value.set(...map.range)
  u.boxMin.value.set(...map.boxMin)
  u.boxMax.value.set(...map.boxMax)
  u.body.value = map.body
  u.floor.value = map.floor
  u.softness.value = map.penumbra
}
