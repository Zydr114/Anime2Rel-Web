import type { Node, TextureNode } from 'three/webgpu'
import { abs, Break, dot, float, fract, If, int, length, log2, Loop, max, min, mix, saturate, screenCoordinate, smoothstep, sqrt, step, textureSize, vec2, vec3 } from 'three/tsl'
import { MOMENT_2_SCALE, MOMENT_3_SCALE } from '@/depth/auxiliary'
import { sampleLevel } from './dof'
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from './nodes'
import { sampleSunMap, type SunMapSampling } from './sunMap'
import { ALIGN_END, ALIGN_START } from './sunSurface'

interface SceneRay {
  /** 受影点与指向光源的单位向量（相机空间）；方向光 distance 为无穷远近似值。 */
  point: Vec3Node
  direction: Vec3Node
  distance: FloatNode
  softness: FloatNode
  focal: FloatNode
  docSize: Vec2Node
  scale: Vec3Node
  /** 整图的辅助深度纹理。RG 为逆深度和天空，BA 为缩放后的二、三阶矩。 */
  aux: TextureNode
  steps?: FloatNode
}

interface SurfaceRay extends SceneRay {
  normal: Vec3Node
  pixel: Vec2Node
}

interface CharacterRay extends SceneRay {
  sunMap?: SunMapSampling
  reach: FloatNode
  thickness: FloatNode
}

/**
 * 混合像素可能只有前景和远景两层，均值处并无表面。对 m_k = E[d^k] 求二节点求积：
 * 令前后两层深度 a、b 满足 (d-a)(d-b)=0，对其本身和乘 d 后取期望，消去 ab 即得 a+b。
 * 方差太小时先退回均值，避免 FP16 的舍入误差在求逆时被放大。
 */
function depthLayers(sample: Vec4Node) {
  const m = sample.r
  const m2 = sample.b.div(MOMENT_2_SCALE)
  const m3 = sample.a.div(MOMENT_3_SCALE)
  const varMin = max(m.mul(m).mul(0.003), 1e-9)
  const variance = max(m2.sub(m.mul(m)), 0)
  const halfSum = m3.sub(m.mul(m2)).div(max(variance, varMin).mul(2)).clamp(0, 1)
  const offset = halfSum.sub(m)
  const radius = sqrt(max(offset.mul(offset).add(variance), 1e-10))
  const distinct = smoothstep(varMin, varMin.mul(4), variance)
  const near = min(halfSum.add(radius), 1)
  const far = max(halfSum.sub(radius), 0)
  const weight = saturate(float(0.5).sub(offset.div(radius).mul(0.5)))
  return { near, far, weight, distinct }
}

/**
 * 背景和立绘共享的透视射线。令 z 为起点轴深、L 为指向光源的方向、t 为实际距离。
 * 沿 r = t/(z-t·Lz) 步进，投影 UV 与光线逆深度 (1+r·Lz)/z 都对 r 线性。
 * 因此可以先裁到视口/光源，再按实际纹素间距选择 mip，与导出分块无关。
 */
function traceRay(input: SurfaceRay | CharacterRay) {
  const { point, direction: d, focal, docSize, scale, aux, softness } = input
  const surface = 'normal' in input
  const steps = input.steps ?? float(24)
  const z = max(point.z.negate(), 1e-4)
  const xy = point.xy.div(z)
  const k = vec2(focal, focal.negate()).div(docSize)
  const origin = xy.mul(k).add(0.5)
  const slope = d.xy.add(xy.mul(d.z)).mul(k)
  // 朝向相机的光线不穿过投影奇点。背向相机时投影步长收缩，可继续到更远的墙面。
  const extension = smoothstep(0.04, 0.4, d.z.negate()).add(1)
  const limit = (surface ? z.mul(0.95) : input.reach).mul(extension).toVar()
  const travel = max(min(limit, input.distance.sub(z.mul(0.004))), 0)
  const projected = travel.div(max(z.sub(d.z.mul(travel)), z.mul(0.01)))
  const edge = mix(origin, vec2(1).sub(origin), step(vec2(0), slope))
  const clip = edge.div(max(abs(slope), vec2(1e-6)))
  const range = max(min(projected, min(clip.x, clip.y)), 0)
  const size = vec2(textureSize(aux, int(0)) as unknown as Node<'ivec2'>)
  const lengthPx = length(slope.mul(size)).mul(range).toVar()
  const cone = focal.mul(size.x.div(docSize.x)).mul(softness.mul(softness).mul(0.085).add(0.006)).toVar()
  const baseBias = surface
    ? float(0.005).add(saturate(dot(input.normal, d)).oneMinus().pow(2).mul(0.013)).toVar()
    : float(0.005)
  // 引导深度与锐化深度不总是重合。只给背景起点补偿这部分误差，不能把人物吸附到墙上。
  const error = surface
    ? sampleLevel(aux, origin).r.mul(scale.x).add(scale.y).mul(z).sub(1).clamp(0, 0.06).toVar()
    : float(0)
  const thickness = surface ? float(0.105) : input.thickness.div(z)
  const pixel = surface ? input.pixel : screenCoordinate.xy
  const phase = fract(float(52.9829189).mul(fract(dot(pixel, vec2(0.06711056, 0.00583715))))).mul(0.65).add(0.175).toVar()
  const occlusion = float(0).toVar()
  const blocker = float(0).toVar()
  If(range.greaterThan(1e-4), () => {
    Loop(int(steps), ({ i }) => {
      // 近处密集取样，远处扩大足迹，靠深度矩估计覆盖率。背景用全幅坐标固定相位。
      const s = float(i).add(phase).div(steps)
      const f = s.mul(s.mul(0.78).add(0.22))
      const r = f.mul(range)
      const dr = s.mul(1.56).add(0.22).div(steps)
      const uv = origin.add(slope.mul(r))
      const width = max(dr.mul(lengthPx).mul(0.65), r.mul(cone))
      const sample = sampleLevel(aux, uv, log2(max(1, width)))
      const { near, far, weight, distinct } = depthLayers(sample)
      const invFactor = max(float(1).add(r.mul(d.z)), 0.01)
      const depth = z.div(invFactor)
      const fraction = r.div(invFactor).mul(z.div(max(limit, 1e-4)))
      // 判别的是相对深差 z_ray/z_scene−1。沿光轴的半个步长允许光线跨过薄表面。
      const slack = abs(d.z).mul(dr).mul(range).div(invFactor).mul(0.5)
      const bias = baseBias.add(error.mul(smoothstep(0, 0.15, fraction).oneMinus()))
      const feather = bias.mul(1.2).add(softness.mul(fraction).mul(0.07))
      const back = max(thickness, bias.add(0.02)).add(min(slack, 0.08))
      const gaps = vec3(near, far, sample.r).mul(scale.x).add(scale.y).mul(depth).sub(1)
      const hits = smoothstep(vec3(bias), vec3(bias.add(feather)), gaps)
        .mul(smoothstep(vec3(back.mul(0.5)), vec3(back), gaps).oneMinus())
      const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1))
      const hit = mix(hits.z, mix(hits.y, hits.x, weight), distinct).mul(sample.g.oneMinus()).mul(inside)
        .mul(smoothstep(0.82, 1, fraction).oneMinus())
      If(hit.greaterThan(occlusion), () => {
        occlusion.assign(hit)
        blocker.assign(fraction)
      })
      If(occlusion.greaterThan(0.995), () => { Break() })
    })
  })
  return { occlusion, blocker }
}

/**
 * 立绘使用背景同灯的投影；若背景已占满三个槽且主灯不同，则单独做透视步进。
 * 还保留遮挡距离，供投影遮罩在立绘空间作接触硬化。
 */
export function traceCharacterShadow(input: CharacterRay) {
  const map = input.sunMap
  if (!map) return traceRay(input)
  const occlusion = float(0).toVar()
  const blocker = float(0).toVar()
  If(map.receive.greaterThanEqual(0), () => {
    const hit = sampleSunMap(map, map.receive, input.point, null, input.softness)
    occlusion.assign(hit.occlusion)
    blocker.assign(saturate(hit.distance.div(max(input.reach, 1e-4))))
  }).Else(() => {
    const hit = traceRay(input)
    occlusion.assign(hit.occlusion)
    blocker.assign(hit.blocker)
  })
  return { occlusion, blocker }
}

/** 保留纯透视方法供 scripts/visibility-check 与图集对照。 */
export function traceSceneShadow(input: SurfaceRay): FloatNode {
  return traceRay(input).occlusion
}

/** 与投影网格构建时的表面位置一致，不把瓷砖接缝等纹理变成真实凹凸。 */
export function shadowReceiver(point: Vec3Node, inverse: FloatNode) {
  const delta = inverse.mul(point.z.negate()).sub(1)
  const blend = saturate(float(ALIGN_END).sub(abs(delta)).div(ALIGN_END - ALIGN_START))
  return point.div(float(1).add(delta.mul(blend)))
}
