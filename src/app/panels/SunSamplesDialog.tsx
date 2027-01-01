/** 在完整原片上取样，不把已换光的视口、调色或立绘当作照片输入。 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { srgbToLinear } from '@/algo/color'
import { clamp, fitWithin, type Point } from '@/algo/geometry'
import type { SunSamples } from '@/analysis/protocol'
import { setSunSamples } from '@/analysis/service'
import { getAsset } from '@/state/assets'
import { useApp } from '@/state/store'
import { Button } from '@/ui/Button'

const caption = { color: 'var(--on-surface-variant)' }
const markers = ['#f4bf55', '#81cafb']

/** 近似读数仅供选点反馈。最终由 Worker 在分析网格内逐面取中位数。 */
function readStop(canvas: HTMLCanvasElement, p: Point) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return 0
  const x = clamp(Math.floor(p.x * canvas.width) - 3, 0, Math.max(0, canvas.width - 7))
  const y = clamp(Math.floor(p.y * canvas.height) - 3, 0, Math.max(0, canvas.height - 7))
  const { data } = ctx.getImageData(x, y, Math.min(7, canvas.width), Math.min(7, canvas.height))
  const Y: number[] = []
  for (let i = 0; i < data.length; i += 4) {
    Y.push(0.2126 * srgbToLinear(data[i] / 255) + 0.7152 * srgbToLinear(data[i + 1] / 255) + 0.0722 * srgbToLinear(data[i + 2] / 255))
  }
  return Math.log2(Math.max(Y.sort((a, b) => a - b)[Y.length >> 1], 1 / 1024))
}

export function SampleButton() {
  const [open, setOpen] = useState(false)
  const hasPair = useApp((s) => !!s.doc.lighting.samples)
  return (
    <>
      <Button variant="text" size="sm" onPress={() => setOpen(true)}>
        {hasPair ? '调整明暗取样' : '手动取样'}
      </Button>
      {open && createPortal(<SunSamplesDialog close={() => setOpen(false)} />, document.body)}
    </>
  )
}

function SunSamplesDialog({ close }: { close: () => void }) {
  const bg = useApp((s) => s.doc.background)
  const pair = useApp((s) => s.doc.lighting.samples)
  const [points, setPoints] = useState<Point[]>(pair ?? [])
  const [difference, setDifference] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const image = useRef<HTMLCanvasElement>(null)
  const request = useRef<AbortController | null>(null)
  const [cursor, setCursor] = useState<Point | null>(null)
  useEffect(() => {
    const modal = dialog.current
    const canvas = image.current
    const asset = bg && getAsset(bg.id)
    if (!modal || !canvas || !asset) return
    const { width, height } = fitWithin(asset, 1536)
    canvas.width = width
    canvas.height = height
    canvas.getContext('2d', { willReadFrequently: true })?.drawImage(asset.bitmap, 0, 0, width, height)
    modal.showModal()
    return () => {
      request.current?.abort()
      modal.close()
    }
  }, [bg])
  if (!bg) return null

  const mark = (p: Point) => {
    if (busy || !image.current) return
    setError('')
    const next = points.length === 1 ? [...points, p] : [p]
    setPoints(next)
    if (next.length === 2) setDifference(Math.abs(readStop(image.current, next[0]) - readStop(image.current, next[1])))
  }
  const keyboard = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const p = cursor ?? { x: 0.5, y: 0.5 }
    const unit = e.shiftKey ? 0.03 : 0.003
    if (e.key === 'Enter' || e.key === ' ') mark(p)
    else if (e.key.startsWith('Arrow')) setCursor({
      x: clamp(p.x + unit * (+(e.key === 'ArrowRight') - +(e.key === 'ArrowLeft')), 0, 1),
      y: clamp(p.y + unit * (+(e.key === 'ArrowDown') - +(e.key === 'ArrowUp')), 0, 1),
    })
    else return
    e.preventDefault()
  }
  const apply = async (samples?: SunSamples) => {
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      await setSunSamples(samples, controller.signal)
      close()
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : '取样失败')
        setBusy(false)
      }
    }
  }

  return (
    <dialog ref={dialog} className="fixed inset-0 m-auto rounded-3xl p-5 border-0 shadow-2xl backdrop:bg-black/65"
      style={{ width: 'min(960px, 95vw)', maxHeight: '94dvh', background: 'var(--surface)', color: 'var(--on-surface)' }}
      aria-labelledby="sun-pick-title" onCancel={close} onKeyDown={(e) => e.stopPropagation()}>
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <h2 id="sun-pick-title" className="text-lg font-semibold m-0">取样照片中的明暗</h2>
        <span role="status" className="text-sm" style={caption}>
          {points.length < 2 ? `已选 ${points.length} / 2` : difference > 0 ? `相差约 ${difference.toFixed(2)} 档` : '已选 2 / 2'}
        </span>
      </div>
      <p className="text-sm mt-2 mb-4" style={caption}>
        在同一材质、同一平面各选一处阳光和阴影，顺序不限。避开反光、花纹和轮廓。再次点击会从头选取。
      </p>
      <div className="relative rounded-xl overflow-hidden mx-auto" style={{ width: `min(100%, ${60 * bg.width / bg.height}dvh)` }}>
        <canvas ref={image} role="button" tabIndex={0} aria-label="在原始照片上取样。方向键移动，回车选点。"
          className="w-full block cursor-crosshair" onKeyDown={keyboard}
          onPointerDown={() => setCursor(null)}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            mark({ x: clamp((e.clientX - rect.left) / rect.width, 0, 1), y: clamp((e.clientY - rect.top) / rect.height, 0, 1) })
          }} />
        {points.map((p, i) => (
          <span key={i} className="absolute rounded-full pointer-events-none w-5 h-5 -translate-x-1/2 -translate-y-1/2"
            style={{ left: p.x * 100 + '%', top: p.y * 100 + '%', border: '3px solid ' + markers[i], boxShadow: '0 0 0 1px #151515, inset 0 0 0 1px #151515' }} />
        ))}
        {cursor && <span className="absolute rounded-full pointer-events-none w-4 h-4 -translate-x-1/2 -translate-y-1/2"
          style={{ left: cursor.x * 100 + '%', top: cursor.y * 100 + '%', border: '2px solid white', boxShadow: '0 0 0 1px #111' }} />}
      </div>
      <p className="text-[13px] mb-2 mt-3" role={error ? 'alert' : undefined} style={error ? { color: 'var(--error)' } : caption}>
        {error || '应用后会按原片重估分析灯，切到全强度退光预览。手动添加的灯保留。可撤销。'}
      </p>
      <div className="flex items-center gap-2 flex-wrap">
        {pair && <Button size="sm" variant="text" isDisabled={busy} onPress={() => apply()}>恢复自动测光</Button>}
        <span className="grow" />
        <Button variant="outlined" onPress={close}>取消</Button>
        <Button variant="filled" isDisabled={points.length !== 2 || busy} onPress={() => apply([points[0], points[1]])}>
          {busy ? '分析中…' : '应用并关太阳'}
        </Button>
      </div>
    </dialog>
  )
}
