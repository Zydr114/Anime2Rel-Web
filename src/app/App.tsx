/**
 * Anime2Rel 应用程序外壳：
 * - 独立起始页（Landing）：必须同时载入背景与立绘方可进入工作台，支持继续自动保存工程或打开 .a2r 工程；
 * - 自由创意工作台：左侧 88px 导航轨（HeroMark + 5 大分区）+ 中央沉浸画布（顶部状态与工程按钮 + 底部 Dock 栏）+ 右侧悬浮检查器 + 右下角独立导出按钮；
 * - 全局支持 Ctrl+S 保存 .a2r、Ctrl+O 打开 .a2r、Ctrl+Z/Y 撤销重做、Ctrl+V 粘贴图片与 IndexedDB 自动保存。
 */
import { useEffect, type CSSProperties } from 'react'
import { StageCanvas } from '@/canvas/StageCanvas'
import { characterHeight, characterMeters } from '@/fusion/placement'
import { characterHeightMeters } from '@/spatial/character'
import { sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { useEngine } from '@/state/engine'
import { characterInfo, useFusion } from '@/state/fusion'
import { useApp } from '@/state/store'
import { hasSeenTour, useUI, type WorkbenchPane } from '@/state/ui'
import { applyTheme } from '@/theme/scheme'
import { Button } from '@/ui/Button'
import { ConfirmDialog } from '@/ui/ConfirmDialog'
import { Toast } from '@/ui/Toast'
import { DockBar } from './DockBar'
import { ExportDialog } from './ExportDialog'
import { HeroMark } from './HeroMark'
import { importFiles } from './importer'
import { Landing } from './Landing'
import { FusionPanel } from './panels/FusionPanel'
import { PlacePanel } from './panels/PlacePanel'
import { PostPanel } from './panels/PostPanel'
import { ScenePanel } from './panels/ScenePanel'
import { SettingsPanel } from './panels/SettingsPanel'
import { flushAutosave, pickProjectFile, saveProjectFile, startAutosave } from './project'
import { Tour } from './Tour'

const NAV_ORDER: readonly WorkbenchPane[] = ['scene', 'place', 'fusion', 'post', 'settings']

const PANE_META: Record<WorkbenchPane, { title: string; subtitle: string }> = {
  scene: { title: '场景与素材', subtitle: '背景与立绘素材 · MoGe-2 深度与自动/手动相机标定' },
  place: { title: '空间摆放', subtitle: '物理米制距离与身高 · 透视/网格变形、接地点与前景遮挡' },
  fusion: { title: '光照与融合', subtitle: '太阳/点光源 · 退光取代式背景重光照、阴影与法线' },
  post: { title: '后期与调色', subtitle: '物理 f-stop 景深与光学后处理 · Oklch 色盘、曲线与 LUT' },
  settings: { title: '系统设置', subtitle: '原版香槟金与动态配色 · 深度模型与推理后端配置' },
}

function formatClock(ts: number | null): string {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function App() {
  const started = useApp((s) => s.started)
  const doc = useApp((s) => s.doc)
  const undo = useApp((s) => s.undo)
  const redo = useApp((s) => s.redo)
  const exitToLanding = useApp((s) => s.exitToLanding)

  const pane = useUI((s) => s.pane)
  const setPane = useUI((s) => s.setPane)
  const setComparing = useUI((s) => s.setComparing)
  const setExportOpen = useUI((s) => s.setExportOpen)
  const themePreset = useUI((s) => s.themePreset)
  const colorMode = useUI((s) => s.colorMode)
  const setColorMode = useUI((s) => s.setColorMode)
  const dynamicSeed = useUI((s) => s.dynamicSeed)
  const autosaveStatus = useUI((s) => s.autosaveStatus)
  const lastSavedAt = useUI((s) => s.lastSavedAt)

  const capabilities = useEngine((s) => s.capabilities)
  const depthModel = useDepth((s) => s.model)
  const modelId = useDepth((s) => s.settings.modelId)
  useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)

  useEffect(() => {
    applyTheme(themePreset, colorMode, dynamicSeed)
  }, [themePreset, colorMode, dynamicSeed])

  // 全局粘贴导入图片 / .a2r
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      const files = Array.from(e.clipboardData?.files ?? [])
      if (files.length === 0) return
      e.preventDefault()
      void importFiles(files, 'auto')
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])

  // 工作台打开期间启用自动保存；首次进入工作台时自动弹出新手指引
  useEffect(() => {
    if (!started) return
    const stopAutosave = startAutosave()
    let tourTimer: number | undefined
    if (!hasSeenTour()) {
      tourTimer = window.setTimeout(() => {
        if (!hasSeenTour()) useUI.getState().openTour()
      }, 320)
    }
    return () => {
      stopAutosave()
      if (tourTimer !== undefined) window.clearTimeout(tourTimer)
    }
  }, [started])

  // 全局快捷键：Ctrl+S 保存工程、Ctrl+O 打开工程、Ctrl+Z/Y 撤销重做、反斜杠按住对比
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      if (mod && key === 's') {
        e.preventDefault()
        if (useApp.getState().doc.background) void saveProjectFile()
      } else if (mod && key === 'o') {
        e.preventDefault()
        pickProjectFile()
      } else if (started && mod && key === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
      } else if (started && mod && key === 'y') {
        e.preventDefault()
        redo()
      } else if (started && e.key === '\\') {
        setComparing(true)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === '\\') setComparing(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [started, undo, redo, setComparing])

  if (!started) {
    return (
      <>
        <Landing />
        <ConfirmDialog />
        <Toast />
      </>
    )
  }

  const bgDepth = getDepthResult(doc.background?.id)
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)
  const info = characterInfo(doc)
  const charHeightM =
    doc.background && doc.character
      ? characterHeightMeters(
          characterHeight(doc, info?.bbox),
          characterMeters(doc, bgDepth, info?.bbox),
          doc.background,
          doc.scene,
        )
      : null

  const meta = PANE_META[pane]
  const activeNavIdx = Math.max(0, NAV_ORDER.indexOf(pane))

  const handleReturnHome = () => {
    void flushAutosave().finally(() => exitToLanding())
  }

  return (
    <div className="h-screen w-screen p-3.5 flex gap-3.5 overflow-hidden">
      {/* 左侧 Compact MD3 自由导航轨（5 部分：场景 / 摆放 / 融合 / 后期 / 设置） */}
      <nav data-tour="nav" className="md-card w-[76px] shrink-0 py-2.5 px-1.5 flex flex-col items-center">
        {/* 原版动态矢量 SVG Logo：点击返回起始页 */}
        <button
          type="button"
          onClick={handleReturnHome}
          className="md-rail-logo"
          title="Anime2Rel · 点击返回起始页（自动保存当前进度）"
        >
          <HeroMark className="w-full h-full" idPrefix="rail-hero" />
        </button>

        <div
          className="md-rail-group"
          style={{ '--active-idx': activeNavIdx } as CSSProperties}
          role="tablist"
          aria-orientation="vertical"
          aria-label="主工作区导航"
        >
          <div className="md-rail-indicator" aria-hidden="true" />

          <button
            type="button"
            role="tab"
            aria-selected={pane === 'scene'}
            data-pane="scene"
            className={`md-rail-item ${pane === 'scene' ? 'active' : ''}`}
            onClick={() => setPane('scene')}
          >
            <svg
              className="md-rail-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={pane === 'scene' ? 2 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <circle cx="9" cy="10" r="1.8" />
              <path d="M21 15.5l-4.5-4.5-6.5 6.5" />
            </svg>
            <span className="md-rail-label">场景</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={pane === 'place'}
            data-pane="place"
            className={`md-rail-item ${pane === 'place' ? 'active' : ''}`}
            onClick={() => setPane('place')}
          >
            <svg
              className="md-rail-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={pane === 'place' ? 2 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5 3l14 9-6 1.5L9.5 19z" />
            </svg>
            <span className="md-rail-label">摆放</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={pane === 'fusion'}
            data-pane="fusion"
            className={`md-rail-item ${pane === 'fusion' ? 'active' : ''}`}
            onClick={() => setPane('fusion')}
          >
            <svg
              className="md-rail-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={pane === 'fusion' ? 2 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1" />
            </svg>
            <span className="md-rail-label">融合</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={pane === 'post'}
            data-pane="post"
            className={`md-rail-item ${pane === 'post' ? 'active' : ''}`}
            onClick={() => setPane('post')}
          >
            <svg
              className="md-rail-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={pane === 'post' ? 2 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="8" />
              <circle cx="12" cy="12" r="3.2" />
            </svg>
            <span className="md-rail-label">后期</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={pane === 'settings'}
            data-pane="settings"
            data-tour="settings-nav"
            className={`md-rail-item ${pane === 'settings' ? 'active' : ''}`}
            onClick={() => setPane('settings')}
          >
            <svg
              className="md-rail-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={pane === 'settings' ? 2 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span className="md-rail-label">设置</span>
          </button>
        </div>

        {/* 底部快捷深/浅色切换 */}
        <div className="mt-auto pt-2 border-t w-full flex justify-center" style={{ borderColor: 'var(--outline-variant)' }}>
          <button
            type="button"
            className="md-btn text icon !w-10 !h-10 !rounded-[12px]"
            title={colorMode === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            onClick={() => setColorMode(colorMode === 'dark' ? 'light' : 'dark')}
          >
            {colorMode === 'dark' ? (
              <svg className="w-[21px] h-[21px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            ) : (
              <svg className="w-[21px] h-[21px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
        </div>
      </nav>

      {/* 中央沉浸舞台区 */}
      <main data-tour="stage" className="flex-1 relative flex flex-col min-w-0">
        {/* 顶部轻量物理状态胶囊 + 工程持久化快捷操作 */}
        <div className="absolute top-3 left-3 right-3 z-10 flex items-center justify-between gap-2 pointer-events-none">
          <div className="pointer-events-auto flex items-center gap-2.5 px-3.5 py-1.5 rounded-full md-glass">
            <span
              className="w-2.5 h-2.5 rounded-full"
              style={{
                background:
                  depthModel.state === 'error' ? 'var(--error)' : bgDepth ? '#4ade80' : 'var(--primary)',
              }}
            />
            <span className="font-display text-[17px] leading-none tracking-tight">
              Anime
              <em className="italic px-0.5" style={{ color: 'var(--primary)' }}>
                2
              </em>
              Rel
            </span>
            <span className="text-[12px] opacity-30">|</span>
            <span className="text-[12.5px] font-medium">
              {modelId === 'moge-2-vits-normal' ? 'MoGe-2 ViT-S' : modelId}
            </span>
            <span className="text-[12px] mono" style={{ color: 'var(--on-surface-variant)' }}>
              {bgDepth
                ? `${range.min.toFixed(2)}–${range.max.toFixed(2)} m · FOV ${doc.scene.fovDeg.toFixed(1)}°`
                : `FOV ${doc.scene.fovDeg.toFixed(1)}°`}
            </span>
          </div>

          <div className="pointer-events-auto flex items-center gap-1.5 px-2.5 py-1 rounded-full md-glass text-[12px]">
            <span className="px-1.5" style={{ color: 'var(--on-surface-variant)' }}>
              {autosaveStatus === 'saving'
                ? '自动保存中…'
                : autosaveStatus === 'saved' && lastSavedAt
                  ? `已自动保存 ${formatClock(lastSavedAt)}`
                  : autosaveStatus === 'error'
                    ? '自动保存失败'
                    : '工程就绪'}
            </span>
            <button
              type="button"
              className="px-2.5 py-1 rounded-full cursor-pointer font-medium transition-colors hover:brightness-110"
              style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
              onClick={() => void saveProjectFile()}
              title="保存 .a2r 工程文件（Ctrl+S）"
            >
              保存 .a2r
            </button>
            <button
              type="button"
              className="px-2.5 py-1 rounded-full cursor-pointer font-medium transition-colors hover:brightness-110"
              style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
              onClick={() => pickProjectFile()}
              title="打开 .a2r 工程文件（Ctrl+O）"
            >
              打开
            </button>
            <span className="mono px-1.5" style={{ color: 'var(--primary)' }}>
              {capabilities?.backend === 'webgpu' ? 'WebGPU' : capabilities?.backend === 'webgl2' ? 'WebGL2' : '…'}
            </span>
          </div>
        </div>

        <StageCanvas />

        {/* 底部原有 Dock 栏（缩放、撤销/重做、按住对比、多视图切换、任务状态） */}
        <DockBar />
      </main>

      {/* 右侧列：检查器面板 + 页面右下方单独的导出按钮 */}
      <div data-tour="inspector" className="w-[368px] shrink-0 flex flex-col gap-3 min-h-0">
        <aside className="md-card flex-1 min-h-0 flex flex-col overflow-hidden">
          <header
            className="px-5 pt-4 pb-3 flex items-start justify-between gap-3 border-b"
            style={{ borderColor: 'color-mix(in srgb, var(--outline-variant) 55%, transparent)' }}
          >
            <div className="min-w-0">
              <h2 className="text-[20px] font-semibold tracking-tight leading-snug m-0 truncate">{meta.title}</h2>
              <p className="text-[12.5px] mt-1 m-0 truncate" style={{ color: 'var(--on-surface-variant)' }}>
                {meta.subtitle}
              </p>
            </div>
            {charHeightM !== null && (
              <span className="md-chip accent mono shrink-0 mt-0.5">身高 {charHeightM.toFixed(2)} m</span>
            )}
          </header>

          <div className="flex-1 overflow-y-auto px-3.5 py-3">
            {pane === 'scene' && <ScenePanel />}
            {pane === 'place' && <PlacePanel />}
            {pane === 'fusion' && <FusionPanel />}
            {pane === 'post' && <PostPanel />}
            {pane === 'settings' && <SettingsPanel />}
          </div>
        </aside>

        {/* 页面右下方单独的导出按钮 */}
        <Button
          variant="filled"
          className="w-full !h-12 !text-[15px] shadow-lg"
          isDisabled={!doc.background}
          onPress={() => setExportOpen(true)}
        >
          <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
          导出原分辨率成品
        </Button>
      </div>

      <ExportDialog />
      <ConfirmDialog />
      <Tour />
      <Toast />
    </div>
  )
}
