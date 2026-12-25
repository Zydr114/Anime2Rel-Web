/** GPU 渲染引擎实例与能力状态。 */
import { create } from 'zustand'
import type { GpuCapabilities } from '@/engine/capabilities'
import type { Engine } from '@/engine/Engine'

interface EngineStore {
  engine: Engine | null
  capabilities: GpuCapabilities | null
  error: string | null
  setEngine: (engine: Engine | null) => void
  setError: (error: string | null) => void
}

let readyResolve: (() => void) | null = null
let readyPromise = new Promise<void>((r) => {
  readyResolve = r
})

export const useEngine = create<EngineStore>((set) => ({
  engine: null,
  capabilities: null,
  error: null,
  setEngine: (engine) => {
    set({ engine, capabilities: engine?.capabilities ?? null, error: null })
    if (engine && readyResolve) {
      readyResolve()
      readyResolve = null
    } else if (!engine && !readyResolve) {
      readyPromise = new Promise<void>((r) => {
        readyResolve = r
      })
    }
  },
  setError: (error) => set({ error }),
}))

export function textureLimit(): number {
  return useEngine.getState().engine?.maxTextureSize ?? 8192
}

export function whenEngineReady(): Promise<void> {
  if (useEngine.getState().engine) return Promise.resolve()
  return readyPromise
}
