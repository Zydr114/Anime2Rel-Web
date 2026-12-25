/** 光源分析运行时状态、选中光源与画布工具（选择/点击放灯/吸管取色）。 */
import { create } from 'zustand'
import type { AnalysisResult } from '@/analysis/protocol'

export type LightTool = 'select' | 'add' | 'pick'

export type AnalysisState =
  | { state: 'running' }
  | { state: 'done'; result: AnalysisResult }
  | { state: 'error'; message: string }

interface LightingStore {
  analyses: Record<string, AnalysisState>
  selectedId: string | null
  showBall: boolean
  tool: LightTool
  setAnalysis: (assetId: string, state: AnalysisState) => void
  select: (id: string | null) => void
  setShowBall: (show: boolean) => void
  setTool: (tool: LightTool) => void
}

export const useLighting = create<LightingStore>((set) => ({
  analyses: {},
  selectedId: null,
  showBall: false,
  tool: 'select',
  setAnalysis: (assetId, state) => set((s) => ({ analyses: { ...s.analyses, [assetId]: state } })),
  select: (selectedId) => set({ selectedId }),
  setShowBall: (showBall) => set({ showBall }),
  setTool: (tool) => set({ tool }),
}))

export function getAnalysis(assetId: string | undefined | null): AnalysisResult | undefined {
  if (!assetId) return undefined
  const st = useLighting.getState().analyses[assetId]
  return st?.state === 'done' ? st.result : undefined
}
