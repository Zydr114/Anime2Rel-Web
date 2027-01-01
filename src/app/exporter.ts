import { waitForFusion } from '@/fusion/service'
import { canEncode, createImageWriter, downloadBlob, FORMAT_EXTENSION, timestampedName } from '@/io/encode'
import { useDepth } from '@/state/depth'
import { useEngine } from '@/state/engine'
import { isExporting, useExport } from '@/state/export'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

let controller: AbortController | null = null

/** 只等待当前场景已有的任务，不触发推理。失败的任务按当前预览的回退效果导出。 */
function sceneBusy(): boolean {
  const { doc, gestureBase } = useApp.getState()
  if (gestureBase) return true
  const jobs = useDepth.getState().jobs
  for (const asset of [doc.background, doc.character]) {
    const state = asset && jobs[asset.id]?.state
    if (state === 'queued' || state === 'running') return true
  }
  return !!doc.background && useLighting.getState().analyses[doc.background.id]?.state === 'running'
}

/** 手势结束后按静止质量渲染。深度、灯光和变形均可能触发一次新的融合统计。 */
export async function waitForExport(signal: AbortSignal): Promise<void> {
  const deadline = AbortSignal.timeout(120_000)
  const wait = AbortSignal.any([signal, deadline])
  do {
    wait.throwIfAborted()
    if (sceneBusy()) {
      await new Promise<void>((resolve, reject) => {
        function finish() {
          if (sceneBusy() && !wait.aborted) return
          for (const off of unsubs) off()
          wait.removeEventListener('abort', finish)
          if (wait.aborted) reject(wait.reason)
          else resolve()
        }
        const unsubs = [useApp.subscribe(finish), useDepth.subscribe(finish), useLighting.subscribe(finish)]
        wait.addEventListener('abort', finish, { once: true })
      })
    }
    await waitForFusion(wait)
    wait.throwIfAborted()
  } while (sceneBusy())
}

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
    const { background, character, automation, fusion } = useApp.getState().doc
    const influence = fusion.influence
    const indirect = character && (influence.occlusion > 0 || influence.bounce > 0 || influence.reflection > 0)
    if (automation.placement || automation.localLight || automation.receiveShadow || fusion.backgroundRelight.enabled || indirect) {
      await waitForExport(controller.signal)
      const current = useApp.getState().doc
      if (background?.id !== current.background?.id || character?.id !== current.character?.id) throw new Error('素材已更换，请重新导出')
    }
    const writer = createImageWriter(format, size.width, size.height, quality)
    await engine.renderExport({
      onBand: (band) => writer.write(band.pixels, band.y, band.height),
      onProgress: (done, total) => setProgress(done / total),
      signal: controller.signal,
    })
    const blob = await writer.finish()
    controller.signal.throwIfAborted()
    downloadBlob(blob, timestampedName('anime2real-v2', FORMAT_EXTENSION[format]))
    useUI.getState().notify('导出完成！')
  } catch (e) {
    if (controller.signal.aborted) useUI.getState().notify('已取消导出')
    else if (e instanceof DOMException && e.name === 'TimeoutError') useUI.getState().notify('场景分析尚未完成，请稍后重新导出', 'warn')
    else useUI.getState().notify(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  } finally {
    controller = null
    setProgress(null)
  }
}

export function cancelExport(): void {
  controller?.abort()
}
