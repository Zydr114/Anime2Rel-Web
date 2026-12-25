/** 轻量折叠区块：收纳二级细调参数，保持检查器面板整洁。 */
import { useState, type ReactNode } from 'react'

export interface DisclosureProps {
  label?: string
  defaultOpen?: boolean
  children: ReactNode
}

export function Disclosure({ label = '更多细调参数', defaultOpen = false, children }: DisclosureProps) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="pt-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 py-1.5 px-2 rounded-lg text-[12px] font-medium cursor-pointer transition-colors hover:brightness-110"
        style={{
          background: 'color-mix(in srgb, var(--surface-container-high) 70%, transparent)',
          color: 'var(--on-surface-variant)',
        }}
      >
        <span>{label}</span>
        <span className="mono text-[11px]">{open ? '收起 ▲' : '展开 ▼'}</span>
      </button>
      {open && (
        <div
          className="mt-2.5 pl-2.5 space-y-2.5 border-l"
          style={{ borderColor: 'color-mix(in srgb, var(--outline-variant) 75%, transparent)' }}
        >
          {children}
        </div>
      )}
    </div>
  )
}
