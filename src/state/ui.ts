/** 工作台界面交互状态（5 分区自由导航、调色页签、画布工具、视图模式、主题与自动保存反馈）。 */
import { create } from 'zustand'
import { DEFAULT_DEPTH_COLORMAP, isDepthColormapId, type DepthColormapId } from '@/spatial/depthColormap'
import type { BrushTool } from './regions'

export type WorkbenchPane = 'scene' | 'place' | 'fusion' | 'post' | 'settings'
export type PostSubTab = 'lens' | 'grade'
export type GradeSubTab = 'basic' | 'local' | 'style' | 'curves' | 'presets'
export type PlaceTool = 'transform' | 'ground' | 'perspective' | 'mesh' | 'depth' | 'region'
export type ViewportMode = 'composite' | 'depth' | 'normal' | 'sky' | 'focus' | 'view3d'
export type ThemePreset = 'champagne-film' | 'studio-neutral' | 'photo-dynamic' | 'sky-teal'
export type ColorMode = 'dark' | 'light'
export type AutosaveStatus = 'idle' | 'saving' | 'saved' | 'error'

export interface ToastMessage {
  id: number
  text: string
  tone?: 'info' | 'warn' | 'error'
}

export interface ConfirmRequest {
  title: string
  body: string
  confirmLabel: string
  cancelLabel: string
  resolve: (accepted: boolean) => void
}

export const TOUR_SEEN_KEY = 'a2r_v2_tour_seen'
const DEPTH_COLORMAP_KEY = 'a2r_v2_depth_colormap'

function loadDepthColormap(): DepthColormapId {
  try {
    const saved = window.localStorage.getItem(DEPTH_COLORMAP_KEY)
    return isDepthColormapId(saved) ? saved : DEFAULT_DEPTH_COLORMAP
  } catch {
    return DEFAULT_DEPTH_COLORMAP
  }
}

function saveDepthColormap(id: DepthColormapId): void {
  try {
    window.localStorage.setItem(DEPTH_COLORMAP_KEY, id)
  } catch {
    // 忽略无痕/禁用 localStorage 的环境
  }
}

export function hasSeenTour(): boolean {
  try {
    return window.localStorage.getItem(TOUR_SEEN_KEY) === '1'
  } catch {
    return false
  }
}

export function markTourSeen(): void {
  try {
    window.localStorage.setItem(TOUR_SEEN_KEY, '1')
  } catch {
    // 忽略无痕/禁用 localStorage 的环境
  }
}

interface UIStore {
  pane: WorkbenchPane
  postTab: PostSubTab
  gradeTab: GradeSubTab
  placeTool: PlaceTool
  viewMode: ViewportMode
  comparing: boolean
  pickFocusMode: boolean
  showOcclusionMask: boolean
  showNormals: boolean
  showHorizon: boolean
  guideScale: number
  guideDim: boolean
  placeShowGuide: boolean
  debugOverlay: number
  debugEdgeAlign: boolean
  selectedMaskId: string | null
  showMaskOverlay: boolean
  maskBrushTool: BrushTool
  maskBrushSize: number
  exportOpen: boolean
  themePreset: ThemePreset
  colorMode: ColorMode
  depthColormap: DepthColormapId
  dynamicSeed: string | null
  toast: ToastMessage | null
  zoomPercent: number
  /** 画布动作计数器：点击 Dock 栏缩放/适配时由 StageCanvas 响应 */
  zoomAction: { seq: number; kind: 'in' | 'out' | 'fit' } | null
  autosaveStatus: AutosaveStatus
  lastSavedAt: number | null
  confirm: ConfirmRequest | null
  tourOpen: boolean
  tourPage: number
  setPane: (pane: WorkbenchPane) => void
  setPostTab: (tab: PostSubTab) => void
  setGradeTab: (tab: GradeSubTab) => void
  setPlaceTool: (tool: PlaceTool) => void
  setViewMode: (mode: ViewportMode) => void
  setComparing: (comparing: boolean) => void
  setPickFocusMode: (active: boolean) => void
  setShowOcclusionMask: (show: boolean) => void
  setShowNormals: (show: boolean) => void
  setShowHorizon: (show: boolean) => void
  setGuideScale: (scale: number) => void
  setGuideDim: (dim: boolean) => void
  setPlaceShowGuide: (show: boolean) => void
  setDebugOverlay: (overlay: number) => void
  setDebugEdgeAlign: (edgeAlign: boolean) => void
  setSelectedMaskId: (id: string | null) => void
  setShowMaskOverlay: (show: boolean) => void
  setMaskBrushTool: (tool: BrushTool) => void
  setMaskBrushSize: (size: number) => void
  setExportOpen: (open: boolean) => void
  setThemePreset: (preset: ThemePreset) => void
  setColorMode: (mode: ColorMode) => void
  setDepthColormap: (colormap: DepthColormapId) => void
  setDynamicSeed: (seed: string | null) => void
  setZoomPercent: (pct: number) => void
  triggerZoom: (kind: 'in' | 'out' | 'fit') => void
  setAutosaveStatus: (status: AutosaveStatus, savedAt?: number | null) => void
  askConfirm: (req: Omit<ConfirmRequest, 'resolve'>) => Promise<boolean>
  resolveConfirm: (accepted: boolean) => void
  notify: (text: string, tone?: ToastMessage['tone']) => void
  clearToast: () => void
  openTour: () => void
  closeTour: () => void
  setTourPage: (page: number) => void
}

let toastSeq = 0
let zoomSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | undefined

export const useUI = create<UIStore>((set) => ({
  pane: 'scene',
  postTab: 'lens',
  gradeTab: 'style',
  placeTool: 'transform',
  viewMode: 'composite',
  comparing: false,
  pickFocusMode: false,
  showOcclusionMask: false,
  showNormals: false,
  showHorizon: false,
  guideScale: 1,
  guideDim: false,
  placeShowGuide: false,
  debugOverlay: 1,
  debugEdgeAlign: true,
  selectedMaskId: null,
  showMaskOverlay: false,
  maskBrushTool: 'brush',
  maskBrushSize: 80,
  exportOpen: false,
  themePreset: 'champagne-film',
  colorMode: 'dark',
  depthColormap: loadDepthColormap(),
  dynamicSeed: null,
  toast: null,
  zoomPercent: 100,
  zoomAction: null,
  autosaveStatus: 'idle',
  lastSavedAt: null,
  confirm: null,
  tourOpen: false,
  tourPage: 0,
  setPane: (pane) =>
    set((s) => ({
      pane,
      pickFocusMode: pane === 'post' ? s.pickFocusMode : false,
    })),
  setPostTab: (postTab) => set({ postTab }),
  setGradeTab: (gradeTab) => set({ gradeTab }),
  setPlaceTool: (placeTool) => set({ placeTool }),
  setViewMode: (viewMode) => set({ viewMode }),
  setComparing: (comparing) => set({ comparing }),
  setPickFocusMode: (pickFocusMode) => set({ pickFocusMode }),
  setShowOcclusionMask: (showOcclusionMask) => set({ showOcclusionMask }),
  setShowNormals: (showNormals) => set({ showNormals }),
  setShowHorizon: (showHorizon) => set({ showHorizon }),
  setGuideScale: (guideScale) => set({ guideScale }),
  setGuideDim: (guideDim) => set({ guideDim }),
  setPlaceShowGuide: (placeShowGuide) => set({ placeShowGuide }),
  setDebugOverlay: (debugOverlay) => set({ debugOverlay }),
  setDebugEdgeAlign: (debugEdgeAlign) => set({ debugEdgeAlign }),
  setSelectedMaskId: (selectedMaskId) => set({ selectedMaskId }),
  setShowMaskOverlay: (showMaskOverlay) => set({ showMaskOverlay }),
  setMaskBrushTool: (maskBrushTool) => set({ maskBrushTool }),
  setMaskBrushSize: (maskBrushSize) => set({ maskBrushSize }),
  setExportOpen: (exportOpen) => set({ exportOpen }),
  setThemePreset: (themePreset) => set({ themePreset }),
  setColorMode: (colorMode) => set({ colorMode }),
  setDepthColormap: (depthColormap) => {
    saveDepthColormap(depthColormap)
    set({ depthColormap })
  },
  setDynamicSeed: (dynamicSeed) => set({ dynamicSeed }),
  setZoomPercent: (zoomPercent) => set({ zoomPercent }),
  triggerZoom: (kind) => set({ zoomAction: { seq: ++zoomSeq, kind } }),
  setAutosaveStatus: (autosaveStatus, savedAt) =>
    set((s) => ({
      autosaveStatus,
      lastSavedAt: savedAt !== undefined ? savedAt : s.lastSavedAt,
    })),
  askConfirm: (req) =>
    new Promise<boolean>((resolve) => {
      set((s) => {
        s.confirm?.resolve(false)
        return { confirm: { ...req, resolve } }
      })
    }),
  resolveConfirm: (accepted) =>
    set((s) => {
      if (!s.confirm) return {}
      s.confirm.resolve(accepted)
      return { confirm: null }
    }),
  notify: (text, tone = 'info') => {
    clearTimeout(toastTimer)
    const id = ++toastSeq
    set({ toast: { id, text, tone } })
    toastTimer = setTimeout(() => {
      set((s) => (s.toast?.id === id ? { toast: null } : s))
    }, 3400)
  },
  clearToast: () => set({ toast: null }),
  openTour: () => set({ tourOpen: true, tourPage: 0 }),
  closeTour: () => {
    markTourSeen()
    set({ tourOpen: false })
  },
  setTourPage: (tourPage) => set({ tourPage }),
}))
