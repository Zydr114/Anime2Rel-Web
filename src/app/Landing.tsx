/**
 * Anime2Rel 独立起始页（复刻原版胶片奢华暗调玻璃美学）：
 * - 顶部香槟柔光 + 胶片颗粒 + 动态 HeroMark + 衬线体「Anime2Rel」（2 香槟金斜体高亮）；
 * - 双暗色玻璃卡片（带 BorderBeam 流光边框），背景照片与透明背景立绘均齐备后方可开始；
 * - 底部流光主按钮「开始溶图」+ 玻璃胶囊「继续上次的工程」/「打开工程文件」。
 */
import { useEffect, useState, type CSSProperties } from 'react'
import type { AssetRef } from '@/state/assets'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { BitmapThumb } from '@/ui/BitmapThumb'
import { HeroMark } from './HeroMark'
import { importFiles, pickFiles } from './importer'
import { lastAutosave, pickProjectFile, restoreAutosave, type AutosaveInfo } from './project'

function formatSavedTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const now = new Date()
  if (now.toDateString() === date.toDateString()) return `今天 ${hh}:${mm}`
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`
}

function DropZone({
  role,
  title,
  hint,
  asset,
}: {
  role: 'background' | 'character'
  title: string
  hint: string
  asset: AssetRef | null
}) {
  const [over, setOver] = useState(false)

  return (
    <button
      type="button"
      data-testid={`drop-${role}`}
      onClick={() => pickFiles(role)}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setOver(false)
        if (e.dataTransfer.files.length) void importFiles(e.dataTransfer.files, role)
      }}
      className="landing-glass group relative flex h-64 w-72 cursor-pointer flex-col items-center justify-center gap-2.5 overflow-hidden rounded-3xl p-4 text-center transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-2"
      style={{
        outlineColor: 'var(--primary)',
        transform: over ? 'scale(1.02)' : undefined,
        boxShadow: over
          ? '0 0 0 2px color-mix(in srgb, var(--primary) 65%, transparent), 0 14px 36px rgba(0,0,0,0.35)'
          : undefined,
      }}
    >
      {asset ? (
        <>
          <div className="flex min-h-0 w-full flex-1 items-center justify-center">
            <BitmapThumb assetId={asset.id} maxEdge={132} className="max-h-full max-w-full" />
          </div>
          <div className="flex w-full shrink-0 flex-col items-center gap-1 pt-0.5">
            <div
              className="w-full truncate px-1 text-[13.5px] font-medium leading-snug"
              style={{ color: 'var(--on-surface)' }}
              title={asset.name}
            >
              {asset.name}
            </div>
            <div
              className="flex flex-wrap items-center justify-center gap-1.5 text-[11.5px] leading-tight"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              <span>
                已载入 · {asset.sourceWidth} × {asset.sourceHeight}
              </span>
              {role === 'character' && !asset.hasTransparency && (
                <span
                  className="px-1.5 py-0.5 rounded text-[10.5px]"
                  style={{ background: 'color-mix(in srgb, var(--error) 20%, transparent)', color: 'var(--error)' }}
                >
                  无透明背景
                </span>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <span style={{ color: 'var(--primary)' }} className="transition-transform duration-200 group-hover:scale-105">
            {role === 'background' ? (
              <svg className="w-10 h-10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 18l5.5-7 4 5 2.5-3.2L21 18H3z" />
                <circle cx="16.5" cy="7.5" r="1.6" />
              </svg>
            ) : (
              <svg className="w-10 h-10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M4.2 10.6c2.6.6 5.2-.5 6.8-3 1.7 2.2 4.6 3.5 8.6 3.2" />
                <circle cx="9.2" cy="13.2" r="0.9" fill="currentColor" stroke="none" />
                <circle cx="14.8" cy="13.2" r="0.9" fill="currentColor" stroke="none" />
              </svg>
            )}
          </span>
          <div className="text-[18px] font-medium" style={{ color: 'var(--on-surface)' }}>
            {title}
          </div>
          <div className="text-[12.5px] leading-5 px-2" style={{ color: 'var(--on-surface-variant)' }}>
            {hint}
          </div>
        </>
      )}

      {/* 原版卡片边界流光（BorderBeam） */}
      <div className="border-beam-shell">
        <div
          className="border-beam-ray"
          style={
            {
              '--beam-duration': role === 'background' ? '7s' : '9s',
              '--beam-delay': role === 'background' ? '0s' : '-3s',
            } as CSSProperties
          }
        />
      </div>
    </button>
  )
}

function ProjectEntries() {
  const [last, setLast] = useState<(AutosaveInfo & { url: string | null }) | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    let url: string | null = null
    void lastAutosave().then((info) => {
      if (!alive || !info) return
      url = info.thumbnail ? URL.createObjectURL(info.thumbnail) : null
      setLast({ ...info, url })
    })
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [])

  const handleResume = async () => {
    setBusy(true)
    const ok = await restoreAutosave()
    if (!ok) setBusy(false)
  }

  if (!last) {
    return (
      <button
        type="button"
        onClick={() => pickProjectFile()}
        data-testid="open-project"
        className="landing-glass flex h-12 cursor-pointer items-center gap-2 rounded-full px-6 text-[14px] transition-all"
        style={{ color: 'var(--on-surface)' }}
      >
        <svg className="w-5 h-5" style={{ color: 'var(--primary)' }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
        打开工程文件
      </button>
    )
  }

  return (
    <div className="flex flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={handleResume}
        disabled={busy}
        data-testid="resume-project"
        className="landing-glass flex h-12 cursor-pointer items-center gap-3 rounded-full py-1 pl-1 pr-5 text-left transition-all disabled:cursor-progress disabled:opacity-60"
      >
        {last.url ? (
          <img src={last.url} alt="" className="h-10 w-14 rounded-full object-cover" />
        ) : (
          <span
            className="flex h-10 w-14 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--on-surface) 7%, transparent)', color: 'var(--primary)' }}
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <path d="M3 3v5h5" />
              <path d="M12 7v5l3 2" />
            </svg>
          </span>
        )}
        <span className="flex min-w-0 flex-col">
          <span className="text-[14px] leading-tight" style={{ color: 'var(--on-surface)' }}>
            {busy ? '正在恢复工程…' : '继续上次的工程'}
          </span>
          <span className="max-w-52 truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            {last.name} · {formatSavedTime(last.savedAt)}
          </span>
        </span>
      </button>

      <button
        type="button"
        onClick={() => pickProjectFile()}
        data-testid="open-project"
        className="cursor-pointer text-[12px] underline-offset-4 transition-colors hover:underline"
        style={{ color: 'var(--on-surface-variant)' }}
      >
        打开工程文件
      </button>
    </div>
  )
}

export function Landing() {
  const background = useApp((s) => s.doc.background)
  const character = useApp((s) => s.doc.character)
  const start = useApp((s) => s.start)
  const colorMode = useUI((s) => s.colorMode)
  const setColorMode = useUI((s) => s.setColorMode)
  const [pageDrop, setPageDrop] = useState(false)

  const canEnter = Boolean(background && character)
  const missingHint =
    !background && !character
      ? '请先选择背景照片和立绘'
      : !background
        ? '请先选择背景照片'
        : !character
          ? '请先选择透明背景立绘'
          : null

  return (
    <div
      className="relative h-screen w-screen overflow-y-auto"
      onDragOver={(e) => {
        e.preventDefault()
        setPageDrop(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setPageDrop(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setPageDrop(false)
        if (e.dataTransfer.files.length) void importFiles(e.dataTransfer.files, 'auto')
      }}
    >
      {/* 顶部香槟柔光 + 胶片颗粒 */}
      <div
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(70% 50% at 50% 0%, color-mix(in srgb, var(--primary) 11%, transparent), transparent 75%)',
        }}
      />
      <div className="film-grain pointer-events-none fixed inset-0 opacity-[0.035]" />

      {/* 右上角轻量明暗主题切换 */}
      <div className="fixed top-4 right-5 z-20">
        <button
          type="button"
          className="md-btn text icon"
          title={colorMode === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
          onClick={() => setColorMode(colorMode === 'dark' ? 'light' : 'dark')}
        >
          {colorMode === 'dark' ? (
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
            </svg>
          ) : (
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          )}
        </button>
      </div>

      {pageDrop && (
        <div
          className="pointer-events-none fixed inset-4 z-30 flex items-center justify-center rounded-3xl border-2 border-dashed"
          style={{
            borderColor: 'var(--primary)',
            background: 'color-mix(in srgb, var(--surface) 82%, transparent)',
            backdropFilter: 'blur(8px)',
          }}
        >
          <div className="text-[18px] font-medium" style={{ color: 'var(--primary)' }}>
            松开鼠标导入图片或打开 .a2r 工程文件
          </div>
        </div>
      )}

      <div className="relative flex min-h-full flex-col items-center justify-center gap-10 px-6 py-10 [@media(max-height:820px)]:gap-7 [@media(max-height:820px)]:py-6">
        {/* 动态主视觉 + 衬线标题 */}
        <div className="flex flex-col items-center gap-7 [@media(max-height:820px)]:gap-4">
          <HeroMark className="h-[clamp(7.5rem,100dvh_-_46rem,12.5rem)] w-auto max-sm:h-36" idPrefix="landing-hero" />
          <div className="animate-landing-fade text-center" style={{ animationDelay: '0.05s' }}>
            <h1
              className="font-display m-0 text-7xl font-normal leading-none tracking-tight sm:text-8xl"
              style={{ color: 'var(--on-surface)' }}
            >
              Anime
              <em className="italic px-1" style={{ color: 'var(--primary)' }}>
                2
              </em>
              Rel
            </h1>
            <div
              className="mx-auto mt-5 h-px w-14"
              style={{ background: 'color-mix(in srgb, var(--primary) 60%, transparent)' }}
            />
            <p className="mt-5 text-[17px] tracking-[0.3em]" style={{ color: 'var(--on-surface-variant)' }}>
              把二次元立绘融入真实照片
            </p>
            <p
              className="mx-auto mt-3 max-w-xl text-[13.5px] leading-6"
              style={{ color: 'color-mix(in srgb, var(--on-surface-variant) 75%, transparent)' }}
            >
              上传一张背景照片和一张透明背景的立绘，在浏览器本地完成光照、颜色与景深的融合。图片不会上传到任何服务器。
            </p>
          </div>
        </div>

        {/* 双玻璃卡片（带流光边框，均需齐备） */}
        <div className="animate-landing-fade flex flex-wrap justify-center gap-6" style={{ animationDelay: '0.14s' }}>
          <DropZone
            role="background"
            title="背景照片"
            hint="JPEG / PNG / WebP，拖拽、粘贴或点击选择"
            asset={background}
          />
          <DropZone
            role="character"
            title="立绘"
            hint="必须是带透明背景的 PNG / WebP"
            asset={character}
          />
        </div>

        {/* 底部操作区：流光主按钮 + 续作/打开工程 */}
        <div className="animate-landing-fade flex flex-wrap items-start justify-center gap-4" style={{ animationDelay: '0.22s' }}>
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              disabled={!canEnter}
              onClick={() => start()}
              data-testid="start"
              className="shimmer-cta h-12 px-10 text-[15.5px] font-medium"
            >
              {canEnter && (
                <span className="shimmer-cta-spark" aria-hidden="true">
                  <span className="shimmer-cta-slide">
                    <span className="shimmer-cta-spin" />
                  </span>
                </span>
              )}
              <span className="shimmer-cta-backdrop" aria-hidden="true" />
              <span className="shimmer-cta-sheen" aria-hidden="true" />
              <span className="relative z-10">开始溶图</span>
            </button>
            {missingHint && (
              <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                {missingHint}
              </span>
            )}
          </div>

          <ProjectEntries />
        </div>

        {/* 底部开源许可与第三方依赖声明 */}
        <footer
          className="animate-landing-fade flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[12px]"
          style={{ animationDelay: '0.28s', color: 'color-mix(in srgb, var(--on-surface-variant) 72%, transparent)' }}
        >
          <a
            href="./LICENSE.txt"
            target="_blank"
            rel="noreferrer"
            className="underline-offset-4 transition-colors hover:underline"
            style={{ color: 'inherit' }}
          >
            GNU GPL v3 开源许可
          </a>
          <span aria-hidden="true">·</span>
          <a
            href="./THIRD_PARTY_NOTICES.txt"
            target="_blank"
            rel="noreferrer"
            className="underline-offset-4 transition-colors hover:underline"
            style={{ color: 'inherit' }}
          >
            第三方依赖与模型声明
          </a>
        </footer>
      </div>
    </div>
  )
}
