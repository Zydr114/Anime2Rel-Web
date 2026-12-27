import { useEffect, useRef } from 'react'
import { docToScreen, type Point, type ViewTransform } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'
import { layerUVToDoc } from '@/fusion/placement'
import type { CharacterInfo } from '@/fusion/protocol'
import { getSupportMap } from '@/spatial/support'
import { characterInfo } from '@/state/fusion'
import { applyPlacement, usePlacement } from '@/state/placement'
import type { DocState } from '@/state/store'

function silhouette(doc: DocState, { rows, rowSpan }: CharacterInfo, view: ViewTransform): string {
  const left: Point[] = []
  const right: Point[] = []
  for (let i = 0; i < rows.length; i += 2) {
    if (rows[i + 1] <= rows[i]) continue
    const y = rowSpan[0] + (rowSpan[1] - rowSpan[0]) * ((i + 1) / rows.length)
    left.push({ x: rows[i], y })
    right.push({ x: rows[i + 1], y })
  }
  return left.concat(right.reverse()).map((uv) => {
    const p = docToScreen(view, layerUVToDoc(doc, uv))
    return p.x.toFixed(1) + ',' + p.y.toFixed(1)
  }).join(' ')
}

export function PlacementOverlay({ doc, depth, view }: { doc: DocState; depth: DepthResult; view: ViewTransform }) {
  const { candidates, showSupport } = usePlacement()
  const canvas = useRef<HTMLCanvasElement>(null)
  const bg = doc.background
  const info = characterInfo(doc)
  const scene = doc.scene
  useEffect(() => {
    // 进入工具时预热，拖动和缩放只更新显示位置。
    const map = getSupportMap(depth, scene)
    const node = canvas.current
    if (!node || !showSupport) return
    node.width = map.width
    node.height = map.height
    const ctx = node.getContext('2d')
    if (!ctx) return
    const image = ctx.createImageData(map.width, map.height)
    for (let i = 0; i < map.ids.length; i++) {
      if (!map.ids[i]) continue
      image.data[i * 4] = 26
      image.data[i * 4 + 1] = 230
      image.data[i * 4 + 2] = map.ids[i] % 2 ? 162 : 255
      image.data[i * 4 + 3] = map.confidence[i] * 0.46
    }
    ctx.putImageData(image, 0, 0)
  }, [depth, scene, showSupport])

  if (!bg) return null
  return (
    <>
      {showSupport && (
        <canvas ref={canvas} className="pointer-events-none absolute" aria-hidden="true"
          style={{ left: view.panX, top: view.panY, width: bg.width * view.zoom, height: bg.height * view.zoom }} />
      )}
      {info && candidates.length > 0 && (
        <svg className="pointer-events-none absolute inset-0 w-full h-full" aria-hidden="true">
          {candidates.map((c, i) => (
            <polygon key={i} points={silhouette({ ...doc, charTransform: c.transform }, info, view)}
              stroke="white" strokeWidth="1.5" fill="var(--primary)" fillOpacity="0.3" strokeDasharray="5 3" />
          ))}
        </svg>
      )}
      {candidates.map((c, i) => {
        const p = docToScreen(view, c.point)
        return (
          <button key={i} type="button" aria-label={'确认候选 ' + (i + 1)}
            className="absolute rounded-full w-8 h-8 cursor-pointer border-2 border-white shadow-lg font-semibold"
            style={{ left: p.x - 16, top: p.y - 16, color: 'var(--on-primary)', background: 'var(--primary)' }}
            onPointerDown={(e) => e.stopPropagation()} onClick={() => applyPlacement(c)}>
            {i + 1}
          </button>
        )
      })}
    </>
  )
}
