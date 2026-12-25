import type { ReactNode } from 'react'

export interface SectionCardProps {
  title: string
  trailing?: ReactNode
  children: ReactNode
}

export function SectionCard({ title, trailing, children }: SectionCardProps) {
  return (
    <section className="md-section space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-[14.5px] tracking-tight m-0" style={{ color: 'var(--primary)' }}>
          {title}
        </h3>
        {trailing}
      </div>
      {children}
    </section>
  )
}
