export interface SelectOption<T extends string> {
  value: T
  label: string
}

export interface SelectFieldProps<T extends string> {
  label: string
  value: T
  options: readonly SelectOption<T>[]
  disabled?: boolean
  onChange: (value: T) => void
}

export function SelectField<T extends string>({ label, value, options, disabled, onChange }: SelectFieldProps<T>) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
        {label}
      </span>
      <select
        className="md-select"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  )
}
