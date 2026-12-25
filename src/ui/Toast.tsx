import { useUI } from '@/state/ui'

export function Toast() {
  const toast = useUI((s) => s.toast)
  const clear = useUI((s) => s.clearToast)
  if (!toast) return null

  const border =
    toast.tone === 'error'
      ? 'var(--error)'
      : toast.tone === 'warn'
        ? 'var(--tertiary)'
        : 'var(--outline-variant)'

  return (
    <div
      role="status"
      onClick={clear}
      className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full md-glass shadow-xl text-xs cursor-pointer flex items-center gap-2"
      style={{ borderColor: border }}
    >
      <span>{toast.text}</span>
    </div>
  )
}
