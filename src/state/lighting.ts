/** 光源分析运行时状态与选中光源。 */
import { create } from 'zustand'
import type { AnalysisResult } from '@/analysis/protocol'

export type AnalysisState =
  | { state: 'running' }
  | { state: 'done'; result: AnalysisResult }
  | { state: 'error'; message: string }

interface LightingStore {
  analyses: Record<string, AnalysisState>
  selectedId: string | null
  showBall: boolean
  setAnalysis: (assetId: string, state: AnalysisState) => void
  select: (id: string | null) => void
  setShowBall: (show: boolean) => void
}

export const useLighting = create<LightingStore>((set) => ({
  analyses: {},
  selectedId: null,
  showBall: false,
  setAnalysis: (assetId, state) => set((s) => ({ analyses: { ...s.analyses, [assetId]: state } })),
  select: (selectedId) => set({ selectedId }),
  setShowBall: (showBall) => set({ showBall }),
}))

export function getAnalysis(assetId: string | undefined | null): AnalysisResult | undefined {
  if (!assetId) return undefined
  const st = useLighting.getState().analyses[assetId]
  return st?.state === 'done' ? st.result : undefined
}
