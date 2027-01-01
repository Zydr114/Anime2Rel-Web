/**
 * 站立阴影（docs/Plan.md §3.4 M4 遮挡扩展）：接地点处的接触阴影，以及沿主光源方向投到地面平面上的立绘剪影。
 * GPU 实现见 src/engine/shadow.ts。
 *
 * 地面平面过接地点（接地点的 2.5D 位置），法线为标定的相机给出的上方向（M8.5，相机水平时为正上方）；光源方向是相机空间的，
 * 这样光源仰角与灯光球上看到的一致；深度估计得到的平地法线会随伪深度的偏移明显倾斜，不用来定地面朝向。投影把立绘当作立在接地点上、
 * 朝向光源的竖直平面：地面上沿“背离光源”方向距离接地点 s 的点，对应立绘上高 s·tan(仰角) 的位置。
 * 阴影颜色 = 去掉主光源后的光照 / 全部光照，晴天偏天空色；没有方向明确的光源时投影自然消失。
 *
 * 贴合表面（M8.8d）：遮挡体是立绘占据的体积，从主光源的视角生成阴影贴图（src/fusion/shadowMap.ts），受影点取自背景深度，
 * 影子随台阶、墙面弯折。立绘自身的投影查同一张贴图。离地遮蔽与地面反光（src/fusion/grounding.ts）用同一个接地点和地面平面。
 */
import { normalize, sceneDepth, unproject, type DepthScale } from '@/algo/camera'
import type { Point } from '@/algo/geometry'
import { focalLength } from '@/algo/normals'
import { shade, wrapDiffuse } from '@/algo/shading'
import { LUMA, type ShRgb, type Vec3 } from '@/algo/sh'
import type { AnalysisResult } from '@/analysis/protocol'
import { cameraUp, horizonLine, sampleLocalGroundNormal } from '@/spatial/camera'
import { depthScaleFor, isMetricDepth } from '@/spatial/depthScale'
import type { DepthResult } from '@/depth/protocol'
import { waterActive } from '@/focus/model'
import { effectiveLight } from '@/lighting/preview'
import { getLightSpec } from '@/lighting/registry'
import type { DocState } from '@/state/store'
import { contactPatches } from './contacts'
import { influenceParams, reflectedSoles, type InfluenceParams } from './influence'
import type { ShadowMode } from './model'
import { packFusionLight, type FusionLight } from './params'
import { characterBox, characterDepth, characterGround, characterHeight, characterOutline, groundUV, layerUVToDoc } from './placement'
import { ROW_BINS, type CharacterInfo } from './protocol'
import { BOUNCE_RADIUS, type GroundSampling } from './grounding'
import { boundingRect, extrudeCorners, occupancyCorners, shadowMapParams, uprightCorners, type ShadowMapParams } from './shadowMap'
import { photoSun } from './sun'
import { isIdentityWarp } from './warp'

const FULL_BOX: CharacterInfo['bbox'] = { x0: 0, y0: 0, x1: 1, y1: 1 }
/** 量取脚部宽度的范围：接地点以上包围盒高度的这个比例 */
const FOOT_BAND = 0.06
/** 阴影最暗不低于原亮度的这个比例（背景中总有反射光） */
export const MIN_SHADOW = 0.2
/** 接触阴影在阴影颜色基础上再遮住的环境光比例 */
export const CONTACT_OCCLUSION = 0.55
/** 占据体积的范围按立绘起伏 r 的这个区间估计（深度修正可能让起伏略超出 [0,1]） */
const RELIEF_RANGE = [-0.25, 1.25] as const

export interface ShadowParams {
  /** 接地点（文档像素）与该处的距离，单位与 depthScale 一致 */
  ground: Point
  groundZ: number
  /** 无深度时仍能在过接地点的平面上投影，不让引擎占位纹理挡掉整片阴影。 */
  hasDepth: boolean
  /** 背景逆深度到距离的换算（深度校准） */
  depthScale: DepthScale
  /** 焦距（文档像素） */
  focal: number
  /** 地面法线（相机空间） */
  normal: Vec3
  contact: {
    strength: number
    /** 椭圆中心（文档像素）、长轴方向（与地平线平行的单位向量）与长、短半轴 */
    center: Point
    dir: Point
    axes: [number, number]
    /** 第二只脚共用主接触区的方向、颜色与柔和度。 */
    secondary?: { center: Point; axes: [number, number] }
    softness: number
    /** 接触轮廓的搜索半径系数。手动锚点和无标定背景仅保留椭圆接触区。 */
    traceScale: number
    /** 阴影最深处的颜色倍率 */
    tint: Vec3
  }
  cast: {
    strength: number
    /** 所有已启用光源中的下标，平面投影和贴合表面共用。 */
    lightIndex: number
    /** 地面上背离光源的方向、与之垂直且朝向画面右侧的方向（相机空间单位向量） */
    along: Vec3
    lateral: Vec3
    /** 主光源相对地面的仰角正切 */
    tanElevation: number
    /** 阴影随遮挡高度增长的模糊比例。 */
    blur: number
    tint: Vec3
    /** 受影点处重新计算投影灯的方向、距离衰减和光锥。rest 近似其余光源和环境光。 */
    light?: FusionLight
    rest: Vec3
  }
  /** 实际使用的投影方式：贴合表面需要按地面校准的背景深度，否则按平面计算 */
  mode: ShadowMode
  /**
   * 立绘正面的三维位置：z正面 = planeZ − (r − reference) × relief（米）。
   * planeZ 为立绘平面的距离，relief 为立绘厚度 × 人物高度（立绘深度未就绪时为 0），height 为人物高度
   */
  figure: { planeZ: number; relief: number; reference: number; height: number }
  /** 阴影贴图：贴合表面的投影或立绘自身的投影需要它；都不需要或没有主光源时为 null */
  map: ShadowMapInfo | null
  influence: InfluenceParams | null
  /** 离地遮蔽与地面反光：都关闭时为 null。范围已换算到米，地面平面过接地点、法线为 normal */
  grounding: {
    point: Vec3
    occlusion: number
    occlusionRange: number
    bounce: number
    bounceRange: number
    /** 地面颜色（线性）；取不到时地面反光为 0 */
    bounceColor: Vec3
  } | null
}

export interface ShadowMapInfo extends ShadowMapParams {
  /** 身体厚度（米） */
  body: number
  /** 地面平面：dot(x, normal) = floor */
  floor: number
  /** 投影体随离地高度增加而向相机移动的斜率。 */
  tilt: number
  /**
   * 单位遮挡距离的半影半径：平面方式的柔和度换算再乘主光源仰角的正弦。
   * 平面方式的半影与遮挡点的离地高度成正比，遮挡距离 × 仰角正弦就是离地高度，平地上两种方式一样柔和
   */
  penumbra: number
  /** 立绘自身的投影强度 */
  self: number
  /** 主光源在启用的光源中的序号：重光照把自身投影乘在这个光源上 */
  lightIndex: number
}

/** 贴合表面能否使用：需要背景深度，并且深度已按地面校准 */
export type SurfaceState = 'ok' | 'noDepth' | 'notCalibrated'

export function surfaceState(doc: DocState, background: DepthResult | undefined): SurfaceState {
  if (!doc.background || !background) return 'noDepth'
  return isMetricDepth(background) ? 'ok' : 'notCalibrated'
}

export interface ShadowInputs {
  doc: DocState
  background: DepthResult | undefined
  info: CharacterInfo | undefined
  /** 光源分析得到的环境光 SH（27 个系数）；未就绪时为 undefined */
  ambient: ArrayLike<number> | undefined
  /** 原光证据不足时，自动方向光更像大面积窗光，半影需要相应放宽。 */
  analysis?: AnalysisResult
  /** 立绘的深度结果：未就绪时立绘按平的处理 */
  character?: DepthResult
  /** 接地点周围的地面颜色（融合 Worker 统计）；未就绪或取不到时为 null */
  groundColor?: Vec3 | null
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/**
 * 弱方向性的环境中，最亮的一边只能估计照明方向。只有同材质明暗对也支持直射光，
 * 才把它当成窄光源。平滑恢复用户移位后的灯，显式降低灯或投影柔和度也可覆盖此项。
 */
function diffusePenumbra(doc: DocState, analysis: AnalysisResult | undefined, lightIndex: number, softness: number) {
  if (!analysis || lightIndex < 0) return 0
  const field = analysis.sunField
  const source = analysis.candidates[field?.source ?? analysis.candidates.findIndex((l) => l.type === 'directional')]
  const photo = photoSun(source, doc.lighting.lights)
  if (!photo || photo.characterIndex !== lightIndex || !photo.alignment) return 0
  const measured = field ? smoothstep(0.015, 0.12, field.coverage) * smoothstep(0.45, 1.25, field.stops) : 0
  const directional = analysis.diffuse ? 0 : smoothstep(0.23, 0.48, analysis.report.sh?.directionality ?? 0)
  const diffuse = (1 - measured) * (1 - 0.8 * directional)
  return 0.27 * diffuse * photo.alignment * smoothstep(0, 0.25, softness) * smoothstep(0, 0.15, doc.fusion.shadow.castSoftness)
}

/** 接地点以上一小段内立绘不透明区域的左右边界（立绘 UV）；没有不透明像素时为 null。 */
export function footSpan(info: CharacterInfo, v: number): { u0: number; u1: number } | null {
  const box = info.bbox
  const top = v - FOOT_BAND * (box.y1 - box.y0)
  const [v0, v1] = info.rowSpan
  const bin = (y: number) => Math.floor(((y - v0) / (v1 - v0)) * ROW_BINS)
  let u0 = Infinity
  let u1 = -Infinity
  for (let b = Math.max(0, bin(top)); b <= Math.min(ROW_BINS - 1, bin(v)); b++) {
    if (info.rows[b * 2] < 0) continue
    u0 = Math.min(u0, info.rows[b * 2])
    u1 = Math.max(u1, info.rows[b * 2 + 1])
  }
  return u1 > u0 ? { u0, u1 } : null
}

/** 立绘底部被裁切（半身像）且接地点为自动：脚不在画面里，不画阴影 */
export function cutOff(doc: DocState, info: CharacterInfo | undefined): boolean {
  return !doc.fusion.ground && !!info && info.cut
}

/** 接地点与地面平面：接地点在水中（水体遮挡开启）或立绘是半身像且接地点为自动时为 null */
function groundFrame(doc: DocState, background: DepthResult | undefined, info: CharacterInfo | undefined) {
  const bg = doc.background
  if (!bg || !doc.character || waterActive(doc.focus) || cutOff(doc, info)) return null
  const bbox = info?.bbox ?? FULL_BOX
  const fov = doc.scene.fovDeg
  const ground = characterGround(doc, bg, bbox, background)
  const depth = characterDepth(doc, background, bbox)
  const scale = depthScaleFor(background, doc.scene.scaleFactor)
  const at = unproject(ground, depth, bg, fov, scale)
  const groundZ = sceneDepth(depth, scale)
  const focal = focalLength(bg.width, bg.height, fov)
  /** 人物高度（米）：不透明区域的高度按立绘平面的距离换算 */
  const height = (characterHeight(doc, bbox) * groundZ) / focal
  const globalUp = cameraUp(doc.scene)
  const normal = doc.scene.localGroundNormal ? sampleLocalGroundNormal(background, ground, bg, globalUp) : globalUp
  return { bg, bbox, fov, ground, scale, at, groundZ, focal, height, normal }
}

/** 地面反光的取色范围（融合 Worker 按它统计地面颜色）；接地点无效时为 null */
export function groundSampling(doc: DocState, background: DepthResult | undefined, info: CharacterInfo | undefined): GroundSampling | null {
  const frame = groundFrame(doc, background, info)
  if (!frame) return null
  const { at, normal, height, focal, bg, scale } = frame
  return { point: at, up: normal, radius: BOUNCE_RADIUS * height, focal, size: { width: bg.width, height: bg.height }, depthScale: { a: scale.a, b: scale.b, far: scale.far } }
}

/** 没有立绘、各项都关闭、水体遮挡开启（接地点是水线），或立绘底部被裁切且接地点为自动时返回 null。 */
export function shadowParams({ doc, background, info, ambient, analysis, character, groundColor }: ShadowInputs): ShadowParams | null {
  const ch = doc.character
  const s = doc.fusion.shadow
  const g = doc.fusion.grounding
  const influence = doc.fusion.influence
  const transfer = isMetricDepth(background) && (influence.occlusion > 0 || influence.bounce > 0 || influence.reflection > 0)
  if (s.contact <= 0 && s.cast <= 0 && s.self <= 0 && g.occlusion <= 0 && g.bounce <= 0 && !transfer) return null
  const frame = groundFrame(doc, background, info)
  if (!frame || !ch) return null
  const { bg, bbox, fov, ground, scale, at, groundZ, focal, height, normal } = frame
  const t = doc.charTransform

  // 接触阴影：宽度取脚部的不透明宽度，扁度取视线与地面法线夹角的余弦
  const { u, v } = groundUV(doc, bbox, background)
  const feet = info ? contactPatches(doc, info, isMetricDepth(background)) : []
  const span = info && !feet.length ? footSpan(info, v) : null
  const aspect = Math.min(0.6, Math.max(0.1, Math.abs(dot(normal, normalize([-at[0], -at[1], -at[2]])))))
  const ellipse = (x: number, y: number, width: number) => {
    const a = Math.max(2, (width / 2) * ch.width * t.scale * s.contactSize * 1.15)
    const axes: [number, number] = [a, Math.max(1.5, a * aspect)]
    return { center: layerUVToDoc(doc, { x, y }), axes }
  }
  const [first, second] = feet
  const primary = first
    ? ellipse(first.u, first.v, first.width)
    : ellipse(span ? (span.u0 + span.u1) / 2 : u, v, span ? span.u1 - span.u0 : 0.3 * (bbox.x1 - bbox.x0))
  const secondary = second ? ellipse(second.u, second.v, second.width) : undefined

  // 阴影颜色：挡住主光源（地面上贡献最大的光源，自动忽略独立轮廓光 rim）后剩下的光照与全部光照之比
  const amb: ShRgb = Float64Array.from(ambient ?? new Array<number>(27).fill(0), (x) => x * doc.lighting.ambient)
  const enabledAll = doc.lighting.lights.filter((l) => l.enabled)
  const shadowCandidates = enabledAll
    .map((light, enabledIndex) => ({ light, enabledIndex }))
    .filter(({ light }) => getLightSpec(light.type).capabilities.castsShadow)
  const lights = shadowCandidates.map(({ light }) => effectiveLight(light, at, bg, fov, scale))
  const contribution = lights.map((l) => wrapDiffuse(dot(normal, l.direction), l.softness) * dot(l.color, LUMA))
  const bestContrib = contribution.length ? Math.max(...contribution) : 0
  const main = bestContrib > 1e-6 ? contribution.indexOf(bestContrib) : -1
  const total = shade(normal, amb, lights)
  const ambientLuma = dot(shade(normal, amb, []), LUMA)
  const incidentLuma = lights.reduce((sum, l) => sum + Math.max(0, dot(l.color, LUMA)), ambientLuma)
  const rest = shade(
    normal,
    amb,
    lights.filter((_, i) => i !== main),
  )
  const tint = total.map((x, c) => (x > 1e-6 ? Math.min(1, Math.max(MIN_SHADOW, rest[c] / x)) : 1)) as Vec3
  const contactTint = tint.map((x) => Math.max(0.1, x * (1 - CONTACT_OCCLUSION))) as Vec3

  // 投影：光源太低时影子过长、不可靠，逐渐淡出。正上方的光仍会在地面投下身体厚度的影子。
  const mode: ShadowMode = s.mode === 'surface' && isMetricDepth(background) ? 'surface' : 'plane'
  // 保留太阳窄半影的调节精度。近距离软光源的有限角直径另外贡献一项。
  const sourceSoftness = lights[main]?.softness ?? 0
  const lightIndex = shadowCandidates[main]?.enabledIndex ?? -1
  const angularBlur = 0.006 + 0.26 * s.castSoftness ** 2 +
    (shadowCandidates[main]?.light.type === 'directional' ? 0.035 : 0.24) * sourceSoftness ** 2 +
    diffusePenumbra(doc, analysis, lightIndex, sourceSoftness)
  const blur = angularBlur / Math.max(0.35, main >= 0 ? dot(normal, lights[main].direction) : 1)
  const source = shadowCandidates[main]?.light
  const light = source && packFusionLight(source, bg, fov, scale, Math.hypot(...at))
  let cast = { strength: 0, lightIndex, along: [0, 0, -1] as Vec3, lateral: [1, 0, 0] as Vec3, tanElevation: 1, blur, tint, light, rest }
  if (main >= 0 && s.cast > 0) {
    const L = lights[main].direction
    const sin = dot(normal, L)
    const horizontal: Vec3 = [L[0] - sin * normal[0], L[1] - sin * normal[1], L[2] - sin * normal[2]]
    const len = Math.hypot(...horizontal)
    const strength = s.cast * smoothstep(0.03, 0.15, sin)
    if (sin > 0 && len > 1e-6) {
      const along = normalize(horizontal.map((x) => -x))
      let lateral = normalize(cross(normal, along))
      if (lateral[0] < 0) lateral = lateral.map((x) => -x) as Vec3
      // 平面剪影在天顶退化成线，先淡出，避免亚像素长条随方位角闪烁。
      cast = { ...cast, strength: mode === 'surface' ? strength : strength * smoothstep(0, 0.015, len), along, lateral, tanElevation: sin / len }
    } else if (mode === 'surface') {
      cast.strength = strength
    }
  }

  const relief = character ? doc.focus.thickness * height : 0
  const reference = info?.reliefMedian ?? 0.5
  let map: ShadowMapInfo | null = null
  if (main >= 0 && ((mode === 'surface' && cast.strength > 0) || s.self > 0)) {
    const { light: mainLight, enabledIndex } = shadowCandidates[main]
    const body = s.bodyDepth * height
    const near = groundZ - (RELIEF_RANGE[1] - reference) * relief
    const far = groundZ + (reference - RELIEF_RANGE[0]) * relief
    // 不透明区域的包围盒经变形后的外框：变形是连续的，边界的像就围住了整个区域
    const outline = isIdentityWarp(doc.charWarp) ? characterBox(doc, bbox) : characterOutline(doc, 8, bbox)
    const floor = dot(at, normal)
    const box = occupancyCorners(boundingRect(outline, 0.05), bg, focal, Math.max(near, groundZ * 0.05), far)
    const { tilt, points } = uprightCorners(box, normal, floor, groundZ)
    const corners = extrudeCorners(points, normal, body)
    let shadowInput: Parameters<typeof shadowMapParams>[0]
    let areaPenumbraBoost = 0
    if (mainLight.type === 'directional') {
      shadowInput = { projection: 'ortho', vector: mainLight.direction }
    } else if (mainLight.type === 'spot') {
      shadowInput = {
        projection: 'perspective',
        vector: unproject(mainLight.position, mainLight.position.depth, bg, fov, scale),
        direction: mainLight.direction,
        outerAngle: mainLight.outerAngle,
      }
    } else if (mainLight.type === 'area') {
      shadowInput = {
        projection: 'perspective',
        vector: unproject(mainLight.position, mainLight.position.depth, bg, fov, scale),
      }
      areaPenumbraBoost = Math.sqrt(Math.max(mainLight.width * mainLight.height, 0)) * 0.14
    } else if (mainLight.type === 'point') {
      shadowInput = {
        projection: 'perspective',
        vector: unproject(mainLight.position, mainLight.position.depth, bg, fov, scale),
      }
    } else {
      shadowInput = { projection: 'ortho', vector: [0, 1, 0] }
    }
    const sin = Math.max(0.05, dot(normal, lights[main].direction))
    const penumbra = blur * sin + areaPenumbraBoost
    const params = shadowMapParams(shadowInput, corners, penumbra)
    if (params) {
      map = {
        ...params,
        body,
        floor,
        tilt,
        penumbra,
        self: s.self,
        lightIndex: enabledIndex,
      }
    } else if (mode === 'surface') {
      // 局部光源位于身体内，无法构造有效的透视投影。保留接触和遮蔽，避免错误的平面长影。
      cast.strength = 0
    }
  }
  const bounce = groundColor ? g.bounce : 0
  const grounding =
    g.occlusion > 0 || bounce > 0
      ? { point: at, occlusion: g.occlusion, occlusionRange: g.occlusionRange * height, bounce, bounceRange: g.bounceRange * height, bounceColor: groundColor ?? ([0, 0, 0] as Vec3) }
      : null
  const dir = horizonLine(doc.scene, bg).dir
  const effects = transfer ? influenceParams(doc, info?.patches, groundZ, focal, ambientLuma, dot(total, LUMA) - ambientLuma, incidentLuma) : null
  if (effects?.reflection) effects.soles = reflectedSoles(doc, feet, ground, normal, dir, groundZ, focal, height)

  return {
    ground,
    groundZ,
    hasDepth: !!background,
    depthScale: scale,
    focal,
    normal,
    contact: {
      strength: s.contact, ...primary, secondary, dir, softness: s.contactSoftness, tint: contactTint,
      traceScale: isMetricDepth(background) && !doc.fusion.ground && info ? s.contactSize : 0,
    },
    cast,
    mode,
    figure: { planeZ: groundZ, relief, reference, height },
    map,
    influence: effects,
    grounding,
  }
}
