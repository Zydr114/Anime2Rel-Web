/** 物理米制景深与深度遮挡模型（v2 原生米制 + f-stop）。 */

export type OcclusionMode = 'opaque' | 'darken' | 'multiply' | 'medium' | 'water' | 'none'
export const OCCLUSION_MODES: readonly OcclusionMode[] = ['opaque', 'darken', 'multiply', 'medium', 'water', 'none']
export const DEPTH_MODES: readonly OcclusionMode[] = ['opaque', 'darken', 'multiply', 'medium']
export const MEDIUM_MODES: readonly OcclusionMode[] = ['medium', 'water']

export const BOKEH_BLADES = [0, 5, 6, 8] as const

/** 焦点：自动锁定立绘（null）、点选立绘位置、点选背景位置或手动米制距离 */
export type FocusTarget =
  | { kind: 'character'; u: number; v: number }
  | { kind: 'background'; x: number; y: number }
  | { kind: 'meters'; meters: number }

export interface OcclusionStyle {
  mode: OcclusionMode
  clarity: number
  density: number
  detail: number
  highlight: number
  ripple: number
  reflection: number
  reflectionBlur: number
  reflectionRipple: number
  waterColor: string
}

export interface BrushStroke {
  erase: boolean
  radius: number
  points: number[]
}

export interface OcclusionRegion extends OcclusionStyle {
  id: string
  strokes: BrushStroke[]
}

export const MAX_REGIONS = 4

let regionCounter = 0
export function newRegionId(): string {
  return `region-${++regionCounter}`
}

export interface FocusDoc {
  dof: {
    enabled: boolean
    /** 物理光圈值（f/1.4 ~ f/16） */
    fStop: number
    /** 散景光圈叶片数（0 为圆形） */
    blades: number
    /** 多边形散景旋转角（弧度） */
    rotation: number
  }
  /** 焦点；null 为自动对焦到立绘所在真实距离 */
  target: FocusTarget | null
  /** 立绘厚度：自身起伏对应的前后距离，相对立绘高度 */
  thickness: number
  occlusion: OcclusionStyle & {
    enabled: boolean
    /** 物理遮挡容差（米）：背景比立绘近出这么多米才开始遮挡 */
    toleranceMeters: number
    /** 物理过渡柔和宽度（米） */
    softnessMeters: number
    snap: boolean
    regions: OcclusionRegion[]
  }
}

export type FocusSection = 'dof' | 'occlusion'

export function waterActive(focus: FocusDoc): boolean {
  const o = focus.occlusion
  return o.enabled && (o.mode === 'water' || o.regions.some((r) => r.mode === 'water' && r.strokes.length > 0))
}

export const DEFAULT_STYLE: OcclusionStyle = {
  mode: 'opaque',
  clarity: 0.6,
  density: 0.3,
  detail: 0.3,
  highlight: 0.3,
  ripple: 0.2,
  reflection: 0,
  reflectionBlur: 0.3,
  reflectionRipple: 0.3,
  waterColor: '#ffffff',
}

export const DEFAULT_FOCUS: FocusDoc = {
  dof: { enabled: true, fStop: 2.8, blades: 0, rotation: 0 },
  target: null,
  thickness: 0.15,
  occlusion: { enabled: true, toleranceMeters: 0.05, softnessMeters: 0.04, ...DEFAULT_STYLE, snap: true, regions: [] },
}
