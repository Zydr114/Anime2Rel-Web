/** 独立导出弹窗：由页面右下角独立导出按钮触发，支持原分辨率分块导出 PNG / JPEG / WebP。 */
import { cancelExport, exportImage } from '@/app/exporter'
import type { ImageFormat } from '@/io/encode'
import { useExport } from '@/state/export'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { Segmented } from '@/ui/Segmented'
import { SliderField } from '@/ui/SliderField'

const FORMAT_OPTIONS: readonly { value: ImageFormat; label: string }[] = [
  { value: 'png', label: 'PNG 无损' },
  { value: 'jpeg', label: 'JPEG' },
  { value: 'webp', label: 'WebP' },
]

export function ExportDialog() {
  const open = useUI((s) => s.exportOpen)
  const setOpen = useUI((s) => s.setExportOpen)
  const bg = useApp((s) => s.doc.background)
  const format = useExport((s) => s.format)
  const quality = useExport((s) => s.quality)
  const progress = useExport((s) => s.progress)
  const setFormat = useExport((s) => s.setFormat)
  const setQuality = useExport((s) => s.setQuality)

  if (!open) return null
  const exporting = progress !== null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(6px)' }}
      onClick={() => {
        if (!exporting) setOpen(false)
      }}
    >
      <div
        className="md-card w-full max-w-md p-6 space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold tracking-tight m-0">导出原分辨率成品</h2>
            <p className="text-[13px] mt-1 m-0" style={{ color: 'var(--on-surface-variant)' }}>
              {bg ? `输出尺寸：${bg.sourceWidth} × ${bg.sourceHeight} px（自动分块渲染）` : '请先导入背景照片'}
            </p>
          </div>
          {!exporting && (
            <Button variant="text" size="sm" onPress={() => setOpen(false)}>
              关闭
            </Button>
          )}
        </div>

        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
              导出格式
            </span>
            <Segmented value={format} options={FORMAT_OPTIONS} onChange={setFormat} />
          </div>

          {format !== 'png' && (
            <SliderField
              label="压缩画质"
              value={quality}
              min={0.6}
              max={1}
              step={0.01}
              defaultValue={0.92}
              format={(v) => `${Math.round(v * 100)}%`}
              onChange={setQuality}
            />
          )}
        </div>

        {exporting ? (
          <div className="space-y-2.5">
            <div className="h-2.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-container-high)' }}>
              <div
                className="h-full transition-all duration-150"
                style={{ width: `${Math.round((progress ?? 0) * 100)}%`, background: 'var(--primary)' }}
              />
            </div>
            <div className="flex items-center justify-between text-[13px]">
              <span className="mono">渲染进度 {Math.round((progress ?? 0) * 100)}%</span>
              <Button variant="outlined" size="sm" onPress={cancelExport}>
                取消导出
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2.5 pt-1">
            <Button variant="outlined" onPress={() => setOpen(false)}>
              取消
            </Button>
            <Button
              variant="filled"
              isDisabled={!bg}
              onPress={() => {
                void exportImage().then(() => setOpen(false))
              }}
            >
              开始导出
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
