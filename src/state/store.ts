/**
 * Anime2Rel v2 文档状态与 Undo/Redo 历史（原生物理米制、独立起始页门控、无步骤锁、不兼容 v1 工程格式）。
 */
import { create } from 'zustand'
import { defaultLayerTransform, type LayerTransform } from '@/algo/geometry'
import { DEFAULT_ATMOSPHERE, type AtmosphereDoc } from '@/atmosphere/model'
import {
  DEFAULT_FOCUS,
  DEFAULT_STYLE,
  MAX_REGIONS,
  newRegionId,
  type BrushStroke,
  type FocusDoc,
  type OcclusionRegion,
  type OcclusionStyle,
} from '@/focus/model'
import { EMPTY_DEPTH_EDIT, type DepthEditDoc, type DepthStroke } from '@/fusion/depthEdit'
import { DEFAULT_FUSION, type FusionDoc, type FusionSection } from '@/fusion/model'
import { IDENTITY_WARP, type CharWarp } from '@/fusion/warp'
import { MAX_MASKS, newMask, type LocalMask, type MaskPart } from '@/grade/mask'
import {
  DEFAULT_GRADE,
  MAX_BLEND_LAYERS,
  newBlendLayer,
  type BasicAdjust,
  type BlendLayer,
  type ColorWheel,
  type CreativeGrade,
  type GradeDoc,
  type GradeLevel,
  type SplitToning,
  type WheelKey,
} from '@/grade/model'
import { MAX_FLARE_ELEMENTS, newFlareElement, newFlareId, type FlareElement, type FlareElementType } from '@/grade/flare'
import { DEFAULT_POST, type PostDoc, type PostSection } from '@/grade/post'
import { presetPost, type Preset } from '@/grade/preset'
import { DEFAULT_LIGHTING, MAX_LIGHTS, type Light, type LightingDoc, type LightPatch } from '@/lighting/model'
import { DEFAULT_SCENE, type SceneSpatialDoc } from '@/spatial/camera'
import type { AssetRef } from './assets'

/** 只记录用户选择，支撑面、光照采样和遮罩是可重建的运行时数据。 */
export interface AutomationSettings {
  placement: boolean
  /** null 表示沿用当前身高 */
  heightMeters: number | null
  localLight: boolean
  receiveShadow: boolean
}

export interface DocState {
  formatVersion: 4
  automation: AutomationSettings
  background: AssetRef | null
  character: AssetRef | null
  /** 统一物理米制相机与姿态（无确认锁、无 1.6 m 假地板） */
  scene: SceneSpatialDoc
  charTransform: LayerTransform
  charWarp: CharWarp
  charDepthEdit: DepthEditDoc
  lighting: LightingDoc
  fusion: FusionDoc
  focus: FocusDoc
  atmosphere: AtmosphereDoc
  grade: GradeDoc
  masks: LocalMask[]
  post: PostDoc
}

export function createInitialDoc(): DocState {
  return {
    formatVersion: 4,
    automation: { placement: false, heightMeters: null, localLight: true, receiveShadow: true },
    background: null,
    character: null,
    scene: { ...DEFAULT_SCENE },
    charTransform: { x: 0, y: 0, scale: 1, rotation: 0, flipX: false },
    charWarp: IDENTITY_WARP,
    charDepthEdit: EMPTY_DEPTH_EDIT,
    lighting: { ...DEFAULT_LIGHTING, lights: [] },
    fusion: {
      colorMatch: { ...DEFAULT_FUSION.colorMatch },
      relight: { ...DEFAULT_FUSION.relight },
      normals: { ...DEFAULT_FUSION.normals },
      edge: { ...DEFAULT_FUSION.edge },
      shadow: { ...DEFAULT_FUSION.shadow },
      grounding: { ...DEFAULT_FUSION.grounding },
      influence: { ...DEFAULT_FUSION.influence },
      backgroundRelight: { ...DEFAULT_FUSION.backgroundRelight },
      depthMeters: null,
      autoDepthScale: true,
      ground: null,
    },
    focus: {
      dof: { ...DEFAULT_FOCUS.dof },
      target: null,
      thickness: DEFAULT_FOCUS.thickness,
      occlusion: { ...DEFAULT_FOCUS.occlusion, regions: [] },
    },
    atmosphere: {
      fog: { ...DEFAULT_ATMOSPHERE.fog },
      dust: { ...DEFAULT_ATMOSPHERE.dust },
    },
    grade: {
      levels: {
        background: { ...DEFAULT_GRADE.levels.background },
        character: { ...DEFAULT_GRADE.levels.character },
        global: { ...DEFAULT_GRADE.levels.global },
      },
      creative: {
        ...DEFAULT_GRADE.creative,
        wheels: {
          lift: { ...DEFAULT_GRADE.creative.wheels.lift },
          gamma: { ...DEFAULT_GRADE.creative.wheels.gamma },
          gain: { ...DEFAULT_GRADE.creative.wheels.gain },
        },
        split: {
          shadow: { ...DEFAULT_GRADE.creative.split.shadow },
          highlight: { ...DEFAULT_GRADE.creative.split.highlight },
          balance: DEFAULT_GRADE.creative.split.balance,
        },
        layers: [],
      },
    },
    masks: [],
    post: { ...DEFAULT_POST },
  }
}

export const initialDoc: DocState = createInitialDoc()

const MAX_HISTORY = 80

interface AppStore {
  /** 是否已通过起始页进入工作台。立绘可以稍后再导入。 */
  started: boolean
  doc: DocState
  past: DocState[]
  future: DocState[]
  gestureBase: DocState | null
  start: () => boolean
  exitToLanding: () => void
  loadDoc: (doc: DocState, enterWorkbench?: boolean) => void
  beginGesture: () => void
  endGesture: () => void
  undo: () => void
  redo: () => void
  update: (fn: (doc: DocState) => DocState, record?: boolean) => void
  setBackground: (ref: AssetRef) => void
  setCharacter: (ref: AssetRef) => void
  patchScene: (patch: Partial<SceneSpatialDoc>, record?: boolean) => void
  patchAutomation: (patch: Partial<AutomationSettings>) => void
  setCharTransform: (patch: Partial<LayerTransform>, record?: boolean) => void
  setCharWarp: (warp: CharWarp, record?: boolean) => void
  setDepthStrokes: (strokes: DepthStroke[], record?: boolean) => void
  replaceLights: (lights: Light[], analyzedFor: string | null, record?: boolean) => void
  addLight: (light: Light) => void
  updateLight: (id: string, patch: LightPatch, record?: boolean) => void
  removeLight: (id: string) => void
  setAmbient: (ambient: number, record?: boolean) => void
  patchFusion: (patch: Partial<FusionDoc>, record?: boolean) => void
  patchFusionSection: <K extends FusionSection>(section: K, patch: Partial<FusionDoc[K]>, record?: boolean) => void
  resetFusion: () => void
  patchFocus: (patch: Partial<FocusDoc>, record?: boolean) => void
  patchDof: (patch: Partial<FocusDoc['dof']>, record?: boolean) => void
  patchOcclusion: (patch: Partial<FocusDoc['occlusion']>, record?: boolean) => void
  addRegion: () => string | null
  updateRegion: (id: string, patch: Partial<OcclusionStyle>, record?: boolean) => void
  removeRegion: (id: string) => void
  addRegionStroke: (id: string, stroke: BrushStroke) => void
  clearRegionStrokes: (id: string) => void
  patchAtmosphere: (section: 'fog' | 'dust', patch: Partial<AtmosphereDoc['fog']> | Partial<AtmosphereDoc['dust']>, record?: boolean) => void
  patchGradeLevel: (level: GradeLevel, patch: Partial<BasicAdjust>, record?: boolean) => void
  patchGradeCreative: (patch: Partial<CreativeGrade>, record?: boolean) => void
  updateGradeWheel: (key: WheelKey, patch: Partial<ColorWheel>, record?: boolean) => void
  updateGradeSplit: (patch: Partial<SplitToning>, record?: boolean) => void
  addBlendLayer: () => void
  updateBlendLayer: (id: string, patch: Partial<Omit<BlendLayer, 'id'>>, record?: boolean) => void
  removeBlendLayer: (id: string) => void
  moveBlendLayer: (id: string, dir: -1 | 1) => void
  addMask: () => string | null
  updateMask: (id: string, patch: Partial<Pick<LocalMask, 'enabled' | 'shape' | 'invert' | 'snap'>>, record?: boolean) => void
  updateMaskPart: <P extends MaskPart>(id: string, part: P, patch: Partial<LocalMask[P]>, record?: boolean) => void
  addMaskStroke: (id: string, stroke: BrushStroke) => void
  clearMaskStrokes: (id: string) => void
  removeMask: (id: string) => void
  patchPost: (patch: Partial<PostDoc>, record?: boolean) => void
  patchPostSection: <K extends PostSection>(section: K, patch: Partial<PostDoc[K]>, record?: boolean) => void
  applyPreset: (preset: Pick<Preset, 'grade' | 'post'>) => void
  setFlareElements: (elements: FlareElement[]) => void
  addFlareElement: (type: FlareElementType) => string | null
  duplicateFlareElement: (id: string) => string | null
  updateFlareElement: (id: string, patch: Partial<Omit<FlareElement, 'id'>>, record?: boolean) => void
  moveFlareElement: (id: string, dir: -1 | 1) => void
  removeFlareElement: (id: string) => void
  resetDocument: () => void
}

function commitDoc(state: AppStore, next: DocState, record: boolean): Partial<AppStore> {
  if (next === state.doc) return {}
  if (!record || state.gestureBase !== null) return { doc: next }
  const past = state.past.length >= MAX_HISTORY ? [...state.past.slice(1), state.doc] : [...state.past, state.doc]
  return { doc: next, past, future: [] }
}

export const useApp = create<AppStore>((set, get) => ({
  started: false,
  doc: createInitialDoc(),
  past: [],
  future: [],
  gestureBase: null,

  start: () => {
    if (!get().doc.background) return false
    set({ started: true })
    return true
  },

  exitToLanding: () => set({ started: false }),

  loadDoc: (doc, enterWorkbench = true) =>
    set({
      doc,
      past: [],
      future: [],
      gestureBase: null,
      started: enterWorkbench && !!doc.background,
    }),

  beginGesture: () => set((s) => (s.gestureBase === null ? { gestureBase: s.doc } : {})),

  endGesture: () =>
    set((s) => {
      if (s.gestureBase === null) return {}
      if (s.gestureBase === s.doc) return { gestureBase: null }
      const past = s.past.length >= MAX_HISTORY ? [...s.past.slice(1), s.gestureBase] : [...s.past, s.gestureBase]
      return { gestureBase: null, past, future: [] }
    }),

  undo: () =>
    set((s) => {
      if (s.past.length === 0) return {}
      const prev = s.past[s.past.length - 1]
      return { doc: prev, past: s.past.slice(0, -1), future: [s.doc, ...s.future], gestureBase: null }
    }),

  redo: () =>
    set((s) => {
      if (s.future.length === 0) return {}
      const next = s.future[0]
      return { doc: next, past: [...s.past, s.doc], future: s.future.slice(1), gestureBase: null }
    }),

  update: (fn, record = true) => set((s) => commitDoc(s, fn(s.doc), record)),

  setBackground: (ref) =>
    set((s) => {
      const ch = s.doc.character
      const charTransform = ch ? defaultLayerTransform(ref, ch) : s.doc.charTransform
      const next: DocState = {
        ...s.doc,
        background: ref,
        charTransform,
        scene: { ...DEFAULT_SCENE },
        fusion: { ...s.doc.fusion, depthMeters: null },
        focus: { ...s.doc.focus, target: null },
        lighting: { ...s.doc.lighting, samples: undefined, analyzedFor: null },
      }
      return commitDoc(s, next, s.started)
    }),

  setCharacter: (ref) =>
    set((s) => {
      const bg = s.doc.background
      const charTransform = bg
        ? defaultLayerTransform(bg, ref)
        : { x: ref.width / 2, y: ref.height / 2, scale: 1, rotation: 0, flipX: false }
      const next: DocState = {
        ...s.doc,
        character: ref,
        charTransform,
        charWarp: IDENTITY_WARP,
        charDepthEdit: EMPTY_DEPTH_EDIT,
        fusion: { ...s.doc.fusion, depthMeters: null, ground: null },
        focus: { ...s.doc.focus, target: null },
      }
      return commitDoc(s, next, s.started)
    }),

  patchScene: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, scene: { ...s.doc.scene, ...patch } }, record)),

  patchAutomation: (patch) =>
    set((s) => commitDoc(s, { ...s.doc, automation: { ...s.doc.automation, ...patch } }, true)),

  setCharTransform: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, charTransform: { ...s.doc.charTransform, ...patch } }, record)),

  setCharWarp: (charWarp, record = true) => set((s) => commitDoc(s, { ...s.doc, charWarp }, record)),

  setDepthStrokes: (strokes, record = true) =>
    set((s) =>
      s.doc.character ? commitDoc(s, { ...s.doc, charDepthEdit: { strokes } }, record) : {},
    ),

  replaceLights: (lights, analyzedFor, record = false) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, lighting: { ...s.doc.lighting, lights: lights.slice(0, MAX_LIGHTS), analyzedFor } },
        record,
      ),
    ),

  addLight: (light) =>
    set((s) => {
      if (s.doc.lighting.lights.length >= MAX_LIGHTS) return {}
      return commitDoc(s, { ...s.doc, lighting: { ...s.doc.lighting, lights: [...s.doc.lighting.lights, light] } }, true)
    }),

  updateLight: (id, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          lighting: {
            ...s.doc.lighting,
            lights: s.doc.lighting.lights.map((l) => {
              if (l.id !== id) return l
              const override = l.type === 'directional' && l.origin && patch.color ? { manualColor: true } : {}
              return { ...l, ...override, ...patch } as Light
            }),
          },
        },
        record,
      ),
    ),

  removeLight: (id) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, lighting: { ...s.doc.lighting, lights: s.doc.lighting.lights.filter((l) => l.id !== id) } },
        true,
      ),
    ),

  setAmbient: (ambient, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, lighting: { ...s.doc.lighting, ambient } }, record)),

  patchFusion: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, fusion: { ...s.doc.fusion, ...patch } }, record)),

  patchFusionSection: (section, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, fusion: { ...s.doc.fusion, [section]: { ...s.doc.fusion[section], ...patch } } },
        record,
      ),
    ),

  resetFusion: () =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          automation: { ...s.doc.automation, localLight: true, receiveShadow: true },
          fusion: {
            colorMatch: { ...DEFAULT_FUSION.colorMatch },
            relight: { ...DEFAULT_FUSION.relight },
            normals: { ...DEFAULT_FUSION.normals },
            edge: { ...DEFAULT_FUSION.edge },
            shadow: { ...DEFAULT_FUSION.shadow },
            grounding: { ...DEFAULT_FUSION.grounding },
            influence: { ...DEFAULT_FUSION.influence },
            backgroundRelight: { ...DEFAULT_FUSION.backgroundRelight },
            depthMeters: s.doc.fusion.depthMeters,
            autoDepthScale: s.doc.fusion.autoDepthScale,
            ground: s.doc.fusion.ground,
          },
        },
        true,
      ),
    ),

  patchFocus: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, focus: { ...s.doc.focus, ...patch } }, record)),

  patchDof: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, focus: { ...s.doc.focus, dof: { ...s.doc.focus.dof, ...patch } } }, record)),

  patchOcclusion: (patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, focus: { ...s.doc.focus, occlusion: { ...s.doc.focus.occlusion, ...patch } } },
        record,
      ),
    ),

  addRegion: () => {
    const regions = get().doc.focus.occlusion.regions
    if (regions.length >= MAX_REGIONS) return null
    const id = newRegionId()
    const region: OcclusionRegion = { id, ...DEFAULT_STYLE, strokes: [] }
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          focus: {
            ...s.doc.focus,
            occlusion: {
              ...s.doc.focus.occlusion,
              enabled: true,
              regions: [...s.doc.focus.occlusion.regions, region],
            },
          },
        },
        true,
      ),
    )
    return id
  },

  updateRegion: (id, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          focus: {
            ...s.doc.focus,
            occlusion: {
              ...s.doc.focus.occlusion,
              regions: s.doc.focus.occlusion.regions.map((r) => (r.id === id ? { ...r, ...patch } : r)),
            },
          },
        },
        record,
      ),
    ),

  removeRegion: (id) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          focus: {
            ...s.doc.focus,
            occlusion: {
              ...s.doc.focus.occlusion,
              regions: s.doc.focus.occlusion.regions.filter((r) => r.id !== id),
            },
          },
        },
        true,
      ),
    ),

  addRegionStroke: (id, stroke) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          focus: {
            ...s.doc.focus,
            occlusion: {
              ...s.doc.focus.occlusion,
              regions: s.doc.focus.occlusion.regions.map((r) =>
                r.id === id ? { ...r, strokes: [...r.strokes, stroke] } : r,
              ),
            },
          },
        },
        true,
      ),
    ),

  clearRegionStrokes: (id) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          focus: {
            ...s.doc.focus,
            occlusion: {
              ...s.doc.focus.occlusion,
              regions: s.doc.focus.occlusion.regions.map((r) => (r.id === id ? { ...r, strokes: [] } : r)),
            },
          },
        },
        true,
      ),
    ),

  patchAtmosphere: (section, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, atmosphere: { ...s.doc.atmosphere, [section]: { ...s.doc.atmosphere[section], ...patch } } },
        record,
      ),
    ),

  patchGradeLevel: (level, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          grade: {
            ...s.doc.grade,
            levels: { ...s.doc.grade.levels, [level]: { ...s.doc.grade.levels[level], ...patch } },
          },
        },
        record,
      ),
    ),

  patchGradeCreative: (patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, grade: { ...s.doc.grade, creative: { ...s.doc.grade.creative, ...patch } } },
        record,
      ),
    ),

  updateGradeWheel: (key, patch, record = true) =>
    set((s) => {
      const c = s.doc.grade.creative
      return commitDoc(
        s,
        {
          ...s.doc,
          grade: {
            ...s.doc.grade,
            creative: { ...c, wheels: { ...c.wheels, [key]: { ...c.wheels[key], ...patch } } },
          },
        },
        record,
      )
    }),

  updateGradeSplit: (patch, record = true) =>
    set((s) => {
      const c = s.doc.grade.creative
      return commitDoc(
        s,
        {
          ...s.doc,
          grade: {
            ...s.doc.grade,
            creative: { ...c, split: { ...c.split, ...patch } },
          },
        },
        record,
      )
    }),

  addBlendLayer: () =>
    set((s) => {
      const layers = s.doc.grade.creative.layers
      if (layers.length >= MAX_BLEND_LAYERS) return {}
      return commitDoc(
        s,
        {
          ...s.doc,
          grade: { ...s.doc.grade, creative: { ...s.doc.grade.creative, layers: [...layers, newBlendLayer()] } },
        },
        true,
      )
    }),

  updateBlendLayer: (id, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          grade: {
            ...s.doc.grade,
            creative: {
              ...s.doc.grade.creative,
              layers: s.doc.grade.creative.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)),
            },
          },
        },
        record,
      ),
    ),

  removeBlendLayer: (id) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          grade: {
            ...s.doc.grade,
            creative: {
              ...s.doc.grade.creative,
              layers: s.doc.grade.creative.layers.filter((l) => l.id !== id),
            },
          },
        },
        true,
      ),
    ),

  moveBlendLayer: (id, dir) =>
    set((s) => {
      const layers = [...s.doc.grade.creative.layers]
      const i = layers.findIndex((l) => l.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= layers.length) return {}
      ;[layers[i], layers[j]] = [layers[j], layers[i]]
      return commitDoc(
        s,
        { ...s.doc, grade: { ...s.doc.grade, creative: { ...s.doc.grade.creative, layers } } },
        true,
      )
    }),

  addMask: () => {
    const doc = get().doc
    if (!doc.background || doc.masks.length >= MAX_MASKS) return null
    const mask = newMask(doc.background)
    set((s) => commitDoc(s, { ...s.doc, masks: [...s.doc.masks, mask] }, true))
    return mask.id
  },

  updateMask: (id, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, masks: s.doc.masks.map((m) => (m.id === id ? { ...m, ...patch } : m)) },
        record,
      ),
    ),

  updateMaskPart: (id, part, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          masks: s.doc.masks.map((m) => (m.id === id ? { ...m, [part]: { ...m[part], ...patch } } : m)),
        },
        record,
      ),
    ),

  addMaskStroke: (id, stroke) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          masks: s.doc.masks.map((m) => (m.id === id ? { ...m, strokes: [...m.strokes, stroke] } : m)),
        },
        true,
      ),
    ),

  clearMaskStrokes: (id) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          masks: s.doc.masks.map((m) => (m.id === id ? { ...m, strokes: [] } : m)),
        },
        true,
      ),
    ),

  removeMask: (id) =>
    set((s) => commitDoc(s, { ...s.doc, masks: s.doc.masks.filter((m) => m.id !== id) }, true)),

  patchPost: (patch, record = true) =>
    set((s) => commitDoc(s, { ...s.doc, post: { ...s.doc.post, ...patch } }, record)),

  patchPostSection: (section, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        { ...s.doc, post: { ...s.doc.post, [section]: { ...s.doc.post[section], ...patch } } },
        record,
      ),
    ),

  applyPreset: (preset) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          grade: preset.grade,
          post: presetPost(preset.post, s.doc.post),
        },
        true,
      ),
    ),

  setFlareElements: (elements) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          post: {
            ...s.doc.post,
            flare: {
              ...s.doc.post.flare,
              enabled: true,
              elements: elements.slice(0, MAX_FLARE_ELEMENTS).map((e) => ({ ...e, id: newFlareId() })),
            },
          },
        },
        true,
      ),
    ),

  addFlareElement: (type) => {
    const current = get().doc.post.flare.elements
    if (current.length >= MAX_FLARE_ELEMENTS) return null
    const el = newFlareElement({ type })
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          post: {
            ...s.doc.post,
            flare: { ...s.doc.post.flare, enabled: true, elements: [...s.doc.post.flare.elements, el] },
          },
        },
        true,
      ),
    )
    return el.id
  },

  duplicateFlareElement: (id) => {
    const current = get().doc.post.flare.elements
    if (current.length >= MAX_FLARE_ELEMENTS) return null
    const idx = current.findIndex((e) => e.id === id)
    if (idx < 0) return null
    const copy: FlareElement = { ...current[idx], id: newFlareId() }
    const next = [...current.slice(0, idx + 1), copy, ...current.slice(idx + 1)]
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          post: { ...s.doc.post, flare: { ...s.doc.post.flare, elements: next } },
        },
        true,
      ),
    )
    return copy.id
  },

  updateFlareElement: (id, patch, record = true) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          post: {
            ...s.doc.post,
            flare: {
              ...s.doc.post.flare,
              elements: s.doc.post.flare.elements.map((e) => (e.id === id ? { ...e, ...patch } : e)),
            },
          },
        },
        record,
      ),
    ),

  moveFlareElement: (id, dir) =>
    set((s) => {
      const elements = [...s.doc.post.flare.elements]
      const i = elements.findIndex((e) => e.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= elements.length) return {}
      ;[elements[i], elements[j]] = [elements[j], elements[i]]
      return commitDoc(
        s,
        { ...s.doc, post: { ...s.doc.post, flare: { ...s.doc.post.flare, elements } } },
        true,
      )
    }),

  removeFlareElement: (id) =>
    set((s) =>
      commitDoc(
        s,
        {
          ...s.doc,
          post: {
            ...s.doc.post,
            flare: {
              ...s.doc.post.flare,
              elements: s.doc.post.flare.elements.filter((e) => e.id !== id),
            },
          },
        },
        true,
      ),
    ),

  resetDocument: () => set({ started: false, doc: createInitialDoc(), past: [], future: [], gestureBase: null }),
}))
