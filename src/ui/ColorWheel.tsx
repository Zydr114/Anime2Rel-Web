/**
 * 真正的专业调色盘控件（Oklch 感知均匀色相环）：
 * - 圆点方向表示色相（红在左上、蓝在右下，符合达芬奇/示波器直觉），距圆心距离表示强度；
 * - 支持任意位置点击/拖动、按住 Shift 精细微调、接近圆心自动吸附中性灰、双击快速归零。
 */
import { useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { hueSwatch } from '@/grade/creative'

const HUE_OFFSET = 74
const SNAP = 0.04
const DEG = Math.PI / 180

const WHEEL_BG = [
  'radial-gradient(closest-side, rgb(128 128 128 / 0.96) 0%, rgb(128 128 128 / 0.35) 38%, rgb(128 128 128 / 0) 100%)',
  `conic-gradient(${Array.from({ length: 25 }, (_, i) => hueSwatch((((90 - HUE_OFFSET - i * 15) % 360) + 360) % 360)).join(', ')})`,
].join(', ')

interface ColorWheelProps {
  hue: number
  amount: number
  size?: number
  onBegin: () => void
  onChange: (hue: number, amount: number) => void
  onEnd: () => void
  testId?: string
}

export function ColorWheel({ hue, amount, size = 180, onBegin, onChange, onEnd, testId }: ColorWheelProps) {
  const ref = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ id: number; startX: number; startY: number; startVecX: number; startVecY: number } | null>(null)

  const fromPoint = (vx: number, vy: number) => {
    const d = Math.min(1, Math.hypot(vx, vy))
    if (d < SNAP) {
      onChange(hue, 0)
      return
    }
    const h = (((Math.atan2(-vy, vx) / DEG - HUE_OFFSET) % 360) + 360) % 360
    onChange(Math.round(h) % 360, Number(d.toFixed(3)))
  }

  const updateDirect = (e: ReactPointerEvent) => {
    const r = ref.current!.getBoundingClientRect()
    const dx = ((e.clientX - r.left) / r.width) * 2 - 1
    const dy = ((e.clientY - r.top) / r.height) * 2 - 1
    fromPoint(dx, dy)
  }

  const angle = (hue + HUE_OFFSET) * DEG
  const px = 50 + 50 * amount * Math.cos(angle)
  const py = 50 - 50 * amount * Math.sin(angle)

  return (
    <div
      ref={ref}
      className="relative mx-auto aspect-square touch-none rounded-full cursor-crosshair select-none shadow-inner"
      style={{
        width: size,
        height: size,
        background: WHEEL_BG,
        boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.16), 0 4px 16px rgba(0,0,0,0.32)',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const r = ref.current!.getBoundingClientRect()
        const curX = amount * Math.cos(angle)
        const curY = -amount * Math.sin(angle)
        dragRef.current = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startVecX: e.shiftKey ? curX : ((e.clientX - r.left) / r.width) * 2 - 1,
          startVecY: e.shiftKey ? curY : ((e.clientY - r.top) / r.height) * 2 - 1,
        }
        onBegin()
        if (!e.shiftKey) updateDirect(e)
      }}
      onPointerMove={(e) => {
        const d = dragRef.current
        if (d?.id !== e.pointerId) return
        if (e.shiftKey) {
          const r = ref.current!.getBoundingClientRect()
          const vx = d.startVecX + (((e.clientX - d.startX) / r.width) * 2) * 0.25
          const vy = d.startVecY + (((e.clientY - d.startY) / r.height) * 2) * 0.25
          fromPoint(vx, vy)
        } else {
          updateDirect(e)
        }
      }}
      onPointerUp={(e) => {
        if (dragRef.current?.id !== e.pointerId) return
        dragRef.current = null
        onEnd()
      }}
      onPointerCancel={() => {
        dragRef.current = null
        onEnd()
      }}
      onDoubleClick={() => {
        onBegin()
        onChange(hue, 0)
        onEnd()
      }}
      title="拖动调整偏色色相与强度 · 按住 Shift 精细微调 · 双击归零"
      data-testid={testId}
    >
      {/* 细十字准星与半强度参考圈 */}
      <span className="pointer-events-none absolute inset-[25%] rounded-full border border-white/15" />
      <span className="pointer-events-none absolute top-1/2 left-3 right-3 h-px -translate-y-1/2 bg-white/15" />
      <span className="pointer-events-none absolute left-1/2 top-3 bottom-3 w-px -translate-x-1/2 bg-white/15" />
      <span className="pointer-events-none absolute top-1/2 left-1/2 w-1.5 h-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/50 ring-1 ring-white/40" />

      {/* 连线（从圆心到当前色点） */}
      {amount > 0.01 && (
        <svg className="pointer-events-none absolute inset-0 w-full h-full" viewBox="0 0 100 100">
          <line x1="50" y1="50" x2={px} y2={py} stroke="rgba(255,255,255,0.65)" strokeWidth="1" strokeDasharray="2 2" />
        </svg>
      )}

      {/* 可拖动指示圆点 */}
      <span
        className="pointer-events-none absolute w-4.5 h-4.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white transition-transform"
        style={{
          left: `${px}%`,
          top: `${py}%`,
          background: amount > 0 ? hueSwatch(hue) : 'rgb(128 128 128)',
          boxShadow: '0 0 0 1.5px rgba(0,0,0,0.65), 0 2px 8px rgba(0,0,0,0.4)',
        }}
      />
    </div>
  )
}
