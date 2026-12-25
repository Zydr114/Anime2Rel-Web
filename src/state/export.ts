/** 导出设置与进度状态。 */
import { create } from 'zustand'
import type { ImageFormat } from '@/io/encode'

interface ExportStore {
  format: ImageFormat
  quality: number
  progress: number | null
  setFormat: (format: ImageFormat) => void
  setQuality: (quality: number) => void
  setProgress: (progress: number | null) => void
}

export const useExport = create<ExportStore>((set) => ({
  format: 'png',
  quality: 0.92,
  progress: null,
  setFormat: (format) => set({ format }),
  setQuality: (quality) => set({ quality }),
  setProgress: (progress) => set({ progress }),
}))

export function isExporting(): boolean {
  return useExport.getState().progress !== null
}
