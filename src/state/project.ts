/**
 * Anime2Rel v2 工程清单（project.json）序列化、格式校验与安全清洗。
 * - 保存为 v4，可读取 v2 和 v3 工程并保留其原始外观；
 * - 完整持久化场景标定、立绘变换/变形、光源（含物理半径）、融合（含背景重光照模式）、景深/遮挡、大气、三级调色、创意色轮/LUT/混色层与后期参数。
 */
import { ESTIMATORS, type Estimator } from '@/analysis/protocol'
import type { RegisteredLut } from '@/grade/luts'
import {
  BLEND_MODES,
  CURVE_CHANNELS,
  DEFAULT_ADJUST,
  DEFAULT_CREATIVE,
  GRADE_LEVELS,
  HSL_BANDS,
  IDENTITY_CURVE,
  MAX_BLEND_LAYERS,
  WHEEL_KEYS,
  type BasicAdjust,
  type BlendLayer,
  type CurvePoints,
  type GradeDoc,
  type GradeLevel,
} from '@/grade/model'
import { DEPTH_BRUSH_MODES, EMPTY_DEPTH_EDIT, type DepthEditDoc, type DepthStroke } from '@/fusion/depthEdit'
import { BACKGROUND_RELIGHT_MODES, RELIGHT_STYLES, SHADOW_MODES } from '@/fusion/model'
import { conformWarp } from '@/fusion/warp'
import type { FocusTarget } from '@/focus/model'
import {
  DEFAULT_AREA_HEIGHT,
  DEFAULT_AREA_WIDTH,
  DEFAULT_RIM_WIDTH,
  DEFAULT_RIM_WRAP,
  DEFAULT_SPOT_INNER,
  DEFAULT_SPOT_OUTER,
  MAX_LIGHT_DEPTH,
  MAX_LIGHTS,
  type Light,
  type LightOrigin,
  type LightPosition,
} from '@/lighting/model'
import { normalize } from '@/algo/camera'
import { FOV_RANGE, PITCH_RANGE, ROLL_RANGE, type CalibrationMethod, type CalibrationOverlay, type CalibrationSegment, type FovSource, type ScaleRuler, type VanishingLines } from '@/spatial/camera'
import { SCALE_FACTOR_RANGE } from '@/spatial/depthScale'
import { clamp } from '@/algo/geometry'
import type { AssetRef } from './assets'
import { createInitialDoc, type DocState } from './store'
import type { WorkbenchPane } from './ui'

export const MANIFEST_NAME = 'project.json'
export const PROJECT_FORMAT_VERSION = 4
export const SUPPORTED_PROJECT_VERSIONS = [2, 3, 4] as const

export class ProjectError extends Error {}

export interface ProjectAsset {
  key: string
  name: string
  type: string
}

export interface ProjectLutMeta {
  id: string
  name: string
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
}

interface ManifestBase {
  app: 'Anime2Rel'
  savedAt: string
  pane: WorkbenchPane
  assets: ProjectAsset[]
  slots: {
    background: string | null
    character: string | null
  }
  luts: ProjectLutMeta[]
}

type SavedDocument = Omit<DocState, 'formatVersion' | 'background' | 'character'>
type LegacyManifest = ManifestBase & { doc: Omit<SavedDocument, 'automation'> }
export type ProjectManifestV2 = LegacyManifest & { formatVersion: 2 }
export type ProjectManifestV3 = LegacyManifest & { formatVersion: 3 }
export type ProjectManifestV4 = ManifestBase & { formatVersion: 4; doc: SavedDocument }
export type ProjectManifest = ProjectManifestV2 | ProjectManifestV3 | ProjectManifestV4

const VALID_PANES: readonly WorkbenchPane[] = ['scene', 'place', 'fusion', 'post', 'settings']

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown, fallback: number, min = -Infinity, max = Infinity): number =>
  typeof v === 'number' && Number.isFinite(v) ? clamp(v, min, max) : fallback
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const oneOf = <T extends string>(v: unknown, list: readonly T[], fallback: T): T =>
  typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : fallback
const vec3 = (v: unknown, fallback: [number, number, number]): [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x))
    ? [v[0], v[1], v[2]]
    : fallback

export function projectManifest(
  doc: DocState,
  pane: WorkbenchPane,
  assets: { background: ProjectAsset | null; character: ProjectAsset | null },
  lut?: RegisteredLut | null,
): ProjectManifestV4 {
  const list: ProjectAsset[] = []
  const seen = new Set<string>()
  for (const a of [assets.background, assets.character]) {
    if (a && !seen.has(a.key)) {
      seen.add(a.key)
      list.push(a)
    }
  }
  const { formatVersion: _fv, background: _bg, character: _ch, ...rest } = doc
  void _fv
  void _bg
  void _ch
  const luts: ProjectLutMeta[] =
    lut && doc.grade.creative.lut?.id === lut.id
      ? [
          {
            id: lut.id,
            name: doc.grade.creative.lut.name,
            size: lut.size,
            domainMin: [...lut.domainMin],
            domainMax: [...lut.domainMax],
          },
        ]
      : []

  return {
    formatVersion: PROJECT_FORMAT_VERSION,
    app: 'Anime2Rel',
    savedAt: new Date().toISOString(),
    pane,
    assets: list,
    slots: {
      background: assets.background?.key ?? null,
      character: assets.character?.key ?? null,
    },
    luts,
    doc: rest,
  }
}

export function readManifest(text: string): ProjectManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ProjectError('工程清单损坏，无法解析 JSON')
  }
  if (!isObj(raw)) throw new ProjectError('工程清单格式无效')
  if (!SUPPORTED_PROJECT_VERSIONS.some((v) => v === raw.formatVersion)) {
    if (raw.version === 1 || raw.formatVersion === 1) {
      throw new ProjectError('此工程文件为旧版（v1）格式，与物理米制新版（v2/v3/v4）不兼容，请重新导入素材创建工程')
    }
    throw new ProjectError(`不支持的工程格式版本（支持 v2 / v3 / v4）`)
  }
  if (!isObj(raw.slots) || !Array.isArray(raw.assets) || !isObj(raw.doc)) {
    throw new ProjectError('工程清单缺少必要字段')
  }
  return raw as unknown as ProjectManifest
}

export function isV2ManifestText(text: string): boolean {
  try {
    readManifest(text)
    return true
  } catch {
    return false
  }
}

export function manifestPane(manifest: ProjectManifest): WorkbenchPane {
  return oneOf(manifest.pane, VALID_PANES, 'scene')
}

export function manifestAssets(manifest: ProjectManifest): ProjectAsset[] {
  if (!Array.isArray(manifest.assets)) return []
  return manifest.assets
    .filter((a): a is ProjectAsset => isObj(a) && typeof a.key === 'string' && typeof a.name === 'string')
    .map((a) => ({ key: a.key, name: a.name, type: typeof a.type === 'string' ? a.type : '' }))
}

export function manifestSlots(manifest: ProjectManifest): { background: string | null; character: string | null } {
  const s = manifest.slots
  return {
    background: typeof s?.background === 'string' ? s.background : null,
    character: typeof s?.character === 'string' ? s.character : null,
  }
}

export function manifestLuts(manifest: ProjectManifest): ProjectLutMeta[] {
  if (!Array.isArray(manifest.luts)) return []
  return manifest.luts
    .filter(
      (l): l is ProjectLutMeta =>
        isObj(l) && typeof l.id === 'string' && typeof l.name === 'string' && typeof l.size === 'number' && l.size >= 2 && l.size <= 129,
    )
    .map((l) => ({
      id: l.id,
      name: l.name,
      size: Math.round(l.size),
      domainMin: vec3(l.domainMin, [0, 0, 0]),
      domainMax: vec3(l.domainMax, [1, 1, 1]),
    }))
}

function conformCurve(raw: unknown): CurvePoints {
  if (!Array.isArray(raw) || raw.length < 2) return IDENTITY_CURVE
  const pts: CurvePoints = []
  for (const p of raw) {
    if (Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
      pts.push([clamp(p[0], 0, 1), clamp(p[1], 0, 1)])
    }
  }
  if (pts.length < 2) return IDENTITY_CURVE
  pts.sort((a, b) => a[0] - b[0])
  pts[0][0] = 0
  pts[pts.length - 1][0] = 1
  return pts
}

function conformAdjust(raw: unknown): BasicAdjust {
  if (!isObj(raw)) return { ...DEFAULT_ADJUST }
  const hslRaw = isObj(raw.hsl) ? raw.hsl : {}
  const bandArr = (v: unknown) =>
    Array.isArray(v) && v.length === HSL_BANDS.length ? v.map((x) => num(x, 0, -1, 1)) : new Array<number>(HSL_BANDS.length).fill(0)
  const curvesRaw = isObj(raw.curves) ? raw.curves : {}
  const curves = Object.fromEntries(CURVE_CHANNELS.map((c) => [c, conformCurve(curvesRaw[c])])) as BasicAdjust['curves']
  return {
    exposure: num(raw.exposure, 0, -5, 5),
    contrast: num(raw.contrast, 0, -1, 1),
    highlights: num(raw.highlights, 0, -1, 1),
    shadows: num(raw.shadows, 0, -1, 1),
    whites: num(raw.whites, 0, -1, 1),
    blacks: num(raw.blacks, 0, -1, 1),
    temperature: num(raw.temperature, 0, -1, 1),
    tint: num(raw.tint, 0, -1, 1),
    vibrance: num(raw.vibrance, 0, -1, 1),
    saturation: num(raw.saturation, 0, -1, 1),
    hsl: { hue: bandArr(hslRaw.hue), saturation: bandArr(hslRaw.saturation), luminance: bandArr(hslRaw.luminance) },
    curves,
    clarity: num(raw.clarity, 0, -1, 1),
    sharpen: num(raw.sharpen, 0, 0, 1),
  }
}

function conformGrade(raw: unknown): GradeDoc {
  const base = createInitialDoc().grade
  if (!isObj(raw)) return base
  const levelsRaw = isObj(raw.levels) ? raw.levels : {}
  const levels = Object.fromEntries(GRADE_LEVELS.map((l) => [l, conformAdjust(levelsRaw[l])])) as Record<GradeLevel, BasicAdjust>

  const cr = isObj(raw.creative) ? raw.creative : {}
  const wheelsRaw = isObj(cr.wheels) ? cr.wheels : {}
  const wheels = Object.fromEntries(
    WHEEL_KEYS.map((k) => {
      const w = isObj(wheelsRaw[k]) ? wheelsRaw[k] : {}
      return [k, { hue: num(w.hue, 0, 0, 360), amount: num(w.amount, 0, 0, 1), luma: num(w.luma, 0, -1, 1) }]
    }),
  ) as GradeDoc['creative']['wheels']

  const sp = isObj(cr.split) ? cr.split : {}
  const sh = isObj(sp.shadow) ? sp.shadow : {}
  const hi = isObj(sp.highlight) ? sp.highlight : {}
  const split = {
    shadow: { hue: num(sh.hue, DEFAULT_CREATIVE.split.shadow.hue, 0, 360), amount: num(sh.amount, 0, 0, 1) },
    highlight: { hue: num(hi.hue, DEFAULT_CREATIVE.split.highlight.hue, 0, 360), amount: num(hi.amount, 0, 0, 1) },
    balance: num(sp.balance, 0, -1, 1),
  }

  const lutRaw = isObj(cr.lut) && typeof cr.lut.id === 'string' && typeof cr.lut.name === 'string' ? { id: cr.lut.id, name: cr.lut.name } : null
  const layersRaw = Array.isArray(cr.layers) ? cr.layers : []
  const layers: BlendLayer[] = layersRaw
    .filter(isObj)
    .slice(0, MAX_BLEND_LAYERS)
    .map((l, idx) => {
      const maskLow = num(l.maskLow, 0, 0, 1)
      const maskHigh = num(l.maskHigh, 1, maskLow, 1)
      const gradient =
        Array.isArray(l.gradient) && l.gradient.length >= 2 && l.gradient.every((c) => typeof c === 'string')
          ? (l.gradient.slice(0, 3) as string[])
          : ['#1b2a4a', '#f2c48d']
      return {
        id: typeof l.id === 'string' ? l.id : `blend-${idx}`,
        kind: l.kind === 'gradient' ? 'gradient' : 'color',
        color: typeof l.color === 'string' ? l.color : '#ff9d4d',
        gradient,
        mode: oneOf(l.mode, BLEND_MODES, 'soft-light'),
        opacity: num(l.opacity, 0.5, 0, 1),
        maskLow,
        maskHigh,
      }
    })

  return {
    levels,
    creative: {
      wheels,
      split,
      lut: lutRaw,
      lutIntensity: num(cr.lutIntensity, 1, 0, 1),
      layers,
    },
  }
}

const VALID_FOV_SOURCES: readonly FovSource[] = ['default', 'exif', 'moge', 'vanishing', 'manual']
const VALID_CAL_METHODS: readonly CalibrationMethod[] = ['auto', 'horizon', 'lines', 'ruler']
const VALID_CAL_OVERLAYS: readonly CalibrationOverlay[] = ['none', 'horizon', 'grid', 'wallX', 'wallZ', 'cube']

function conformPt(raw: unknown): { x: number; y: number } | null {
  if (!isObj(raw) || typeof raw.x !== 'number' || typeof raw.y !== 'number' || !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) return null
  return { x: clamp(raw.x, 0, 1), y: clamp(raw.y, 0, 1) }
}

function conformSeg(raw: unknown): CalibrationSegment | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null
  const a = conformPt(raw[0])
  const b = conformPt(raw[1])
  return a && b ? [a, b] : null
}

function conformLines(raw: unknown): VanishingLines | null {
  if (!isObj(raw) || !Array.isArray(raw.first) || raw.first.length !== 2 || !Array.isArray(raw.second) || raw.second.length !== 2) return null
  const f0 = conformSeg(raw.first[0])
  const f1 = conformSeg(raw.first[1])
  const s0 = conformSeg(raw.second[0])
  const s1 = conformSeg(raw.second[1])
  if (!f0 || !f1 || !s0 || !s1) return null
  return {
    first: [f0, f1],
    second: [s0, s1],
    secondAxis: raw.secondAxis === 'vertical' ? 'vertical' : 'horizontal',
    lockFov: bool(raw.lockFov, false),
  }
}

function conformRuler(raw: unknown): ScaleRuler | null {
  if (!isObj(raw)) return null
  const a = conformPt(raw.a)
  const b = conformPt(raw.b)
  if (!a || !b) return null
  return { a, b, meters: num(raw.meters, 2.0, 0.05, 50) }
}

function conformFocusTarget(raw: unknown): FocusTarget | null {
  if (!isObj(raw) || typeof raw.kind !== 'string') return null
  if (raw.kind === 'character' && typeof raw.u === 'number' && typeof raw.v === 'number' && Number.isFinite(raw.u) && Number.isFinite(raw.v)) {
    return { kind: 'character', u: clamp(raw.u, 0, 1), v: clamp(raw.v, 0, 1) }
  }
  if (raw.kind === 'background' && typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
    return { kind: 'background', x: raw.x, y: raw.y }
  }
  if (raw.kind === 'meters' && typeof raw.meters === 'number' && Number.isFinite(raw.meters)) {
    return { kind: 'meters', meters: clamp(raw.meters, 0.1, 100) }
  }
  return null
}

function conformDepthEdit(raw: unknown): DepthEditDoc {
  if (!isObj(raw) || !Array.isArray(raw.strokes)) return EMPTY_DEPTH_EDIT
  const strokes: DepthStroke[] = []
  for (const s of raw.strokes.slice(0, 2000)) {
    if (!isObj(s) || !Array.isArray(s.points) || s.points.length < 2 || s.points.length % 2 !== 0) continue
    if (!s.points.every((p): p is number => typeof p === 'number' && Number.isFinite(p))) continue
    strokes.push({
      mode: oneOf(s.mode, DEPTH_BRUSH_MODES, 'pull'),
      radius: num(s.radius, 0.05, 1e-3, 0.5),
      strength: num(s.strength, 0.5, 0.01, 1),
      hardness: num(s.hardness, 0.3, 0, 1),
      points: s.points,
    })
  }
  return strokes.length ? { strokes } : EMPTY_DEPTH_EDIT
}

function conformLightPosition(raw: unknown): LightPosition {
  const pos = isObj(raw) ? raw : {}
  return {
    x: num(pos.x, 0),
    y: num(pos.y, 0),
    depth: num(pos.depth, 0.5, 0, MAX_LIGHT_DEPTH),
  }
}

function conformLightRadius(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null
}

function conformUnitVec3(raw: unknown, fallback: [number, number, number]): [number, number, number] {
  const v = vec3(raw, fallback)
  const len = Math.hypot(v[0], v[1], v[2])
  return len > 1e-6 ? normalize(v) : normalize(fallback)
}

export interface ConformLightsResult {
  lights: Light[]
  warnings: string[]
}

export function conformLightsWithWarnings(raw: unknown): ConformLightsResult {
  if (!Array.isArray(raw)) return { lights: [], warnings: [] }
  const lights: Light[] = []
  const warnings: string[] = []

  for (const l of raw) {
    if (lights.length >= MAX_LIGHTS) break
    if (!isObj(l)) continue
    const idx = lights.length
    const id = typeof l.id === 'string' ? l.id : `light-restored-${idx + 1}`
    const enabled = bool(l.enabled, true)
    const color = vec3(l.color, [1, 1, 1])
    const kelvin = typeof l.kelvin === 'number' && Number.isFinite(l.kelvin) ? l.kelvin : null
    const intensity = num(l.intensity, 0.5, 0, 10)
    const softness = num(l.softness, 0.2, 0, 1)
    const originRaw = isObj(l.origin) && Array.isArray(l.origin.sources) ? l.origin : null
    const origin: LightOrigin | null = originRaw
      ? {
          ...(typeof originRaw.primary === 'boolean' && l.type === 'directional' ? { primary: originRaw.primary } : {}),
          sources: (originRaw.sources as unknown[]).filter((s): s is Estimator => ESTIMATORS.includes(s as Estimator)),
          confidence: num(originRaw.confidence, 0.5, 0, 1),
        }
      : null
    const base = { id, enabled, color, kelvin, intensity, softness, origin }

    switch (l.type) {
      case 'directional':
        lights.push({
          ...base,
          type: 'directional',
          ...(l.manualColor === true ? { manualColor: true } : {}),
          ...(l.solar === true ? { solar: true } : {}),
          direction: conformUnitVec3(l.direction, [-0.45, 0.64, 0.62]),
        })
        break
      case 'point':
        lights.push({
          ...base,
          type: 'point',
          position: conformLightPosition(l.position),
          radius: conformLightRadius(l.radius),
        })
        break
      case 'spot': {
        const innerAngle = num(l.innerAngle, DEFAULT_SPOT_INNER, 0.02, Math.PI / 2 - 0.02)
        const outerAngle = num(l.outerAngle, Math.max(DEFAULT_SPOT_OUTER, innerAngle + 0.05), innerAngle + 0.01, Math.PI / 2)
        lights.push({
          ...base,
          type: 'spot',
          position: conformLightPosition(l.position),
          direction: conformUnitVec3(l.direction, [0, -0.75, -0.66]),
          radius: conformLightRadius(l.radius),
          innerAngle,
          outerAngle,
        })
        break
      }
      case 'area':
        lights.push({
          ...base,
          type: 'area',
          position: conformLightPosition(l.position),
          direction: conformUnitVec3(l.direction, [-0.35, -0.25, -0.9]),
          up: conformUnitVec3(l.up, [0, 1, 0]),
          width: num(l.width, DEFAULT_AREA_WIDTH, 0.05, 20),
          height: num(l.height, DEFAULT_AREA_HEIGHT, 0.05, 20),
          radius: conformLightRadius(l.radius),
        })
        break
      case 'rim':
        lights.push({
          ...base,
          type: 'rim',
          direction: conformUnitVec3(l.direction, [0.4, 0.5, -0.76]),
          width: num(l.width, DEFAULT_RIM_WIDTH, 0.25, 3),
          wrap: num(l.wrap, DEFAULT_RIM_WRAP, 0, 1),
          affectsBackground: false,
        })
        break
      default: {
        const unknownType = typeof l.type === 'string' ? l.type : String(l.type)
        const msg = `检测到当前版本不支持的光源类型「${unknownType}」（ID: ${id}），已忽略该光源以避免错误渲染`
        warnings.push(msg)
        console.warn(`[Anime2Rel] ${msg}`)
        break
      }
    }
  }

  return { lights, warnings }
}

export function conformLights(raw: unknown): Light[] {
  return conformLightsWithWarnings(raw).lights
}

export function conformProject(
  manifest: ProjectManifest,
  refs: { background: AssetRef | null; character: AssetRef | null },
  warnings?: string[],
): DocState {
  const d = createInitialDoc()
  const raw: Record<string, unknown> = isObj(manifest.doc) ? manifest.doc : {}

  const auto = manifest.formatVersion === 4 && isObj(raw.automation) ? raw.automation : {}
  const sc = isObj(raw.scene) ? raw.scene : {}
  const tr = isObj(raw.charTransform) ? raw.charTransform : {}
  const li = isObj(raw.lighting) ? raw.lighting : {}
  const fu = isObj(raw.fusion) ? raw.fusion : {}
  const fo = isObj(raw.focus) ? raw.focus : {}
  const at = isObj(raw.atmosphere) ? raw.atmosphere : {}
  const po = isObj(raw.post) ? raw.post : {}

  const cm = isObj(fu.colorMatch) ? fu.colorMatch : {}
  const rl = isObj(fu.relight) ? fu.relight : {}
  const nm = isObj(fu.normals) ? fu.normals : {}
  const ed = isObj(fu.edge) ? fu.edge : {}
  const sh = isObj(fu.shadow) ? fu.shadow : {}
  // 没有新交互字段的工程，缺失的阴影设置也按保存时的缺省值补齐。
  const shadowDefaults = isObj(fu.influence) ? d.fusion.shadow : {
    contact: 0.5, cast: 0.6, castSoftness: 0.3, mode: 'plane' as const, bodyDepth: 0.15,
  }
  const gr = isObj(fu.grounding) ? fu.grounding : {}
  const influence = isObj(fu.influence) ? fu.influence : {}
  const br = isObj(fu.backgroundRelight) ? fu.backgroundRelight : {}
  const bgDefaults = 'recovery' in br ? d.fusion.backgroundRelight : { strength: 0.6, shadow: 0.45, specular: 0.2 }

  const dof = isObj(fo.dof) ? fo.dof : {}
  const occ = isObj(fo.occlusion) ? fo.occlusion : {}
  const fog = isObj(at.fog) ? at.fog : {}
  const dust = isObj(at.dust) ? at.dust : {}

  const lightsResult = conformLightsWithWarnings(li.lights)
  if (warnings && lightsResult.warnings.length > 0) {
    warnings.push(...lightsResult.warnings)
  }

  return {
    formatVersion: PROJECT_FORMAT_VERSION,
    automation: {
      placement: bool(auto.placement, false),
      heightMeters: typeof auto.heightMeters === 'number' && Number.isFinite(auto.heightMeters) ? clamp(auto.heightMeters, 0.2, 5) : null,
      localLight: bool(auto.localLight, false),
      receiveShadow: bool(auto.receiveShadow, false),
    },
    background: refs.background,
    character: refs.character,
    scene: {
      fovDeg: num(sc.fovDeg, d.scene.fovDeg, FOV_RANGE[0], FOV_RANGE[1]),
      fovAuto: bool(sc.fovAuto, d.scene.fovAuto),
      fovSource: oneOf(sc.fovSource, VALID_FOV_SOURCES, d.scene.fovSource),
      pitch: num(sc.pitch, d.scene.pitch, PITCH_RANGE[0], PITCH_RANGE[1]),
      roll: num(sc.roll, d.scene.roll, ROLL_RANGE[0], ROLL_RANGE[1]),
      yaw: num(sc.yaw, d.scene.yaw, -Math.PI, Math.PI),
      poseAuto: bool(sc.poseAuto, d.scene.poseAuto),
      scaleFactor: num(sc.scaleFactor, d.scene.scaleFactor, ...SCALE_FACTOR_RANGE),
      calibrationMethod: oneOf(sc.calibrationMethod, VALID_CAL_METHODS, d.scene.calibrationMethod),
      guideOverlay: oneOf(sc.guideOverlay, VALID_CAL_OVERLAYS, d.scene.guideOverlay),
      lines: conformLines(sc.lines),
      ruler: conformRuler(sc.ruler),
      localGroundNormal: bool(sc.localGroundNormal, d.scene.localGroundNormal),
    },
    charTransform: {
      x: num(tr.x, d.charTransform.x),
      y: num(tr.y, d.charTransform.y),
      scale: num(tr.scale, d.charTransform.scale, 0.02, 20),
      rotation: num(tr.rotation, d.charTransform.rotation),
      flipX: bool(tr.flipX, d.charTransform.flipX),
    },
    charWarp: conformWarp(raw.charWarp),
    charDepthEdit: refs.character ? conformDepthEdit(raw.charDepthEdit) : EMPTY_DEPTH_EDIT,
    lighting: {
      samples: Array.isArray(li.samples) && li.samples.length === 2 && li.samples.every((p) =>
        isObj(p) && typeof p.x === 'number' && typeof p.y === 'number' && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)
        ? [{ x: li.samples[0].x, y: li.samples[0].y }, { x: li.samples[1].x, y: li.samples[1].y }] : undefined,
      lights: lightsResult.lights,
      ambient: num(li.ambient, d.lighting.ambient, 0, 5),
      // 若工程已有保存的光源，关联到当前背景 ID，避免打开后立即被自动分析覆盖
      analyzedFor: li.analyzedFor && refs.background ? refs.background.id : null,
    },
    fusion: {
      colorMatch: {
        whiteBalance: num(cm.whiteBalance, d.fusion.colorMatch.whiteBalance, 0, 1),
        tone: num(cm.tone, d.fusion.colorMatch.tone, 0, 1),
        chroma: num(cm.chroma, d.fusion.colorMatch.chroma, 0, 1),
        saturation: num(cm.saturation, d.fusion.colorMatch.saturation, 0, 1),
        skinProtect: bool(cm.skinProtect, d.fusion.colorMatch.skinProtect),
      },
      relight: {
        style: oneOf(rl.style, RELIGHT_STYLES, d.fusion.relight.style),
        sceneExposure: bool(rl.sceneExposure, false),
        surfaceLight: num(rl.surfaceLight, 0, 0, 1),
        strength: num(rl.strength, 'sceneExposure' in rl ? d.fusion.relight.strength : 0.6, 0, 1),
        celThreshold: num(rl.celThreshold, d.fusion.relight.celThreshold, -1, 1),
        celSoftness: num(rl.celSoftness, d.fusion.relight.celSoftness, 0.01, 1),
        rim: num(rl.rim, d.fusion.relight.rim, 0, 3),
        specular: num(rl.specular, d.fusion.relight.specular, 0, 3),
      },
      normals: {
        depth: num(nm.depth, d.fusion.normals.depth, 0, 1),
        inflate: num(nm.inflate, d.fusion.normals.inflate, 0, 1),
        detail: num(nm.detail, d.fusion.normals.detail, 0, 1),
        inflateRadius: num(nm.inflateRadius, d.fusion.normals.inflateRadius, 0.005, 0.25),
      },
      edge: {
        lightWrap: num(ed.lightWrap, d.fusion.edge.lightWrap, 0, 1),
        wrapRadius: num(ed.wrapRadius, d.fusion.edge.wrapRadius, 0.001, 0.1),
        feather: num(ed.feather, d.fusion.edge.feather, 0, 10),
        noise: num(ed.noise, d.fusion.edge.noise, 0, 3),
        decontaminate: bool(ed.decontaminate, d.fusion.edge.decontaminate),
        shrink: num(ed.shrink, d.fusion.edge.shrink, 0, 10),
      },
      shadow: {
        contact: num(sh.contact, shadowDefaults.contact, 0, 1),
        contactSize: num(sh.contactSize, d.fusion.shadow.contactSize, 0.2, 3),
        contactSoftness: num(sh.contactSoftness, d.fusion.shadow.contactSoftness, 0, 1),
        cast: num(sh.cast, shadowDefaults.cast, 0, 1),
        castSoftness: num(sh.castSoftness, shadowDefaults.castSoftness, 0, 1),
        mode: oneOf(sh.mode, SHADOW_MODES, shadowDefaults.mode),
        self: num(sh.self, d.fusion.shadow.self, 0, 1),
        bodyDepth: num(sh.bodyDepth, shadowDefaults.bodyDepth, 0.02, 0.6),
      },
      grounding: {
        occlusion: num(gr.occlusion, d.fusion.grounding.occlusion, 0, 1),
        occlusionRange: num(gr.occlusionRange, d.fusion.grounding.occlusionRange, 0.05, 1),
        bounce: num(gr.bounce, d.fusion.grounding.bounce, 0, 1),
        bounceRange: num(gr.bounceRange, d.fusion.grounding.bounceRange, 0.05, 1),
      },
      // 缺少这一节的旧工程沿用原有投影与接触阴影，不自动叠加二次光照。
      influence: {
        occlusion: num(influence.occlusion, 0, 0, 1),
        bounce: num(influence.bounce, 0, 0, 1),
        reflection: num(influence.reflection, 0, 0, 1),
        roughness: num(influence.roughness, d.fusion.influence.roughness, 0, 1),
        hideCharacter: bool(influence.hideCharacter, false),
      },
      backgroundRelight: {
        enabled: bool(br.enabled, d.fusion.backgroundRelight.enabled),
        mode: oneOf(br.mode, BACKGROUND_RELIGHT_MODES, d.fusion.backgroundRelight.mode),
        recovery: num(br.recovery, 0, 0, 1),
        daylight: num(br.daylight, 0, 0, 1),
        parallax: num(br.parallax, 0, 0, 2),
        puddles: bool(br.puddles, false),
        strength: num(br.strength, bgDefaults.strength, 0, 1),
        shadow: num(br.shadow, bgDefaults.shadow, 0, 1),
        specular: num(br.specular, bgDefaults.specular, 0, 1),
      },
      depthMeters: typeof fu.depthMeters === 'number' && Number.isFinite(fu.depthMeters) ? clamp(fu.depthMeters, 0.2, 80) : null,
      autoDepthScale: bool(fu.autoDepthScale, d.fusion.autoDepthScale),
      ground:
        isObj(fu.ground) && Number.isFinite(fu.ground.u) && Number.isFinite(fu.ground.v)
          ? { u: clamp(fu.ground.u as number, 0, 1), v: clamp(fu.ground.v as number, 0, 1) }
          : null,
    },
    focus: {
      dof: {
        enabled: bool(dof.enabled, d.focus.dof.enabled),
        fStop: num(dof.fStop, d.focus.dof.fStop, 1.0, 22),
        blades: num(dof.blades, d.focus.dof.blades, 0, 12),
        rotation: num(dof.rotation, d.focus.dof.rotation, -Math.PI, Math.PI),
      },
      target: conformFocusTarget(fo.target),
      thickness: num(fo.thickness, d.focus.thickness, 0, 1),
      occlusion: {
        ...d.focus.occlusion,
        enabled: bool(occ.enabled, d.focus.occlusion.enabled),
        toleranceMeters: num(occ.toleranceMeters, d.focus.occlusion.toleranceMeters, 0, 2),
        softnessMeters: num(occ.softnessMeters, d.focus.occlusion.softnessMeters, 0.005, 2),
        regions: Array.isArray(occ.regions) ? (occ.regions as DocState['focus']['occlusion']['regions']) : [],
      },
    },
    atmosphere: {
      fog: {
        ...d.atmosphere.fog,
        density: num(fog.density, d.atmosphere.fog.density, 0, 1),
        start: num(fog.start, d.atmosphere.fog.start, 0, 100),
        falloff: num(fog.falloff, d.atmosphere.fog.falloff, 0, 1),
        sky: bool(fog.sky, d.atmosphere.fog.sky),
        color: typeof fog.color === 'string' ? fog.color : d.atmosphere.fog.color,
      },
      dust: {
        ...d.atmosphere.dust,
        amount: num(dust.amount, d.atmosphere.dust.amount, 0, 1),
        brightness: num(dust.brightness, d.atmosphere.dust.brightness, 0, 1),
      },
    },
    grade: conformGrade(raw.grade),
    masks: Array.isArray(raw.masks) ? (raw.masks as DocState['masks']) : [],
    post: {
      ...d.post,
      ...(po as Partial<DocState['post']>),
      bloom: { ...d.post.bloom, ...(isObj(po.bloom) ? po.bloom : {}) },
      diffusion: { ...d.post.diffusion, ...(isObj(po.diffusion) ? po.diffusion : {}) },
      softFocus: { ...d.post.softFocus, ...(isObj(po.softFocus) ? po.softFocus : {}) },
      soften: { ...d.post.soften, ...(isObj(po.soften) ? po.soften : {}) },
      halation: { ...d.post.halation, ...(isObj(po.halation) ? po.halation : {}) },
      rays: { ...d.post.rays, ...(isObj(po.rays) ? po.rays : {}) },
      lens: { ...d.post.lens, ...(isObj(po.lens) ? po.lens : {}) },
      grain: { ...d.post.grain, ...(isObj(po.grain) ? po.grain : {}) },
      halftone: { ...d.post.halftone, ...(isObj(po.halftone) ? po.halftone : {}) },
      flare: { ...d.post.flare, ...(isObj(po.flare) ? po.flare : {}) },
    },
  }
}
