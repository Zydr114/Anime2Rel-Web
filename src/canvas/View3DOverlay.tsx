/**
 * 增强版物理米制 3D 视口交互层（支持全部 5 种光源与 3D 线框 gizmo）：
 * - 顶部视角预设胶囊（原相机 / 透视 / 俯视 / 左侧 / 右侧 / 2D 小窗开关）；
 * - 方向光 / 独立轮廓光：球面拖拽 + 水平轨道圆环 + 光线箭头 + Shift 15° 吸附；
 * - 点光源 / 聚光灯 / 矩形面光源：3D 空间拖拽 + 地面参考投影虚线/圆环 + Alt 沿视线推拉深度；
 * - 聚光灯 3D 线框光锥 + 目标点拖拽手柄；矩形面光源 3D 线框发光面 + 目标点拖拽手柄；
 * - 3D 人物接地圆环拖拽：沿真实接地点水平面自由移动人物，自动保持真实物理身高（米）不变！
 */
import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { normalize } from '@/algo/camera'
import { linearToHex } from '@/algo/color'
import type { Point } from '@/algo/geometry'
import type { Vec3 } from '@/algo/sh'
import type { LightType } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'
import { planeHit, snapDirection, sphereDirection } from '@/scene3d/drag'
import { characterPlacementFromWorldGround, lampFromWorld, type Scene3dLight, type SceneLayout } from '@/scene3d/layout'
import { directionToCamera, projectToScreen, screenRay, type Projection, type View3dPreset } from '@/scene3d/space'
import { characterInfo } from '@/state/fusion'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'

const HANDLE = 10
const TARGET_HANDLE = 7
const SNAP = (15 * Math.PI) / 180
const DEPTH_SPEED = 0.005
const SEGMENTS = 72
const CONE_SEGMENTS = 36

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

function segment(p: Projection, a: Vec3, b: Vec3): [Point, Point] | null {
  const near = 1e-4
  const za = -dot(add(a, p.position, -1), p.back)
  const zb = -dot(add(b, p.position, -1), p.back)
  if (za < near && zb < near) return null
  const lerp = (u: Vec3, v: Vec3, k: number): Vec3 => add(u, add(v, u, -1), k)
  const a2 = za < near ? lerp(a, b, (near - za) / (zb - za)) : a
  const b2 = zb < near ? lerp(b, a, (near - zb) / (za - zb)) : b
  const pa = projectToScreen(p, a2)
  const pb = projectToScreen(p, b2)
  return pa && pb ? [pa, pb] : null
}

function path3d(p: Projection, points: Vec3[], closed = false): string {
  let d = ''
  const n = closed ? points.length : points.length - 1
  for (let i = 0; i < n; i++) {
    const s = segment(p, points[i], points[(i + 1) % points.length])
    if (s) d += `M${s[0].x.toFixed(1)} ${s[0].y.toFixed(1)}L${s[1].x.toFixed(1)} ${s[1].y.toFixed(1)}`
  }
  return d
}

function circle3d(center: Vec3, radius: number): Vec3[] {
  return Array.from({ length: SEGMENTS }, (_, i) => {
    const a = (i / SEGMENTS) * 2 * Math.PI
    return [center[0] + radius * Math.cos(a), center[1], center[2] + radius * Math.sin(a)] as Vec3
  })
}

function ringInPlane3d(center: Vec3, axis: Vec3, radius: number, segments = CONE_SEGMENTS): { pts: Vec3[]; e1: Vec3; e2: Vec3 } {
  const fwd = normalize(axis)
  const helper: Vec3 = Math.abs(fwd[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const e1 = normalize(cross(helper, fwd))
  const e2 = normalize(cross(fwd, e1))
  const pts = Array.from({ length: segments }, (_, i) => {
    const a = (i / segments) * 2 * Math.PI
    const c = Math.cos(a) * radius
    const s = Math.sin(a) * radius
    return [center[0] + e1[0] * c + e2[0] * s, center[1] + e1[1] * c + e2[1] * s, center[2] + e1[2] * c + e2[2] * s] as Vec3
  })
  return { pts, e1, e2 }
}

type ActiveDrag =
  | {
      kind: 'light'
      mode: 'direction' | 'position' | 'target'
      pointerId: number
      lightId: string
      type: LightType
      offset: Point
      anchor: Vec3
      anchorY: number
      alt: boolean
      near: boolean
    }
  | {
      kind: 'character'
      pointerId: number
      offset: Point
      planeY: number
      heightMeters: number
    }

export interface View3DOverlayProps {
  /** 当前页面模式：摆放页只显示人物 3D 移动控件，融合页只显示光源 3D 控件，其他页面仅浏览 */
  editorMode: 'place' | 'fusion' | 'inspect'
  layout: SceneLayout
  projection: Projection
  cameraView: boolean
  showPip: boolean
  onSelectPreset: (preset: View3dPreset) => void
  onTogglePip: () => void
}

export function View3DOverlay({
  editorMode,
  layout,
  projection: p,
  cameraView,
  showPip,
  onSelectPreset,
  onTogglePip,
}: View3DOverlayProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<ActiveDrag | null>(null)
  const selectedId = useLighting((s) => s.selectedId)

  const localPt = (e: ReactPointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const beginLight = (
    e: ReactPointerEvent<SVGElement>,
    l: Scene3dLight,
    mode: 'direction' | 'position' | 'target',
    at: Point,
    anchor: Vec3,
  ) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    useLighting.getState().select(l.id)
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    const s = localPt(e)
    const viewer = add(p.position, layout.target, -1)
    dragRef.current = {
      kind: 'light',
      mode,
      pointerId: e.pointerId,
      lightId: l.id,
      type: l.type,
      offset: { x: at.x - s.x, y: at.y - s.y },
      anchor,
      anchorY: e.clientY,
      alt: e.altKey,
      near: dot(add(l.position, layout.target, -1), viewer) >= 0,
    }
  }

  const beginCharacter = (e: ReactPointerEvent<SVGElement>, at: Point) => {
    if (e.button !== 0 || !layout.character) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    useApp.getState().beginGesture()
    const s = localPt(e)
    dragRef.current = {
      kind: 'character',
      pointerId: e.pointerId,
      offset: { x: at.x - s.x, y: at.y - s.y },
      planeY: layout.character.groundWorld[1],
      heightMeters: layout.character.heightMeters,
    }
  }

  const handleMove = (e: ReactPointerEvent<SVGElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    const app = useApp.getState()
    const bg = app.doc.background
    if (!bg) return
    const pointer = localPt(e)
    const s = { x: pointer.x + d.offset.x, y: pointer.y + d.offset.y }

    if (d.kind === 'character') {
      const hit = planeHit(screenRay(p, s), [0, d.planeY, 0], [0, 1, 0])
      if (!hit) return
      const res = characterPlacementFromWorldGround(app.doc, hit, d.heightMeters, characterInfo(app.doc)?.bbox)
      if (!res) return
      app.setCharTransform({ x: res.x, y: res.y, scale: res.scale }, false)
      app.patchFusion({ depthMeters: res.depthMeters }, false)
      return
    }

    const light = layout.lights.find((x) => x.id === d.lightId)
    if (!light) return

    if (d.mode === 'direction') {
      const dir = sphereDirection(screenRay(p, s), layout.target, layout.sunRadius, d.near)
      const finalDir = directionToCamera(app.doc.scene, e.shiftKey ? snapDirection(dir, SNAP) : dir)
      app.updateLight(d.lightId, { direction: finalDir }, false)
      return
    }

    if (d.mode === 'target') {
      const worldHit = planeHit(screenRay(p, s), d.anchor, p.back)
      if (!worldHit) return
      const aimWorld = add(worldHit, light.position, -1)
      if (Math.hypot(...aimWorld) > 1e-4) {
        const dirWorld = normalize(aimWorld)
        app.updateLight(d.lightId, { direction: directionToCamera(app.doc.scene, dirWorld) }, false)
      }
      return
    }

    if (e.altKey !== d.alt) {
      const at = projectToScreen(p, light.position)
      d.alt = e.altKey
      d.anchor = light.position
      d.anchorY = e.clientY
      if (at) d.offset = { x: at.x - pointer.x, y: at.y - pointer.y }
      return
    }
    const worldPt = d.alt
      ? add(p.position, add(d.anchor, p.position, -1), Math.exp((e.clientY - d.anchorY) * -DEPTH_SPEED))
      : planeHit(screenRay(p, s), d.anchor, p.back)
    const mapped = worldPt && lampFromWorld(app.doc.scene, bg, layout.scale, worldPt)
    if (mapped) app.updateLight(d.lightId, { position: mapped }, false)
  }

  const handleEnd = (e: ReactPointerEvent<SVGElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return
    e.stopPropagation()
    dragRef.current = null
    useApp.getState().endGesture()
  }

  const guides: ReactNode[] = []
  const markers: ReactNode[] = []

  // 立绘 3D 接地点圆环与拖拽手柄：仅在「摆放」页面显示
  if (editorMode === 'place' && layout.character) {
    const gPt = layout.character.groundWorld
    const footR = Math.max(0.08, layout.character.heightMeters * 0.24)
    const at = projectToScreen(p, gPt)
    guides.push(
      <g key="char-ground-ring" stroke="var(--primary)" fill="none" opacity={0.85}>
        <path d={path3d(p, circle3d(gPt, footR), true)} strokeWidth={2} />
      </g>,
    )
    if (at) {
      markers.push(
        <g
          key="char-ground-handle"
          transform={`translate(${at.x} ${at.y})`}
          style={{ cursor: 'move' }}
          onPointerDown={(e) => beginCharacter(e, at)}
          onPointerMove={handleMove}
          onPointerUp={handleEnd}
          onPointerCancel={handleEnd}
        >
          <circle r={12} fill="var(--primary)" fillOpacity={0.22} stroke="var(--primary)" strokeWidth={2} />
          <circle r={4.5} fill="var(--primary)" stroke="#fff" strokeWidth={1.5} />
        </g>,
      )
    }
  }

  // 光源 3D 手柄、光锥/面光源线框 gizmo 与参考线：仅在「融合」页面显示
  if (editorMode === 'fusion')
    for (const l of layout.lights) {
      const at = projectToScreen(p, l.position)
      const active = l.id === selectedId
      const color = linearToHex(l.color)
      const opacity = l.enabled ? 1 : 0.4
      const stroke = active ? '#fff' : 'rgba(0,0,0,0.75)'
      const r = active ? HANDLE + 2 : HANDLE
      const spec = getLightSpec(l.type)

      if (spec.capabilities.hasPosition) {
        const foot: Vec3 = [l.position[0], layout.gridY, l.position[2]]
        guides.push(
          <g key={`guide-${l.id}`} opacity={opacity * (active ? 0.92 : 0.55)} stroke={color} fill="none">
            <path d={path3d(p, [l.position, foot])} strokeWidth={1.6} strokeDasharray="4 4" />
            <path d={path3d(p, circle3d(foot, Math.max(0.04, layout.reference * 0.035)), true)} strokeWidth={1.6} />
          </g>,
        )

        // 聚光灯 3D 线框光锥 + 目标点手柄
        if (l.type === 'spot') {
          const coneLen = Math.min(Math.max(l.radius * 0.75, 0.5), Math.max(layout.reference * 0.75, 1.2))
          const coneEnd = add(l.position, l.direction, coneLen)
          const outerR = Math.tan(Math.min(l.outerAngle, 1.45)) * coneLen
          const innerR = Math.tan(Math.min(l.innerAngle, 1.4)) * coneLen
          const outerRing = ringInPlane3d(coneEnd, l.direction, outerR)
          const innerRing = ringInPlane3d(coneEnd, l.direction, innerR)
          const edgeCorners: Vec3[] = [
            add(coneEnd, outerRing.e1, outerR),
            add(coneEnd, outerRing.e1, -outerR),
            add(coneEnd, outerRing.e2, outerR),
            add(coneEnd, outerRing.e2, -outerR),
          ]
          guides.push(
            <g key={`spot-cone-${l.id}`} opacity={opacity * (active ? 0.9 : 0.5)} stroke={color} fill="none">
              <path d={path3d(p, outerRing.pts, true)} strokeWidth={active ? 1.8 : 1.2} />
              <path d={path3d(p, innerRing.pts, true)} strokeWidth={1.1} strokeDasharray="3 3" strokeOpacity={0.75} />
              <path d={path3d(p, [l.position, coneEnd])} strokeWidth={1.2} strokeDasharray="5 4" strokeOpacity={0.7} />
              {edgeCorners.map((c, idx) => (
                <path key={idx} d={path3d(p, [l.position, c])} strokeWidth={1.2} strokeOpacity={0.75} />
              ))}
            </g>,
          )
          const aimScreen = projectToScreen(p, coneEnd)
          if (aimScreen) {
            markers.push(
              <g
                key={`aim-${l.id}`}
                transform={`translate(${aimScreen.x} ${aimScreen.y})`}
                opacity={opacity}
                style={{ cursor: 'crosshair' }}
                onPointerDown={(e) => beginLight(e, l, 'target', aimScreen, coneEnd)}
                onPointerMove={handleMove}
                onPointerUp={handleEnd}
                onPointerCancel={handleEnd}
              >
                <circle r={TARGET_HANDLE + 4} fill="transparent" />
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
              </g>,
            )
          }
        }

        // 矩形面光源 3D 线框矩形 + 法线目标点手柄
        if (l.type === 'area') {
          const hw = l.width * 0.5
          const hh = l.height * 0.5
          const c0 = add(add(l.position, l.right, -hw), l.up, -hh)
          const c1 = add(add(l.position, l.right, hw), l.up, -hh)
          const c2 = add(add(l.position, l.right, hw), l.up, hh)
          const c3 = add(add(l.position, l.right, -hw), l.up, hh)
          const aimLen = Math.min(Math.max(l.radius * 0.55, 0.45), Math.max(layout.reference * 0.6, 1.0))
          const aimEnd = add(l.position, l.direction, aimLen)
          guides.push(
            <g key={`area-rect-${l.id}`} opacity={opacity * (active ? 0.95 : 0.6)} stroke={color} fill="none">
              <path d={path3d(p, [c0, c1, c2, c3], true)} strokeWidth={active ? 2.2 : 1.5} />
              <path d={path3d(p, [c0, c2])} strokeWidth={1} strokeOpacity={0.35} />
              <path d={path3d(p, [c1, c3])} strokeWidth={1} strokeOpacity={0.35} />
              <path d={path3d(p, [l.position, aimEnd])} strokeWidth={1.6} strokeDasharray="5 4" />
            </g>,
          )
          const aimScreen = projectToScreen(p, aimEnd)
          if (aimScreen) {
            markers.push(
              <g
                key={`aim-${l.id}`}
                transform={`translate(${aimScreen.x} ${aimScreen.y})`}
                opacity={opacity}
                style={{ cursor: 'crosshair' }}
                onPointerDown={(e) => beginLight(e, l, 'target', aimScreen, aimEnd)}
                onPointerMove={handleMove}
                onPointerUp={handleEnd}
                onPointerCancel={handleEnd}
              >
                <circle r={TARGET_HANDLE + 4} fill="transparent" />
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
              </g>,
            )
          }
        }
      } else if (active) {
        const flat: Vec3 = [l.position[0], layout.target[1], l.position[2]]
        guides.push(
          <g key={`guide-${l.id}`} opacity={opacity * 0.72} stroke={color} fill="none">
            <path d={path3d(p, circle3d(layout.target, layout.sunRadius), true)} strokeWidth={1.4} />
            <path d={path3d(p, [l.position, flat])} strokeWidth={1.6} strokeDasharray="4 4" />
            <path d={path3d(p, [layout.target, flat])} strokeWidth={1.2} strokeOpacity={0.65} />
          </g>,
        )
      }

      if (!at) continue

      const dragMode = spec.capabilities.hasPosition ? 'position' : 'direction'
      const common = {
        opacity,
        style: { cursor: 'move' } as const,
        onPointerDown: (e: ReactPointerEvent<SVGElement>) => beginLight(e, l, dragMode, at, l.position),
        onPointerMove: handleMove,
        onPointerUp: handleEnd,
        onPointerCancel: handleEnd,
      }

      if (spec.capabilities.hasPosition) {
        markers.push(
          <g key={`mk-${l.id}`} transform={`translate(${at.x} ${at.y})`} {...common}>
            {active && <circle r={r + 10} fill="none" stroke="#fff" strokeOpacity={0.55} strokeDasharray="4 3" />}
            <circle r={r + 5} fill={color} fillOpacity={0.28} />
            {l.type === 'point' && (
              <rect x={-4} y={r - 2} width={8} height={6} rx={1.5} fill="#8a8a8a" stroke={stroke} strokeWidth={1} />
            )}
            <circle r={r} fill={color} stroke={stroke} strokeWidth={active ? 2.5 : 1.5} />
          </g>,
        )
      } else {
        const toward = projectToScreen(p, add(l.position, l.direction, -0.22 * layout.sunRadius))
        const v = toward && { x: toward.x - at.x, y: toward.y - at.y }
        const len = v ? Math.hypot(v.x, v.y) : 0
        const deg = v ? (Math.atan2(v.y, v.x) * 180) / Math.PI : 0
        markers.push(
          <g key={`mk-${l.id}`} transform={`translate(${at.x} ${at.y})`} {...common}>
            {active && <circle r={r + 10} fill="none" stroke="#fff" strokeOpacity={0.55} strokeDasharray="4 3" />}
            {len > 2 && (
              <g transform={`rotate(${deg})`} stroke={stroke} strokeWidth={1}>
                <line x1={r + 8} y1={0} x2={r + 30} y2={0} stroke={color} strokeWidth={3} strokeLinecap="round" />
                <path d={`M ${r + 28} -6 L ${r + 40} 0 L ${r + 28} 6 Z`} fill={color} />
              </g>
            )}
            {l.type === 'rim' ? (
              <circle r={r + 5} fill="none" stroke={color} strokeWidth={2} strokeDasharray="4 3" />
            ) : (
              Array.from({ length: 8 }, (_, i) => {
                const a = (i * Math.PI) / 4
                return (
                  <line
                    key={i}
                    x1={Math.cos(a) * (r + 2)}
                    y1={Math.sin(a) * (r + 2)}
                    x2={Math.cos(a) * (r + 7)}
                    y2={Math.sin(a) * (r + 7)}
                    stroke={color}
                    strokeWidth={2}
                    strokeLinecap="round"
                  />
                )
              })
            )}
            <circle r={r} fill={color} stroke={stroke} strokeWidth={active ? 2.5 : 1.5} />
          </g>,
        )
      }
    }

  return (
    <>
      <svg ref={svgRef} className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-10">
        <g>{guides}</g>
        <g style={{ pointerEvents: 'auto' }}>{markers}</g>
      </svg>

      {/* 3D 视口顶部快捷视角切换胶囊 */}
      <div
        className="absolute top-14 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 px-2.5 py-1.5 rounded-full md-glass"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {(
          [
            ['camera', '原相机'],
            ['iso', '透视'],
            ['top', '俯视'],
            ['left', '左侧'],
            ['right', '右侧'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`px-3 h-7 rounded-full text-[12.5px] cursor-pointer transition-colors ${
              id === 'camera' && cameraView ? 'font-semibold' : ''
            }`}
            style={{
              background: id === 'camera' && cameraView ? 'var(--primary-container)' : 'transparent',
              color: id === 'camera' && cameraView ? 'var(--on-primary-container)' : 'var(--on-surface)',
            }}
            onClick={() => onSelectPreset(id)}
          >
            {label}
          </button>
        ))}
        <span className="w-px h-4 mx-0.5" style={{ background: 'var(--outline-variant)' }} />
        <button
          type="button"
          className="px-3 h-7 rounded-full text-[12.5px] cursor-pointer transition-colors"
          style={{
            background: showPip ? 'var(--secondary-container)' : 'transparent',
            color: showPip ? 'var(--on-secondary-container)' : 'var(--on-surface-variant)',
          }}
          onClick={onTogglePip}
        >
          2D 小窗
        </button>
      </div>
    </>
  )
}
