/** 深度估计运行时状态（模型加载状态、任务进度与结果缓存）。 */
import { create } from 'zustand'
import { DEFAULT_MODEL_ID, MODEL_SOURCES, type Device, type ModelId, type ModelSource, type Precision } from '@/depth/models'
import type { AttemptFailure, DepthResult, EstimateTimings, LoadPhase, ModelInfo } from '@/depth/protocol'
import { useLighting } from './lighting'

export type DebugView = 'composite' | 'depth' | 'normal' | 'sky' | 'focus'

export type ModelState =
  | { state: 'idle' }
  | { state: 'loading'; phase: LoadPhase; loaded: number; total: number }
  | { state: 'ready'; info: ModelInfo }
  | { state: 'error'; message: string; failures: AttemptFailure[] }

export type JobState =
  | { state: 'queued' }
  | { state: 'running' }
  | { state: 'done'; timings: EstimateTimings; device: Device; precision: Precision }
  | { state: 'error'; message: string }

export interface DepthSettings {
  modelId: ModelId
  source: ModelSource
  device: Device | 'auto'
  precision: Precision | 'auto'
}

interface DepthStore {
  settings: DepthSettings
  model: ModelState
  jobs: Record<string, JobState>
  resultsVersion: number
  setSettings: (patch: Partial<DepthSettings>) => void
  setModel: (model: ModelState) => void
  setJob: (assetId: string, job: JobState) => void
  resetJobs: () => void
  bumpResults: () => void
}

const results = new Map<string, DepthResult>()

export const useDepth = create<DepthStore>((set) => ({
  settings: {
    modelId: DEFAULT_MODEL_ID,
    source: MODEL_SOURCES[0],
    device: 'auto',
    precision: 'auto',
  },
  model: { state: 'idle' },
  jobs: {},
  resultsVersion: 0,
  setSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
  setModel: (model) => set({ model }),
  setJob: (assetId, job) => set((s) => ({ jobs: { ...s.jobs, [assetId]: job } })),
  resetJobs: () => set({ jobs: {} }),
  bumpResults: () => set((s) => ({ resultsVersion: s.resultsVersion + 1 })),
}))

export function getDepthResult(assetId: string | undefined | null): DepthResult | undefined {
  return assetId ? results.get(assetId) : undefined
}

export function setDepthResult(assetId: string, result: DepthResult): void {
  results.set(assetId, result)
  useDepth.getState().bumpResults()
}

export function clearDepthResults(): void {
  results.clear()
  // 旧深度关联的分析任务会丢弃迟到的结果，不能让导出继续等待这些任务。
  useLighting.setState({ analyses: {} })
  useDepth.getState().bumpResults()
}
