/**
 * 背景实时同步重光照的 TSL 节点：
 * - 基于原图烘焙基准 E_base 与目标光照 E_curr 的正则化比值取代（未改动分析光源恒等为 1，不二次叠加）；
 * - 暗部防噪正则化 + 自发光/过曝高光保护 + 深度边缘置信度抑制 + 保色相软高光压缩；
 * - 最多 3 盏增量/变动光源同步执行 16 步非线性分布 + IGN 蓝噪声抖动屏幕空间深度阴影（含法线斜率自适应偏置）；
 * - 物理微表面 GGX + Schlick Fresnel 增量高光与柔和间接补光。
 */
import * as THREE from 'three/webgpu'
import {
  abs,
  dot,
  float,
  Fn,
  fract,
  If,
  length,
  Loop,
  max,
  min,
  mix,
  normalize,
  pow,
  saturate,
  select,
  smoothstep,
  step,
  uniform,
  vec2,
  vec3,
} from 'three/tsl'
import { BG_BASE_LIGHTS, type BackgroundRelightParams } from '@/fusion/bgRelight'
import { FUSION_LIGHTS } from '@/fusion/params'
import { sampleLevel } from './dof'
import { evalSh, type FloatNode, type Vec2Node, type Vec3Node, type Vec4Node } from './nodes'

const LUMA = vec3(0.2126, 0.7152, 0.0722)
/** 背景深度感知屏幕空间阴影的非线性步进次数 */
const BG_SHADOW_STEPS = 16
const PI = Math.PI

export interface BackgroundRelightInput {
  /** 原始线性背景色 */
  color: Vec3Node
  /** 文档像素坐标 */
  p: Vec2Node
  /** 输出图像像素坐标（分块导出接缝处连续），用于 IGN 蓝噪声抖动 */
  pixel: Vec2Node
  /** 整幅图像 UV（用于采样深度与法线） */
  uv: Vec2Node
  docSize: THREE.UniformNode<'vec2', THREE.Vector2>
  /** 背景边缘对齐深度 [0,1] */
  depth: FloatNode
  /** 背景平滑深度纹理（r = 引导分辨率逆深度，g = 天空遮罩），用于无噪点深度阴影步进 */
  aux: THREE.TextureNode
  /** 背景天空遮罩 [0,1] */
  sky: FloatNode
  /** 背景相机空间法线 RGBA8（rgb = n·0.5 + 0.5，a = 置信度） */
  normal: Vec4Node
  /** 是否有可用的背景深度 */
  hasBgDepth: FloatNode
}

export function createBackgroundRelightNode(input: BackgroundRelightInput) {
  const v3 = () => uniform(new THREE.Vector3())
  const makeBaseLight = () => ({
    type: uniform(0),
    vector: uniform(new THREE.Vector3(0, 0, 1)),
    color: v3(),
    softness: uniform(0),
    radius: uniform(1),
  })
  const makeCurrLight = () => ({
    ...makeBaseLight(),
    deltaWeight: uniform(0),
  })

  const u = {
    enabled: uniform(0),
    strength: uniform(0),
    shadow: uniform(0),
    specular: uniform(0),
    focal: uniform(1),
    /** 深度校准 1/z = a·d + b 的 a、b 与 1/far */
    depthScale: uniform(new THREE.Vector3(1, 0, 0)),
    baseRefLuma: uniform(0.25),
    /** 最多 3 盏增量/变动主光源在 lights 中的索引（−1 为空位） */
    shadowIndices: uniform(new THREE.Vector3(-1, -1, -1)),
    baseSh: Array.from({ length: 9 }, v3),
    baseLights: Array.from({ length: BG_BASE_LIGHTS }, makeBaseLight),
    sh: Array.from({ length: 9 }, v3),
    lights: Array.from({ length: FUSION_LIGHTS }, makeCurrLight),
  }

  const node = Fn(() => {
    const base = input.color
    const out = base.toVar()
    const surfaceMask = float(1).sub(input.sky).mul(input.hasBgDepth)

    If(u.enabled.greaterThan(0.5).and(surfaceMask.greaterThan(0.001)), () => {
      const half = input.docSize.mul(0.5)
      const invZ = max(input.depth.mul(u.depthScale.x).add(u.depthScale.y), max(u.depthScale.z, 1e-6))
      const z = float(1).div(invZ)
      const ray = vec3(input.p.x.sub(half.x).div(u.focal), half.y.sub(input.p.y).div(u.focal), -1)
      const P = ray.mul(z)
      const V = normalize(P.negate())

      // 低置信度深度边界处法线平滑回退到朝向相机，并用 edgeTrust 抑制深度跳变边缘的假高光与亮暗镶边
      const rawN = input.normal.rgb.mul(2).sub(1)
      const conf = saturate(input.normal.a.mul(1.5))
      const N = normalize(mix(vec3(0, 0, 1), rawN, conf))
      const edgeTrust = smoothstep(0.12, 0.65, conf)
      const baseLuma = max(dot(base, LUMA), 0.001)

      // Interleaved Gradient Noise 逐像素抖动：彻底消除屏幕空间深度阴影的阶梯条纹
      const ign = fract(float(52.9829189).mul(fract(dot(input.pixel, vec2(0.06711056, 0.00583715)))))

      // 1. 为最多 3 盏增量/变动光源预先计算 16 步非线性抖动屏幕空间深度阴影
      const traceShadowSlot = (slotIdx: FloatNode): FloatNode => {
        const vis = float(1).toVar()
        If(u.shadow.greaterThan(0.001).and(slotIdx.greaterThanEqual(0)), () => {
          let sDir: Vec3Node = vec3(0, 0, 1)
          let sDist: FloatNode = z.mul(0.45)
          let sSoft: FloatNode = float(0.2)
          let sDelta: FloatNode = float(0)
          u.lights.forEach((l, i) => {
            const match = abs(slotIdx.sub(i)).lessThan(0.5)
            const toL = l.vector.sub(P)
            const d = length(toL)
            const dir = normalize(mix(l.vector, toL.div(max(d, 1e-6)), l.type))
            sDir = select(match, dir, sDir)
            sDist = select(match, mix(z.mul(0.42), min(d, z.mul(0.55)), l.type), sDist)
            sSoft = select(match, l.softness, sSoft)
            sDelta = select(match, l.deltaWeight, sDelta)
          })

          const ndl = dot(N, sDir)
          If(sDelta.greaterThan(0.01).and(ndl.greaterThan(0.015)), () => {
            // 法线斜率自适应起点偏移，防止掠射面自阴影伪影
            const normalOffset = max(z.mul(0.008), 0.008).mul(float(1.5).sub(saturate(ndl)))
            const P0 = P.add(N.mul(normalOffset))
            const maxLen = max(min(sDist.mul(0.48), z.mul(0.28)), 0.06)
            const maxThicknessZ = z.mul(0.22).clamp(0.12, 2.5)
            const slopeScale = min(float(1).div(max(ndl, 0.18)), 3.0)
            const occ = float(0).toVar()

            Loop(BG_SHADOW_STEPS, ({ i }) => {
              // 非线性步进（近密远疏），兼顾紧贴物体的接触阴影与中远距离投影
              const s = float(i).add(0.15).add(ign.mul(0.85)).div(BG_SHADOW_STEPS)
              const t = pow(s, 1.45).mul(maxLen)
              const Q = P0.add(sDir.mul(t))
              const qz = Q.z.negate()
              If(qz.greaterThan(1e-3), () => {
                const qUV = vec2(
                  float(0.5).add(Q.x.div(qz).mul(u.focal).div(input.docSize.x)),
                  float(0.5).sub(Q.y.div(qz).mul(u.focal).div(input.docSize.y)),
                )
                const inBounds = step(0, qUV.x).mul(step(qUV.x, 1)).mul(step(0, qUV.y)).mul(step(qUV.y, 1))
                const auxSample = sampleLevel(input.aux, qUV, 0)
                const invZBg = max(auxSample.r.mul(u.depthScale.x).add(u.depthScale.y), max(u.depthScale.z, 1e-6))
                const zBg = float(1).div(invZBg)
                const dz = qz.sub(zBg)
                const biasZ = max(qz.mul(0.012), 0.012).mul(slopeScale)
                const penumbraEnd = biasZ.mul(float(2.4).add(sSoft.mul(2.2)))
                const hit = smoothstep(biasZ, penumbraEnd, dz)
                  .mul(float(1).sub(smoothstep(maxThicknessZ.mul(0.55), maxThicknessZ, dz)))
                  .mul(float(1).sub(auxSample.g))
                  .mul(inBounds)
                const fade = float(1).sub(s.mul(0.45))
                occ.assign(max(occ, hit.mul(fade)))
              })
            })
            vis.assign(float(1).sub(occ.mul(u.shadow).mul(sDelta).mul(mix(1.0, 0.68, sSoft))))
          })
        })
        return vis
      }

      const vis0 = traceShadowSlot(u.shadowIndices.x)
      const vis1 = traceShadowSlot(u.shadowIndices.y)
      const vis2 = traceShadowSlot(u.shadowIndices.z)

      // 2. 计算原图烘焙基准辐照度 E_base(P, N)
      let baseIrr: Vec3Node = max(evalSh(u.baseSh, N), vec3(0))
      u.baseLights.forEach((b) => {
        const toLight = b.vector.sub(P)
        const dist = length(toLight)
        const point = b.type
        const dir = normalize(mix(b.vector, toLight.div(max(dist, 1e-6)), point))
        const r = dist.div(max(b.radius, 1e-4))
        const atten = mix(1, float(1).div(r.mul(r).add(1)), point)
        const wrap = max(dot(N, dir).add(b.softness).div(b.softness.add(1)), 0)
        baseIrr = baseIrr.add(b.color.mul(atten).mul(wrap))
      })

      // 3. 计算目标辐照度 E_curr(P, N)、增量柔和间接补光 E_bounce 与物理 GGX Fresnel 增量高光
      let currIrr: Vec3Node = max(evalSh(u.sh, N), vec3(0))
      let bounceIrr: Vec3Node = vec3(0)
      let specLight: Vec3Node = vec3(0)
      const ndv = max(dot(N, V), 0.001)

      u.lights.forEach((l, i) => {
        const toLight = l.vector.sub(P)
        const dist = length(toLight)
        const point = l.type
        const dir = normalize(mix(l.vector, toLight.div(max(dist, 1e-6)), point))
        const r = dist.div(max(l.radius, 1e-4))
        const atten = mix(1, float(1).div(r.mul(r).add(1)), point)

        const vis = select(
          abs(u.shadowIndices.x.sub(i)).lessThan(0.5),
          vis0,
          select(abs(u.shadowIndices.y.sub(i)).lessThan(0.5), vis1, select(abs(u.shadowIndices.z.sub(i)).lessThan(0.5), vis2, float(1))),
        )
        const col = l.color.mul(atten)
        const ndl = dot(N, dir)
        const wrap = max(ndl.add(l.softness).div(l.softness.add(1)), 0)
        currIrr = currIrr.add(col.mul(wrap).mul(vis))

        // 柔和间接补光：仅对增量/新增光源生效，让彩色点光源与新方向光在周围墙面产生自然环境溢色
        const hemi = saturate(ndl.mul(0.35).add(0.45))
        const bounceGain = mix(0.06, 0.14, point).mul(l.deltaWeight)
        bounceIrr = bounceIrr.add(col.mul(hemi).mul(bounceGain))

        // GGX 微表面 + Schlick Fresnel 高光：仅对增量/变动光源生效，避免给原图烘焙光照加假反光
        const hVec = normalize(dir.add(V))
        const ndh = max(dot(N, hVec), 0)
        const vdh = max(dot(V, hVec), 0)
        const posNdl = max(ndl, 0.001)
        const roughness = mix(0.24, 0.68, l.softness).add(smoothstep(0.3, 0.9, baseLuma).mul(0.12)).clamp(0.2, 0.82)
        const a = roughness.mul(roughness)
        const a2 = a.mul(a)
        const dDenom = ndh.mul(ndh).mul(a2.sub(1)).add(1)
        const D = a2.div(dDenom.mul(dDenom).mul(PI).add(1e-5))
        const k = roughness.add(1).pow(2).div(8)
        const gV = ndv.div(ndv.mul(float(1).sub(k)).add(k))
        const gL = posNdl.div(posNdl.mul(float(1).sub(k)).add(k))
        const F = float(0.04).add(float(0.96).mul(pow(float(1).sub(vdh), 5)))
        const specBrdf = min(D.mul(gV).mul(gL).mul(F).div(max(ndv.mul(posNdl).mul(4), 0.02)), 3.5)
        const frontFacing = smoothstep(0, 0.12, ndl)
        specLight = specLight.add(col.mul(specBrdf).mul(posNdl).mul(frontFacing).mul(vis).mul(l.deltaWeight))
      })

      // 4. 暗部防噪正则化比值：分子分母同加 reg，严格保证 E_curr == E_base 且无增量时比值恒为 (1,1,1)
      const reg = max(u.baseRefLuma.mul(0.18), 0.04)
      const rawRatio = currIrr.add(bounceIrr).add(reg).div(baseIrr.add(reg))

      // 5. 保色相软限幅（消除硬 clamp 造成的高光偏色/爆白与暗部色偏）
      const rawLuma = max(dot(rawRatio, LUMA), 1e-4)
      const shadowFloor = mix(0.22, 0.06, u.shadow)
      const over = max(rawLuma.sub(1), 0)
      const upperLuma = float(1).add(over.mul(2.8).div(over.add(2.8)))
      const lowerLuma = mix(shadowFloor, 1.0, saturate(rawLuma))
      const compLuma = select(rawLuma.greaterThanEqual(1), upperLuma, lowerLuma)
      const chroma = rawRatio.div(rawLuma).clamp(0.35, 2.2)
      const ratio = chroma.mul(compLuma)

      // 6. 原图自发光/过曝高光保护（灯具、霓虹、亮窗不被退光压灰或二次拉爆）
      const maxBase = max(max(base.r, base.g), base.b)
      const emissive = smoothstep(0.82, 1.25, maxBase)
      const protect = float(1).sub(emissive.mul(0.85))

      const mask = u.strength.mul(surfaceMask).mul(mix(0.35, 1.0, edgeTrust)).mul(protect)
      const specMask = u.specular.mul(u.strength).mul(surfaceMask).mul(edgeTrust).mul(protect)
      const relit = base.mul(mix(vec3(1), ratio, mask)).add(specLight.mul(specMask))
      out.assign(max(relit, vec3(0)))
    })

    return out
  })

  return { uniforms: u, color: node() }
}

export type BackgroundRelightUniforms = ReturnType<typeof createBackgroundRelightNode>['uniforms']

export function applyBackgroundRelightParams(u: BackgroundRelightUniforms, params: BackgroundRelightParams | null, allow: boolean): void {
  const active = allow && !!params?.enabled
  u.enabled.value = active ? 1 : 0
  if (!params) return
  u.strength.value = params.strength
  u.shadow.value = params.shadow
  u.specular.value = params.specular
  u.focal.value = Math.max(params.focal, 1)
  u.depthScale.value.set(params.depthScale.a, params.depthScale.b, 1 / params.depthScale.far)
  u.baseRefLuma.value = Math.max(params.baseRefLuma, 1e-4)
  u.shadowIndices.value.set(params.shadowLightIndices[0], params.shadowLightIndices[1], params.shadowLightIndices[2])
  u.baseSh.forEach((node, k) => node.value.set(params.baseAmbient[k * 3], params.baseAmbient[k * 3 + 1], params.baseAmbient[k * 3 + 2]))
  u.baseLights.forEach((node, i) => {
    const l = params.baseLights[i]
    node.type.value = l?.type ?? 0
    node.vector.value.set(...(l?.vector ?? [0, 0, 1]))
    node.color.value.set(...(l?.color ?? [0, 0, 0]))
    node.softness.value = l?.softness ?? 0
    node.radius.value = Math.max(l?.radius ?? params.referenceDistance, 1e-4)
  })
  u.sh.forEach((node, k) => node.value.set(params.ambient[k * 3], params.ambient[k * 3 + 1], params.ambient[k * 3 + 2]))
  u.lights.forEach((node, i) => {
    const l = params.lights[i]
    node.type.value = l?.type ?? 0
    node.vector.value.set(...(l?.vector ?? [0, 0, 1]))
    node.color.value.set(...(l?.color ?? [0, 0, 0]))
    node.softness.value = l?.softness ?? 0
    node.radius.value = Math.max(l?.radius ?? params.referenceDistance, 1e-4)
    node.deltaWeight.value = l?.deltaWeight ?? 0
  })
}
