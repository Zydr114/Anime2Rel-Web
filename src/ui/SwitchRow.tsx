import { Switch } from 'react-aria-components'

export interface SwitchRowProps {
  label: string
  description?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}

export function SwitchRow({ label, description, checked, disabled, onChange }: SwitchRowProps) {
  return (
    <Switch className="md-switch w-full" isSelected={checked} isDisabled={disabled} onChange={onChange}>
      <div className="min-w-0">
        <div className="text-[13.5px] leading-snug">{label}</div>
        {description && (
          <div className="text-[12px] leading-snug mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
            {description}
          </div>
        )}
      </div>
      <span className="md-switch-track" aria-hidden="true" />
    </Switch>
  )
}
