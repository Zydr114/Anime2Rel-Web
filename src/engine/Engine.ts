import * as THREE from 'three/webgpu'
import { texture } from 'three/tsl'
import { applyAtmosphereParams, applyFog, createAtmosphereUniforms } from './atmosphere'
import { detectCapabilities, type GpuCapabilities } from './capabilities'
import {
  applyFocusParams,
  characterDepthNode,
  createBackgroundDofPass,
  createCharacterDepthPass,
  createCharacterDofPass,
  createDofUniforms,
  createOcclusionPass,
  createPrepPass,
  createTilePass,
  REFLECTION_BLUR,
  REFLECTION_RIPPLE,
  TILE,
} from './dof'
import { applyBackgroundRelightParams, backgroundRelightKey, createBackgroundRelightNode } from './bgRelight'
import type { SunField } from '@/analysis/sunField'
import type { Puddles } from '@/analysis/puddles'
import type { SceneTransport } from '@/analysis/transport'
import { applyMotion } from './sunMotion'
import { createSunField } from './sunField'
import { createSurfacePass, SURFACE_GRID } from './surfaceLight'
import { createCharacterMips } from './characterMips'
import { createEnvironmentShadow } from './environmentShadow'
import { castSceneWeight, sceneLights } from './lightAtlas'
import { createSunMap } from './sunMap'
import { environmentShadowPlan } from '@/fusion/environmentShadow'
import { applyFinishParams, createFinishPass, createFinishUniforms, disposeFinish, setFinishLut } from './finish'
import { applyFusionParams, applyGroundingParams } from './fusion'
import { applyMaskParams, createMaskPass, createMaskUniforms } from './masks'
import { createTileMapping } from './nodes'
import {
  applyAdjustParams,
  createAdjustUniforms,
  createBackgroundAdjustPass,
  createCharacterAdjustPass,
  createGlobalAdjustPass,
  createLocalUniforms,
  createToneCoefPass,
  createTonePass,
  unpremultiply,
  type AdjustUniforms,
  type LocalTone,
} from './grade'
import {
  createCharacterPass,
  createCharPrepPass,
  createCompositePass,
  createDisplayPass,
  createDepthNodes,
  createEncodePass,
  createPlacement,
  createPresentPass,
  DEBUG_VIEW_INDEX,
  PREVIEW_LIGHTS,
  type DepthTextures,
  type LayerTextures,
} from './passes'
import { applyPostParams, createPostPasses, createPostUniforms, disposePostPasses, renderPost, resizePostPasses, BLOOM_SIZE } from './post'
import { SURROUND, type Backdrop } from './backdrop'
import { Scene3D, type Scene3dInput } from './scene3d'
import { applyShadowParams, createShadowPass, createShadowUniforms } from './shadow'
import { applyShadowMapParams, createShadowMapPass, createShadowMapUniforms } from './shadowMap'
import { planTiles, tilePlan, WHOLE_PIXELS, type Rect } from './tiling'
import { createWarpPass, WARP_LAYERS, type WarpLayer } from './warp'
import { srgbToLinear } from '@/algo/color'
import type { AtmosphereParams } from '@/atmosphere/service'
import { fitWithin, type Size, type ViewTransform } from '@/algo/geometry'
import { rowStride, unpackRows, WEBGPU_ROW_ALIGNMENT } from '@/algo/readback'
import type { DepthResult } from '@/depth/protocol'
import type { DepthEditRaster } from '@/fusion/depthEdit'
import { OCCLUSION_MODES } from '@/focus/model'
import type { FocusParams } from '@/focus/params'
import type { BackgroundRelightParams } from '@/fusion/bgRelight'
import type { FusionParams } from '@/fusion/params'
import { radianceFrame, radianceTransform } from '@/fusion/influence'
import { distortionReach } from '@/grade/distortion'
import { GRADE_LEVELS, type GradeLevel } from '@/grade/model'
import { getLut } from '@/grade/luts'
import type { MaskParams } from '@/grade/mask'
import type { BrushMasks } from '@/grade/maskBrush'
import type { GradeParams } from '@/grade/params'
import type { PostParams } from '@/grade/post'
import type { MatteMap, NormalMap } from '@/fusion/protocol'
import type { ShadowParams } from '@/fusion/shadow'
import { IDENTITY_WARP, isIdentityWarp, WARP_SEGMENTS, warpMesh, type Bounds, type CharWarp } from '@/fusion/warp'
import type { RegionMask } from '@/focus/regions'
import { decodeOriginal } from '@/io/decode'
import type { BallPreview } from '@/lighting/preview'
import { DEFAULT_DEPTH_COLORMAP, fillColormapData, type DepthColormapId } from '@/spatial/depthColormap'
import { clampScaleFactor, depthScaleFor } from '@/spatial/depthScale'
import { getAsset, type AssetRef } from '@/state/assets'
import type { DebugView } from '@/state/depth'
import type { DocState } from '@/state/store'

export interface EngineOptions {
  forceWebGL?: boolean
  /** 预览渲染的长边上限（像素） */
  previewMaxEdge?: number
  /** 测试用：把纹理尺寸上限限制得比显卡更小 */
  textureLimit?: number
  /** 测试用：总是分块导出，并指定块的边长 */
  exportTile?: number
}

/** 导出结果中完整宽度的一条像素带 */
export interface ImageBand {
  /** 起始行与行数 */
  y: number
  height: number
  /** 紧密排列、首行在上的 RGBA8（sRGB） */
  pixels: Uint8Array
}

export interface ExportOptions {
  /** 按从上到下的顺序收到各条像素带 */
  onBand: (band: ImageBand) => Promise<void> | void
  /** 每渲染完一块调用一次 */
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}

/** 预设缩略图的长边上限（像素） */
export const THUMBNAIL_EDGE = 240

/** 一张缩略图使用的调色和后期参数 */
export interface ThumbnailParams {
  grade: GradeParams | null
  post: PostParams | null
}

/** 一组缩略图：尺寸相同，每张为紧密排列、首行在上的 RGBA8（sRGB） */
export interface Thumbnails extends Size {
  pixels: Uint8Array[]
}

function makePlaceholder(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1)
  t.colorSpace = THREE.SRGBColorSpace
  t.needsUpdate = true
  return t
}

/** 原始数据纹理（不做色彩空间转换），线性过滤，默认无 mipmap。 */
function dataTexture(data: Uint8Array | Uint16Array, width: number, height: number, type: THREE.TextureDataType, mipmaps = false): THREE.DataTexture {
  const t = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, type)
  t.colorSpace = THREE.NoColorSpace
  t.flipY = false
  t.generateMipmaps = mipmaps
  t.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter
  t.magFilter = THREE.LinearFilter
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping
  t.needsUpdate = true
  return t
}

/** 深度视图的色带：256×1，存 sRGB 编码值，着色器中解码。 */
function makeColormap(id: DepthColormapId = DEFAULT_DEPTH_COLORMAP): THREE.DataTexture {
  const n = 256
  const data = new Uint8Array(n * 4)
  fillColormapData(id, data)
  return dataTexture(data, n, 1, THREE.UnsignedByteType)
}

function depthPlaceholder(): DepthTextures {
  return {
    coef: dataTexture(new Uint16Array(4), 1, 1, THREE.HalfFloatType),
    aux: dataTexture(new Uint16Array(4), 1, 1, THREE.HalfFloatType),
    normal: dataTexture(new Uint8Array([128, 128, 255, 0]), 1, 1, THREE.UnsignedByteType),
  }
}

function depthTextures(result: DepthResult): DepthTextures {
  const { width, height } = result.guideSize
  return {
    coef: dataTexture(result.coefHalf, width, height, THREE.HalfFloatType),
    aux: dataTexture(result.auxHalf, width, height, THREE.HalfFloatType, result.kind === 'background'),
    normal: dataTexture(result.normal, width, height, THREE.UnsignedByteType),
  }
}

export type DepthLayer = 'background' | 'character'

/** 前后对比（只影响预览）：raw 为直接贴上去，不做融合、景深、遮挡和调色；grade 为调色前的结果 */
export type CompareMode = 'off' | 'raw' | 'grade'

export interface FusionDisplay {
  compare: CompareMode
  /** 预览中显示立绘的融合法线 */
  showNormals: boolean
  /** 预览中用红色叠加显示深度遮挡的遮罩 */
  showMask: boolean
  /** 预览只显示背景原图，不画立绘，也不做任何处理（相机标定步骤） */
  original: boolean
  /** 立绘半透明地叠加深度伪彩色（摆放步骤中使用深度画笔时） */
  relief: boolean
  /** 显示镜头失真（镜头、导出步骤中）；其他步骤的画布控件需要与未失真的画面对位 */
  distortion: boolean
  /** 预览中用红色叠加显示这一项局部调整的蒙版（序号），−1 为不显示 */
  maskOverlay: number
  /** 预览中临时隐藏立绘及其投影/倒影（例如「场景」标定视图下专心对齐背景） */
  hideCharacter?: boolean
}

/** 导出和缩略图的显示方式：处理后的合成结果，不带调试视图、灰球、对比和遮罩预览 */
const FINAL_DISPLAY: FusionDisplay = { compare: 'off', showNormals: false, showMask: false, original: false, relief: false, distortion: true, maskOverlay: -1, hideCharacter: false }

interface Effects {
  dof: boolean
  occlusion: boolean
  /** 水体遮挡中有倒影 */
  reflection: boolean
  shadow: boolean
  /** 阴影贴图：贴合表面的投影或立绘自身的投影 */
  shadowMap: boolean
  /** 雾：分层加在背景预处理和立绘层调整中；尘埃：加在合成 pass 中 */
  fog: boolean
  dust: boolean
  /** 三级调整与全局调色 */
  grade: boolean
  /** 各级是否有局部调整 */
  local: Record<GradeLevel, boolean>
  /** 局部调整 pass：有起作用的局部调整，或者预览中显示其中一项的蒙版 */
  masks: boolean
  maskOverlay: boolean
  /** 后期效果，以及其中需要单独 pass 的 Bloom/Halation、光学扩散、柔焦、光束和其中的轮廓光束、光晕的可见度 */
  post: boolean
  bloom: boolean
  diffusion: boolean
  softFocus: boolean
  /** 钝化：从全局调整结果的 mipmap 采样 */
  soften: boolean
  distortion: boolean
  rays: boolean
  rim: boolean
  flare: boolean
  /** 有调色或后期时，8 位输出前加抖动 */
  dither: boolean
}

export interface DebugSettings {
  view: DebugView
  overlay: number
  edgeAlign: boolean
  /** 真实深度等深线叠加所需的深度缩放参数（仅在绝对/已校准深度下生效） */
  depthScale?: { a: number; b: number; far: number }
  /** 深度视图自适应色带映射的有效距离范围（米） */
  depthRange?: { min: number; max: number }
  /** 深度视图是否使用对数距离映射（大景深自动启用，室内/近景为线性） */
  depthLog?: boolean
  /** 深度视图伪彩色带方案 */
  colormap?: DepthColormapId
  metricOverlay?: boolean
}

function bitmapTexture(bitmap: ImageBitmap): THREE.Texture {
  const t = new THREE.Texture(bitmap)
  t.colorSpace = THREE.SRGBColorSpace
  t.flipY = false
  t.generateMipmaps = true
  t.minFilter = THREE.LinearMipmapLinearFilter
  t.magFilter = THREE.LinearFilter
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping
  t.needsUpdate = true
  return t
}

function linearTarget(width: number, height: number, mipmaps = false, filter: THREE.MagnificationTextureFilter = THREE.LinearFilter): THREE.RenderTarget {
  return new THREE.RenderTarget(width, height, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    generateMipmaps: mipmaps,
    minFilter: mipmaps ? THREE.LinearMipmapLinearFilter : filter,
    magFilter: filter,
  })
}

function byteTarget(width: number, height: number): THREE.RenderTarget {
  return new THREE.RenderTarget(width, height, { type: THREE.UnsignedByteType, depthBuffer: false })
}

/** 变形后的立绘各层，格式与原纹理一致：立绘与融合法线、边缘带带 mipmap */
function warpTargets(): Record<WarpLayer, THREE.RenderTarget> {
  const bytes = (mipmaps: boolean) =>
    new THREE.RenderTarget(1, 1, {
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      generateMipmaps: mipmaps,
      minFilter: mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    })
  return {
    character: linearTarget(1, 1, true),
    coef: linearTarget(1, 1),
    aux: linearTarget(1, 1),
    depthNormal: bytes(false),
    depthEdit: linearTarget(1, 1),
    normal: bytes(true),
    rim: bytes(true),
  }
}

/** 变形后立绘纹理的面积上限：原立绘面积的 2 倍，至少 2048²，避免把四角拉得很远时占用过多显存 */
const WARP_AREA = 2
const WARP_MIN_AREA = 2048 * 2048
/** 变形后的纹理尺寸取这个数的倍数，拖动时不必每次都重新分配 */
const WARP_ROUND = 32

/** 合成用的中间图层，尺寸与渲染目标相同（弥散圆统计块为 1/16，各级局部调整的引导滤波系数为 1/4）；镜像的立绘层 mirror 与倒影在用到时才分配 */
type LayerKey = keyof LayerTextures | 'tone' | 'adjusted' | 'mirror'
const COEF = { background: 'backgroundCoef', character: 'characterCoef', global: 'globalCoef' } as const satisfies Record<GradeLevel, string>
type CoefKey = (typeof COEF)[GradeLevel]
const COEF_KEYS: readonly string[] = Object.values(COEF)
const MIRROR_KEYS = ['mirror', 'reflection'] as const
type LayerTargets = Record<LayerKey | 'tiles' | CoefKey, THREE.RenderTarget>
type SkipLayers = Partial<Record<LayerKey | CoefKey, boolean>>

const tileCount = (n: number) => Math.max(1, Math.ceil(n / TILE))
const coefSize = (n: number) => Math.max(1, Math.ceil(n / 4))

/** 创建中间图层（1×1，由 sizeLayers 设置尺寸）。Bloom、光束等金字塔和钝化从全局调整结果的 mipmap 采样 */
function layerTargets(adjustedMips = true): LayerTargets {
  const target = (mipmaps = false) => linearTarget(1, 1, mipmaps)
  return {
    background: target(true),
    prep: target(true),
    tiles: linearTarget(1, 1, false, THREE.NearestFilter),
    backgroundDof: target(),
    character: target(true),
    characterAdjusted: target(true),
    mirror: target(),
    reflection: target(true),
    characterDepth: target(true),
    characterDof: target(),
    occlusion: target(),
    shadow: target(true),
    composited: target(),
    adjusted: target(adjustedMips),
    graded: target(),
    tone: target(true),
    backgroundCoef: target(true),
    characterCoef: target(true),
    globalCoef: target(true),
  }
}

/** 按渲染目标的尺寸设置中间图层；skip 中的图层在这次渲染中用不到，保持 1×1 */
function sizeLayers(targets: Partial<LayerTargets>, width: number, height: number, skip: SkipLayers = {}): void {
  for (const [key, rt] of Object.entries(targets) as [keyof LayerTargets, THREE.RenderTarget][]) {
    if ((key !== 'tiles' && skip[key]) || (MIRROR_KEYS as readonly string[]).includes(key)) continue
    if (key === 'tiles') rt.setSize(tileCount(width), tileCount(height))
    else if (COEF_KEYS.includes(key)) rt.setSize(coefSize(width), coefSize(height))
    else rt.setSize(width, height)
  }
}

/** 渲染方式：预览（叠加调试视图）、整幅导出、分块导出前的整幅代理渲染（到全局调整和 Bloom、光束为止）、分块导出的一块 */
type RenderMode = 'preview' | 'full' | 'proxy' | 'tile'

/** 渲染目标在输出图像中的范围（像素） */
interface Frame extends Rect {
  outWidth: number
  outHeight: number
}

/**
 * 渲染引擎：持有 WebGPURenderer（必要时回退 WebGL2）和所有 GPU 资源。
 * 管线：立绘预处理 → 文档空间的分层合成（预览分辨率，见 renderDocument）→ 视口显示；导出时以背景原图的分辨率合成后编码（见 renderExport）。
 */
export class Engine {
  readonly renderer: THREE.WebGPURenderer
  readonly capabilities: GpuCapabilities
  private readonly previewMaxEdge: number

  private readonly placeholder = makePlaceholder()
  // 每个图层各用一套占位纹理：three.js 按纹理 uuid 合并 uniform，共用时替换其中一个图层会失效
  private readonly depthPlaceholder: Record<DepthLayer, DepthTextures> = { background: depthPlaceholder(), character: depthPlaceholder() }
  private readonly colormap = makeColormap()
  private colormapId: DepthColormapId = DEFAULT_DEPTH_COLORMAP
  private readonly normalPlaceholder = dataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.UnsignedByteType)
  /** 没有边缘带数据时不加轮廓光的边缘带：r = 1 在带外，g = b 表示没有线稿 */
  private readonly rimPlaceholder = dataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.UnsignedByteType)
  private charNormal: { map: NormalMap; texture: THREE.DataTexture; rim: THREE.DataTexture } | null = null
  private fusionParams: FusionParams | null = null
  private interacting = false
  /** 去除残留底色：参数是否开启、Worker 的估计结果、立绘预处理当前是否用上了它 */
  private decontaminate = false
  private matte: { map: MatteMap; foreground: THREE.DataTexture; background: THREE.DataTexture } | null = null
  private matteApplied = false
  private readonly mattePlaceholders = [makePlaceholder(), makePlaceholder()] as const
  private display: FusionDisplay = { compare: 'off', showNormals: false, showMask: false, original: false, relief: false, distortion: false, maskOverlay: -1 }
  private focus: FocusParams | null = null
  private shadowParams: ShadowParams | null = null
  private regions: { mask: RegionMask; texture: THREE.DataTexture } | null = null
  private grade: GradeParams | null = null
  private masks: MaskParams | null = null
  private atmosphereParams: AtmosphereParams | null = null
  private brushMasks: { masks: BrushMasks; textures: [THREE.DataTexture, THREE.DataTexture] } | null = null
  private postParams: PostParams | null = null
  private bgRelightParams: BackgroundRelightParams | null = null
  private bgRelightKey = ''
  private readonly depth: Record<DepthLayer, { result: DepthResult; textures: DepthTextures } | null> = { background: null, character: null }
  /** 立绘深度修正的增量（RGBA16F，r 为增量）；没有修正时为 null */
  private depthEdit: THREE.DataTexture | null = null
  private editRaster: DepthEditRaster | null = null
  private readonly editPlaceholder = dataTexture(new Uint16Array(4), 1, 1, THREE.HalfFloatType)
  private readonly charRT = linearTarget(1, 1, true)
  private readonly charMips = createCharacterMips(this.charRT)
  /** 立绘纹理节点：预处理后的立绘，或变形后的立绘 */
  private readonly characterNode: THREE.TextureNode
  private readonly shadowCharacter: THREE.TextureNode
  /** 角色局部 UV 中、受光后的预乘辐亮度。AO 或投影单独启用时不分配。 */
  private readonly radianceRT = linearTarget(1, 1, true)
  private readonly surfaceRT = linearTarget(SURFACE_GRID.width, SURFACE_GRID.height)
  private readonly warpPass = createWarpPass(WARP_SEGMENTS, this.placeholder)
  private readonly warpTargets = warpTargets()
  private warp: CharWarp = IDENTITY_WARP
  /** 变形后的包围盒（立绘 UV）；没有变形时为 null */
  private warpBox: Bounds | null = null
  /** 立绘或它的深度、法线、变形有变化，需要重新变形并更新各 pass 的纹理 */
  private warpDirty = false
  private charSize: Size = { width: 1, height: 1 }
  private readonly docRT = linearTarget(1, 1, true)
  private readonly layers = layerTargets()

  private readonly tile = createTileMapping()
  private readonly placement = createPlacement(this.tile)
  private readonly backgroundNode
  private readonly layerNodes: Record<keyof LayerTargets, THREE.TextureNode>
  private readonly depthNodes
  private readonly dof = createDofUniforms()
  private readonly emptyRegions = this.dof.regions.value
  private readonly shadow = createShadowUniforms()
  private readonly shadowMap = createShadowMapUniforms()
  /** 阴影贴图（光源空间，带 mipmap）：只在立绘、摆放或主光源变化时重新生成，见 renderShadowMap */
  private readonly shadowMapRT = linearTarget(1, 1, true)
  private readonly shadowMapNode = texture(this.shadowMapRT.texture)
  private shadowMapKey = ''
  /** 立绘纹理或深度变化时加 1，阴影贴图需要重新生成 */
  private shadowMapVersion = 0
  private readonly environmentShadow
  private readonly sunMap = createSunMap()
  private postField: SunField | undefined
  private readonly atmosphere = createAtmosphereUniforms(this.placement.uniforms.docSize)
  private readonly adjust = Object.fromEntries(GRADE_LEVELS.map((level) => [level, createAdjustUniforms()])) as Record<GradeLevel, AdjustUniforms>
  private readonly local = createLocalUniforms()
  private readonly maskUniforms = createMaskUniforms()
  private readonly finish = createFinishUniforms()
  private readonly post = createPostUniforms()
  private readonly postPasses
  private readonly charPrep
  private readonly bgRelight
  private readonly sunlight = createSunField()
  private readonly character
  /** 预览时叠加在合成结果上的调试视图和灰球 */
  private readonly debugView
  private readonly present
  private readonly encode
  private readonly quads: Record<
    | 'charPrep'
    | 'backgroundAdjust'
    | 'surface'
    | 'prep'
    | 'tiles'
    | 'backgroundDof'
    | 'characterAdjust'
    | 'characterDepth'
    | 'characterDof'
    | 'occlusion'
    | 'shadowMap'
    | 'shadow'
    | 'composite'
    | 'globalAdjust'
    | 'localAdjust'
    | 'finish'
    | 'display'
    | 'present'
    | 'encode'
    | 'toneCoef',
    THREE.QuadMesh
  >
  private readonly textureLimit: number
  private readonly exportTile: number | undefined
  /** 各级局部调整的 log2 亮度 */
  private readonly toneQuads: Record<GradeLevel, THREE.QuadMesh>

  private bgAssetId: string | null = null
  private charAssetId: string | null = null
  private bgTexture: THREE.Texture | null = null
  private charSource: THREE.Texture | null = null
  private doc: DocState | null = null
  private docSize: Size | null = null

  /** 3D 视图：打开时画布显示三维场景，二维合成照常渲染到 docRT */
  private scene3d: Scene3D | null = null
  private view3d = false
  private backdrop: Backdrop = 'dark'

  private docDirty = false
  /** 背景预处理、弥散圆统计和背景景深需要重算（背景、深度、焦点或光圈变化） */
  private backgroundDirty = true
  private viewDirty = false
  private frame = 0
  private disposed = false
  /** 导出期间不渲染预览：导出逐块修改统一量和图层绑定 */
  private exporting = false
  private deferredSync: (() => void) | null = null
  private syncing = false

  private constructor(renderer: THREE.WebGPURenderer, capabilities: GpuCapabilities, options: EngineOptions) {
    this.renderer = renderer
    this.capabilities = capabilities
    this.textureLimit = Math.min(capabilities.maxTextureSize, options.textureLimit ?? Infinity)
    this.exportTile = options.exportTile
    this.previewMaxEdge = Math.min(options.previewMaxEdge ?? 2048, this.textureLimit)

    this.charPrep = createCharPrepPass(this.placeholder, this.mattePlaceholders)
    const placement = this.placement
    this.backgroundNode = texture(this.placeholder, this.tile.toBackground(this.tile.uv))
    const characterNode = (this.characterNode = texture(this.charRT.texture, placement.charUV))
    this.shadowCharacter = texture(this.charRT.texture)
    this.depthNodes = createDepthNodes(placement, this.backgroundNode, characterNode, this.depthPlaceholder, this.editPlaceholder)
    const layer = (key: keyof LayerTargets) => texture(this.layers[key].texture)
    const nodes = (this.layerNodes = {
      background: layer('background'),
      prep: layer('prep'),
      tiles: layer('tiles'),
      backgroundDof: layer('backgroundDof'),
      character: layer('character'),
      characterAdjusted: layer('characterAdjusted'),
      mirror: layer('mirror'),
      reflection: layer('reflection'),
      characterDepth: layer('characterDepth'),
      characterDof: layer('characterDof'),
      occlusion: layer('occlusion'),
      shadow: layer('shadow'),
      composited: layer('composited'),
      adjusted: layer('adjusted'),
      graded: layer('graded'),
      tone: layer('tone'),
      backgroundCoef: layer('backgroundCoef'),
      characterCoef: layer('characterCoef'),
      globalCoef: layer('globalCoef'),
    })
    const dof = this.dof
    const atmosphere = this.atmosphere
    // 立绘的雾按立绘自身的深度（含深度起伏和修正）计算，倒影 pass 中随镜像的坐标一起变化
    const characterFogDepth = characterDepthNode(dof, this.depthNodes.character.depth, this.depthNodes.uniforms.hasCharDepth)
    const lt = (level: GradeLevel): LocalTone => ({ ...this.local, uv: this.tile.uv, tone: nodes.tone, coef: nodes[COEF[level]] })
    this.bgRelight = createBackgroundRelightNode({
      sunMap: this.sunMap.sampling,
      sunlight: this.sunlight,
      photo: { texture: this.backgroundNode, tile: this.tile, size: placement.uniforms.docSize },
      color: this.backgroundNode.rgb,
      p: placement.p,
      pixel: this.tile.pixel,
      uv: this.tile.uv,
      docSize: placement.uniforms.docSize,
      depth: this.depthNodes.background.depth,
      aux: this.depthNodes.textures.background.aux,
      sky: this.depthNodes.background.sky,
      normal: this.depthNodes.background.normal,
      hasBgDepth: this.depthNodes.uniforms.hasBgDepth,
    })
    this.environmentShadow = createEnvironmentShadow(placement, this.depthNodes, this.shadowCharacter, dof, this.sunMap.sampling)
    // 立绘 Light Wrap 从重光照与背景层调整后的 layers.background 采样，避免背景换光/变暗后立绘边缘漏出原图亮边
    this.character = createCharacterPass(placement, characterNode, nodes.background, this.normalPlaceholder, this.rimPlaceholder, {
      uniforms: this.shadowMap,
      map: this.shadowMapNode,
      relief: this.depthNodes.character.depth,
    }, this.environmentShadow.receive, {
      field: this.sunlight, aux: this.depthNodes.textures.background.aux, surface: texture(this.surfaceRT.texture),
    })
    this.debugView = createDisplayPass({ placement, depth: this.depthNodes, background: this.backgroundNode, colormap: this.colormap, layers: nodes, dof })
    this.present = createPresentPass(this.docRT.texture)
    this.encode = createEncodePass(this.placeholder, this.tile)
    this.postPasses = createPostPasses(this.post, nodes.adjusted, this.depthNodes.textures.background.aux, this.depthNodes.uniforms.hasBgDepth, nodes.character, this.character.rimGlow)
    const finishInputs = {
      image: nodes.adjusted,
      bloom: this.postPasses.bloomResult,
      diffusion: this.postPasses.diffusionResult,
      softFocus: this.postPasses.softFocusResult,
      rays: this.postPasses.raysResult,
      flareVisibility: this.postPasses.visibilityResult,
      tile: this.tile,
    }
    const quad = (m: THREE.NodeMaterial) => new THREE.QuadMesh(m)
    this.quads = {
      charPrep: quad(this.charPrep.material),
      // 背景层调整只改背景本身：立绘的融合和深度仍按原图计算；背景同步重光照在背景层调整前执行，自动带入雾、景深与前景遮挡
      backgroundAdjust: quad(createBackgroundAdjustPass(this.adjust.background, lt('background'), this.bgRelight.color, this.depthNodes.background.depth)),
      surface: quad(createSurfacePass(this.character.fusion.surface, placement.uniforms.docSize, nodes.background, this.depthNodes.textures.background)),
      prep: quad(
        createPrepPass(
          dof,
          applyFog(atmosphere, { color: nodes.background.rgb, p: placement.p, depth: this.depthNodes.background.depth, sky: this.depthNodes.background.sky }),
          this.depthNodes.background.depth,
        ),
      ),
      tiles: quad(createTilePass(dof, nodes.prep)),
      backgroundDof: quad(createBackgroundDofPass(dof, nodes.prep, nodes.tiles)),
      characterAdjust: quad(
        createCharacterAdjustPass(this.adjust.character, lt('character'), nodes.character, (color, alpha) =>
          applyFog(atmosphere, { color, alpha, p: placement.p, depth: characterFogDepth }),
        ),
      ),
      characterDepth: quad(
        createCharacterDepthPass(dof, {
          p: placement.p,
          uv: this.tile.uv,
          alpha: characterNode.a.mul(placement.inside),
          inside: placement.inside,
          relief: this.depthNodes.character.depth,
          hasRelief: this.depthNodes.uniforms.hasCharDepth,
          background: this.depthNodes.background.depth,
        }),
      ),
      characterDof: quad(createCharacterDofPass(dof, nodes.characterAdjusted, nodes.characterDepth)),
      occlusion: quad(createOcclusionPass(dof, nodes.prep, nodes.tiles, nodes.characterDepth)),
      shadowMap: quad(createShadowMapPass(this.shadowMap, placement, this.shadowCharacter, this.depthNodes.character.reliefAt)),
      shadow: quad(
        createShadowPass(
          this.shadow,
          placement,
          this.shadowCharacter,
          {
            aux: this.depthNodes.textures.background.aux, sky: this.depthNodes.background.sky, normal: this.depthNodes.background.normal,
            color: nodes.background, photo: this.backgroundNode,
            puddle: this.sunlight.puddle(this.tile.uv, this.backgroundNode.rgb),
            hasPuddles: this.sunlight.hasPuddles,
          },
          { uniforms: this.shadowMap, texture: this.shadowMapNode },
          texture(this.radianceRT.texture),
          (fallback, point) => this.sunlight.shadowTint(
            this.tile.uv, fallback, point, placement.uniforms.docSize, this.depthNodes.textures.background.aux,
          ),
          this.sunMap.sampling,
        ),
      ),
      composite: quad(createCompositePass({ placement, layers: nodes, dof, shadow: this.shadow, atmosphere })),
      globalAdjust: quad(createGlobalAdjustPass(this.adjust.global, lt('global'), nodes.composited)),
      // 有局部调整时，全局调整的结果先写入 graded（预览中它在终处理时才用到）
      localAdjust: quad(
        createMaskPass(this.maskUniforms, {
          image: nodes.graded,
          p: placement.p,
          uv: this.tile.uv,
          characterAdjusted: nodes.characterAdjusted,
          characterDof: nodes.characterDof,
          occlusion: nodes.occlusion,
          characterDepth: nodes.characterDepth,
          dof,
          backgroundDepth: this.depthNodes.background.depth,
          sky: this.depthNodes.background.sky,
          hasBackgroundDepth: this.depthNodes.uniforms.hasBgDepth,
        }),
      ),
      finish: quad(createFinishPass(this.finish, this.post, finishInputs)),
      display: quad(this.debugView.material),
      present: quad(this.present.material),
      encode: quad(this.encode.material),
      // 系数 pass 只读取 tone，三级共用
      toneCoef: quad(createToneCoefPass(lt('global'))),
    }
    this.toneQuads = {
      background: quad(createTonePass(this.adjust.background, this.bgRelight.color)),
      character: quad(createTonePass(this.adjust.character, unpremultiply(nodes.character), nodes.character.a)),
      global: quad(createTonePass(this.adjust.global, nodes.composited.rgb)),
    }
  }

  static async create(canvas: HTMLCanvasElement, options: EngineOptions = {}): Promise<Engine> {
    const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: false, forceWebGL: options.forceWebGL ?? false })
    await renderer.init()
    renderer.setPixelRatio(window.devicePixelRatio || 1)
    const capabilities = await detectCapabilities(renderer)
    return new Engine(renderer, capabilities, options)
  }

  get maxTextureSize(): number {
    return this.textureLimit
  }

  /** 导出分块之间会让出主线程。冻结整组场景参数和纹理，结束后只同步一次最新状态。 */
  syncWhenAvailable(sync: () => void): void {
    if (this.disposed) return
    if (this.exporting) {
      this.deferredSync = sync
      return
    }
    if (this.syncing) return sync()
    // 一次编辑可能同时更新十余个参数组，等最后一组就绪再统一上传。
    this.syncing = true
    try {
      sync()
    } finally {
      this.syncing = false
      this.syncDisplay()
    }
  }

  setInteracting(active: boolean): void {
    if (this.interacting === active) return
    this.interacting = active
    if (this.doc?.automation?.receiveShadow || this.shadowParams?.influence || this.shadowParams?.map) {
      this.docDirty = true
      this.schedule()
    }
  }

  setDocument(doc: DocState): void {
    if (doc === this.doc) return
    this.doc = doc
    this.syncBackground(doc)
    this.syncCharacter(doc)

    const t = doc.charTransform
    const u = this.placement.uniforms
    u.charCenter.value.set(t.x, t.y)
    u.charRotation.value = t.rotation
    u.charScale.value = Math.max(t.scale, 1e-6)
    u.charFlip.value = t.flipX ? -1 : 1
    u.hasChar.value = !this.display.hideCharacter && doc.character && this.charSource ? 1 : 0
    if (doc.charWarp !== this.warp) {
      this.warp = doc.charWarp
      this.warpDirty = true
    }
    this.docDirty = true
    this.schedule()
  }

  /** 打开 3D 视图并更新场景；null 为回到二维视图 */
  setScene3d(input: Scene3dInput | null): void {
    if (input) {
      if (!this.scene3d) {
        this.scene3d = new Scene3D({ character: this.layers.characterAdjusted.texture, characterDepth: this.layers.characterDepth.texture, document: this.docRT.texture })
        this.scene3d.setBackground(this.bgTexture)
        this.scene3d.setBackdrop(this.backdrop)
      }
      this.scene3d.update(input)
    }
    this.view3d = !!input
    this.viewDirty = true
    this.schedule()
  }

  /** 画布的底色随界面主题变化 */
  setBackdrop(backdrop: Backdrop): void {
    if (backdrop === this.backdrop) return
    this.backdrop = backdrop
    this.present.uniforms.surround.value = srgbToLinear(SURROUND[backdrop] / 255)
    this.scene3d?.setBackdrop(backdrop)
    this.viewDirty = true
    this.schedule()
  }

  setView(view: ViewTransform, viewport: Size): void {
    const u = this.present.uniforms
    u.zoom.value = view.zoom
    u.pan.value.set(view.panX, view.panY)
    // 半色调按网点在屏幕上的大小淡出，缩放后需要重新渲染
    if (this.post.halftone.value > 0) this.docDirty = true
    if (u.viewport.value.x !== viewport.width || u.viewport.value.y !== viewport.height) {
      u.viewport.value.set(viewport.width, viewport.height)
      this.renderer.setPixelRatio(window.devicePixelRatio || 1)
      this.renderer.setSize(viewport.width, viewport.height, false)
    }
    this.viewDirty = true
    this.schedule()
  }

  /** 设置某一图层的深度结果；同一个结果对象不会重复上传。 */
  setDepth(layer: DepthLayer, result: DepthResult | undefined): void {
    const current = this.depth[layer]
    if ((current?.result ?? undefined) === result) return
    if (current) for (const t of Object.values(current.textures)) t.dispose()
    const textures = result ? depthTextures(result) : null
    this.depth[layer] = result && textures ? { result, textures } : null
    const u = this.depthNodes.uniforms
    if (layer === 'background') {
      // 清空文档后可能不再渲染下一帧，在这里释放上一张照片的代理网格和深度引用。
      this.sunMap.clear()
      const nodes = this.depthNodes.textures.background
      const src = textures ?? this.depthPlaceholder.background
      nodes.coef.value = src.coef
      nodes.aux.value = src.aux
      nodes.normal.value = src.normal
      u.hasBgDepth.value = textures ? 1 : 0
      if (result) {
        this.debugView.uniforms.normalTexel.value.set(1 / Math.max(result.guideSize.width, 1), 1 / Math.max(result.guideSize.height, 1))
      }
      this.backgroundDirty = true
    } else {
      // 立绘深度随立绘一起变形，纹理在 applyWarp 中设置
      u.hasCharDepth.value = textures ? 1 : 0
      this.warpDirty = true
    }
    this.docDirty = true
    this.schedule()
  }

  /** 设置立绘深度修正的增量（M8.6b）；尺寸不变时只更新纹理数据 */
  setDepthEdit(raster: DepthEditRaster | null): void {
    if (raster === this.editRaster) return
    this.editRaster = raster
    const old = this.depthEdit
    if (!raster) {
      if (!old) return
      old.dispose()
      this.depthEdit = null
    } else {
      const { width, height, delta } = raster
      const reuse = old && old.image.width === width && old.image.height === height
      const data = reuse ? (old.image.data as Uint16Array) : new Uint16Array(width * height * 4)
      for (let i = 0; i < delta.length; i++) data[i * 4] = THREE.DataUtils.toHalfFloat(delta[i])
      if (reuse) old.needsUpdate = true
      else {
        old?.dispose()
        this.depthEdit = dataTexture(data, width, height, THREE.HalfFloatType)
      }
    }
    // 增量随立绘一起变形，纹理在 bindCharacter 中设置
    if (this.warpBox || this.depthEdit !== old) this.warpDirty = true
    this.shadowMapVersion++
    this.docDirty = true
    this.schedule()
  }

  setDebug(settings: DebugSettings): void {
    const u = this.debugView.uniforms
    u.view.value = DEBUG_VIEW_INDEX[settings.view]
    u.overlay.value = settings.overlay
    if (settings.depthScale) {
      u.depthScale.value.set(settings.depthScale.a, settings.depthScale.b, 1 / Math.max(settings.depthScale.far, 1e-4))
    }
    if (settings.depthRange) {
      const minZ = Math.max(0.05, settings.depthRange.min)
      const maxZ = Math.max(minZ + 0.05, settings.depthRange.max)
      u.depthRange.value.set(minZ, maxZ)
    }
    u.depthLog.value = settings.depthLog ? 1 : 0
    u.metricOverlay.value = settings.metricOverlay ? 1 : 0
    if (settings.colormap && settings.colormap !== this.colormapId) {
      this.colormapId = settings.colormap
      fillColormapData(settings.colormap, this.colormap.image.data as Uint8Array)
      this.colormap.needsUpdate = true
    }
    const edgeAlign = settings.edgeAlign ? 1 : 0
    if (this.depthNodes.uniforms.edgeAlign.value !== edgeAlign) this.backgroundDirty = true
    this.depthNodes.uniforms.edgeAlign.value = edgeAlign
    this.docDirty = true
    this.schedule()
  }

  /** 显示或隐藏灰球预览。导出时始终隐藏。 */
  setBallPreview(preview: BallPreview | null): void {
    const u = this.debugView.ball
    u.showBall.value = preview ? 1 : 0
    if (preview) {
      u.ballCenter.value.set(preview.center.x, preview.center.y)
      u.ballRadius.value = Math.max(preview.radius, 1)
      u.sh.forEach((node, k) => node.value.set(preview.ambient[k * 3], preview.ambient[k * 3 + 1], preview.ambient[k * 3 + 2]))
      u.lights.forEach((node, i) => {
        const l = preview.lights[i]
        node.direction.value.set(...(l?.direction ?? [0, 0, 1]))
        node.color.value.set(...(l?.color ?? [0, 0, 0]))
        node.softness.value = l?.softness ?? 0
      })
      if (preview.lights.length > PREVIEW_LIGHTS) console.warn('[engine] 灰球预览只使用前', PREVIEW_LIGHTS, '个光源')
    }
    this.docDirty = true
    this.schedule()
  }

  /** 设置融合参数；null 表示数据未就绪，立绘按原样显示。 */
  setFusion(params: FusionParams | null): void {
    this.fusionParams = params
    if (params) applyFusionParams(this.character.fusion, params)
    this.decontaminate = params?.decontaminate ?? false
    this.syncDisplay()
  }

  setSunField(field: SunField | undefined, transport?: SceneTransport, puddles?: Puddles): void {
    if (!this.sunlight.set(field, transport, puddles)) return
    this.postField = field?.posts?.length ? field : undefined
    this.backgroundDirty = true
    this.docDirty = true
    this.schedule()
  }

  /** 设置背景实时同步重光照参数；启用或切换状态时标记背景需要重绘。 */
  setBackgroundRelight(params: BackgroundRelightParams | null): void {
    // 无背景改动时也要更新原光与立绘投影的对应关系。
    this.bgRelightParams = params
    applyMotion(this.sunlight.motion, params)
    const key = backgroundRelightKey(params)
    if (this.bgRelightKey === key) return
    this.bgRelightKey = key
    this.backgroundDirty = true
    this.syncDisplay()
  }

  /** 设置景深与遮挡参数；null 表示关闭。 */
  setFocus(params: FocusParams | null): void {
    // 景深保持关闭时，弥散圆恒为 0。仍需更新立绘深度和遮挡，但无需因对焦距离变化重算背景。
    if (params && applyFocusParams(this.dof, params) && (params.dof || this.focus?.dof)) this.backgroundDirty = true
    this.focus = params
    this.syncDisplay()
  }

  /** 遮挡区域遮罩；同一个对象不会重复上传，null 为没有区域 */
  setOcclusionRegions(mask: RegionMask | null): void {
    if (this.regions?.mask === mask || (!this.regions && !mask)) return
    this.regions?.texture.dispose()
    this.regions = mask && { mask, texture: dataTexture(mask.data, mask.width, mask.height, THREE.UnsignedByteType) }
    this.dof.regions.value = this.regions?.texture ?? this.emptyRegions
    this.docDirty = true
    this.schedule()
  }

  /** 站立阴影；null 为不画阴影 */
  setShadow(params: ShadowParams | null): void {
    this.shadowParams = params
    if (params) {
      const bg = this.bgRelightParams
      this.sunlight.setCaster(params.cast.lightIndex, bg?.sun ?? null, this.doc?.lighting.ambient ?? 1, bg?.recovery ?? 0)
      this.sunMap.sampling.cast.value.set(...castSceneWeight(bg, this.doc?.lighting.lights ?? [], params.cast.lightIndex))
      applyShadowParams(this.shadow, params)
      applyShadowMapParams(this.shadowMap, params)
    }
    applyGroundingParams(this.character.fusion, params)
    this.syncDisplay()
  }

  /** 雾与尘埃；null 为没有背景深度 */
  setAtmosphere(params: AtmosphereParams | null): void {
    const prev = this.atmosphereParams
    // 雾加在背景预处理中：雾的参数或者有雾时的场景信息变化，背景需要重算；拖动立绘时只有接地点处的透过率变化
    if (params?.fog !== prev?.fog || (params?.fog && params.view !== prev?.view)) this.backgroundDirty = true
    this.atmosphereParams = params
    this.syncDisplay()
  }

  /** 三级调整的参数；null 为不调整 */
  setGrade(params: GradeParams | null): void {
    // 背景层调整变化时，背景预处理和背景景深需要重算
    if (params?.levels.background !== this.grade?.levels.background) this.backgroundDirty = true
    this.grade = params
    const lut = params?.creative.lut
    setFinishLut(this.finish, (lut && getLut(lut.id)) ?? null)
    this.syncDisplay()
  }

  /** 局部调整的参数；null 为没有局部调整 */
  setMasks(params: MaskParams | null): void {
    if (params === this.masks) return
    this.masks = params
    this.syncDisplay()
  }

  /** 局部调整的画笔蒙版；同一个对象不会重复上传，null 为没有画笔蒙版 */
  setBrushMasks(masks: BrushMasks | null): void {
    if ((this.brushMasks?.masks ?? null) === masks) return
    this.disposeBrushMasks()
    const u = this.maskUniforms
    if (masks) {
      const textures = masks.data.map((d) => dataTexture(d, masks.width, masks.height, THREE.UnsignedByteType)) as [THREE.DataTexture, THREE.DataTexture]
      this.brushMasks = { masks, textures }
    }
    u.brush.forEach((node, i) => (node.value = this.brushMasks?.textures[i] ?? u.placeholders[i]))
    this.docDirty = true
    this.schedule()
  }

  private disposeBrushMasks(): void {
    for (const t of this.brushMasks?.textures ?? []) t.dispose()
    this.brushMasks = null
  }

  /** 后期效果的参数；null 为没有后期 */
  setPost(params: PostParams | null): void {
    this.postParams = params
    this.syncDisplay()
  }

  setDisplay(display: FusionDisplay): void {
    // 退出对比或法线视图时，背景景深需要按最新参数重算
    if (display.compare !== this.display.compare || display.showNormals !== this.display.showNormals) this.backgroundDirty = true
    this.display = display
    this.syncDisplay()
  }

  /** 景深、遮挡和阴影是否生效：前后对比和法线视图显示未经处理的图层 */
  private effects(display: FusionDisplay): Effects {
    const raw = display.compare === 'raw' || display.showNormals
    const graded = !raw && display.compare !== 'grade'
    const grade = graded && !!this.grade
    const p = this.postParams
    const post = graded && !!p?.active
    const gradeActive = grade && (this.grade!.creative.active || GRADE_LEVELS.some((level) => this.grade!.levels[level].active))
    const hideChar = !!display.hideCharacter
    const occlusion = !raw && !hideChar && !!this.focus?.occlusion.enabled
    const water = OCCLUSION_MODES.indexOf('water')
    const masks = this.masks
    const maskOverlay = graded && !!masks && display.maskOverlay >= 0 && display.maskOverlay < masks.count
    return {
      dof: !raw && !!this.focus?.dof,
      occlusion,
      reflection: occlusion && !!this.focus?.occlusion.styles.some((s) => s.mode === water && s.reflection > 0),
      shadow: !raw && !hideChar && !!this.shadowParams && (this.shadowParams.contact.strength > 0 || this.shadowParams.cast.strength > 0 || !!this.shadowParams.influence),
      shadowMap: !raw && !hideChar && !!this.shadowParams?.map,
      fog: !raw && !!this.atmosphereParams?.fog,
      dust: !raw && !!this.atmosphereParams?.dust,
      grade,
      local: Object.fromEntries(GRADE_LEVELS.map((level) => [level, grade && !!this.grade?.levels[level].local])) as Record<GradeLevel, boolean>,
      masks: graded && (!!masks?.active || maskOverlay),
      maskOverlay,
      post,
      bloom: post && (p!.bloom > 0 || p!.halation > 0),
      diffusion: post && p!.diffusion > 0,
      softFocus: post && p!.softFocus > 0,
      soften: post && p!.soften > 0,
      distortion: post && display.distortion && p!.distortion !== 0,
      rays: post && (p!.rays > 0 || p!.raysRim > 0) && !!p!.raysLight,
      rim: post && p!.raysRim > 0 && !!p!.raysLight,
      flare: post && p!.flare > 0 && p!.flareCount > 0 && !!p!.flareLight,
      dither: gradeActive || !!(graded && masks?.active) || post,
    }
  }

  private syncDisplay(display = this.display): void {
    if (this.syncing) return
    const hidden = this.doc?.fusion.influence.hideCharacter && !display.showNormals && !display.showMask && !display.relief
    this.placement.uniforms.hasChar.value = !display.hideCharacter && !hidden && this.doc?.character && this.charSource ? 1 : 0
    const fusion = this.character.fusion
    fusion.enabled.value = this.fusionParams && display.compare !== 'raw' ? 1 : 0
    // 对比直接贴上去的效果时，立绘保留原来的边缘
    const matte = !!this.matte && this.decontaminate && fusion.enabled.value === 1
    if (matte !== this.matteApplied) {
      this.matteApplied = matte
      this.prepCharacter()
    }
    fusion.showNormals.value = display.showNormals ? 1 : 0
    const effects = this.effects(display)
    applyBackgroundRelightParams(this.bgRelight.uniforms, this.bgRelightParams, display.compare !== 'raw' && !display.showNormals)
    this.dof.bypass.value = effects.dof ? 0 : 1
    this.dof.occlusion.value = effects.occlusion ? 1 : 0
    this.dof.showMask.value = display.showMask && effects.occlusion ? 1 : 0
    this.debugView.uniforms.relief.value = display.relief ? 1 : 0
    this.shadow.enabled.value = effects.shadow ? 1 : 0
    this.shadowMap.self.value = effects.shadowMap ? this.shadowParams!.map!.self : 0
    applyAtmosphereParams(this.atmosphere, this.atmosphereParams, effects, this.focus)
    for (const level of GRADE_LEVELS) {
      const params = this.grade?.levels[level]
      if (params) applyAdjustParams(this.adjust[level], params, effects.grade)
      else this.adjust[level].enabled.value = 0
    }
    applyFinishParams(this.finish, this.grade?.creative ?? null, effects.grade)
    applyMaskParams(this.maskUniforms, this.masks, effects.masks, effects.maskOverlay ? display.maskOverlay : -1)
    this.debugView.uniforms.mask.value = effects.maskOverlay ? 1 : 0
    applyPostParams(this.post, this.postParams, effects.post, effects.distortion)
    this.encode.dither.value = effects.dither ? 1 : 0
    this.syncPresent()
    this.docDirty = true
    this.schedule()
  }

  /** 视口显示合成结果，或者背景原图；原图的像素正好落在量化级上，不需要抖动 */
  private syncPresent(): void {
    const original = this.display.original && !!this.bgTexture
    this.present.document.value = original ? this.bgTexture! : this.docRT.texture
    this.present.uniforms.dither.value = !original && this.effects(this.display).dither ? 1 : 0
    this.viewDirty = true
  }

  /** 设置去除残留底色用的前景色与背景色；同一个对象不会重复上传。 */
  setCharacterMatte(map: MatteMap | null): void {
    if ((this.matte?.map ?? null) === map) return
    this.disposeMatte()
    if (map) {
      // 存的是 sRGB 编码值，着色器在编码空间中求解，不做解码
      const raw = (data: Uint8Array) => dataTexture(data, map.width, map.height, THREE.UnsignedByteType)
      this.matte = { map, foreground: raw(map.foreground), background: raw(map.background) }
    }
    // 先恢复原来的边缘，有新数据时 syncDisplay 再按参数处理
    const applied = this.matteApplied
    this.matteApplied = false
    if (applied) this.prepCharacter()
    this.syncDisplay()
  }

  private disposeMatte(): void {
    this.matte?.foreground.dispose()
    this.matte?.background.dispose()
    this.matte = null
  }

  /** 立绘预处理：转为线性预乘 alpha，按需去除残留底色 */
  private prepCharacter(): void {
    if (!this.charSource) return
    const u = this.charPrep.uniforms
    u.matte.value = this.matteApplied ? 1 : 0
    this.charPrep.foreground.value = this.matte?.foreground ?? this.mattePlaceholders[0]
    this.charPrep.background.value = this.matte?.background ?? this.mattePlaceholders[1]
    this.renderer.setRenderTarget(this.charRT)
    this.quads.charPrep.render(this.renderer)
    if (this.capabilities.backend === 'webgl2') this.charMips.render(this.renderer)
    this.renderer.setRenderTarget(null)
    this.warpDirty = true
    this.docDirty = true
  }

  /** 设置立绘的融合法线；同一个对象不会重复上传。 */
  setCharacterNormals(map: NormalMap | null): void {
    if ((this.charNormal?.map ?? null) === map) return
    this.charNormal?.texture.dispose()
    this.charNormal?.rim.dispose()
    // 带 mipmap：立绘缩小时线稿遮罩按覆盖比例过滤，不会断续地漏掉描边
    this.charNormal = map
      ? { map, texture: dataTexture(map.data, map.width, map.height, THREE.UnsignedByteType, true), rim: dataTexture(map.rim, map.width, map.height, THREE.UnsignedByteType, true) }
      : null
    if (this.capabilities.backend === 'webgl2' && this.charNormal) {
      this.charMips.render(this.renderer, this.charNormal.texture)
      this.charMips.render(this.renderer, this.charNormal.rim)
    }
    this.warpDirty = true
    this.docDirty = true
    this.schedule()
  }

  private syncBackground(doc: DocState): void {
    const id = doc.background?.id ?? null
    if (id === this.bgAssetId) return
    this.bgAssetId = id
    this.bgTexture?.dispose()
    this.bgTexture = null
    const asset = id ? getAsset(id) : undefined
    if (asset) {
      this.bgTexture = bitmapTexture(asset.bitmap)
      this.docSize = { width: asset.width, height: asset.height }
      const preview = fitWithin(this.docSize, this.previewMaxEdge)
      this.docRT.setSize(preview.width, preview.height)
      sizeLayers(this.layers, preview.width, preview.height)
      this.placement.uniforms.docSize.value.set(asset.width, asset.height)
      this.present.uniforms.docSize.value.set(asset.width, asset.height)
      resizePostPasses(this.postPasses, this.docSize)
    } else {
      this.docSize = null
    }
    this.backgroundNode.value = this.bgTexture ?? this.placeholder
    this.backgroundDirty = true
    this.scene3d?.setBackground(this.bgTexture)
    this.syncPresent()
  }

  private syncCharacter(doc: DocState): void {
    const id = doc.character?.id ?? null
    if (id === this.charAssetId) return
    this.charAssetId = id
    this.charSource?.dispose()
    this.charSource = null
    // 前景色估计属于上一张立绘
    this.disposeMatte()
    this.matteApplied = false
    this.warpDirty = true
    const asset = id ? getAsset(id) : undefined
    if (!asset) return
    this.charSource = bitmapTexture(asset.bitmap)
    this.charSource.generateMipmaps = false
    this.charSource.minFilter = THREE.NearestFilter
    this.charSource.magFilter = THREE.NearestFilter
    this.charRT.setSize(asset.width, asset.height)
    this.charSize = { width: asset.width, height: asset.height }
    this.charPrep.source.value = this.charSource
    this.charPrep.uniforms.texel.value.set(1 / asset.width, 1 / asset.height)
    this.prepCharacter()
  }

  /** 立绘变形：把立绘各层画到变形后的包围盒里（没有变形时直接使用原来的纹理），再更新各 pass 的纹理和摆放 */
  private applyWarp(): void {
    this.warpDirty = false
    this.warpBox = null
    const targets = this.warpTargets
    if (this.charSource && !isIdentityWarp(this.warp)) {
      const { width, height } = this.charSize
      const mesh = warpMesh(this.warp)
      // 包围盒左上角对齐原立绘的像素并留出一个像素，没有变形的地方按原像素复制，不会因重采样变模糊
      const b = mesh.bounds
      const x0 = (Math.floor(b.x0 * width) - 1) / width
      const y0 = (Math.floor(b.y0 * height) - 1) / height
      const bw = (b.x1 - x0) * width + 1
      const bh = (b.y1 - y0) * height + 1
      // 按原立绘的分辨率变形，受纹理上限和面积上限约束
      const k = Math.min(1, this.textureLimit / Math.max(bw, bh), Math.sqrt(Math.max(WARP_AREA * width * height, WARP_MIN_AREA) / (bw * bh)))
      const fit = (n: number) => Math.min(this.textureLimit, Math.max(1, Math.ceil(n / WARP_ROUND) * WARP_ROUND))
      // 立绘纹理的尺寸取整后，包围盒向右下扩展到正好覆盖整个纹理
      const cw = fit(bw * k)
      const ch = fit(bh * k)
      const box = { x0, y0, x1: x0 + cw / (k * width), y1: y0 + ch / (k * height) }
      this.warpBox = box
      this.warpPass.setMesh(mesh, box)
      const sources = this.warpSources()
      for (const layer of WARP_LAYERS) {
        const src = sources[layer]
        const rt = targets[layer]
        if (!src) {
          rt.setSize(1, 1)
          continue
        }
        if (layer === 'character') rt.setSize(cw, ch)
        else rt.setSize(fit((box.x1 - box.x0) * src.width * k), fit((box.y1 - box.y0) * src.height * k))
        this.warpPass.render(this.renderer, layer, src.texture, rt)
      }
      this.renderer.setRenderTarget(null)
    } else for (const rt of Object.values(targets)) rt.setSize(1, 1)
    this.bindCharacter()
    this.docDirty = true
  }

  private warpSources(): Record<WarpLayer, { texture: THREE.Texture; width: number; height: number } | null> {
    const depth = this.depth.character
    const guide = depth?.result.guideSize
    const normals = this.charNormal
    const size = normals && { width: normals.map.width, height: normals.map.height }
    return {
      character: { texture: this.charRT.texture, ...this.charSize },
      coef: depth && guide ? { texture: depth.textures.coef, ...guide } : null,
      aux: depth && guide ? { texture: depth.textures.aux, ...guide } : null,
      depthNormal: depth && guide ? { texture: depth.textures.normal, ...guide } : null,
      depthEdit: this.depthEdit ? { texture: this.depthEdit, width: this.depthEdit.image.width, height: this.depthEdit.image.height } : null,
      normal: normals && size ? { texture: normals.texture, ...size } : null,
      rim: normals && size ? { texture: normals.rim, ...size } : null,
    }
  }

  /** 把立绘的纹理节点指向原纹理或变形后的纹理，并设置立绘纹理覆盖的范围 */
  private bindCharacter(): void {
    const box = this.warpBox
    const targets = this.warpTargets
    const pick = (layer: WarpLayer, source: THREE.Texture | undefined, fallback: THREE.Texture) => (source ? (box ? targets[layer].texture : source) : fallback)
    const character = box ? targets.character.texture : this.charRT.texture
    this.shadowMapVersion++
    this.characterNode.value = character
    this.shadowCharacter.value = character
    const depth = this.depth.character?.textures
    const placeholder = this.depthPlaceholder.character
    const nodes = this.depthNodes.textures.character
    nodes.coef.value = pick('coef', depth?.coef, placeholder.coef)
    nodes.aux.value = pick('aux', depth?.aux, placeholder.aux)
    nodes.normal.value = pick('depthNormal', depth?.normal, placeholder.normal)
    nodes.edit.value = pick('depthEdit', this.depthEdit ?? undefined, this.editPlaceholder)
    this.character.characterNormal.value = pick('normal', this.charNormal?.texture, this.normalPlaceholder)
    this.character.characterRim.value = pick('rim', this.charNormal?.rim, this.rimPlaceholder)

    const { width, height } = this.charSize
    const u = this.placement.uniforms
    u.charSize.value.set(box ? (box.x1 - box.x0) * width : width, box ? (box.y1 - box.y0) * height : height)
    u.charOffset.value.set(box ? ((box.x0 + box.x1) / 2 - 0.5) * width : 0, box ? ((box.y0 + box.y1) / 2 - 0.5) * height : 0)
    // 边缘带的距离以原边缘带图的长边为单位，换算到当前纹理的像素
    const map = this.charNormal?.map
    const density = map && box ? targets.rim.width / ((box.x1 - box.x0) * map.width) : 1
    this.character.fusion.rimLong.value = map ? Math.max(map.width, map.height) * density : 1
  }

  private schedule(): void {
    if (this.frame || this.disposed) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.renderFrame()
    })
  }

  /** 把各图层的纹理节点指向一组渲染目标 */
  private bindLayers(targets: LayerTargets): void {
    for (const key of Object.keys(targets) as (keyof LayerTargets)[]) this.layerNodes[key].value = targets[key].texture
  }

  /** 设置渲染目标在输出图像中的位置，以及按渲染目标、输出图像换算的尺寸 */
  private setFrame(f: Frame, targets: LayerTargets, tiled: boolean): void {
    const t = this.tile.uniforms
    t.offset.value.set(f.x / f.outWidth, f.y / f.outHeight)
    t.scale.value.set(f.width / f.outWidth, f.height / f.outHeight)
    t.pixel.value.set(f.x, f.y)
    const long = Math.max(f.outWidth, f.outHeight)
    const u = this.dof
    u.targetSize.value.set(f.width, f.height)
    u.targetLong.value = long
    u.tileSize.value.set(targets.tiles.width, targets.tiles.height)
    this.character.fusion.targetScale.value = f.outWidth / this.docSize!.width
    this.local.size.value.set(f.width, f.height)
    this.local.outSize.value.set(f.outWidth, f.outHeight)
    this.local.long.value = long
    // 分块时系数纹理来自预览分辨率的整幅渲染
    const coef = targets.backgroundCoef
    this.local.coefShift.value = tiled ? Math.log2(long / Math.max(coef.width, coef.height)) : 2
    this.post.long.value = long
    this.post.aspect.value.set(f.outWidth / long, f.outHeight / long)
    this.post.sourceLod.value = Math.log2(long / BLOOM_SIZE)
  }

  /**
   * 渲染文档：背景层调整、背景预处理与景深（需要时）→ 立绘层、立绘层调整、立绘深度 → 立绘景深 → 遮挡层 → 站立阴影 → 合成 → 全局调整
   * → Bloom 金字塔与光束（需要时）→ 终处理到 out。
   * 每一级有局部调整时，先在它的调整 pass 之前算出 log2 亮度和引导滤波系数。
   * 预览时先合成到中间图层，再叠加调试视图和灰球。分块导出的一块不计算引导滤波系数、Bloom 和光束，使用代理渲染的结果。
   * frame 为 out 在输出图像中的范围，默认是整幅图像；弥散圆和噪声按输出图像相对文档的比例换算。
   */
  private renderDocument(targets: LayerTargets, out: THREE.RenderTarget, effects: Effects, mode: RenderMode, background = true, frame?: Frame): void {
    if (!this.docSize) return
    const r = this.renderer
    const tiled = mode === 'tile'
    this.setFrame(frame ?? { x: 0, y: 0, width: out.width, height: out.height, outWidth: out.width, outHeight: out.height }, targets, tiled)
    this.post.screenScale.value = mode === 'preview' ? (this.present.uniforms.zoom.value * (window.devicePixelRatio || 1) * this.docSize.width) / out.width : 1
    const pass = (quad: THREE.QuadMesh, target: THREE.RenderTarget) => {
      r.setRenderTarget(target)
      quad.render(r)
    }
    const tone = (level: GradeLevel) => {
      if (!effects.local[level]) return
      pass(this.toneQuads[level], targets.tone)
      if (!tiled) pass(this.quads.toneCoef, targets[COEF[level]])
    }
    if (effects.shadowMap) {
      // 辐亮度图只在整幅代理阶段生成，立绘自身受影也必须使用各块最终读取的高分辨率阴影图。
      const width = mode === 'proxy' ? this.exportSize()?.width : frame?.outWidth
      this.renderShadowMap(mode, (width ?? out.width) / this.docSize.width)
    }
    // 分块共用代理渲染时生成的静止质量遮罩，和各块的裁剪范围、输出比例无关。
    const transfer = effects.shadow && this.shadowParams?.influence
    const needRadiance = transfer && (transfer.reflection > 0 || transfer.bounce > 0)
    if (!tiled) {
      if (needRadiance || effects.reflection) this.withCharacterSource(() => this.renderEnvironmentShadow(mode))
      else this.renderEnvironmentShadow(mode)
    }
    if (background) {
      tone('background')
      pass(this.quads.backgroundAdjust, targets.background)
      pass(this.quads.prep, targets.prep)
      pass(this.quads.tiles, targets.tiles)
      if (effects.dof) pass(this.quads.backgroundDof, targets.backgroundDof)
    }
    if (!tiled) {
      // 代理阶段取样完整的已重光照背景。所有分块以及角色反射复用同一组入射方向矩。
      if (this.fusionParams?.surfaceLight && this.character.fusion.enabled.value) pass(this.quads.surface, this.surfaceRT)
      if (needRadiance) this.renderRadiance(mode, transfer.reflection > 0)
      else this.radianceRT.setSize(1, 1)
    }
    this.character.render(r, targets.character)
    tone('character')
    pass(this.quads.characterAdjust, targets.characterAdjusted)
    if (effects.reflection) this.withCharacterSource(() => this.renderMirror(targets, effects))
    else for (const key of MIRROR_KEYS) if (targets[key].width > 1) targets[key].setSize(1, 1)
    pass(this.quads.characterDepth, targets.characterDepth)
    if (effects.dof) pass(this.quads.characterDof, targets.characterDof)
    if (effects.occlusion) pass(this.quads.occlusion, targets.occlusion)
    if (effects.shadow) pass(this.quads.shadow, targets.shadow)
    pass(this.quads.composite, targets.composited)
    tone('global')
    if (effects.masks) {
      pass(this.quads.globalAdjust, targets.graded)
      pass(this.quads.localAdjust, targets.adjusted)
    } else pass(this.quads.globalAdjust, targets.adjusted)
    if (!tiled) renderPost(r, this.postPasses, effects)
    if (mode === 'proxy') return
    if (mode !== 'preview') return pass(this.quads.finish, out)
    pass(this.quads.finish, targets.graded)
    pass(this.quads.display, out)
  }

  /** 隐藏角色只切断相机的直视路径。倒影、间接光及其所需的受影仍读取完整立绘。 */
  private withCharacterSource(render: () => void): void {
    const shown = this.placement.uniforms.hasChar
    const previous = shown.value
    shown.value = this.doc?.character && this.charSource ? 1 : 0
    try {
      render()
    } finally {
      shown.value = previous
    }
  }

  /** 复用受光着色器，按立绘 UV 重新投影。低频回光只需要小图，清晰反射才需要高分辨率。 */
  private renderRadiance(mode: RenderMode, glossy: boolean): void {
    if (!this.docSize || !this.doc || !this.shadowParams) return
    const pu = this.placement.uniforms
    const moving = this.interacting && mode === 'preview'
    const maxEdge = glossy ? (moving ? 480 : 1280) : (moving ? 96 : 192)
    const size = radianceFrame({ width: pu.charSize.value.x, height: pu.charSize.value.y }, glossy, Math.min(maxEdge, this.textureLimit))
    const { width, height } = size.target
    this.radianceRT.setSize(width, height)
    this.shadow.influence.uvScale.value.set(size.u, size.v)
    this.shadow.influence.density.value = width / (size.width * pu.charScale.value) * this.shadowParams.focal / this.shadowParams.groundZ
    const transform = this.tile.uniforms.mirror.value
    transform.set(...radianceTransform(this.docSize, this.doc.charTransform, size, pu.charOffset.value))
    const fusion = this.character.fusion
    const wrap = fusion.lightWrap.value
    const noise = fusion.noise.value.clone()
    // 包裹光和相机颗粒属于合成效果，不应该沿二次光路再出现一次。
    fusion.lightWrap.value = 0
    fusion.noise.value.setScalar(0)
    try {
      this.withCharacterSource(() => this.character.render(this.renderer, this.radianceRT, true))
    } finally {
      fusion.lightWrap.value = wrap
      fusion.noise.value.copy(noise)
      transform.identity()
    }
  }

  private renderEnvironmentShadow(mode: RenderMode): void {
    const doc = this.doc
    const depth = this.depth.background?.result
    const fusion = this.fusionParams
    const background = doc?.background
    const focus = this.focus
    const visible = this.placement.uniforms.hasChar.value && this.character.fusion.enabled.value && !this.character.fusion.showNormals.value
    const lit = fusion && (fusion.relight > 0 || fusion.rim > 0 || fusion.specular > 0)
    const receive = visible && doc?.automation?.receiveShadow && background && depth?.metricScale && focus && lit
    const bg = this.bgRelight.uniforms.enabled.value ? this.bgRelightParams : null
    const image = this.warpBox ? this.warpTargets.character : this.charRT
    const input = receive ? {
      transform: doc.charTransform,
      document: background,
      plane: fusion.plane,
      lights: fusion.lights,
      scale: depthScaleFor(depth, doc.scene.scaleFactor),
      heightPx: focus.occlusion.height,
      texture: { width: image.width, height: image.height },
      maxEdge: Math.min(this.textureLimit, Math.max(depth.guideSize.width, depth.guideSize.height)),
      dragging: mode === 'preview' && this.interacting,
      version: this.shadowMapVersion,
    } : null
    const plan = input && environmentShadowPlan(input)
    // 即使画面中没有角色，移动太阳也要让场景自身投影。分块导出复用代理渲染时的整图深度。
    this.sunMap.render(this.renderer, depth && background ? {
      ...sceneLights(bg, plan?.light), depth, document: background,
      postField: this.postField,
      focal: bg?.focal ?? this.dof.focal.value,
      scale: depthScaleFor(depth),
      worldScale: clampScaleFactor(doc.scene.scaleFactor),
      maxEdge: this.textureLimit,
    } : null)
    this.environmentShadow.render(this.renderer, input, plan)
  }

  /**
   * 阴影贴图：边长按立绘在输出图像中的大小取 2 的幂，预览不超过 1024、导出不超过 2048。
   * 立绘、摆放、主光源和贴图边长都没变时沿用上一次的结果；分块导出的各块与代理渲染共用一张。
   * @param scale 输出图像像素 / 文档像素
   */
  private renderShadowMap(mode: RenderMode, scale: number): void {
    const map = this.shadowParams?.map
    if (!map) return
    const extent = this.dof.charHeight.value * scale * 1.25
    const cap = Math.min(mode === 'preview' ? (this.interacting ? 256 : 1024) : 2048, this.textureLimit)
    const size = Math.min(cap, Math.max(256, 2 ** Math.round(Math.log2(Math.max(extent, 1)))))
    const pu = this.placement.uniforms
    const du = this.depthNodes.uniforms
    const key = JSON.stringify([
      map,
      this.shadowParams!.figure,
      size,
      pu.charCenter.value,
      pu.charRotation.value,
      pu.charScale.value,
      pu.charFlip.value,
      pu.charSize.value,
      pu.charOffset.value,
      du.hasCharDepth.value,
      du.edgeAlign.value,
      this.shadowMapVersion,
    ])
    if (key === this.shadowMapKey) return
    this.shadowMapKey = key
    if (this.shadowMapRT.width !== size) this.shadowMapRT.setSize(size, size)
    this.shadowMap.size.value = size
    this.renderer.setRenderTarget(this.shadowMapRT)
    this.quads.shadowMap.render(this.renderer)
  }

  /**
   * 倒影：按水面镜像的位置再渲染一次立绘层和立绘层调整（输出图像的 UV 经过镜像的单应变换），得到与当前渲染目标对齐的镜像立绘。
   * 相机水平时镜像就是关于水线的上下翻转。
   * 局部调整的系数沿用正常渲染的结果，按镜像后的 UV 取到立绘原处的系数；tone 按镜像重新计算。分块导出时每一块各自渲染镜像。
   */
  private renderMirror(targets: LayerTargets, effects: Effects): void {
    const r = this.renderer
    const { width, height } = targets.character
    for (const key of MIRROR_KEYS) if (targets[key].width !== width || targets[key].height !== height) targets[key].setSize(width, height)
    const mirror = this.tile.uniforms.mirror.value
    const character = this.layerNodes.character
    const [a, b, c, d, e, f, g, h, i] = this.focus!.occlusion.water.mirror
    mirror.set(a, b, c, d, e, f, g, h, i)
    try {
      this.character.render(r, targets.mirror, true)
      character.value = targets.mirror.texture
      if (effects.local.character) {
        r.setRenderTarget(targets.tone)
        this.toneQuads.character.render(r)
      }
      r.setRenderTarget(targets.reflection)
      this.quads.characterAdjust.render(r)
    } finally {
      character.value = targets.character.texture
      mirror.identity()
    }
  }

  private renderFrame(): void {
    if (this.disposed) return
    const r = this.renderer
    if (this.warpDirty && !this.exporting) this.applyWarp()
    // 只显示原图时不渲染文档，回到其他步骤时再渲染
    if (this.docDirty && this.docSize && !this.exporting && !this.display.original) {
      this.renderDocument(this.layers, this.docRT, this.effects(this.display), 'preview', this.backgroundDirty)
      this.backgroundDirty = false
      this.docDirty = false
      this.viewDirty = true
    }
    if (this.viewDirty) {
      r.setRenderTarget(null)
      if (this.view3d && this.scene3d && this.docSize) this.scene3d.render(r)
      else {
        if (!this.docSize) this.present.uniforms.docSize.value.set(0, 0)
        this.quads.present.render(r)
      }
      this.viewDirty = false
    }
  }

  /** 导出图像的尺寸：背景原图的分辨率 */
  exportSize(): Size | null {
    const bg = this.doc?.background
    return bg && this.docSize ? { width: bg.sourceWidth, height: bg.sourceHeight } : null
  }

  /**
   * 以背景原图的分辨率渲染最终结果，按从上到下的顺序交给 onBand（sRGB RGBA8）。
   * 图像较小时整幅渲染；超过渲染目标的面积上限、或背景超出纹理上限（预览使用缩小的位图）时分块渲染：
   * 先在预览分辨率上整幅渲染一次，得到局部调整的系数和 Bloom、光束，再逐块渲染，背景从原图中裁剪。
   */
  async renderExport(options: ExportOptions): Promise<Size> {
    if (this.exporting) throw new Error('正在导出图像')
    options.signal?.throwIfAborted()
    const size = this.exportSize()
    const bg = this.doc?.background
    if (!size || !bg || !this.docSize) throw new Error('没有可导出的文档')
    const effects = this.effects(FINAL_DISPLAY)
    const skip: SkipLayers = {
      backgroundDof: !effects.dof,
      characterDof: !effects.dof,
      occlusion: !effects.occlusion,
      shadow: !effects.shadow,
      graded: !effects.masks,
      tone: !GRADE_LEVELS.some((level) => effects.local[level]),
      backgroundCoef: !effects.local.background,
      characterCoef: !effects.local.character,
      globalCoef: !effects.local.global,
    }
    const downscaled = size.width !== this.docSize.width || size.height !== this.docSize.height
    this.exporting = true
    try {
      this.syncDisplay(FINAL_DISPLAY)
      if (this.warpDirty) this.applyWarp()
      if (!this.exportTile && !downscaled && size.width * size.height <= WHOLE_PIXELS) await this.exportWhole(size, effects, skip, options)
      else await this.exportTiles(size, effects, skip, downscaled ? bg : null, options)
      return size
    } finally {
      this.exporting = false
      this.bindLayers(this.layers)
      const t = this.tile.uniforms
      t.bgOffset.value.set(0, 0)
      t.bgScale.value.set(1, 1)
      t.bgTexel.value = 1
      this.backgroundNode.value = this.bgTexture ?? this.placeholder
      this.encode.source.value = this.placeholder
      // 同尺寸整幅导出或代理渲染会覆盖预览的中间图层。
      this.backgroundDirty = true
      this.syncDisplay()
      const sync = this.deferredSync
      this.deferredSync = null
      if (sync) this.syncWhenAvailable(sync)
    }
  }

  /**
   * 预设缩略图（docs/Plan.md §3.7 M8.8a）：在长边不超过 maxEdge 的尺寸上，按每组调色和后期参数完整渲染一次当前画面。
   * 导出期间、没有背景或引擎已释放时返回 null。
   */
  async renderThumbnails(items: readonly ThumbnailParams[], maxEdge = THUMBNAIL_EDGE): Promise<Thumbnails | null> {
    if (!this.docSize || this.exporting || this.disposed) return null
    const size = fitWithin(this.docSize, maxEdge)
    const targets = layerTargets()
    sizeLayers(targets, size.width, size.height)
    const linear = linearTarget(size.width, size.height)
    const out = byteTarget(size.width, size.height)
    try {
      const pixels: Uint8Array[] = []
      for (const item of items) {
        if (!this.docSize || this.exporting || this.disposed) return null
        pixels.push(await this.renderThumbnail(item, targets, linear, out))
      }
      return { ...size, pixels }
    } finally {
      for (const rt of Object.values(targets)) rt.dispose()
      linear.dispose()
      out.dispose()
    }
  }

  /**
   * 一张缩略图：换上参数、渲染并发起读回都在这段同步代码中，随后立即恢复当前参数。
   * 读回期间文档的变化照常生效；缩略图使用自己的图层，预览的结果不受影响，不需要重新渲染。
   */
  private renderThumbnail({ grade, post }: ThumbnailParams, targets: LayerTargets, linear: THREE.RenderTarget, out: THREE.RenderTarget): Promise<Uint8Array> {
    if (this.warpDirty) this.applyWarp()
    const current = { grade: this.grade, post: this.postParams, docDirty: this.docDirty }
    const bindLut = (params: GradeParams | null) => {
      const lut = params?.creative.lut
      setFinishLut(this.finish, (lut && getLut(lut.id)) ?? null)
    }
    this.grade = grade
    this.postParams = post
    bindLut(grade)
    this.syncDisplay(FINAL_DISPLAY)
    try {
      this.bindLayers(targets)
      this.renderDocument(targets, linear, this.effects(FINAL_DISPLAY), 'full')
      return this.readEncoded(linear, out)
    } finally {
      this.grade = current.grade
      this.postParams = current.post
      bindLut(current.grade)
      this.bindLayers(this.layers)
      this.encode.source.value = this.placeholder
      this.syncDisplay()
      this.docDirty = current.docDirty
    }
  }

  /** 编码到 8 位渲染目标并读回为紧密排列、首行在上的 RGBA8 */
  private async readEncoded(linear: THREE.RenderTarget, out: THREE.RenderTarget): Promise<Uint8Array> {
    const r = this.renderer
    const { width, height } = out
    this.encode.source.value = linear.texture
    r.setRenderTarget(out)
    this.quads.encode.render(r)
    r.setRenderTarget(null)
    const raw = (await r.readRenderTargetPixelsAsync(out, 0, 0, width, height)) as Uint8Array
    const webgl = this.capabilities.backend === 'webgl2'
    return unpackRows(raw, width, height, 4, rowStride(width, 4, 1, webgl ? 1 : WEBGPU_ROW_ALIGNMENT), webgl)
  }

  private async exportWhole({ width, height }: Size, effects: Effects, skip: SkipLayers, options: ExportOptions): Promise<void> {
    // 导出期间预览暂停，尺寸相同就原地复用中间图层。和预览一样把终处理写到 graded，
    // 保留 docRT 的当前画面供视口显示，避免导出时出现第二套整幅纹理的显存峰值。
    const reuse = this.docRT.width === width && this.docRT.height === height
    const targets = reuse ? this.layers : layerTargets(effects.bloom || effects.diffusion || effects.softFocus || effects.rays || effects.soften)
    if (!reuse) sizeLayers(targets, width, height, skip)
    const linear = reuse ? targets.graded : linearTarget(width, height)
    const out = byteTarget(width, height)
    try {
      this.bindLayers(targets)
      this.renderDocument(targets, linear, effects, 'full')
      const pixels = await this.readEncoded(linear, out)
      options.onProgress?.(1, 1)
      await options.onBand({ y: 0, height, pixels })
    } finally {
      if (!reuse) {
        for (const rt of Object.values(targets)) rt.dispose()
        linear.dispose()
      }
      out.dispose()
    }
  }

  /** 分块渲染需要的扩展量和块大小 */
  private tilePlan(size: Size, effects: Effects, cropped: boolean) {
    const long = Math.max(size.width, size.height)
    const scale = size.width / this.docSize!.width
    const u = this.dof
    const water = effects.occlusion ? u.charHeight.value * (0.008 + (effects.reflection ? REFLECTION_RIPPLE : 0)) : 0
    // 倒影在画面底部的 mip 模糊半径（输出像素），与弥散圆一样需要对齐和扩展
    const blur = effects.reflection ? Math.max(...this.focus!.occlusion.styles.map((s) => (s.reflection > 0 ? s.reflectionBlur : 0))) : 0
    // 画面中离水线最远的一角
    const { width: w, height: h } = this.docSize!
    const { point, normal } = this.focus!.occlusion.water
    const below = Math.max(0, ...[0, w].flatMap((x) => [0, h].map((y) => (x - point.x) * normal.x + (y - point.y) * normal.y)))
    const reflection = blur * REFLECTION_BLUR * below * scale
    return tilePlan({
      long,
      scale,
      coc: Math.max(effects.dof || effects.occlusion ? Math.max(u.aperture.value, u.characterCoc.value) * long : 0, reflection),
      aberration: this.post.aberration.value,
      distortion: effects.distortion ? distortionReach(this.postParams!.distortion, this.postParams!.distortionZoom, size) * long : 0,
      soften: effects.soften ? this.post.softenRadius.value * long : 0,
      reach: water + (cropped ? this.character.fusion.wrapRadius.value : 0),
      maxEdge: this.textureLimit,
      inner: this.exportTile,
    })
  }

  /** original 为需要从原图裁剪背景时的背景素材 */
  private async exportTiles(size: Size, effects: Effects, skip: SkipLayers, original: AssetRef | null, options: ExportOptions): Promise<void> {
    const { width, height } = size
    // 代理：预览分辨率的整幅渲染，留下各级局部调整的系数和 Bloom、光束的结果
    this.bindLayers(this.layers)
    this.renderDocument(this.layers, this.docRT, effects, 'proxy')

    const plan = this.tilePlan(size, effects, !!original)
    const rows = planTiles(width, height, plan.inner, plan.margin)
    const total = rows.length * rows[0].length
    // 各级局部调整的系数使用代理渲染的结果
    const { backgroundCoef, characterCoef, globalCoef, ...own } = layerTargets(effects.soften)
    const targets: LayerTargets = { ...own, backgroundCoef: this.layers.backgroundCoef, characterCoef: this.layers.characterCoef, globalCoef: this.layers.globalCoef }
    for (const rt of [backgroundCoef, characterCoef, globalCoef]) rt.dispose()
    const linear = linearTarget(1, 1)
    const out = byteTarget(1, 1)
    let source: ImageBitmap | null = null
    let done = 0
    try {
      if (original) {
        const asset = getAsset(original.id)
        if (!asset) throw new Error('找不到背景原图')
        source = await decodeOriginal(asset.source)
        if (source.width !== width || source.height !== height) throw new Error('背景原图的尺寸与导入时不一致')
      }
      const t = this.tile.uniforms
      this.bindLayers(targets)
      for (const row of rows) {
        const band = row[0].inner
        const pixels = new Uint8Array(width * band.height * 4)
        for (const { inner, target } of row) {
          options.signal?.throwIfAborted()
          sizeLayers(own, target.width, target.height, skip)
          linear.setSize(target.width, target.height)
          out.setSize(target.width, target.height)
          let crop: { bitmap: ImageBitmap; texture: THREE.Texture } | null = null
          if (source) {
            const bitmap = await createImageBitmap(source, target.x, target.y, target.width, target.height)
            crop = { bitmap, texture: bitmapTexture(bitmap) }
            this.backgroundNode.value = crop.texture
            t.bgOffset.value.set(target.x / width, target.y / height)
            t.bgScale.value.set(target.width / width, target.height / height)
            t.bgTexel.value = width / this.docSize!.width
          }
          try {
            this.renderDocument(targets, linear, effects, 'tile', true, { ...target, outWidth: width, outHeight: height })
            const tile = await this.readEncoded(linear, out)
            const dx = inner.x - target.x
            for (let y = 0; y < inner.height; y++) {
              const from = ((inner.y - target.y + y) * target.width + dx) * 4
              pixels.set(tile.subarray(from, from + inner.width * 4), (y * width + inner.x) * 4)
            }
          } finally {
            crop?.texture.dispose()
            crop?.bitmap.close()
          }
          options.onProgress?.(++done, total)
        }
        await options.onBand({ y: band.y, height: band.height, pixels })
      }
    } finally {
      source?.close()
      for (const rt of Object.values(own)) rt.dispose()
      linear.dispose()
      out.dispose()
    }
  }

  dispose(): void {
    this.disposed = true
    this.deferredSync = null
    if (this.frame) cancelAnimationFrame(this.frame)
    this.bgTexture?.dispose()
    this.charSource?.dispose()
    this.charMips.dispose()
    this.charRT.dispose()
    this.radianceRT.dispose()
    this.surfaceRT.dispose()
    this.shadowMapRT.dispose()
    this.environmentShadow.dispose()
    this.sunMap.dispose()
    this.sunlight.dispose()
    this.scene3d?.dispose()
    for (const rt of Object.values(this.warpTargets)) rt.dispose()
    this.warpPass.dispose()
    this.docRT.dispose()
    for (const rt of Object.values(this.layers)) rt.dispose()
    this.placeholder.dispose()
    this.colormap.dispose()
    this.normalPlaceholder.dispose()
    this.rimPlaceholder.dispose()
    for (const t of this.mattePlaceholders) t.dispose()
    this.charNormal?.texture.dispose()
    this.charNormal?.rim.dispose()
    this.disposeMatte()
    this.regions?.texture.dispose()
    this.disposeBrushMasks()
    for (const t of this.maskUniforms.placeholders) t.dispose()
    for (const u of Object.values(this.adjust)) u.curveMap.dispose()
    disposeFinish(this.finish)
    disposePostPasses(this.postPasses)
    for (const set of Object.values(this.depthPlaceholder)) for (const t of Object.values(set)) t.dispose()
    for (const layer of Object.values(this.depth)) if (layer) for (const t of Object.values(layer.textures)) t.dispose()
    this.depthEdit?.dispose()
    this.editPlaceholder.dispose()
    this.character.dispose()
    for (const q of [...Object.values(this.quads), ...Object.values(this.toneQuads)]) (q.material as THREE.Material).dispose()
    this.renderer.dispose()
  }
}
