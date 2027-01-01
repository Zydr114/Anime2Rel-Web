/** 立绘融合参数（可撤销，docs/Plan.md §3.3）。强度类参数取值 [0,1]，1 为完全匹配。 */
import { DEFAULT_INFLATE_RADIUS, DEFAULT_NORMAL_WEIGHTS } from './normals'

export type RelightStyle = 'realistic' | 'soft' | 'cel'
export const RELIGHT_STYLES: readonly RelightStyle[] = ['realistic', 'soft', 'cel']

/** 投影方式（M8.8d）：平面为投到过接地点的地面平面上；贴合表面为按背景深度落在可见的表面上 */
export type ShadowMode = 'plane' | 'surface'
export const SHADOW_MODES: readonly ShadowMode[] = ['plane', 'surface']

/**
 * 背景重光照模式：
 * - replace：以分析得到的原始光照为基准做比值取代（未改动的分析光源恒等无影响；修改/关闭则退光取代；新增光源叠加）
 * - newOnly：仅手动新增的光源参与背景重光照，从背景分析出的光源只照亮立绘（微调分析误差时不影响原背景）
 */
export type BackgroundRelightMode = 'replace' | 'newOnly'
export const BACKGROUND_RELIGHT_MODES: readonly BackgroundRelightMode[] = ['replace', 'newOnly']

export interface FusionDoc {
  colorMatch: {
    /** 白平衡适配：把立绘的白点（D65）适配到背景白点 */
    whiteBalance: number
    /** 影调：黑位与中间调匹配到立绘周围的背景，高光随中间调的曝光变化 */
    tone: number
    /** 色度：a/b 均值与方差迁移 */
    chroma: number
    /** 饱和度收敛：色度 P90 收敛到背景 */
    saturation: number
    /** 肤色保护：色度迁移与饱和度收敛对肤色减弱 */
    skinProtect: boolean
  }
  relight: {
    style: RelightStyle
    /** 使用拍摄时的曝光基准，让角色与背景同步明暗。 */
    sceneExposure?: boolean
    /** 随实景受光变化的近场遮蔽与颜色反射。 */
    surfaceLight?: number
    strength: number
    /** 赛璐璐：明暗分界（n·L）与过渡宽度 */
    celThreshold: number
    celSoftness: number
    /** 轮廓光强度（光源在人物后方时自动增强） */
    rim: number
    /** 高光强度 */
    specular: number
  }
  normals: {
    depth: number
    inflate: number
    detail: number
    /** 膨胀半径，相对立绘长边 */
    inflateRadius: number
  }
  edge: {
    lightWrap: number
    /** Light Wrap 半径，相对背景短边 */
    wrapRadius: number
    /** 边缘羽化（背景像素） */
    feather: number
    /** 噪声匹配：1 为与背景噪声等量 */
    noise: number
    /** 去除抠图边缘残留的底色（src/fusion/matte.ts） */
    decontaminate: boolean
    /** 边缘收缩（背景像素）：alpha 向内收缩，残留底色较宽时的保底手段 */
    shrink: number
  }
  shadow: {
    /** 接触阴影强度 */
    contact: number
    /** 接触阴影大小，相对脚部宽度 */
    contactSize: number
    /** 接触阴影柔和度 [0,1] */
    contactSoftness: number
    /** 投影强度，1 为完全挡住主光源 */
    cast: number
    /** 投影柔和度：离脚越远越模糊的程度 [0,1] */
    castSoftness: number
    mode: ShadowMode
    /** 立绘自身的投影强度：乘在主光源的直射光上 */
    self: number
    /** 身体的前后厚度，相对人物高度：立绘起伏的正面向后延伸这么多，构成挡光的体积 */
    bodyDepth: number
  }
  /** 人物与地面（M8.8d）：离地遮蔽与地面反光，范围相对人物高度 */
  grounding: {
    occlusion: number
    occlusionRange: number
    bounce: number
    bounceRange: number
  }
  /** 角色 → 场景。与作用在角色上的 grounding 分开，两个方向可以单独调整。 */
  influence: {
    occlusion: number
    bounce: number
    /** 非水体地面的反射强度及粗糙度，材质由用户指定。 */
    reflection: number
    roughness: number
    /** 仅隐藏摄像机直接看见的角色，投影与二次光路照常渲染、导出。 */
    hideCharacter: boolean
  }
  /** 背景同步重光照：使用与立绘相同的光源，按背景深度与重建法线实时重打光 */
  backgroundRelight: {
    enabled: boolean
    mode: BackgroundRelightMode
    /** 照片原光分解的权重，0 时使用纯几何基准。 */
    recovery?: number
    /** 基于真实地平线仰角的日色、天空和环境联动。 */
    daylight?: number
    /** 画外遮挡与受光面的估计间距倍率。0 关闭重投影。 */
    parallax?: number
    /** 有积水证据时，限制地面倒影范围并使天空的倒影跟随日照。 */
    puddles?: boolean
    /** 重光照强度 [0,1] */
    strength: number
    /** 深度感知阴影强度 [0,1] */
    shadow: number
    /** 背景表面高光强度 [0,1] */
    specular: number
  }
  /** 立绘所在物理距离（米）；null 为自动，取接地点处背景真实深度 */
  depthMeters: number | null
  /** 拖动立绘时是否按背景真实深度自动透视缩放 */
  autoDepthScale: boolean
  /** 接地点（立绘 UV，左上角为原点）。自动时优先取着地轮廓，否则回退到包围盒底边中点。 */
  ground: { u: number; v: number } | null
}

export type FusionSection = 'colorMatch' | 'relight' | 'normals' | 'edge' | 'shadow' | 'grounding' | 'influence' | 'backgroundRelight'

export const DEFAULT_FUSION: FusionDoc = {
  colorMatch: { whiteBalance: 0.7, tone: 0.4, chroma: 0.3, saturation: 0.3, skinProtect: true },
  relight: { style: 'realistic', sceneExposure: true, surfaceLight: 0.78, strength: 0.82, celThreshold: 0.1, celSoftness: 0.05, rim: 0.6, specular: 0 },
  normals: { ...DEFAULT_NORMAL_WEIGHTS, inflateRadius: DEFAULT_INFLATE_RADIUS },
  edge: { lightWrap: 0.15, wrapRadius: 0.008, feather: 0.5, noise: 1, decontaminate: true, shrink: 0 },
  shadow: { contact: 0.72, contactSize: 1, contactSoftness: 0.6, cast: 0.9, castSoftness: 0.17, mode: 'surface', self: 0, bodyDepth: 0.11 },
  grounding: { occlusion: 0, occlusionRange: 0.25, bounce: 0, bounceRange: 0.3 },
  influence: { occlusion: 0.55, bounce: 0.5, reflection: 0, roughness: 0.35, hideCharacter: false },
  backgroundRelight: { enabled: true, mode: 'replace', strength: 1, shadow: 0.9, specular: 0.14, recovery: 1, daylight: 1, parallax: 1, puddles: true },
  depthMeters: null,
  autoDepthScale: true,
  ground: null,
}
