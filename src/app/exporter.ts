import { canEncode, createImageWriter, downloadBlob, FORMAT_EXTENSION, timestampedName } from '@/io/encode'
import { useEngine } from '@/state/engine'
import { isExporting, useExport } from '@/state/export'
import { useUI } from '@/state/ui'

let controller: AbortController | null = null

export async function exportImage(): Promise<void> {
  const engine = useEngine.getState().engine
  const size = engine?.exportSize()
  if (!engine || !size || isExporting()) return
  const { format, quality, setProgress } = useExport.getState()
  if (!canEncode(format, size.width, size.height)) {
    useUI.getState().notify(`当前格式不支持 ${size.width}×${size.height} 分辨率，请改用 PNG`, 'warn')
    return
  }
  controller = new AbortController()
  setProgress(0)
  try {
    const writer = createImageWriter(format, size.width, size.height, quality)
    await engine.renderExport({
      onBand: (band) => writer.write(band.pixels, band.y, band.height),
      onProgress: (done, total) => setProgress(done / total),
      signal: controller.signal,
    })
    const blob = await writer.finish()
    downloadBlob(blob, timestampedName('anime2real-v2', FORMAT_EXTENSION[format]))
    useUI.getState().notify('导出完成！')
  } catch (e) {
    if (controller.signal.aborted) useUI.getState().notify('已取消导出')
    else useUI.getState().notify(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  } finally {
    controller = null
    setProgress(null)
  }
}

export function cancelExport(): void {
  controller?.abort()
}
