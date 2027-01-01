/**
 * 背景实时同步重光照的 TSL 节点：
 * - 基于原图烘焙基准 E_base 与目标光照 E_curr 的正则化比值取代（未改动分析光源恒等为 1，不二次叠加）；
 * - 暗部防噪正则化 + 自发光/过曝高光保护 + 深度边缘置信度抑制 + 保色相软高光压缩；
 * - 最多 3 盏增量/变动光源与立绘共用光源空间的投影图集；
 * - 物理微表面 GGX + Schlick Fresnel 增量高光与柔和间接补光。
 */
import * as THREE from 'three/webgpu'
import {
  abs,
  dot,
  float,
  Fn,
  If,
  max,
  min,
  mix,
  normalize,
  pow,
  saturate,
  select,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl'
import { BG_BASE_LIGHTS, type BackgroundRelightParams } from '@/fusion/bgRelight'
import { FUSION_LIGHTS, type FusionLight } from '@/fusion/params'
import { LIGHT_TYPE_TAG } from '@/lighting/model'
import { distantReceiver, sampleSurfaceMap, type SunMapSampling } from './sunMap'
import { relightPlate, type PhotoSample, type SunTextures } from './sunField'
import { applyDaylight, daylightUniforms, skyRadiance } from './daylight'
import { sampleLevel } from './dof'
import { shadowReceiver } from './depthVisibility'
import { applyTaggedLightUniforms, createTaggedLightUniforms, evalTaggedLight } from './lightEval'
import { evalSh, type FloatNode, type Vec2Node, type Vec3Node, type Vec4Node } from './nodes'

const LUMA = vec3(0.2126, 0.7152, 0.0722)
const PI = Math.PI

export interface BackgroundRelightInput {
  photo: PhotoSample
  sunlight: SunTextures
  sunMap?: SunMapSampling
  /** 原始线性背景色 */
  color: Vec3Node
  /** 文档像素坐标 */
  p: Vec2Node
  /** 输出图像像素坐标（分块导出接缝处连续） */
  pixel: Vec2Node
  /** 整幅图像 UV（用于采样深度与法线） */
  uv: Vec2Node
  docSize: THREE.UniformNode<'vec2', THREE.Vector2>
  /** 背景边缘对齐深度 [0,1] */
  depth: FloatNode
  /** 背景平滑深度纹理（r = 引导分辨率逆深度，g = 天空遮罩），用于校准投影接收面的位置 */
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
  const makeBaseLight = () => createTaggedLightUniforms()
  const makeCurrLight = () => ({
    ...createTaggedLightUniforms(),
    deltaWeight: uniform(0),
  })

  const u = {
    enabled: uniform(0),
    daylight: daylightUniforms(),
    recovery: uniform(0),
    alignment: uniform(0),
    sunIndex: uniform(-1),
    relative: v3(),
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
    const sky = saturate(input.sky).toVar()
    const surfaceMask = sky.oneMinus().mul(input.hasBgDepth)
    // 天空和表面可能各自单独执行。两者共享的几何量要在动态分支前初始化。
    const half = input.docSize.mul(0.5)
    const invZ = max(input.depth.mul(u.depthScale.x).add(u.depthScale.y), max(u.depthScale.z, 1e-6))
    const z = float(1).div(invZ).toVar()
    const ray = vec3(input.p.x.sub(half.x).div(u.focal), half.y.sub(input.p.y).div(u.focal), -1).toVar()
    const aperture = float(0).toVar()
    const reflection = float(0).toVar()

    If(u.enabled.greaterThan(0.5).and(surfaceMask.greaterThan(0.001)), () => {
      // TSL 按首个使用点展开共享表达式。P、N 必须在可选的追踪分支之前求值；
      // 否则没有第二/第三盏阴影灯时，后续漫反射可能读到未写入的零向量。
      const P = ray.mul(z).toVar()
      const V = normalize(P.negate()).toVar()

      // 低置信度深度边界处法线平滑回退到朝向相机，并用 edgeTrust 抑制深度跳变边缘的假高光与亮暗镶边
      const rawN = input.normal.rgb.mul(2).sub(1)
      const conf = saturate(input.normal.a.mul(1.5)).toVar()
      const N = normalize(mix(vec3(0, 0, 1), rawN, conf)).toVar()
      const edgeTrust = smoothstep(0.12, 0.65, conf)
      const baseLuma = max(dot(base, LUMA), 0.001)

      const inverse = sampleLevel(input.aux, input.uv).r.mul(u.depthScale.x).add(u.depthScale.y)
      const blocked = input.sunMap
        ? sampleSurfaceMap(input.sunMap, shadowReceiver(P, inverse).toVar(), N)
          .mul(distantReceiver(input.sunMap, input.uv, z.mul(u.depthScale.z), N, base, baseLuma))
        : vec3(0)

      // 2. 计算原图烘焙基准辐照度 E_base(P, N)
      let baseIrr: Vec3Node = max(evalSh(u.baseSh, N), vec3(0))
      let indirectBase: Vec3Node = baseIrr
      u.baseLights.forEach((b) => {
        const ev = evalTaggedLight(b, P, N, V)
        const softness = b.params.x
        const wrap = max(dot(N, ev.dir).add(softness).div(softness.add(1)), 0)
        const direct = b.color.mul(ev.atten).mul(wrap)
        baseIrr = baseIrr.add(direct)
        // 照片中只有排名第一的方向光默认启用。局部光源保持原来的差分基准。
        indirectBase = indirectBase.add(direct.mul(ev.isLocal))
      })

      // 在可见半球内，邻面吸收部分环境光、并将其自身实际受光按反照率传回。
      // 把开放度只乘到分解出来的底图上，原照片和未分解的材质已含自身的 AO。
      const geometry = sampleLevel(input.sunlight.geometry, input.uv)
      const donor = sampleLevel(input.sunlight.reflectance, input.uv)
      const donorN = geometry.rgb.mul(2).sub(1).toVar()
      const transfer = donor.rgb.toVar()
      If(u.daylight.window.greaterThan(0.5), () => {
        // 低频几何给出开口范围。原分辨率下重查亮度、天光色与朝向，留下暗框及木质表面。
        const cool = smoothstep(0.85, 1.09, base.b.div(max(base.r, 0.01)))
        const cloud = smoothstep(0.36, 0.6, baseLuma)
        aperture.assign(smoothstep(0.002, 0.105, donor.a).mul(smoothstep(0.12, 0.34, baseLuma)).mul(max(cool, cloud)))
        reflection.assign(smoothstep(0.63, 0.94, dot(u.daylight.up, N))
          .mul(smoothstep(0.15, 0.53, baseLuma)).mul(cool))
      })
      const ambientTransfer = vec3(1).sub(geometry.a.mul(1.02).min(0.58)).add(transfer.mul(0.38))

      // 3. 计算目标辐照度 E_curr(P, N)、增量柔和间接补光 E_bounce 与物理 GGX Fresnel 增量高光
      let currIrr: Vec3Node = max(evalSh(u.sh, N), vec3(0))
      let indirectTarget: Vec3Node = currIrr
      let daylightIrr: Vec3Node = vec3(0)
      let primary: Vec3Node = vec3(0)
      let incidence: FloatNode = float(0)
      let bounceIrr: Vec3Node = vec3(0)
      let specLight: Vec3Node = vec3(0)
      const ndv = max(dot(N, V), 0.001)
      // 估计到同一片材质时，粗糙度不能跟着烘焙在照片里的明暗一起变化。
      const coating = sampleLevel(input.sunlight.gain, input.uv).a.mul(u.recovery).mul(input.sunlight.active)
      const surfaceRoughness = mix(smoothstep(0.3, 0.9, baseLuma).mul(0.12), float(0.195), coating)

      u.lights.forEach((l, i) => {
        const ev = evalTaggedLight(l, P, N, V)
        const softness = l.params.x

        const mask = select(
          abs(u.shadowIndices.x.sub(i)).lessThan(0.5),
          blocked.x,
          select(abs(u.shadowIndices.y.sub(i)).lessThan(0.5), blocked.y, select(abs(u.shadowIndices.z.sub(i)).lessThan(0.5), blocked.z, float(0))),
        )
        const vis = mask.mul(u.shadow).mul(l.deltaWeight).oneMinus()
        // ev.atten 对 rim (typeTag === 4) 恒为 0，自动跳过不污染背景比值
        const col = l.color.mul(ev.atten)
        const ndl = dot(N, ev.dir)
        const wrap = max(ndl.add(softness).div(softness.add(1)), 0)
        const direct = col.mul(wrap).mul(vis)
        currIrr = currIrr.add(direct)
        const measured = u.sunIndex.equal(i)
        const replay = select(measured, u.alignment, float(0))
        primary = select(measured, direct, primary)
        incidence = select(measured, wrap.mul(vis), incidence)
        indirectTarget = indirectTarget.add(direct.mul(ev.isLocal))
        daylightIrr = daylightIrr.add(select(measured, vec3(0), direct.mul(ev.isLocal.oneMinus())))

        // 柔和间接补光：仅对增量/新增光源生效，让局部光源与新方向光在周围墙面产生自然环境溢色
        const hemi = saturate(ndl.mul(0.35).add(0.45))
        const bounceGain = mix(0.032, 0.09, ev.isLocal).mul(hemi)
        const incident = max(0, dot(donorN, ev.dir))
        const reflected = transfer.mul(incident).mul(0.85).add(bounceGain)
        bounceIrr = bounceIrr.add(col.mul(reflected).mul(l.deltaWeight).mul(replay.oneMinus()))

        // GGX 微表面 + Schlick Fresnel 高光：仅对增量/变动光源生效，面光源采用反射代表点 specDir
        const hVec = normalize(ev.specDir.add(V))
        const ndh = max(dot(N, hVec), 0)
        const vdh = max(dot(V, hVec), 0)
        const posNdl = max(ndl, 0.001)
        const roughness = mix(0.24, 0.68, softness).add(surfaceRoughness).clamp(0.2, 0.82)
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

      const fallback = mix(vec3(1), ratio, mix(0.35, 1.0, edgeTrust).mul(protect))
      // 已分解的底图包含光照白平衡。新直射用中性照度作分母，防止暖墙反过来给
      // 新光染上很强的蓝色；环境与局部灯仍按每通道作差，精确保留未改动的部分。
      const ref = mix(indirectBase, vec3(dot(indirectBase, LUMA)), 0.9)
      const plate = relightPlate(input.sunlight, input.photo, input.uv, base, {
        ambient: min(indirectTarget.add(reg).div(indirectBase.add(reg)), vec3(6)),
        sun: min(primary.div(ref.add(reg)), vec3(6)),
        incidence,
        extra: min(daylightIrr.add(bounceIrr).div(ref.add(reg)), vec3(6)),
        ambientTransfer,
        scattered: donor.a,
        alignment: u.alignment,
        relative: u.relative,
      }, { aux: input.aux, position: P, normal: N })
      const rebuilt = plate.weight.mul(u.recovery)
      const combined = mix(fallback.mul(base), plate.color, rebuilt)
      const mask = u.strength.mul(surfaceMask)
      const changed = rebuilt.mul(u.alignment.oneMinus())
      const specMask = u.specular.mul(mask).mul(edgeTrust).mul(mix(protect, 1, changed))
      const relit = mix(base, combined, mask).add(specLight.mul(specMask))
      // 保护原图曝光，只压缩相对于取样值新增加的超亮能量。
      const peak = max(max(relit.r, relit.g), relit.b)
      // 在恢复的材质上，不能用原片高光定义肩部拐点，否则新太阳会再次显出旧窗影。
      const knee = max(maxBase.mul(changed.oneMinus()), 0.75)
      const extra = max(peak.sub(knee), 0)
      const attenuation = extra.mul(extra).div(extra.add(0.34)).div(max(peak, 1e-4))
      out.assign(max(relit.mul(attenuation.oneMinus()), vec3(0)))
    })

    const water = input.sunlight.puddle(input.uv, base).toVar()
    const surface = mix(out, base, water.g.mul(0.87))
    return skyRadiance(u.daylight, base, surface, sky, ray, z, u.strength.mul(u.enabled).mul(input.hasBgDepth),
      { aperture, reflection, water: water.g })
  })

  return { uniforms: u, color: node() }
}

export type BackgroundRelightUniforms = ReturnType<typeof createBackgroundRelightNode>['uniforms']

/** 参数按每次同步重新计算，不能用对象身份判等。光源的有效半径已打包到 params[1]，
 * referenceDistance 只填充空槽，方向光不受半径影响。这样单纯移动角色不必重画整幅日照背景。 */
export function backgroundRelightKey(params: BackgroundRelightParams | null): string {
  if (!params?.enabled) return ''
  const effective = (l: FusionLight) => l.typeTag === LIGHT_TYPE_TAG.directional ? { ...l, params: [l.params[0]] } : l
  return JSON.stringify({ ...params, referenceDistance: undefined, baseLights: params.baseLights.map(effective), lights: params.lights.map(effective) })
}

export function applyBackgroundRelightParams(u: BackgroundRelightUniforms, params: BackgroundRelightParams | null, allow: boolean): void {
  const active = allow && !!params?.enabled
  u.enabled.value = active ? 1 : 0
  if (!params) return
  applyDaylight(u.daylight, params.daylight)
  u.recovery.value = params.sun ? params.recovery : 0
  u.alignment.value = params.mode === 'replace' ? params.sun?.alignment ?? 0 : 0
  u.sunIndex.value = params.sun?.index ?? -1
  u.relative.value.set(...(params.sun?.ratio ?? [0, 0, 0]))
  u.strength.value = params.strength
  u.shadow.value = params.shadow
  u.specular.value = params.specular
  u.focal.value = Math.max(params.focal, 1)
  u.depthScale.value.set(params.depthScale.a, params.depthScale.b, 1 / params.depthScale.far)
  u.baseRefLuma.value = Math.max(params.baseRefLuma, 1e-4)
  u.shadowIndices.value.set(params.shadowLightIndices[0], params.shadowLightIndices[1], params.shadowLightIndices[2])
  u.baseSh.forEach((node, k) => node.value.set(params.baseAmbient[k * 3], params.baseAmbient[k * 3 + 1], params.baseAmbient[k * 3 + 2]))
  u.baseLights.forEach((node, i) => {
    applyTaggedLightUniforms(node, params.baseLights[i], params.referenceDistance)
  })
  u.sh.forEach((node, k) => node.value.set(params.ambient[k * 3], params.ambient[k * 3 + 1], params.ambient[k * 3 + 2]))
  u.lights.forEach((node, i) => {
    const l = params.lights[i]
    applyTaggedLightUniforms(node, l, params.referenceDistance)
    node.deltaWeight.value = l?.deltaWeight ?? 0
  })
}
