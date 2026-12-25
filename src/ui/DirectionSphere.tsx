/**
 * 紧凑交互式方向光球（拖动球面即可直接调节方向光方位角与仰角，带背光指示）。
 */
import { useRef } from 'react'
import type { Vec3 } from '@/algo/sh'
import { useApp } from '@/state/store'

export interface DirectionSphereProps {
  direction: Vec3
  colorHex: string
  onChange: (dir: Vec3) => void
}

export function DirectionSphere({ direction, colorHex, onChange }: DirectionSphereProps) {
  const ref = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const beginGesture = useApp((s) => s.beginGesture)
  const endGesture = useApp((s) => s.endGesture)

  const updateFromClient = (clientX: number, clientY: number) => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const nx = ((clientX - r.left) / r.width) * 2 - 1
    const ny = -(((clientY - r.top) / r.height) * 2 - 1)
    const d2 = nx * nx + ny * ny
    if (d2 <= 1) {
      onChange([nx, ny, Math.sqrt(Math.max(0, 1 - d2))])
    } else {
      // 拖到球外边缘时平滑折返到背光半球（轮廓光）
      const d = Math.sqrt(d2)
      const scale = Math.min(d, 1.8)
      const angle = (scale - 1) * (Math.PI / 1.6)
      const radial = Math.cos(angle)
      const z = -Math.sin(angle)
      onChange([(nx / d) * radial, (ny / d) * radial, z])
    }
  }

  const backLit = direction[2] < 0
  const dotX = 50 + direction[0] * 42
  const dotY = 50 - direction[1] * 42

  return (
    <div
      ref={ref}
      className="relative w-20 h-20 rounded-full shrink-0 cursor-grab active:cursor-grabbing border"
      style={{
        borderColor: 'var(--outline-variant)',
        background: `radial-gradient(circle at ${dotX}% ${dotY}%, ${colorHex} 0%, color-mix(in srgb, ${colorHex} 35%, #24262e) 38%, #101116 100%)`,
      }}
      title="拖动球面调节主光方向（拖至外缘切换背光轮廓光）"
      onPointerDown={(e) => {
        dragging.current = true
        beginGesture()
        e.currentTarget.setPointerCapture(e.pointerId)
        updateFromClient(e.clientX, e.clientY)
      }}
      onPointerMove={(e) => {
        if (dragging.current) updateFromClient(e.clientX, e.clientY)
      }}
      onPointerUp={() => {
        if (dragging.current) {
          dragging.current = false
          endGesture()
        }
      }}
    >
      <div
        className="w-3 h-3 rounded-full absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none border-2"
        style={{
          left: `${dotX}%`,
          top: `${dotY}%`,
          background: backLit ? 'transparent' : colorHex,
          borderColor: backLit ? colorHex : '#fff',
          boxShadow: '0 0 8px rgba(0,0,0,0.6)',
        }}
      />
      <span
        className="absolute bottom-1 left-1/2 -translate-x-1/2 text-[9px] mono pointer-events-none px-1 rounded"
        style={{ background: 'rgba(0,0,0,0.55)', color: 'var(--on-surface-variant)' }}
      >
        {backLit ? '背光' : '顺光'}
      </span>
    </div>
  )
}
