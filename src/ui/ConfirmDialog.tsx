/** 通用确认弹窗（用于立绘透明像素预检查等需要用户确认的操作）。 */
import { useEffect } from 'react'
import { useUI } from '@/state/ui'
import { Button } from './Button'

export function ConfirmDialog() {
  const confirm = useUI((s) => s.confirm)
  const resolveConfirm = useUI((s) => s.resolveConfirm)

  useEffect(() => {
    if (!confirm) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        resolveConfirm(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirm, resolveConfirm])

  if (!confirm) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(6px)' }}
      onClick={() => resolveConfirm(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        className="landing-glass w-full max-w-md rounded-3xl p-6 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div
            className="w-10 h-10 rounded-2xl shrink-0 flex items-center justify-center"
            style={{ background: 'color-mix(in srgb, var(--primary) 18%, transparent)', color: 'var(--primary)' }}
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <path d="M12 9v4m0 4h.01" />
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            </svg>
          </div>
          <div className="min-w-0">
            <h3 id="confirm-dialog-title" className="text-[17px] font-semibold m-0" style={{ color: 'var(--on-surface)' }}>
              {confirm.title}
            </h3>
            <p className="text-[13.5px] leading-relaxed mt-2 mb-0" style={{ color: 'var(--on-surface-variant)' }}>
              {confirm.body}
            </p>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outlined" size="sm" onPress={() => resolveConfirm(false)}>
            {confirm.cancelLabel}
          </Button>
          <Button variant="filled" size="sm" onPress={() => resolveConfirm(true)}>
            {confirm.confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  )
}
