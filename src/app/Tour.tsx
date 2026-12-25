/**
 * 首次加载新手指引（复刻原版聚光灯遮罩 + 浮动玻璃气泡交互，适配 v2 自由创意工作台）：
 * - 首次进入工作台时自动弹出一次，之后记入 localStorage；也可随时在「设置」中重新查看；
 * - 屏幕变暗并挖空高亮目标区域，气泡自动避让边界；
 * - 显示期间屏蔽底层快捷键：Esc 跳过，← / → / Enter 翻页。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

type Side = 'right' | 'left' | 'top' | 'center'

interface TourPage {
  id: string
  title: string
  selector?: string
  side: Side
  radius: number
  widthRem: number
  body: () => ReactNode
}

const PAD = 6
const GAP = 14
const MARGIN = 16
const RECHECK_MS = 300

const WORKFLOW_OVERVIEW = [
  { name: '场景与相机标定', tag: '场景', text: '自动估计深度、法线与视场角，可通过地平线、消失点与参考标尺微调。' },
  { name: '空间摆放与变形', tag: '摆放', text: '调整立绘距离、身高、透视/网格变形、接地点与前景遮挡。' },
  { name: '光照与融合', tag: '融合', text: '分析场景光源，调整方向光/点光源、背景重光照、阴影与色彩匹配。' },
  { name: '后期调色与导出', tag: '后期', text: '调整景深、雾效、后期特效、色轮、曲线与 LUT，并按原分辨率导出。' },
] as const

const NAV_SUMMARY = [
  { name: '场景', text: '管理素材、查看深度与标定相机透视（此页自动隐藏立绘以便校验）。' },
  { name: '摆放', text: '调整空间位置、缩放、透视/网格变形、接地点与前景遮挡。' },
  { name: '融合', text: '编辑光源、背景重光照、阴影、法线与色彩匹配。' },
  { name: '后期', text: '包含「后处理」与「调色」页签，提供景深、特效、色轮、曲线与 LUT。' },
  { name: '设置', text: '切换主题、深度模型与推理后端，查看开源许可或重开本引导。' },
] as const

const PAGES: readonly TourPage[] = [
  {
    id: 'welcome',
    title: '功能概览',
    side: 'center',
    radius: 0,
    widthRem: 31,
    body: () => (
      <>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          所有深度推理与 GPU 渲染均在浏览器本地完成，图片不会上传到服务器。各分区可随时切换：
        </p>
        <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
          {WORKFLOW_OVERVIEW.map((step, i) => (
            <li key={step.name} className="flex items-start gap-3">
              <span
                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold"
                style={{
                  background: 'color-mix(in srgb, var(--primary) 18%, transparent)',
                  color: 'var(--primary)',
                }}
              >
                {i + 1}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium" style={{ color: 'var(--on-surface)' }}>
                    {step.name}
                  </span>
                  <span
                    className="rounded-full px-2 text-[11px] leading-5"
                    style={{
                      background: 'color-mix(in srgb, var(--on-surface) 10%, transparent)',
                      color: 'var(--on-surface-variant)',
                    }}
                  >
                    {step.tag}
                  </span>
                </div>
                <div className="text-[12.5px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
                  {step.text}
                </div>
              </div>
            </li>
          ))}
        </ol>
      </>
    ),
  },
  {
    id: 'nav',
    title: '左侧导航栏',
    selector: '[data-tour="nav"]',
    side: 'right',
    radius: 18,
    widthRem: 25,
    body: () => (
      <>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          各分区无顺序限制，可随时切换；点击顶部 Logo 自动保存并返回起始页：
        </p>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[12.5px] leading-5">
          {NAV_SUMMARY.map((item) => (
            <li key={item.name} className="flex items-start gap-2">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--primary)' }} />
              <span>
                <span className="font-semibold" style={{ color: 'var(--on-surface)' }}>
                  {item.name}
                </span>
                <span style={{ color: 'var(--on-surface-variant)' }}>：{item.text}</span>
              </span>
            </li>
          ))}
        </ul>
      </>
    ),
  },
  {
    id: 'stage',
    title: '画布交互',
    selector: '[data-tour="stage"]',
    side: 'center',
    radius: 22,
    widthRem: 24,
    body: () => (
      <>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          滚轮缩放画面，按住空格或鼠标中键拖动平移；3D 视图下可拖动旋转查看空间布局。
        </p>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          画布控件按当前分区隔离：场景页显示标定辅助线，摆放页显示立绘与变形手柄，融合页显示光源手柄。
        </p>
      </>
    ),
  },
  {
    id: 'dock',
    title: '底部工具栏',
    selector: '[data-tour="dock"]',
    side: 'top',
    radius: 999,
    widthRem: 24,
    body: () => (
      <>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          提供缩放适配、撤销/重做（<kbd className="mono">Ctrl+Z</kbd> / <kbd className="mono">Ctrl+Shift+Z</kbd>）、按住对比原图（<kbd className="mono">\</kbd>），以及合成 / 深度 / 法线 / 天空 / 3D 视图切换。
        </p>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          模型下载、深度推理与光源分析进度会实时显示在此处。
        </p>
      </>
    ),
  },
  {
    id: 'inspector',
    title: '参数面板与导出',
    selector: '[data-tour="inspector"]',
    side: 'left',
    radius: 18,
    widthRem: 24,
    body: () => (
      <>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          右侧面板展示当前分区参数与立绘身高；支持 <kbd className="mono">Ctrl+S</kbd> / <kbd className="mono">Ctrl+O</kbd> 读写 <span className="mono">.a2r</span> 工程并自动本地保存。
        </p>
        <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
          点击右下角按钮可按背景原分辨率导出图像。
        </p>
      </>
    ),
  },
  {
    id: 'settings',
    title: '设置与许可',
    selector: '[data-tour="settings-nav"]',
    side: 'right',
    radius: 14,
    widthRem: 23,
    body: () => (
      <p className="m-0" style={{ color: 'var(--on-surface-variant)' }}>
        在「设置」中可切换主题配色、深度模型与 WebGPU / WASM 后端，查看 GPL-3.0 许可证与第三方依赖声明，或重新打开本引导。
      </p>
    ),
  },
]

function measureTarget(page: TourPage): Rect | null {
  if (!page.selector) return null
  const el = document.querySelector(page.selector)
  if (!el) return null
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h)
}

function placeBubble(side: Side, rect: Rect | null, size: { w: number; h: number }): { left: number; top: number } {
  let left: number
  let top: number
  if (!rect || side === 'center') {
    const area = rect ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }
    left = area.x + (area.w - size.w) / 2
    top = area.y + (area.h - size.h) / 2
  } else if (side === 'right') {
    left = rect.x + rect.w + PAD + GAP
    top = rect.y + (rect.h - size.h) / 2
  } else if (side === 'left') {
    left = rect.x - PAD - GAP - size.w
    top = rect.y + (rect.h - size.h) / 2
  } else {
    left = rect.x + (rect.w - size.w) / 2
    top = rect.y - PAD - GAP - size.h
  }
  const clamp = (v: number, hi: number) => Math.max(MARGIN, Math.min(v, Math.max(MARGIN, hi - MARGIN)))
  return {
    left: clamp(left, window.innerWidth - size.w),
    top: clamp(top, window.innerHeight - size.h),
  }
}

function useTargetRect(page: TourPage): Rect | null {
  const [rect, setRect] = useState<Rect | null>(() => measureTarget(page))
  useLayoutEffect(() => {
    const update = () => {
      const next = measureTarget(page)
      setRect((prev) => (sameRect(prev, next) ? prev : next))
    }
    update()
    window.addEventListener('resize', update)
    const el = page.selector ? document.querySelector(page.selector) : null
    const observer = new ResizeObserver(update)
    if (el) observer.observe(el)
    const timer = window.setInterval(update, RECHECK_MS)
    return () => {
      window.removeEventListener('resize', update)
      observer.disconnect()
      window.clearInterval(timer)
    }
  }, [page])
  return rect
}

export function Tour() {
  const open = useUI((s) => s.tourOpen)
  if (!open) return null
  return createPortal(<TourOverlay />, document.body)
}

function TourOverlay() {
  const index = Math.min(useUI((s) => s.tourPage), PAGES.length - 1)
  const page = PAGES[index]
  const last = index === PAGES.length - 1
  const rect = useTargetRect(page)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  const go = useCallback((i: number) => {
    if (i >= PAGES.length) useUI.getState().closeTour()
    else useUI.getState().setTourPage(Math.max(0, i))
  }, [])

  useLayoutEffect(() => {
    const el = bubbleRef.current
    if (!el) return
    const update = () => setPos(placeBubble(page.side, rect, { w: el.offsetWidth, h: el.offsetHeight }))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [page, rect])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const inBubble = e.target instanceof Node && !!bubbleRef.current?.contains(e.target)
      if (e.key === 'Tab' || (inBubble && (e.key === 'Enter' || e.key === ' '))) return
      if (e.key === 'Escape') useUI.getState().closeTour()
      else if (e.key === 'ArrowRight' || e.key === 'Enter') go(useUI.getState().tourPage + 1)
      else if (e.key === 'ArrowLeft') go(useUI.getState().tourPage - 1)
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [go])

  const spot = rect
    ? {
        left: rect.x - PAD,
        top: rect.y - PAD,
        width: rect.w + 2 * PAD,
        height: rect.h + 2 * PAD,
      }
    : null

  return (
    <div
      className="fixed inset-0 z-[2350]"
      role="dialog"
      aria-modal="true"
      aria-label="新手引导"
      data-testid="tour"
      data-page={page.id}
    >
      {spot ? (
        <div
          className="pointer-events-none absolute transition-all duration-300"
          style={{
            ...spot,
            borderRadius: Math.min(page.radius, spot.width / 2, spot.height / 2),
            outline: '2px solid color-mix(in srgb, var(--primary) 75%, transparent)',
            boxShadow: '0 0 0 200vmax rgba(0, 0, 0, 0.58)',
          }}
          data-testid="tour-spotlight"
        />
      ) : (
        <div className="absolute inset-0 bg-black/58 backdrop-blur-[2px]" />
      )}

      <div
        ref={bubbleRef}
        className="md-glass absolute flex flex-col gap-3.5 rounded-3xl p-5 text-[13.5px] leading-6"
        style={{
          width: `min(${page.widthRem}rem, calc(100vw - ${2 * MARGIN}px))`,
          left: pos?.left ?? 0,
          top: pos?.top ?? 0,
          visibility: pos ? undefined : 'hidden',
        }}
        data-testid="tour-bubble"
      >
        <header className="flex items-baseline justify-between gap-3">
          <h2 className="m-0 text-[16.5px] font-semibold" style={{ color: 'var(--on-surface)' }}>
            {page.title}
          </h2>
          <span
            className="mono shrink-0 text-[12px]"
            style={{ color: 'var(--on-surface-variant)' }}
            data-testid="tour-progress"
          >
            {index + 1} / {PAGES.length}
          </span>
        </header>

        <div className="flex flex-col gap-2.5">{page.body()}</div>

        <footer className="flex items-center justify-between gap-2 pt-1">
          {last ? (
            <span />
          ) : (
            <Button variant="text" size="sm" onPress={() => useUI.getState().closeTour()}>
              跳过
            </Button>
          )}
          <div className="flex items-center gap-2">
            {index > 0 && (
              <Button variant="text" size="sm" onPress={() => go(index - 1)}>
                上一步
              </Button>
            )}
            <Button variant="filled" size="sm" onPress={() => go(index + 1)}>
              {last ? '完成' : '下一步'}
            </Button>
          </div>
        </footer>
      </div>
    </div>
  )
}
