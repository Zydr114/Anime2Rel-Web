/**
 * 「场景」页面专属的交互式相机标定画布叠加层：
 * - 地平线模式：直接拖动地平线中心改俯仰、拖动左右圆点改滚转（切换模式自动隐藏，不再残留）；
 * - 透视网格：全息渐隐无限地平面雷达网格（主/次米制网格 + 同心测距环 + 1.65m 激光身高标尺 + 原点与偏航直接拖拽）；
 * - 参考方盒：带背面消隐与半透明玻璃面片的深度感知 3D 立方体，支持在画面任意 3D 表面自由拖动（实时按真实深度透视缩放）与旋转偏航；
 * - 消失点（fSpy）与物理标尺：8 点/2 点拖拽 + 3× 实时十字准星放大镜。
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { clamp, docToScreen, screenToDoc, type Point, type Size, type ViewTransform } from '@/algo/geometry'
import { refitBackgroundFocal } from '@/depth/service'
import { characterGround } from '@/fusion/placement'
import {
  defaultVanishingLines,
  measureScaleRuler,
  orientationFromHorizon,
  projectHolographicGrid,
  projectInteractiveCube,
  projectWallGrid,
  solveVanishingLines,
  type InteractiveCubeFace,
  type ProjectedLine,
} from '@/spatial/calibration'
import { horizonLine, type CalibrationSegment, type ScaleRuler, type VanishingLines } from '@/spatial/camera'
import { getAsset } from '@/state/assets'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo } from '@/state/fusion'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

interface CalibrationOverlayProps {
  view: ViewTransform
  viewport: Size
  /** 仅显示透视参考形状（用于「摆放」页面核验立绘透视，不显示标定地平线/消失线/标尺） */
  guideOnly?: boolean
}

type DragTarget =
  | { kind: 'horizon-move'; pointerId: number; roll: number }
  | { kind: 'horizon-rot'; pointerId: number; anchor: Point }
  | { kind: 'vp'; pointerId: number; group: 'first' | 'second'; seg: 0 | 1; end: 0 | 1 }
  | { kind: 'ruler'; pointerId: number; end: 'a' | 'b' }
  | { kind: 'guide-move'; pointerId: number; offsetDoc: Point }
  | { kind: 'guide-yaw'; pointerId: number; originScreen: Point; startAngle: number; startYaw: number }

const GRID_STROKE: Record<NonNullable<ProjectedLine['axis']>, string> = {
  x: '#ff7a7a',
  y: '#4ade80',
  z: '#60a5fa',
  grid: '#e2c286',
  subgrid: '#c9a96e',
  ring: '#f2d9a0',
}

const CUBE_FACE_FILL: Record<InteractiveCubeFace['kind'], string> = {
  bottom: 'rgba(201, 169, 110, 0.24)',
  top: 'rgba(255, 248, 232, 0.12)',
  x: 'rgba(248, 113, 113, 0.11)',
  z: 'rgba(96, 165, 250, 0.11)',
}

const CUBE_EDGE_STROKE: Record<'x' | 'y' | 'z' | 'edge', string> = {
  x: '#ff7a7a',
  y: '#4ade80',
  z: '#60a5fa',
  edge: '#f0d39a',
}

const DEFAULT_RULER: ScaleRuler = {
  a: { x: 0.45, y: 0.35 },
  b: { x: 0.45, y: 0.78 },
  meters: 2.0,
}

/** 拖动端点时显示的 3× 局部放大镜（直接绘制原背景位图 + 精准十字准星） */
function MagnifierLoupe({ assetId, docPoint, screenPoint, viewport }: { assetId: string; docPoint: Point; screenPoint: Point; viewport: Size }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const size = 124
  const zoom = 3.2

  useEffect(() => {
    const canvas = canvasRef.current
    const asset = getAsset(assetId)
    if (!canvas || !asset) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = size * dpr
    canvas.height = size * dpr
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#0c0b0a'
    ctx.fillRect(0, 0, size, size)
    const srcSpan = size / zoom
    ctx.imageSmoothingEnabled = true
    ctx.drawImage(
      asset.bitmap,
      docPoint.x - srcSpan / 2,
      docPoint.y - srcSpan / 2,
      srcSpan,
      srcSpan,
      0,
      0,
      size,
      size,
    )
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(size / 2, 0)
    ctx.lineTo(size / 2, size / 2 - 5)
    ctx.moveTo(size / 2, size / 2 + 5)
    ctx.lineTo(size / 2, size)
    ctx.moveTo(0, size / 2)
    ctx.lineTo(size / 2 - 5, size / 2)
    ctx.moveTo(size / 2 + 5, size / 2)
    ctx.lineTo(size, size / 2)
    ctx.stroke()
    ctx.strokeStyle = '#c9a96e'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.arc(size / 2, size / 2, 4, 0, Math.PI * 2)
    ctx.stroke()
  }, [assetId, docPoint])

  const left = clamp(screenPoint.x - size / 2, 12, Math.max(12, viewport.width - size - 12))
  const top = screenPoint.y > size + 36 ? screenPoint.y - size - 26 : Math.min(viewport.height - size - 12, screenPoint.y + 28)

  return (
    <div
      className="pointer-events-none absolute z-30 overflow-hidden rounded-full shadow-2xl"
      style={{
        left,
        top,
        width: size,
        height: size,
        border: '2px solid var(--primary)',
      }}
    >
      <canvas ref={canvasRef} style={{ width: size, height: size }} />
    </div>
  )
}

export function CalibrationOverlay({ view, viewport, guideOnly = false }: CalibrationOverlayProps) {
  const doc = useApp((s) => s.doc)
  const guideScale = useUI((s) => s.guideScale)
  const guideDim = useUI((s) => s.guideDim)
  useDepth((s) => s.resultsVersion)
  const dragRef = useRef<DragTarget | null>(null)
  const [loupe, setLoupe] = useState<{ doc: Point; screen: Point } | null>(null)
  /** 用户拖动 3D 方盒/网格后的文档 UV 锚点（null 时自动跟随立绘接地点） */
  const [guideAnchorUv, setGuideAnchorUv] = useState<{ bgId: string; uv: Point } | null>(null)

  const bg = doc.background
  if (!bg) return null

  const scene = doc.scene
  const method = scene.calibrationMethod
  const overlay = scene.guideOverlay
  const bgDepth = getDepthResult(bg.id)
  const info = characterInfo(doc)

  const defaultAnchorDoc = doc.character ? characterGround(doc, bg, info?.bbox, bgDepth) : { x: bg.width * 0.5, y: bg.height * 0.78 }
  const activeAnchorDoc =
    !guideOnly && guideAnchorUv && guideAnchorUv.bgId === bg.id
      ? { x: guideAnchorUv.uv.x * bg.width, y: guideAnchorUv.uv.y * bg.height }
      : defaultAnchorDoc

  const localScreen = (e: ReactPointerEvent<SVGElement>): Point => {
    const host = (e.currentTarget.ownerSVGElement ?? e.currentTarget) as Element
    const r = host.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  // 1. 地平线：仅在「场景」页面的地平线交互模式或校验层显式选为地平线时显示
  const showHorizonLine = !guideOnly && (method === 'horizon' || overlay === 'horizon')
  const h = horizonLine(scene, bg)
  const hSpan = Math.max(bg.width, bg.height) * 1.6
  const hLeft = docToScreen(view, { x: h.point.x - h.dir.x * hSpan, y: h.point.y - h.dir.y * hSpan })
  const hRight = docToScreen(view, { x: h.point.x + h.dir.x * hSpan, y: h.point.y + h.dir.y * hSpan })
  const hCenter = docToScreen(view, h.point)
  const hUpTip = docToScreen(view, { x: h.point.x - h.normal.x * 72, y: h.point.y - h.normal.y * 72 })
  const rotDistDoc = Math.min(bg.width, bg.height) * 0.22
  const hRotL = docToScreen(view, { x: h.point.x - h.dir.x * rotDistDoc, y: h.point.y - h.dir.y * rotDistDoc })
  const hRotR = docToScreen(view, { x: h.point.x + h.dir.x * rotDistDoc, y: h.point.y + h.dir.y * rotDistDoc })

  // 2. 全息地平面透视网格、竖直 X/Z 墙面网格与可拖动 3D 参考方盒
  const holoGrid = overlay === 'grid' ? projectHolographicGrid(scene, bg, bgDepth, activeAnchorDoc, guideScale) : null
  const wallGrid =
    overlay === 'wallX' || overlay === 'wallZ'
      ? projectWallGrid(scene, bg, bgDepth, overlay === 'wallX' ? 'x' : 'z', activeAnchorDoc, guideScale)
      : null
  const cubeData = overlay === 'cube' ? projectInteractiveCube(scene, bg, bgDepth, activeAnchorDoc, guideScale) : null

  // 3. fSpy 消失点平行线
  const activeLines: VanishingLines | null =
    !guideOnly && method === 'lines' ? (scene.lines ?? defaultVanishingLines(scene, 'horizontal', scene.fovSource === 'exif')) : null
  const vpSolution = activeLines ? solveVanishingLines(activeLines, bg, scene.fovDeg) : null
  const vpGroups = activeLines
    ? [
        { group: 'first' as const, pair: activeLines.first, color: '#f87171', vpDoc: vpSolution?.ok ? vpSolution.vp1 : null },
        {
          group: 'second' as const,
          pair: activeLines.second,
          color: activeLines.secondAxis === 'vertical' ? '#4ade80' : '#60a5fa',
          vpDoc: vpSolution?.ok ? vpSolution.vp2 : null,
        },
      ]
    : []

  // 4. 物理参考标尺
  const activeRuler: ScaleRuler | null = !guideOnly && method === 'ruler' ? (scene.ruler ?? DEFAULT_RULER) : null
  const rulerMeasure = activeRuler ? measureScaleRuler(activeRuler, bgDepth, bg, scene) : null
  const uvToScreen = (uv: Point) => docToScreen(view, { x: uv.x * bg.width, y: uv.y * bg.height })
  const rulerScreen = activeRuler
    ? (() => {
        const pa = uvToScreen(activeRuler.a)
        const pb = uvToScreen(activeRuler.b)
        return { pa, pb, mid: { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 } }
      })()
    : null

  const onMove = (e: ReactPointerEvent<SVGElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    const scr = localScreen(e)
    const docPt = screenToDoc(view, scr)
    const app = useApp.getState()
    const curScene = app.doc.scene

    if (d.kind === 'horizon-move') {
      const b: Point = { x: docPt.x + Math.cos(d.roll) * 200, y: docPt.y + Math.sin(d.roll) * 200 }
      const orient = orientationFromHorizon(docPt, b, bg, curScene.fovDeg)
      app.patchScene({ pitch: orient.pitch, roll: d.roll, poseAuto: false }, false)
      return
    }

    if (d.kind === 'horizon-rot') {
      const orient = orientationFromHorizon(d.anchor, docPt, bg, curScene.fovDeg)
      app.patchScene({ pitch: orient.pitch, roll: orient.roll, poseAuto: false }, false)
      return
    }

    if (d.kind === 'guide-move') {
      const nextDoc = {
        x: clamp(docPt.x + d.offsetDoc.x, bg.width * 0.04, bg.width * 0.96),
        y: clamp(docPt.y + d.offsetDoc.y, bg.height * 0.08, bg.height * 0.96),
      }
      setGuideAnchorUv({ bgId: bg.id, uv: { x: nextDoc.x / bg.width, y: nextDoc.y / bg.height } })
      return
    }

    if (d.kind === 'guide-yaw') {
      const angle = Math.atan2(scr.y - d.originScreen.y, scr.x - d.originScreen.x)
      let nextYaw = d.startYaw + (angle - d.startAngle)
      while (nextYaw > Math.PI / 2) nextYaw -= Math.PI
      while (nextYaw < -Math.PI / 2) nextYaw += Math.PI
      app.patchScene({ yaw: nextYaw }, false)
      return
    }

    if (d.kind === 'vp') {
      const uv: Point = {
        x: clamp(docPt.x / bg.width, 0.01, 0.99),
        y: clamp(docPt.y / bg.height, 0.01, 0.99),
      }
      setLoupe({ doc: { x: uv.x * bg.width, y: uv.y * bg.height }, screen: scr })
      const baseLines = curScene.lines ?? defaultVanishingLines(curScene, 'horizontal', curScene.fovSource === 'exif')
      const pair = baseLines[d.group]
      const updatedSeg: CalibrationSegment = d.end === 0 ? [uv, pair[d.seg][1]] : [pair[d.seg][0], uv]
      const updatedPair: [CalibrationSegment, CalibrationSegment] = d.seg === 0 ? [updatedSeg, pair[1]] : [pair[0], updatedSeg]
      const nextLines: VanishingLines = { ...baseLines, [d.group]: updatedPair }
      const sol = solveVanishingLines(nextLines, bg, curScene.fovDeg)
      if (sol.ok) {
        const patch: Partial<typeof curScene> = {
          lines: nextLines,
          pitch: sol.pitch,
          roll: sol.roll,
          yaw: sol.yaw,
          poseAuto: false,
        }
        if (!nextLines.lockFov) {
          patch.fovDeg = sol.fovDeg
          patch.fovAuto = false
          patch.fovSource = 'vanishing'
        }
        app.patchScene(patch, false)
      } else {
        app.patchScene({ lines: nextLines }, false)
      }
      return
    }

    if (d.kind === 'ruler') {
      const uv: Point = {
        x: clamp(docPt.x / bg.width, 0.01, 0.99),
        y: clamp(docPt.y / bg.height, 0.01, 0.99),
      }
      setLoupe({ doc: { x: uv.x * bg.width, y: uv.y * bg.height }, screen: scr })
      const curRuler = curScene.ruler ?? DEFAULT_RULER
      app.patchScene({ ruler: { ...curRuler, [d.end]: uv } }, false)
    }
  }

  const onUp = (e: ReactPointerEvent<SVGElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    dragRef.current = null
    setLoupe(null)
    if (d.kind !== 'guide-move') {
      useApp.getState().endGesture()
    }
    if (d.kind === 'vp') {
      const st = useApp.getState().doc.scene
      if (st.lines && !st.lines.lockFov && st.fovSource === 'vanishing') {
        void refitBackgroundFocal(st.fovDeg)
      }
    }
  }

  const handleHorizonMoveDown = (e: ReactPointerEvent<SVGElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    dragRef.current = { kind: 'horizon-move', pointerId: e.pointerId, roll: scene.roll }
  }

  const handleHorizonRotDown = (e: ReactPointerEvent<SVGElement>, anchor: Point) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    dragRef.current = { kind: 'horizon-rot', pointerId: e.pointerId, anchor }
  }

  const handleGuideMoveDown = (e: ReactPointerEvent<SVGElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    const ptrDoc = screenToDoc(view, localScreen(e))
    dragRef.current = {
      kind: 'guide-move',
      pointerId: e.pointerId,
      offsetDoc: { x: activeAnchorDoc.x - ptrDoc.x, y: activeAnchorDoc.y - ptrDoc.y },
    }
  }

  const handleGuideYawDown = (e: ReactPointerEvent<SVGElement>, originDoc: Point) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    const originScreen = docToScreen(view, originDoc)
    const scr = localScreen(e)
    dragRef.current = {
      kind: 'guide-yaw',
      pointerId: e.pointerId,
      originScreen,
      startAngle: Math.atan2(scr.y - originScreen.y, scr.x - originScreen.x),
      startYaw: scene.yaw,
    }
  }

  const handleVpDown = (e: ReactPointerEvent<SVGElement>, uv: Point, group: 'first' | 'second', seg: 0 | 1, end: 0 | 1) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    dragRef.current = { kind: 'vp', pointerId: e.pointerId, group, seg, end }
    setLoupe({ doc: { x: uv.x * bg.width, y: uv.y * bg.height }, screen: localScreen(e) })
  }

  const handleRulerDown = (e: ReactPointerEvent<SVGElement>, uv: Point, end: 'a' | 'b') => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    dragRef.current = { kind: 'ruler', pointerId: e.pointerId, end }
    setLoupe({ doc: { x: uv.x * bg.width, y: uv.y * bg.height }, screen: localScreen(e) })
  }

  const holoOriginScr = holoGrid?.originDoc ? docToScreen(view, holoGrid.originDoc) : null
  const holoYawScr = holoGrid?.yawHandleDoc ? docToScreen(view, holoGrid.yawHandleDoc) : null
  const wallOriginScr = wallGrid?.originDoc ? docToScreen(view, wallGrid.originDoc) : null
  const wallYawScr = wallGrid?.yawHandleDoc ? docToScreen(view, wallGrid.yawHandleDoc) : null
  const cubeBaseScr = cubeData?.baseCenterDoc ? docToScreen(view, cubeData.baseCenterDoc) : null
  const cubeYawScr = cubeData?.yawHandleDoc ? docToScreen(view, cubeData.yawHandleDoc) : null
  const cubeTopLabelScr = cubeData?.topLabelDoc ? docToScreen(view, cubeData.topLabelDoc) : null
  const docTL = docToScreen(view, { x: 0, y: 0 })
  const docBR = docToScreen(view, { x: bg.width, y: bg.height })
  const showDimLayer = !guideOnly && guideDim && (overlay !== 'none' || method !== 'auto')

  return (
    <>
      <svg className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-10">
        {showDimLayer && (
          <rect
            x={docTL.x}
            y={docTL.y}
            width={Math.max(0, docBR.x - docTL.x)}
            height={Math.max(0, docBR.y - docTL.y)}
            fill="rgba(0,0,0,0.42)"
          />
        )}
        <defs>
          <filter id="cal-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* 全息渐隐无限地平面透视雷达网格 */}
        {holoGrid && (
          <g>
            {/* 细次网格与主网格 */}
            {holoGrid.lines.map((l, idx) => {
              const a = docToScreen(view, l.a)
              const b = docToScreen(view, l.b)
              const axis = l.axis ?? 'grid'
              const isPrimaryAxis = axis === 'x' || axis === 'y' || axis === 'z'
              const isRing = axis === 'ring'
              return (
                <line
                  key={idx}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={GRID_STROKE[axis]}
                  strokeWidth={isPrimaryAxis ? 2.1 : isRing ? 1.35 : axis === 'subgrid' ? 0.75 : 1.15}
                  strokeOpacity={l.opacity ?? 0.65}
                  strokeDasharray={isRing ? '5 4' : undefined}
                  strokeLinecap="round"
                  filter={isPrimaryAxis ? 'url(#cal-glow)' : undefined}
                />
              )
            })}

            {/* 1.65 m 竖直激光身高标尺刻度 */}
            {holoGrid.poleTicks.map((tick, i) => {
              const a = docToScreen(view, tick.a)
              const b = docToScreen(view, tick.b)
              return (
                <g key={i}>
                  <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#4ade80" strokeWidth={1.8} />
                  <text
                    x={b.x + 6}
                    y={b.y + 3.5}
                    fill="#86efac"
                    fontSize={10.5}
                    fontFamily="var(--font-mono)"
                    style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}
                  >
                    {tick.label}
                  </text>
                </g>
              )
            })}

            {/* 同心透视距离环标签 */}
            {holoGrid.ringLabels.map((lbl, i) => {
              const p = docToScreen(view, lbl.pos)
              return (
                <text
                  key={i}
                  x={p.x + 4}
                  y={p.y - 5}
                  fill="#f4e2be"
                  fillOpacity={0.88}
                  fontSize={10.5}
                  fontFamily="var(--font-mono)"
                  style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}
                >
                  {lbl.text}
                </text>
              )
            })}

            {/* 可拖拽网格原点（拖动贴合场景任意 3D 表面，双击复位） */}
            {!guideOnly && holoOriginScr && (
              <g
                transform={`translate(${holoOriginScr.x} ${holoOriginScr.y})`}
                className="pointer-events-auto cursor-move"
                onPointerDown={handleGuideMoveDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
                onDoubleClick={() => setGuideAnchorUv(null)}
              >
                <circle r={20} fill="transparent" />
                <circle r={12} fill="rgba(201,169,110,0.16)" stroke="#f0d39a" strokeWidth={1.4} strokeDasharray="3 2" />
                <circle r={5} fill="#c9a96e" stroke="#fff" strokeWidth={1.8} />
                <g transform="translate(0 22)">
                  <rect x={-52} y={-9} width={104} height={18} rx={9} fill="rgba(16,15,14,0.82)" stroke="rgba(201,169,110,0.55)" strokeWidth={1} />
                  <text x={0} y={3.5} textAnchor="middle" fill="#f4e2be" fontSize={10} fontFamily="var(--font-mono)">
                    {holoGrid.originDepthM.toFixed(2)}m · 格 {holoGrid.stepMeters}m
                  </text>
                </g>
              </g>
            )}

            {/* 可拖拽偏航旋转手柄 */}
            {!guideOnly && holoYawScr && holoGrid.originDoc && (
              <g
                transform={`translate(${holoYawScr.x} ${holoYawScr.y})`}
                className="pointer-events-auto cursor-grab"
                onPointerDown={(e) => handleGuideYawDown(e, holoGrid.originDoc!)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              >
                <circle r={15} fill="transparent" />
                <circle r={6} fill="#ff7a7a" stroke="#fff" strokeWidth={1.8} filter="url(#cal-glow)" />
                <text x={10} y={3.5} fill="#fecaca" fontSize={10} fontFamily="var(--font-mono)" style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}>
                  旋转 X
                </text>
              </g>
            )}
          </g>
        )}

        {/* 竖直墙面透视网格（X-Y / Z-Y） */}
        {wallGrid && (
          <g>
            {wallGrid.lines.map((l, idx) => {
              const a = docToScreen(view, l.a)
              const b = docToScreen(view, l.b)
              const axis = l.axis ?? 'grid'
              const isPrimaryAxis = axis === 'x' || axis === 'y' || axis === 'z'
              return (
                <line
                  key={idx}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={GRID_STROKE[axis]}
                  strokeWidth={isPrimaryAxis ? 2.2 : 1.25}
                  strokeOpacity={l.opacity ?? 0.68}
                  strokeLinecap="round"
                  filter={isPrimaryAxis ? 'url(#cal-glow)' : undefined}
                />
              )
            })}
            {!guideOnly && wallOriginScr && (
              <g
                transform={`translate(${wallOriginScr.x} ${wallOriginScr.y})`}
                className="pointer-events-auto cursor-move"
                onPointerDown={handleGuideMoveDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
                onDoubleClick={() => setGuideAnchorUv(null)}
              >
                <circle r={20} fill="transparent" />
                <circle r={12} fill="rgba(201,169,110,0.16)" stroke="#f0d39a" strokeWidth={1.4} strokeDasharray="3 2" />
                <circle r={5} fill="#c9a96e" stroke="#fff" strokeWidth={1.8} />
                <g transform="translate(0 22)">
                  <rect x={-56} y={-9} width={112} height={18} rx={9} fill="rgba(16,15,14,0.82)" stroke="rgba(201,169,110,0.55)" strokeWidth={1} />
                  <text x={0} y={3.5} textAnchor="middle" fill="#f4e2be" fontSize={10} fontFamily="var(--font-mono)">
                    {wallGrid.axis.toUpperCase()}墙 · 格 {wallGrid.stepMeters}m
                  </text>
                </g>
              </g>
            )}
            {!guideOnly && wallYawScr && wallGrid.originDoc && (
              <g
                transform={`translate(${wallYawScr.x} ${wallYawScr.y})`}
                className="pointer-events-auto cursor-grab"
                onPointerDown={(e) => handleGuideYawDown(e, wallGrid.originDoc!)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              >
                <circle r={15} fill="transparent" />
                <circle r={6} fill={wallGrid.axis === 'x' ? '#ff7a7a' : '#60a5fa'} stroke="#fff" strokeWidth={1.8} filter="url(#cal-glow)" />
                <text x={10} y={3.5} fill="#f4e2be" fontSize={10} fontFamily="var(--font-mono)" style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}>
                  旋转
                </text>
              </g>
            )}
          </g>
        )}

        {/* 可拖动深度感知 3D 参考立方体 */}
        {cubeData && (
          <g>
            {/* 半透明立体面片（场景页可点击拖动，摆放页仅作视觉参考不拦立绘拖拽） */}
            {cubeData.faces.map((f, i) => {
              const pts = f.points
                .map((p) => {
                  const s = docToScreen(view, p)
                  return `${s.x.toFixed(1)},${s.y.toFixed(1)}`
                })
                .join(' ')
              return (
                <polygon
                  key={i}
                  points={pts}
                  fill={CUBE_FACE_FILL[f.kind]}
                  className={guideOnly ? 'pointer-events-none' : 'pointer-events-auto cursor-move'}
                  onPointerDown={guideOnly ? undefined : handleGuideMoveDown}
                  onPointerMove={guideOnly ? undefined : onMove}
                  onPointerUp={guideOnly ? undefined : onUp}
                  onPointerCancel={guideOnly ? undefined : onUp}
                  onDoubleClick={guideOnly ? undefined : () => setGuideAnchorUv(null)}
                />
              )
            })}

            {/* 背面隐藏虚棱 + 前面高亮实棱 */}
            {cubeData.edges.map((edge, i) => {
              const a = docToScreen(view, edge.a)
              const b = docToScreen(view, edge.b)
              const isAxis = edge.axis !== 'edge'
              return (
                <line
                  key={i}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={CUBE_EDGE_STROKE[edge.axis]}
                  strokeWidth={edge.front ? (isAxis ? 2.4 : 1.7) : 1.15}
                  strokeOpacity={edge.front ? 0.95 : 0.42}
                  strokeDasharray={edge.front ? undefined : '4 4'}
                  strokeLinecap="round"
                  filter={edge.front && isAxis ? 'url(#cal-glow)' : undefined}
                />
              )
            })}

            {/* 顶部物理尺寸与深度浮标 */}
            {cubeTopLabelScr && (
              <g transform={`translate(${cubeTopLabelScr.x} ${cubeTopLabelScr.y - 12})`}>
                <rect x={-70} y={-11} width={140} height={21} rx={10.5} fill="rgba(16,15,14,0.84)" stroke="rgba(201,169,110,0.65)" strokeWidth={1.1} />
                <text x={0} y={3} textAnchor="middle" fill="#f4e2be" fontSize={10.5} fontFamily="var(--font-mono)">
                  {cubeData.sideMeters.toFixed(2)}m 方盒 · {cubeData.depthMeters.toFixed(2)}m
                </text>
              </g>
            )}

            {/* 底面中心拖动手柄 */}
            {!guideOnly && cubeBaseScr && (
              <g
                transform={`translate(${cubeBaseScr.x} ${cubeBaseScr.y})`}
                className="pointer-events-auto cursor-move"
                onPointerDown={handleGuideMoveDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
                onDoubleClick={() => setGuideAnchorUv(null)}
              >
                <circle r={16} fill="transparent" />
                <circle r={5.5} fill="#c9a96e" stroke="#fff" strokeWidth={1.8} />
              </g>
            )}

            {/* 偏航旋转手柄 */}
            {!guideOnly && cubeYawScr && cubeData.baseCenterDoc && (
              <g
                transform={`translate(${cubeYawScr.x} ${cubeYawScr.y})`}
                className="pointer-events-auto cursor-grab"
                onPointerDown={(e) => handleGuideYawDown(e, cubeData.baseCenterDoc!)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              >
                <circle r={15} fill="transparent" />
                <circle r={6} fill="#ff7a7a" stroke="#fff" strokeWidth={1.8} filter="url(#cal-glow)" />
                <text x={10} y={3.5} fill="#fecaca" fontSize={10} fontFamily="var(--font-mono)" style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}>
                  旋转
                </text>
              </g>
            )}
          </g>
        )}

        {/* 地平线（在 horizon 模式下可直接拖动与旋转，切走自动消失） */}
        {showHorizonLine && (
          <g>
            <line
              x1={hLeft.x}
              y1={hLeft.y}
              x2={hRight.x}
              y2={hRight.y}
              stroke="rgba(0,0,0,0.45)"
              strokeWidth={method === 'horizon' ? 4 : 2.5}
              strokeDasharray="10 6"
            />
            <line
              x1={hLeft.x}
              y1={hLeft.y}
              x2={hRight.x}
              y2={hRight.y}
              stroke="var(--primary)"
              strokeWidth={method === 'horizon' ? 2.2 : 1.6}
              strokeDasharray="10 6"
              strokeOpacity={method === 'horizon' ? 0.95 : 0.78}
            />
            <line x1={hCenter.x} y1={hCenter.y} x2={hUpTip.x} y2={hUpTip.y} stroke="var(--tertiary)" strokeWidth={1.8} strokeOpacity={0.85} />
            <circle cx={hUpTip.x} cy={hUpTip.y} r={3.5} fill="var(--tertiary)" />

            {method === 'horizon' && (
              <>
                <g
                  transform={`translate(${hCenter.x} ${hCenter.y})`}
                  className="pointer-events-auto cursor-ns-resize"
                  onPointerDown={handleHorizonMoveDown}
                  onPointerMove={onMove}
                  onPointerUp={onUp}
                  onPointerCancel={onUp}
                >
                  <circle r={18} fill="transparent" />
                  <circle r={8.5} fill="var(--surface)" stroke="var(--primary)" strokeWidth={2.5} />
                  <circle r={3} fill="var(--primary)" />
                </g>

                {[
                  { pt: hRotL, anchor: { x: h.point.x + h.dir.x * rotDistDoc, y: h.point.y + h.dir.y * rotDistDoc } },
                  { pt: hRotR, anchor: { x: h.point.x - h.dir.x * rotDistDoc, y: h.point.y - h.dir.y * rotDistDoc } },
                ].map((handle, i) => (
                  <g
                    key={i}
                    transform={`translate(${handle.pt.x} ${handle.pt.y})`}
                    className="pointer-events-auto cursor-grab"
                    onPointerDown={(e) => handleHorizonRotDown(e, handle.anchor)}
                    onPointerMove={onMove}
                    onPointerUp={onUp}
                    onPointerCancel={onUp}
                  >
                    <circle r={16} fill="transparent" />
                    <circle r={6.5} fill="var(--primary)" stroke="#fff" strokeWidth={2} />
                  </g>
                ))}
              </>
            )}
          </g>
        )}

        {/* fSpy 消失点平行线 */}
        {vpGroups.length > 0 && (
          <g>
            {vpGroups.map(({ group, pair, color, vpDoc }) => {
              const vpScr = vpDoc ? docToScreen(view, vpDoc) : null
              return (
                <g key={group}>
                  {pair.map((seg, segIdx) => {
                    const p0 = uvToScreen(seg[0])
                    const p1 = uvToScreen(seg[1])
                    const rayTip =
                      vpScr && Number.isFinite(vpScr.x) && Number.isFinite(vpScr.y) && Math.hypot(vpScr.x - p1.x, vpScr.y - p1.y) < 6000
                        ? vpScr
                        : null
                    return (
                      <g key={segIdx}>
                        {rayTip && (
                          <line
                            x1={p0.x}
                            y1={p0.y}
                            x2={rayTip.x}
                            y2={rayTip.y}
                            stroke={color}
                            strokeOpacity={0.32}
                            strokeWidth={1.1}
                            strokeDasharray="4 4"
                            className="pointer-events-none"
                          />
                        )}
                        <line
                          x1={p0.x}
                          y1={p0.y}
                          x2={p1.x}
                          y2={p1.y}
                          stroke="rgba(0,0,0,0.65)"
                          strokeWidth={4.2}
                          strokeLinecap="round"
                          className="pointer-events-none"
                        />
                        <line
                          x1={p0.x}
                          y1={p0.y}
                          x2={p1.x}
                          y2={p1.y}
                          stroke={color}
                          strokeWidth={2.2}
                          strokeLinecap="round"
                          className="pointer-events-none"
                        />
                        {([0, 1] as const).map((end) => {
                          const pt = end === 0 ? p0 : p1
                          return (
                            <g
                              key={end}
                              transform={`translate(${pt.x} ${pt.y})`}
                              className="pointer-events-auto cursor-move"
                              onPointerDown={(e) => handleVpDown(e, seg[end], group, segIdx as 0 | 1, end)}
                              onPointerMove={onMove}
                              onPointerUp={onUp}
                              onPointerCancel={onUp}
                            >
                              <circle r={13} fill="transparent" />
                              <circle r={6.5} fill="var(--surface)" stroke={color} strokeWidth={2.5} />
                              <circle r={2} fill={color} />
                            </g>
                          )
                        })}
                      </g>
                    )
                  })}
                </g>
              )
            })}
          </g>
        )}

        {/* 物理参考标尺 */}
        {activeRuler && rulerScreen && (
          <g>
            <line
              x1={rulerScreen.pa.x}
              y1={rulerScreen.pa.y}
              x2={rulerScreen.pb.x}
              y2={rulerScreen.pb.y}
              stroke="rgba(0,0,0,0.7)"
              strokeWidth={4.5}
              strokeLinecap="round"
            />
            <line
              x1={rulerScreen.pa.x}
              y1={rulerScreen.pa.y}
              x2={rulerScreen.pb.x}
              y2={rulerScreen.pb.y}
              stroke="var(--primary)"
              strokeWidth={2.4}
              strokeLinecap="round"
            />
            {(['a', 'b'] as const).map((end) => {
              const pt = end === 'a' ? rulerScreen.pa : rulerScreen.pb
              return (
                <g
                  key={end}
                  transform={`translate(${pt.x} ${pt.y})`}
                  className="pointer-events-auto cursor-move"
                  onPointerDown={(e) => handleRulerDown(e, activeRuler[end], end)}
                  onPointerMove={onMove}
                  onPointerUp={onUp}
                  onPointerCancel={onUp}
                >
                  <circle r={14} fill="transparent" />
                  <circle r={7} fill="var(--surface)" stroke="var(--primary)" strokeWidth={2.5} />
                  <circle r={2.5} fill="var(--primary)" />
                </g>
              )
            })}
            <g transform={`translate(${rulerScreen.mid.x} ${rulerScreen.mid.y - 16})`}>
              <rect x={-76} y={-14} width={152} height={24} rx={12} fill="rgba(18,17,16,0.86)" stroke="var(--primary)" strokeWidth={1.2} />
              <text x={0} y={2} textAnchor="middle" fill="#f4e2be" fontSize={11.5} fontFamily="var(--font-mono)">
                {rulerMeasure?.valid
                  ? `测量 ${rulerMeasure.scaledMeters.toFixed(2)}m → ${activeRuler.meters.toFixed(2)}m`
                  : '端点落在无效/天空区'}
              </text>
            </g>
          </g>
        )}
      </svg>

      {/* 3× 实时放大镜 */}
      {loupe && <MagnifierLoupe assetId={bg.id} docPoint={loupe.doc} screenPoint={loupe.screen} viewport={viewport} />}
    </>
  )
}
