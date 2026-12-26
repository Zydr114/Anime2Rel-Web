/**
 * 「融合」页面专属 2D 光源编辑器（支持全部 5 种光源与目标点/朝向手柄）：
 * - 空间光源（点光源 / 聚光灯 / 矩形面光源）：拖动位置手柄保持相机距离恒定，按住 Alt 上下拖动平滑推拉距离；
 * - 聚光灯与矩形面光源：额外提供可拖拽的 2D 瞄准目标点手柄与光锥/矩形框指示，实时更新照射方向；
 * - 方向光与独立轮廓光：画幅内显示手柄，画幅外在边缘显示来光方向箭头指示器。
 */
import { useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { inverseDepth, normalize, pixelToRay, rayToPixel, sceneDepth, unproject, type DepthScale } from '@/algo/camera'
import { linearToHex } from '@/algo/color'
import { clamp, docToScreen, screenToDoc, type Point, type Size, type ViewTransform } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import { hasLightPosition, MAX_LIGHT_DEPTH, MAX_LIGHTS, newLightAt, pointLightRadius, type Light } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'
import { pickColor, sampleDepth } from '@/lighting/sampling'
import { depthScaleFor } from '@/spatial/depthScale'
import { getDepthResult } from '@/state/depth'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

const HANDLE = 10
const TARGET_HANDLE = 7
const INSIDE_MARGIN = 0.12
const EDGE_INSET = 24
const ALT_DEPTH_SPEED = 0.005

type LightPlacement =
  | { kind: 'position'; at: Point; target?: { at: Point; depth: number } }
  | { kind: 'direction'; at: Point }
  | { kind: 'edge'; at: Point; angle: number }
  | null

function projectCamPoint(pt: Vec3, doc: Size, fovDeg: number): Point | null {
  if (pt[2] >= -1e-4) return null
  return rayToPixel([-pt[0], -pt[1], -pt[2]], doc, fovDeg)
}

function resolvePlacement(
  light: Light,
  doc: Size,
  fovDeg: number,
  scale: DepthScale,
  toScreen: (p: Point) => Point,
): LightPlacement {
  if (hasLightPosition(light)) {
    const at = toScreen(light.position)
    const spec = getLightSpec(light.type)
    if (spec.capabilities.hasTarget && (light.type === 'spot' || light.type === 'area')) {
      const origin = unproject(light.position, light.position.depth, doc, fovDeg, scale)
      const aimDist = Math.min(Math.max(pointLightRadius(light, Math.hypot(...origin)) * 0.45, 0.35), 2.5)
      const targetCam: Vec3 = [
        origin[0] + light.direction[0] * aimDist,
        origin[1] + light.direction[1] * aimDist,
        origin[2] + light.direction[2] * aimDist,
      ]
      const targetDoc = projectCamPoint(targetCam, doc, fovDeg)
      if (targetDoc) {
        const targetZ = Math.max(-targetCam[2], 0.05)
        const targetDepth = clamp(inverseDepth(targetZ, scale), 0, MAX_LIGHT_DEPTH)
        return { kind: 'position', at, target: { at: toScreen(targetDoc), depth: targetDepth } }
      }
      // 兜底：若目标点位于相机后方，沿方向投影到屏幕短向量
      const dx = light.direction[0]
      const dy = -light.direction[1]
      const len = Math.hypot(dx, dy) || 1
      return {
        kind: 'position',
        at,
        target: { at: { x: at.x + (dx / len) * 56, y: at.y + (dy / len) * 56 }, depth: light.position.depth },
      }
    }
    return { kind: 'position', at }
  }

  const p = rayToPixel(light.direction, doc, fovDeg)
  const mx = doc.width * INSIDE_MARGIN
  const my = doc.height * INSIDE_MARGIN
  if (p && p.x >= -mx && p.x <= doc.width + mx && p.y >= -my && p.y <= doc.height + my) {
    return { kind: 'direction', at: toScreen(p) }
  }
  const dx = light.direction[0]
  const dy = -light.direction[1]
  const len = Math.hypot(dx, dy)
  if (len < 1e-3) return null
  const tl = toScreen({ x: 0, y: 0 })
  const br = toScreen({ x: doc.width, y: doc.height })
  const cx = (tl.x + br.x) / 2
  const cy = (tl.y + br.y) / 2
  const hw = Math.max(1, (br.x - tl.x) / 2 - EDGE_INSET)
  const hh = Math.max(1, (br.y - tl.y) / 2 - EDGE_INSET)
  const k = Math.min(hw / Math.abs(dx / len || 1e-9), hh / Math.abs(dy / len || 1e-9))
  return { kind: 'edge', at: { x: cx + (dx / len) * k, y: cy + (dy / len) * k }, angle: Math.atan2(dy, dx) }
}

interface ActiveDrag {
  pointerId: number
  lightId: string
  kind: 'position' | 'direction' | 'target'
  /** 手柄屏幕位置与按下光标的偏移，避免开始拖拽时跳动 */
  offset: Point
  /** 空间光源固定深度（相机空间参考，不随背景深度突变） */
  fixedDepth: number
  /** Alt 推拉距离时的基准 Y 与距离（米） */
  alt: boolean
  altStartY: number
  altStartMeters: number
}

export interface LightOverlayProps {
  view: ViewTransform
}

export function LightOverlay({ view }: LightOverlayProps) {
  const doc = useApp((s) => s.doc)
  const selectedId = useLighting((s) => s.selectedId)
  const tool = useLighting((s) => s.tool)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<ActiveDrag | null>(null)

  const bg = doc.background
  if (!bg) return null

  const scale = depthScaleFor(getDepthResult(bg.id), doc.scene.scaleFactor)
  const toScreen = (p: Point) => docToScreen(view, p)
  const localScreen = (e: ReactPointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const onToolClick = (e: ReactPointerEvent<SVGRectElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const app = useApp.getState()
    const stBg = app.doc.background
    if (!stBg) return
    const docPt = screenToDoc(view, localScreen(e))
    const pt = { x: clamp(docPt.x, 0, stBg.width), y: clamp(docPt.y, 0, stBg.height) }
    const lState = useLighting.getState()

    if (lState.tool === 'add') {
      if (app.doc.lighting.lights.length >= MAX_LIGHTS) {
        useUI.getState().notify(`最多只能添加 ${MAX_LIGHTS} 盏光源`, 'warn')
      } else {
        const bgDepth = getDepthResult(stBg.id)
        const s = sampleDepth(bgDepth, pt, stBg)
        const light = newLightAt(pt, stBg, app.doc.scene.fovDeg, s)
        if (light.type === 'point') {
          const zMeters = sceneDepth(light.position.depth, depthScaleFor(bgDepth, app.doc.scene.scaleFactor))
          light.radius = Number(clamp(zMeters * 0.45, 0.8, 5).toFixed(2))
        }
        app.addLight(light)
        lState.select(light.id)
        useUI.getState().notify(light.type === 'directional' ? '已根据天空位置添加太阳方向光' : '已按背景深度放置点光源')
      }
    } else if (lState.tool === 'pick') {
      const targetId = lState.selectedId ?? app.doc.lighting.lights[0]?.id ?? null
      const color = targetId ? pickColor(stBg.id, pt, stBg) : null
      if (targetId && color) {
        app.updateLight(targetId, { color, kelvin: null })
        useUI.getState().notify('已从画面吸取光色')
      }
    }
    lState.setTool('select')
  }

  const onDown = (
    e: ReactPointerEvent<SVGElement>,
    light: Light,
    kind: 'position' | 'direction' | 'target' | 'edge',
    handleAt: Point,
    fixedDepth: number,
  ) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    useLighting.getState().select(light.id)
    if (kind === 'edge') return
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    const ptr = localScreen(e)
    const curScale = depthScaleFor(getDepthResult(bg.id), useApp.getState().doc.scene.scaleFactor)
    dragRef.current = {
      pointerId: e.pointerId,
      lightId: light.id,
      kind,
      offset: { x: handleAt.x - ptr.x, y: handleAt.y - ptr.y },
      fixedDepth,
      alt: e.altKey,
      altStartY: e.clientY,
      altStartMeters: sceneDepth(fixedDepth, curScale),
    }
  }

  const onMove = (e: ReactPointerEvent<SVGElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    const app = useApp.getState()
    const stBg = app.doc.background
    const light = app.doc.lighting.lights.find((l) => l.id === d.lightId)
    if (!stBg || !light) return

    const ptr = localScreen(e)
    const targetScreen = { x: ptr.x + d.offset.x, y: ptr.y + d.offset.y }
    const docPt = screenToDoc(view, targetScreen)

    if (d.kind === 'direction') {
      const clamped = {
        x: clamp(docPt.x, -stBg.width * 0.5, stBg.width * 1.5),
        y: clamp(docPt.y, -stBg.height * 0.5, stBg.height * 1.5),
      }
      app.updateLight(d.lightId, { direction: pixelToRay(clamped, stBg, app.doc.scene.fovDeg) }, false)
      return
    }

    if (!hasLightPosition(light)) return
    const curScale = depthScaleFor(getDepthResult(stBg.id), app.doc.scene.scaleFactor)

    if (d.kind === 'target') {
      const origin = unproject(light.position, light.position.depth, stBg, app.doc.scene.fovDeg, curScale)
      const targetPt = unproject(docPt, d.fixedDepth, stBg, app.doc.scene.fovDeg, curScale)
      const dir: Vec3 = [targetPt[0] - origin[0], targetPt[1] - origin[1], targetPt[2] - origin[2]]
      if (Math.hypot(...dir) > 1e-4) {
        app.updateLight(d.lightId, { direction: normalize(dir) }, false)
      }
      return
    }

    // 空间光源位置拖拽：以相机为基准，默认在恒定相机距离平面内平滑移动
    if (e.altKey !== d.alt) {
      const curScr = docToScreen(view, light.position)
      d.alt = e.altKey
      d.altStartY = e.clientY
      d.altStartMeters = sceneDepth(light.position.depth, curScale)
      d.fixedDepth = light.position.depth
      d.offset = { x: curScr.x - ptr.x, y: curScr.y - ptr.y }
      return
    }

    if (d.alt) {
      const nextMeters = clamp(d.altStartMeters * Math.exp((d.altStartY - e.clientY) * ALT_DEPTH_SPEED), 0.15, 60)
      const nextDepth = clamp(inverseDepth(nextMeters, curScale), 0, MAX_LIGHT_DEPTH)
      d.fixedDepth = nextDepth
      app.updateLight(d.lightId, { position: { ...light.position, depth: nextDepth } }, false)
      return
    }

    const x = clamp(docPt.x, -stBg.width * 0.4, stBg.width * 1.4)
    const y = clamp(docPt.y, -stBg.height * 0.4, stBg.height * 1.4)
    app.updateLight(d.lightId, { position: { x, y, depth: d.fixedDepth } }, false)
  }

  const onUp = (e: ReactPointerEvent<SVGElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return
    e.stopPropagation()
    dragRef.current = null
    useApp.getState().endGesture()
  }

  const tl = toScreen({ x: 0, y: 0 })
  const br = toScreen({ x: bg.width, y: bg.height })

  return (
    <svg ref={svgRef} className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-10">
      {tool !== 'select' && (
        <rect
          x={tl.x}
          y={tl.y}
          width={Math.max(0, br.x - tl.x)}
          height={Math.max(0, br.y - tl.y)}
          fill="transparent"
          style={{ pointerEvents: 'auto', cursor: tool === 'add' ? 'copy' : 'crosshair' }}
          onPointerDown={onToolClick}
        />
      )}
      {doc.lighting.lights.map((light) => {
        const place = resolvePlacement(light, bg, doc.scene.fovDeg, scale, toScreen)
        if (!place) return null
        const active = light.id === selectedId
        const color = linearToHex(light.color)
        const r = active ? HANDLE + 2 : HANDLE
        const stroke = active ? '#fff' : 'rgba(0,0,0,0.72)'
        const depth = hasLightPosition(light) ? light.position.depth : 0.5
        const common = {
          opacity: light.enabled ? 1 : 0.4,
          style: { pointerEvents: 'auto' as const, cursor: place.kind === 'edge' ? 'pointer' : 'move' },
          onPointerDown: (e: ReactPointerEvent<SVGElement>) => onDown(e, light, place.kind, place.at, depth),
          onPointerMove: onMove,
          onPointerUp: onUp,
          onPointerCancel: onUp,
        }

        if (place.kind === 'edge') {
          const deg = (place.angle * 180) / Math.PI + 180
          return (
            <g key={light.id} transform={`translate(${place.at.x} ${place.at.y})`} {...common}>
              {light.type === 'rim' && (
                <circle r={r + 4} fill="none" stroke={color} strokeWidth={1.6} strokeDasharray="3 2" />
              )}
              <circle r={r} fill={color} stroke={stroke} strokeWidth={active ? 2.4 : 1.6} />
              <path
                d={`M ${r + 4} -5.5 L ${r + 13} 0 L ${r + 4} 5.5 Z`}
                transform={`rotate(${deg})`}
                fill={color}
                stroke={stroke}
                strokeWidth={1}
              />
            </g>
          )
        }

        const target = place.kind === 'position' ? place.target : undefined
        const aimAngle = target ? (Math.atan2(target.at.y - place.at.y, target.at.x - place.at.x) * 180) / Math.PI : 0

        return (
          <g key={light.id}>
            {target && (
              <>
                <line
                  x1={place.at.x}
                  y1={place.at.y}
                  x2={target.at.x}
                  y2={target.at.y}
                  stroke={color}
                  strokeWidth={active ? 2 : 1.4}
                  strokeDasharray="5 4"
                  opacity={light.enabled ? (active ? 0.9 : 0.55) : 0.25}
                />
                <g
                  transform={`translate(${target.at.x} ${target.at.y})`}
                  opacity={light.enabled ? 1 : 0.4}
                  style={{ pointerEvents: 'auto', cursor: 'crosshair' }}
                  onPointerDown={(e) => onDown(e, light, 'target', target.at, target.depth)}
                  onPointerMove={onMove}
                  onPointerUp={onUp}
                  onPointerCancel={onUp}
                >
                  <circle r={TARGET_HANDLE + 4} fill="transparent" />
                  {light.type === 'spot' ? (
                    <rect
                      x={-TARGET_HANDLE / 2}
                      y={-TARGET_HANDLE / 2}
                      width={TARGET_HANDLE}
                      height={TARGET_HANDLE}
                      transform="rotate(45)"
                      fill={color}
                      stroke={stroke}
                      strokeWidth={1.5}
                    />
                  ) : (
                    <rect
                      x={-TARGET_HANDLE / 2}
                      y={-TARGET_HANDLE / 2}
                      width={TARGET_HANDLE}
                      height={TARGET_HANDLE}
                      rx={1.5}
                      fill={color}
                      stroke={stroke}
                      strokeWidth={1.5}
                    />
                  )}
                </g>
              </>
            )}
            <g transform={`translate(${place.at.x} ${place.at.y})`} {...common}>
              {active && <circle r={r + 10} fill="none" stroke="#fff" strokeOpacity={0.55} strokeDasharray="4 3" />}
              {light.type === 'directional' &&
                Array.from({ length: 8 }, (_, i) => {
                  const a = (i * Math.PI) / 4
                  return (
                    <line
                      key={i}
                      x1={Math.cos(a) * (r + 2.5)}
                      y1={Math.sin(a) * (r + 2.5)}
                      x2={Math.cos(a) * (r + 8)}
                      y2={Math.sin(a) * (r + 8)}
                      stroke={color}
                      strokeWidth={2}
                      strokeLinecap="round"
                    />
                  )
                })}
              {light.type === 'rim' && (
                <circle r={r + 5} fill="none" stroke={color} strokeWidth={2} strokeDasharray="4 3" />
              )}
              {light.type === 'point' && <circle r={r + 6} fill={color} fillOpacity={0.26} />}
              {light.type === 'spot' && (
                <g transform={`rotate(${aimAngle})`}>
                  <path
                    d={`M 0 0 L ${r + 16} -11 L ${r + 16} 11 Z`}
                    fill={color}
                    fillOpacity={0.25}
                    stroke={color}
                    strokeWidth={1.4}
                  />
                </g>
              )}
              {light.type === 'area' && (
                <g transform={`rotate(${aimAngle + 90})`}>
                  <rect
                    x={-r - 4}
                    y={-5}
                    width={(r + 4) * 2}
                    height={10}
                    rx={2}
                    fill={color}
                    fillOpacity={0.28}
                    stroke={color}
                    strokeWidth={1.8}
                  />
                </g>
              )}
              <circle r={r} fill={color} stroke={stroke} strokeWidth={active ? 2.5 : 1.6} />
            </g>
          </g>
        )
      })}
    </svg>
  )
}
