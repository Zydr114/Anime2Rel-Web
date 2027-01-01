/** 面板和离线视觉回归共用的只读分析图。显示分析数值，不参与图像合成。 */
import type { AnalysisResult } from './protocol'

export type SunDiagnostic = 'visibility' | 'confidence' | 'occlusion' | 'bounce' | 'window' | 'puddles'

export function sunDiagnostic(result: AnalysisResult, mode: SunDiagnostic) {
  const field = result.sunField
  const transfer = result.transport
  if (mode === 'window' && !result.candidates.some((l) => l.sources.includes('F'))) return null
  const surface = mode === 'puddles' ? result.puddles : mode === 'visibility' || mode === 'confidence' ? field : transfer
  if (!surface) return null
  const { width, height } = surface
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    const quality = (field?.gain[i + 3] ?? 0) * 255
    if (mode === 'visibility' && field) {
      const visibility = field.projection[i]
      for (let c = 0; c < 3; c++) {
        const unknown = c === 2 ? 75 : c === 1 ? 48 : 34
        data[i + c] = unknown + (visibility - unknown) * (quality / 255)
      }
    } else if (mode === 'puddles' && result.puddles) {
      const mask = result.puddles.mask
      data[i] = mask[i] * 0.66
      data[i + 1] = mask[i] * 0.88
      data[i + 2] = mask[i + 1]
    } else if (mode === 'window' && transfer) {
      data[i] = data[i + 1] = data[i + 2] = transfer.reflectance[i + 3]
    } else if (mode === 'bounce' && transfer) {
      for (let c = 0; c < 3; c++) data[i + c] = Math.sqrt(transfer.reflectance[i + c] / 255) * 380
    } else {
      const value = mode === 'occlusion' && transfer ? 255 - 255 * Math.sqrt(transfer.geometry[i + 3] / 255) : quality
      data[i] = data[i + 1] = data[i + 2] = value
    }
    data[i + 3] = 255
  }
  return { width, height, data }
}
