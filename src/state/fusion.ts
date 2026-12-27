/** 融合 Worker 的运行时缓存（背景白点/噪声、立绘几何、法线、前景色估计、局部统计）。 */
import { create } from 'zustand'
import type { BackgroundInfo, CharacterInfo, FusionStats, MatteMap, NormalMap, WarpedGeometry } from '@/fusion/protocol'
import { isIdentityWarp } from '@/fusion/warp'
import type { DocState } from './store'

interface FusionStore {
  background: { id: string; info: BackgroundInfo } | null
  character: { id: string; info: CharacterInfo } | null
  warped: { id: string; warp: DocState['charWarp']; geometry: WarpedGeometry } | null
  normals: { id: string; map: NormalMap } | null
  matte: { id: string; map: MatteMap } | null
  stats: FusionStats | null
  setBackground: (v: FusionStore['background']) => void
  setCharacter: (v: FusionStore['character']) => void
  setWarped: (v: FusionStore['warped']) => void
  setNormals: (v: FusionStore['normals']) => void
  setMatte: (v: FusionStore['matte']) => void
  setStats: (v: FusionStats | null) => void
}

export const useFusion = create<FusionStore>((set) => ({
  background: null,
  character: null,
  warped: null,
  normals: null,
  matte: null,
  stats: null,
  setBackground: (background) => set({ background }),
  setCharacter: (character) => set({ character }),
  setWarped: (warped) => set({ warped }),
  setNormals: (normals) => set({ normals }),
  setMatte: (matte) => set({ matte }),
  setStats: (stats) => set({ stats }),
}))

export function characterInfo(doc: DocState): CharacterInfo | undefined {
  const ch = doc.character
  if (!ch) return undefined
  const f = useFusion.getState()
  if (f.character?.id !== ch.id) return undefined
  if (!isIdentityWarp(doc.charWarp) && f.warped?.id === ch.id && f.warped.warp === doc.charWarp) {
    const { geometry } = f.warped
    return { ...f.character.info, ...geometry, bbox: { ...geometry.bbox, anchor: f.character.info.bbox.anchor } }
  }
  return f.character.info
}
