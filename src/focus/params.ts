/** 物理米制焦点与景深着色器参数换算，GPU 实现见 src/engine/dof.ts。 */
import { inverseDepth, sceneDepth } from '@/algo/camera'
import { hexToLinear } from '@/algo/color'
import type { Point } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import { sampleEdit, type DepthEditRaster } from '@/fusion/depthEdit'
import { characterBox, characterDepth, characterGround, characterHeight, characterPoint } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import type { Homography } from '@/fusion/warp'
import { sampleDepth } from '@/lighting/sampling'
import { cameraFocal, cameraUp, homographyToUV, horizonLine, mirrorHomography } from '@/spatial/camera'
import { depthScaleFor, depthShiftFor } from '@/spatial/depthScale'
import type { DocState } from '@/state/store'
import { bokehKernel, circleOfConfusion, fStopToShaderAperture, metersToleranceToInverse, reliefDepth, reliefScale, type KernelPoint } from './dof'
import { MAX_REGIONS, OCCLUSION_MODES, type OcclusionStyle } from './model'

export const BOKEH_SAMPLES = 48

export interface FocusInputs {
  doc: DocState
  background: DepthResult | undefined
  character: DepthResult | undefined
  info: CharacterInfo | undefined
  edit?: DepthEditRaster | null
}

export interface CharacterRelief {
  plane: number
  reference: number
  scale: number
  /** 归一化逆深度的平移量 b/a：MoGe-2 真实米制深度下严格为 0 */
  shift: number
}

export function characterRelief({ doc, background, character, info }: FocusInputs): CharacterRelief {
  const plane = characterDepth(doc, background, info?.bbox)
  const bg = doc.background
  const reference = info?.reliefMedian ?? 0.5
  const ds = depthScaleFor(background, doc.scene.scaleFactor)
  const shift = depthShiftFor(ds)
  if (!doc.character || !bg || !character) return { plane, reference, scale: 0, shift }
  return { plane, reference, scale: reliefScale(doc.focus.thickness, characterHeight(doc, info?.bbox), plane, bg, doc.scene.fovDeg, shift), shift }
}

function sampleRelief(result: DepthResult, u: number, v: number): number {
  const { width, height } = result.guideSize
  const x = Math.min(width - 1, Math.max(0, Math.floor(u * width)))
  const y = Math.min(height - 1, Math.max(0, Math.floor(v * height)))
  return result.depth[y * width + x]
}

/** 焦点的归一化逆深度 */
export function focusDepth(input: FocusInputs, relief = characterRelief(input)): number {
  const { doc } = input
  const target = doc.focus.target
  if (!target) return relief.plane
  if (target.kind === 'meters') return inverseDepth(Math.max(0.05, target.meters), depthScaleFor(input.background, doc.scene.scaleFactor))
  if (target.kind === 'background') return doc.background ? sampleDepth(input.background, target, doc.background).depth : relief.plane
  const r = input.character ? sampleRelief(input.character, target.u, target.v) + (input.edit ? sampleEdit(input.edit, target.u, target.v) : 0) : relief.reference
  return reliefDepth(relief.plane, r, relief.reference, relief.scale, relief.shift)
}

/** 当前对焦距离（物理米） */
export function focusMeters(input: FocusInputs): number {
  const scale = depthScaleFor(input.background, input.doc.scene.scaleFactor)
  return sceneDepth(focusDepth(input), scale)
}

/** 焦点标记在文档中的位置 */
export function focusPoint(doc: DocState, info: CharacterInfo | undefined): Point | null {
  const target = doc.focus.target
  const ch = doc.character
  if (target?.kind === 'background') return { x: target.x, y: target.y }
  if (target?.kind === 'meters') return null
  if (!ch) return null
  if (target) return characterPoint(doc, { x: target.u, y: target.v })
  const box = characterBox(doc, info?.bbox)
  return { x: box.reduce((s, p) => s + p.x, 0) / 4, y: box.reduce((s, p) => s + p.y, 0) / 4 }
}

export interface FocusParams {
  dof: boolean
  focus: number
  aperture: number
  range: number
  kernel: KernelPoint[]
  relief: CharacterRelief
  characterCoc: number
  occlusion: {
    enabled: boolean
    tolerance: number
    softness: number
    styles: StyleParams[]
    water: WaterPlane
    height: number
    focal: number
  }
}

export interface WaterPlane {
  point: Point
  normal: Point
  mirror: Homography
  up: Vec3
}

export type StyleParams = Omit<OcclusionStyle, 'mode' | 'waterColor'> & { mode: number; waterColor: Vec3 }

const styleParams = ({ mode, waterColor, ...rest }: OcclusionStyle): StyleParams => ({
  ...rest,
  mode: OCCLUSION_MODES.indexOf(mode),
  waterColor: hexToLinear(waterColor) ?? [1, 1, 1],
})

export function waterPlane(doc: DocState, info: CharacterInfo | undefined): WaterPlane {
  const bg = doc.background
  if (!bg) return { point: { x: 0, y: 0 }, normal: { x: 0, y: 1 }, mirror: Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), up: [0, 1, 0] }
  const point = characterGround(doc, bg, info?.bbox)
  return {
    point,
    normal: horizonLine(doc.scene, bg).normal,
    mirror: homographyToUV(mirrorHomography(doc.scene, bg, point), bg),
    up: cameraUp(doc.scene),
  }
}

export function focusParams(input: FocusInputs): FocusParams {
  const { dof, occlusion } = input.doc.focus
  const bg = input.doc.background
  const scale = depthScaleFor(input.background, input.doc.scene.scaleFactor)
  const relief = characterRelief(input)
  const focus = focusDepth(input, relief)
  const rawAperture = fStopToShaderAperture(dof.fStop, input.doc.scene.fovDeg, scale)
  const enabled = dof.enabled && rawAperture > 1e-5
  const aperture = enabled ? rawAperture : 0
  // 物理薄透镜下合焦死区保持极小（避免小景深被误吞）
  const range = 0.005
  const coc = (r: number) => Math.abs(circleOfConfusion(reliefDepth(relief.plane, r, relief.reference, relief.scale, relief.shift), focus, aperture, range))

  const planeMeters = sceneDepth(relief.plane, scale)
  const tolerance = metersToleranceToInverse(occlusion.toleranceMeters, planeMeters, scale)
  const softness = Math.max(0.004, metersToleranceToInverse(occlusion.softnessMeters, planeMeters, scale))

  return {
    dof: enabled,
    focus,
    aperture,
    range,
    kernel: bokehKernel(BOKEH_SAMPLES, dof.blades, dof.rotation),
    relief,
    characterCoc: Math.max(coc(0), coc(1), coc(relief.reference)),
    occlusion: {
      enabled: occlusion.enabled && !!input.background,
      tolerance,
      softness,
      styles: Array.from({ length: 1 + MAX_REGIONS }, (_, i) => styleParams((i > 0 && occlusion.regions[i - 1]) || occlusion)),
      water: waterPlane(input.doc, input.info),
      height: characterHeight(input.doc, input.info?.bbox),
      focal: bg ? cameraFocal(input.doc.scene, bg) : 1,
    },
  }
}
