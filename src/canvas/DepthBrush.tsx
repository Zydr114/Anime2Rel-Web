/** 摆放页立绘深度画笔（2D 伪彩色模式）：在立绘上涂抹推远/拉近/平滑/恢复深度，一笔一次撤销。 */
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { docToScreen, screenToDoc, type Point, type ViewTransform } from '@/algo/geometry'
import { characterUV } from '@/fusion/placement'
import { beginDepthStroke, endDepthStroke, extendDepthStroke, strokeRadius, useDepthBrush } from '@/state/depthEdit'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

export function DepthBrush({ view, passThrough }: { view: ViewTransform; passThrough: boolean }) {
  const background = useApp((s) => s.doc.background)
  const hasCharacter = useApp((s) => !!s.doc.character)
  const size = useDepthBrush((s) => s.size)
  const svgRef = useRef<SVGSVGElement>(null)
  const strokeRef = useRef<{ id: number; last: Point } | null>(null)
  const [cursor, setCursor] = useState<Point | null>(null)

  if (!background || !hasCharacter) return null

  const toScreen = (e: ReactPointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }
  const uvAt = (screen: Point) => characterUV(useApp.getState().doc, screenToDoc(view, screen)).point

  const down = (e: ReactPointerEvent<SVGElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const screen = toScreen(e)
    const { doc } = useApp.getState()
    const p = screenToDoc(view, screen)
    if (!beginDepthStroke(characterUV(doc, p).point, strokeRadius(doc, p, size / 2 / Math.max(view.zoom, 1e-4)))) {
      useUI.getState().notify('立绘深度尚未计算完成，请稍候再试', 'warn')
      return
    }
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    strokeRef.current = { id: e.pointerId, last: screen }
  }

  const move = (e: ReactPointerEvent<SVGElement>) => {
    const screen = toScreen(e)
    setCursor(screenToDoc(view, screen))
    const s = strokeRef.current
    if (s?.id !== e.pointerId) return
    if (Math.hypot(screen.x - s.last.x, screen.y - s.last.y) < size / 8) return
    s.last = screen
    extendDepthStroke(uvAt(screen))
  }

  const end = (e: ReactPointerEvent<SVGElement>) => {
    if (strokeRef.current?.id !== e.pointerId) return
    strokeRef.current = null
    endDepthStroke()
  }

  const tl = docToScreen(view, { x: 0, y: 0 })
  const br = docToScreen(view, { x: background.width, y: background.height })
  const at = cursor && docToScreen(view, cursor)

  return (
    <svg
      ref={svgRef}
      className="pointer-events-none absolute inset-0 h-full w-full overflow-visible z-10"
      data-testid="depth-brush"
    >
      <rect
        x={tl.x}
        y={tl.y}
        width={Math.max(0, br.x - tl.x)}
        height={Math.max(0, br.y - tl.y)}
        fill="transparent"
        style={{ pointerEvents: passThrough ? 'none' : 'auto', cursor: 'none' }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={() => setCursor(null)}
        data-testid="depth-brush-canvas"
      />
      {at && !passThrough && (
        <g>
          <circle cx={at.x} cy={at.y} r={size / 2} fill="none" stroke="rgba(0,0,0,0.6)" strokeWidth={3} />
          <circle cx={at.x} cy={at.y} r={size / 2} fill="none" stroke="white" strokeWidth={1.5} />
        </g>
      )}
    </svg>
  )
}
