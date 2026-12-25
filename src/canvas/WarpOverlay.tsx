/**
 * 立绘变形交互控件：
 * - perspective（四角透视）：拖动立绘四个角点进行单应透视校正（调用 moveCorner，保证凸四边形且有效）；
 * - mesh（网格变形）：绘制 Catmull-Rom 内部曲线网格与 n×n 控制点（支持 3×3 / 4×4 / 5×5 / 6×6），
 *   拖动任意控制点进行平滑自由变形，双击单个控制点即可单独复位。
 */
import { useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { docToLayerUV, docToScreen, screenToDoc, type Point, type ViewTransform } from '@/algo/geometry'
import { characterOutline, layerUVToDoc } from '@/fusion/placement'
import {
  gridPoints,
  moveCorner,
  moveGridPoint,
  resetCorner,
  resetGridPoint,
  UNIT_CORNERS,
  warpPoint,
  type CharWarp,
} from '@/fusion/warp'
import { useApp } from '@/state/store'

const HANDLE_R = 7
const LINE_STEPS = 12

function buildGridLines(n: number): Point[][] {
  const steps = (n - 1) * LINE_STEPS
  const lines: Point[][] = []
  for (let k = 1; k < n - 1; k++) {
    const t = k / (n - 1)
    lines.push(Array.from({ length: steps + 1 }, (_, s) => ({ x: s / steps, y: t })))
    lines.push(Array.from({ length: steps + 1 }, (_, s) => ({ x: t, y: s / steps })))
  }
  return lines
}

const toPointsAttr = (ps: Point[]) => ps.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')

export interface WarpOverlayProps {
  mode: 'perspective' | 'mesh'
  view: ViewTransform
}

export function WarpOverlay({ mode, view }: WarpOverlayProps) {
  const doc = useApp((s) => s.doc)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<{ pointerId: number; index: number; offset: Point } | null>(null)

  const { character, charWarp: warp } = doc
  if (!character) return null

  const perspective = mode === 'perspective'
  const toScreen = (uv: Point) => docToScreen(view, layerUVToDoc(doc, uv))
  const nodes = perspective ? UNIT_CORNERS : gridPoints(warp.grid)
  const handles = nodes.map((p) => warpPoint(warp, p))
  const outline = toPointsAttr(characterOutline(doc).map((p) => docToScreen(view, p)))
  const lines = perspective ? [] : buildGridLines(warp.grid).map((l) => toPointsAttr(l.map((p) => toScreen(warpPoint(warp, p)))))

  const pointerToLayerUV = (e: ReactPointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect()
    const st = useApp.getState().doc
    return docToLayerUV(st.charTransform, character, screenToDoc(view, { x: e.clientX - rect.left, y: e.clientY - rect.top }))
  }

  const applyEdit = (w: CharWarp, index: number, target: Point) =>
    perspective ? moveCorner(w, index, target) : moveGridPoint(w, index, target)

  const onDown = (e: ReactPointerEvent<SVGElement>, index: number) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    const p = pointerToLayerUV(e)
    const h = handles[index]
    dragRef.current = { pointerId: e.pointerId, index, offset: { x: h.x - p.x, y: h.y - p.y } }
  }

  const onMove = (e: ReactPointerEvent<SVGElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    const p = pointerToLayerUV(e)
    const st = useApp.getState()
    const next = applyEdit(st.doc.charWarp, d.index, { x: p.x + d.offset.x, y: p.y + d.offset.y })
    if (next) st.setCharWarp(next, false)
  }

  const onUp = (e: ReactPointerEvent<SVGElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return
    e.stopPropagation()
    dragRef.current = null
    useApp.getState().endGesture()
  }

  const onDoubleClick = (e: React.MouseEvent, index: number) => {
    e.stopPropagation()
    const st = useApp.getState()
    const next = (perspective ? resetCorner : resetGridPoint)(st.doc.charWarp, index)
    if (next) st.setCharWarp(next, true)
  }

  return (
    <svg ref={svgRef} className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-10">
      {/* 内部 Catmull-Rom 弯曲网格线 */}
      {lines.map((pts, i) => (
        <g key={i}>
          <polyline points={pts} fill="none" stroke="rgba(0,0,0,0.45)" strokeWidth={2.8} />
          <polyline points={pts} fill="none" stroke="var(--on-surface)" strokeOpacity={0.78} strokeWidth={1.3} />
        </g>
      ))}

      {/* 变形后的外轮廓 */}
      <polygon points={outline} fill="none" stroke="rgba(0,0,0,0.55)" strokeWidth={3.2} />
      <polygon points={outline} fill="none" stroke="var(--primary)" strokeWidth={1.6} strokeDasharray="6 4" />

      {/* 可拖拽控制点（四角透视为方点，网格变形为圆点） */}
      {handles.map((uv, i) => {
        const c = toScreen(uv)
        const common = {
          style: { pointerEvents: 'auto' as const, cursor: 'move' },
          onPointerDown: (e: ReactPointerEvent<SVGElement>) => onDown(e, i),
          onPointerMove: onMove,
          onPointerUp: onUp,
          onPointerCancel: onUp,
          onDoubleClick: (e: React.MouseEvent) => onDoubleClick(e, i),
        }
        return perspective ? (
          <g key={i} transform={`translate(${c.x} ${c.y})`} {...common}>
            <rect
              x={-HANDLE_R - 1}
              y={-HANDLE_R - 1}
              width={(HANDLE_R + 1) * 2}
              height={(HANDLE_R + 1) * 2}
              rx={3}
              fill="var(--surface-container)"
              stroke="var(--primary)"
              strokeWidth={2.4}
            />
            <circle r={2.5} fill="var(--primary)" />
          </g>
        ) : (
          <g key={i} transform={`translate(${c.x} ${c.y})`} {...common}>
            <circle r={HANDLE_R + 2} fill="rgba(0,0,0,0.35)" />
            <circle r={HANDLE_R} fill="var(--surface-container)" stroke="var(--primary)" strokeWidth={2.2} />
            <circle r={2.4} fill="var(--primary)" />
          </g>
        )
      })}
    </svg>
  )
}
