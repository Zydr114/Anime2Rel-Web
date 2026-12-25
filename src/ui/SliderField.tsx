import { useApp } from '@/state/store'

export interface SliderFieldProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  defaultValue?: number
  disabled?: boolean
  format?: (v: number) => string
  onChange: (v: number) => void
}

export function SliderField({
  label,
  value,
  min,
  max,
  step = 0.01,
  defaultValue,
  disabled,
  format,
  onChange,
}: SliderFieldProps) {
  const beginGesture = useApp((s) => s.beginGesture)
  const endGesture = useApp((s) => s.endGesture)
  const display = format ? format(value) : value.toFixed(2)
  const pct = max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[13.5px] gap-2">
        <span style={{ color: 'var(--on-surface-variant)' }}>{label}</span>
        <span
          className="mono text-[13px] cursor-pointer"
          title={defaultValue !== undefined ? '双击复位默认值' : undefined}
          onDoubleClick={() => {
            if (!disabled && defaultValue !== undefined) onChange(defaultValue)
          }}
        >
          {display}
        </span>
      </div>
      <input
        className="md-slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={Number.isFinite(value) ? value : min}
        disabled={disabled}
        style={{
          background: `linear-gradient(to right, var(--primary) 0%, var(--primary) ${pct}%, var(--surface-container-high) ${pct}%, var(--surface-container-high) 100%)`,
        }}
        onPointerDown={() => beginGesture()}
        onPointerUp={() => endGesture()}
        onBlur={() => endGesture()}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => {
          if (!disabled && defaultValue !== undefined) onChange(defaultValue)
        }}
      />
    </div>
  )
}
