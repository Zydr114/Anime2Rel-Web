/**
 * 底部悬浮 Dock 栏（保留原有 Dock 栏设计，集成缩放/适配、撤销/重做、按住对比、多视图切换与后台推理状态）。
 */
import { useDepth } from '@/state/depth'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { useUI, type ViewportMode } from '@/state/ui'
import { Segmented } from '@/ui/Segmented'

const VIEW_OPTIONS: readonly { value: ViewportMode; label: string }[] = [
  { value: 'composite', label: '合成' },
  { value: 'depth', label: '深度 (m)' },
  { value: 'normal', label: '法线' },
  { value: 'sky', label: '天空' },
  { value: 'focus', label: '对焦' },
  { value: 'view3d', label: '3D' },
]

export function DockBar() {
  const bg = useApp((s) => s.doc.background)
  const ch = useApp((s) => s.doc.character)
  const canUndo = useApp((s) => s.past.length > 0)
  const canRedo = useApp((s) => s.future.length > 0)
  const undo = useApp((s) => s.undo)
  const redo = useApp((s) => s.redo)

  const zoomPercent = useUI((s) => s.zoomPercent)
  const triggerZoom = useUI((s) => s.triggerZoom)
  const viewMode = useUI((s) => s.viewMode)
  const setViewMode = useUI((s) => s.setViewMode)
  const comparing = useUI((s) => s.comparing)
  const setComparing = useUI((s) => s.setComparing)
  const pane = useUI((s) => s.pane)

  const model = useDepth((s) => s.model)
  const jobs = useDepth((s) => s.jobs)
  const analysis = useLighting((s) => (bg ? s.analyses[bg.id] : undefined))

  const taskText = (() => {
    if (model.state === 'loading') {
      const pct = model.total > 0 ? ` ${Math.round((model.loaded / model.total) * 100)}%` : ''
      return model.phase === 'model' ? `加载模型${pct}` : `初始化推理${pct}`
    }
    const bgJob = bg ? jobs[bg.id] : undefined
    const chJob = ch ? jobs[ch.id] : undefined
    if (bgJob?.state === 'running' || bgJob?.state === 'queued') return '深度推理中…'
    if (chJob?.state === 'running' || chJob?.state === 'queued') return '立绘深度中…'
    if (analysis?.state === 'running') return '光源分析中…'
    return null
  })()

  return (
    <div data-tour="dock" className="absolute bottom-3.5 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-1.5 rounded-full md-glass">
      {/* 缩放与适配 */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className="md-btn text icon sm"
          title="缩小"
          disabled={!bg || viewMode === 'view3d'}
          onClick={() => triggerZoom('out')}
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          className="px-2 h-8 rounded-full mono text-[13px] cursor-pointer hover:bg-white/5"
          style={{ color: 'var(--on-surface-variant)' }}
          title="双击或点击适配画布"
          disabled={!bg}
          onClick={() => triggerZoom('fit')}
        >
          {viewMode === 'view3d' ? '3D' : `${zoomPercent}%`}
        </button>
        <button
          type="button"
          className="md-btn text icon sm"
          title="放大"
          disabled={!bg || viewMode === 'view3d'}
          onClick={() => triggerZoom('in')}
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>

      <span className="w-px h-5" style={{ background: 'var(--outline-variant)' }} />

      {/* 撤销 / 重做 */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          className="md-btn text icon sm"
          title="撤销 (Ctrl+Z)"
          disabled={!canUndo}
          onClick={undo}
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M3 10h11a5 5 0 0 1 0 10H9" />
            <path d="M7 6l-4 4 4 4" />
          </svg>
        </button>
        <button
          type="button"
          className="md-btn text icon sm"
          title="重做 (Ctrl+Shift+Z)"
          disabled={!canRedo}
          onClick={redo}
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 10H10a5 5 0 0 0 0 10h5" />
            <path d="M17 6l4 4-4 4" />
          </svg>
        </button>
      </div>

      <span className="w-px h-5" style={{ background: 'var(--outline-variant)' }} />

      {/* 按住对比 */}
      <button
        type="button"
        className={`md-btn sm ${comparing ? 'filled' : 'tonal'}`}
        disabled={!bg}
        title="按住查看处理前原图（快捷键 \）"
        onPointerDown={() => setComparing(true)}
        onPointerUp={() => setComparing(false)}
        onPointerLeave={() => setComparing(false)}
      >
        {pane === 'post' ? '按住对比调色' : '按住对比'}
      </button>

      <span className="w-px h-5" style={{ background: 'var(--outline-variant)' }} />

      {/* 多视图切换 */}
      <Segmented value={viewMode} options={VIEW_OPTIONS} onChange={setViewMode} />

      {/* 后台推理进度 */}
      {taskText && (
        <>
          <span className="w-px h-5" style={{ background: 'var(--outline-variant)' }} />
          <div className="flex items-center gap-1.5 px-2 text-xs whitespace-nowrap" style={{ color: 'var(--primary)' }}>
            <span className="w-2 h-2 rounded-full animate-pulse" style={{ background: 'var(--primary)' }} />
            <span>{taskText}</span>
          </div>
        </>
      )}
    </div>
  )
}
