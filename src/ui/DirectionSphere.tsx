/**
 * 光照方向球（184px 实时灰球着色大球，由 LIGHT_REGISTRY 驱动）：
 * - 按灰球预览的光照逐像素着色，球面按地面姿态摆正（横线为地平线，上方为天空）；
 * - 方向光（圆点）与独立轮廓光（双环）可直接拖动调整方向（空心表示背光，实心表示顺光）；
 * - 空间光源按其在灰球处的等效来光方向显示查表标记：点光源（菱形）、聚光灯（三角）、面光源（方形），点击可选中；
 * - 在球面空白处按下可把当前选中的可拖拽方向类光源移到该点并继续拖动。
 */
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { linearToHex, linearToSrgb } from '@/algo/color'
import { shade } from '@/algo/shading'
import type { Vec3 } from '@/algo/sh'
import type { DirectionalLight, Light, RimLight } from '@/lighting/model'
import type { BallPreview } from '@/lighting/preview'
import { getLightSpec } from '@/lighting/registry'
import { fromGround, toGround, type SceneSpatialDoc } from '@/spatial/camera'

const SIZE = 184
const RADIUS = 80
const HANDLE = 7

export interface DirectionSphereProps {
  /** 球按地面摆正：横线是地平线，上方是天空 */
  scene: Pick<SceneSpatialDoc, 'pitch' | 'roll'>
  lights: Light[]
  preview: BallPreview | null
  selected: string | null
  onSelect: (id: string) => void
  /** 拖动方向光或轮廓光：phase 为 start/end 时开始/结束一次连续操作 */
  onDirection: (id: string, direction: Vec3, phase: 'start' | 'move' | 'end') => void
}

type SphereDraggableLight = DirectionalLight | RimLight

function isSphereDraggable(l: Light): l is SphereDraggableLight {
  return getLightSpec(l.type).capabilities.sphereMode === 'drag'
}

/** 球面上 (x, y)（y 向上）→ 单位方向，z 的符号沿用 hemisphere；超出圆盘时贴到边缘。 */
function directionAt(x: number, y: number, hemisphere: number): Vec3 {
  const r = Math.hypot(x, y)
  if (r >= 1) return [x / r, y / r, 0]
  return [x, y, hemisphere * Math.sqrt(1 - r * r)]
}

export function DirectionSphere({ scene, lights, preview, selected, onSelect, onDirection }: DirectionSphereProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<{ id: number; light: string; hemisphere: number } | null>(null)

  const { pitch, roll } = scene
  useEffect(() => {
    const orientation = { pitch, roll }
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = window.devicePixelRatio || 1
    const px = Math.round(RADIUS * 2 * dpr)
    canvas.width = px
    canvas.height = px
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    const img = ctx.createImageData(px, px)
    const ambient = preview?.ambient ?? new Float64Array(27)
    const shadeLights = preview?.lights ?? []
    for (let j = 0; j < px; j++) {
      for (let i = 0; i < px; i++) {
        const x = ((i + 0.5) / px) * 2 - 1
        const y = 1 - ((j + 0.5) / px) * 2
        const r2 = x * x + y * y
        if (r2 > 1) continue
        const c = shade(fromGround(orientation, [x, y, Math.sqrt(1 - r2)]), ambient, shadeLights)
        const o = (j * px + i) * 4
        img.data[o] = Math.round(linearToSrgb(c[0]) * 255)
        img.data[o + 1] = Math.round(linearToSrgb(c[1]) * 255)
        img.data[o + 2] = Math.round(linearToSrgb(c[2]) * 255)
        img.data[o + 3] = Math.round(Math.min(1, (1 - Math.sqrt(r2)) * px * 0.5) * 255)
      }
    }
    ctx.putImageData(img, 0, 0)
  }, [preview, pitch, roll])

  const toSphere = (e: ReactPointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect()
    return { x: (e.clientX - rect.left - SIZE / 2) / RADIUS, y: (SIZE / 2 - (e.clientY - rect.top)) / RADIUS }
  }

  const begin = (e: ReactPointerEvent<SVGElement>, light: SphereDraggableLight) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    svgRef.current!.setPointerCapture(e.pointerId)
    onSelect(light.id)
    const hemisphere = toGround(scene, light.direction)[2] < 0 ? -1 : 1
    dragRef.current = { id: e.pointerId, light: light.id, hemisphere }
    onDirection(light.id, light.direction, 'start')
    return hemisphere
  }

  const onBackground = (e: ReactPointerEvent<SVGSVGElement>) => {
    const light = lights.find((l): l is SphereDraggableLight => l.id === selected && isSphereDraggable(l))
    if (!light) return
    const hemisphere = begin(e, light)
    if (hemisphere === undefined) return
    const p = toSphere(e)
    onDirection(light.id, fromGround(scene, directionAt(p.x, p.y, hemisphere)), 'move')
  }

  const move = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current
    if (!d || d.id !== e.pointerId) return
    const p = toSphere(e)
    onDirection(d.light, fromGround(scene, directionAt(p.x, p.y, d.hemisphere)), 'move')
  }

  const end = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current
    if (!d || d.id !== e.pointerId) return
    dragRef.current = null
    const l = lights.find((x): x is SphereDraggableLight => x.id === d.light && isSphereDraggable(x))
    if (l) onDirection(d.light, l.direction, 'end')
  }

  const at = (v: Vec3) => ({ x: SIZE / 2 + v[0] * RADIUS, y: SIZE / 2 - v[1] * RADIUS })
  const positionalMarkers = preview
    ? preview.ids
        .map((id, i) => ({ light: lights.find((l) => l.id === id), d: toGround(scene, preview.lights[i].direction) }))
        .filter((m): m is { light: Light; d: Vec3 } => !!m.light && getLightSpec(m.light.type).capabilities.sphereMode === 'marker')
    : []

  return (
    <div className="relative mx-auto select-none" style={{ width: SIZE, height: SIZE }}>
      <canvas
        ref={canvasRef}
        className="absolute"
        style={{ left: SIZE / 2 - RADIUS, top: SIZE / 2 - RADIUS, width: RADIUS * 2, height: RADIUS * 2 }}
      />
      <svg
        ref={svgRef}
        width={SIZE}
        height={SIZE}
        className="absolute inset-0 touch-none overflow-visible"
        style={{ color: 'var(--on-surface)' }}
        onPointerDown={onBackground}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        data-testid="light-sphere"
      >
        <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.25} />
        <line
          x1={SIZE / 2 - RADIUS}
          y1={SIZE / 2}
          x2={SIZE / 2 + RADIUS}
          y2={SIZE / 2}
          stroke="currentColor"
          strokeOpacity={0.14}
        />
        <line
          x1={SIZE / 2}
          y1={SIZE / 2 - RADIUS}
          x2={SIZE / 2}
          y2={SIZE / 2 + RADIUS}
          stroke="currentColor"
          strokeOpacity={0.14}
        />
        {positionalMarkers.map(({ light, d }) => {
          const p = at(d)
          const active = light.id === selected
          const s = active ? HANDLE + 1 : HANDLE - 1
          const spec = getLightSpec(light.type)
          const fill = linearToHex(light.color)
          const stroke = active ? 'white' : 'black'
          const common = {
            fill,
            stroke,
            strokeWidth: active ? 1.8 : 1,
            strokeOpacity: 0.85,
            opacity: d[2] < 0 ? 0.5 : 1,
            style: { cursor: 'pointer' } as const,
            onPointerDown: (e: ReactPointerEvent<SVGElement>) => {
              e.stopPropagation()
              onSelect(light.id)
            },
          }
          if (spec.sphereMarker === 'triangle') {
            const h = s * 0.72
            return (
              <polygon
                key={light.id}
                points={`${p.x},${p.y - h} ${p.x + h},${p.y + h * 0.85} ${p.x - h},${p.y + h * 0.85}`}
                {...common}
              />
            )
          }
          if (spec.sphereMarker === 'square') {
            return <rect key={light.id} x={p.x - s / 2} y={p.y - s / 2} width={s} height={s} rx={1} {...common} />
          }
          return (
            <rect
              key={light.id}
              x={p.x - s / 2}
              y={p.y - s / 2}
              width={s}
              height={s}
              transform={`rotate(45 ${p.x} ${p.y})`}
              {...common}
            />
          )
        })}
        {lights.filter(isSphereDraggable).map((l) => {
          const g = toGround(scene, l.direction)
          const p = at(g)
          const active = l.id === selected
          const back = g[2] < 0
          const color = linearToHex(l.color)
          const isRim = getLightSpec(l.type).sphereMarker === 'ring'
          const r = active ? HANDLE + 1 : HANDLE - 1
          return (
            <g
              key={l.id}
              opacity={l.enabled ? 1 : 0.45}
              style={{ cursor: 'grab' }}
              onPointerDown={(e) => begin(e, l)}
              data-testid={`light-sphere-handle-${l.id}`}
            >
              {isRim && (
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={r + 3.5}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.6}
                  strokeDasharray="3 2"
                />
              )}
              <circle
                cx={p.x}
                cy={p.y}
                r={r}
                fill={back ? 'rgba(0,0,0,0.35)' : color}
                stroke={back ? color : active ? 'white' : 'black'}
                strokeWidth={back || active ? 2.5 : 1}
              />
            </g>
          )
        })}
      </svg>
    </div>
  )
}
