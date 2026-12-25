/** 原版 Anime2Real 主视觉 Logo（金色圆环流入缓缓自转的地球），适配 v2 明暗主题。 */
import { memo, useEffect, useRef, useState } from 'react'
import { useUI } from '@/state/ui'
import { GLOBE, HERO_LINE, LINE_WIDTH, MERIDIAN_COUNT, OUTLINE_WIDTH, STRANDS, VIEW_BOX, halfPath, latitudePaths, meridianPath } from './heroGeometry'

const DEG = Math.PI / 180
const SPACING = (2 * Math.PI) / MERIDIAN_COUNT
const REST = 2.4 * DEG
const SPIN = SPACING / 6

const GROW_START = 0.2
const GROW_STAGGER = 0.1
const growDuration = (i: number) => 0.85 + 0.16 * i
const longest = STRANDS.map((s) => Math.max(...s.halves.map((h) => h.length)))

const GLINT_START = 2.4
const GLINT_PERIOD = 7
const GLINT_STAGGER = 0.22
const GLINT_SPEED = 520
const GLINT_LENGTH = 120
const GLINT_MARGIN = 30

const easeOut = (u: number) => 1 - (1 - u) ** 3
const easeInOut = (u: number) => (1 - Math.cos(Math.PI * u)) / 2
const clamp01 = (u: number) => Math.min(1, Math.max(0, u))

const halves = STRANDS.flatMap((s, i) => s.halves.map((h) => ({ strand: i, half: h, width: s.width })))

export const HeroMark = memo(function HeroMark({
  className,
  staticOnly = false,
  idPrefix = 'hero',
}: {
  className?: string
  staticOnly?: boolean
  idPrefix?: string
}) {
  const [reduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const still = staticOnly || reduced
  const theme = useUI((s) => s.colorMode)
  const meridianEls = useRef<(SVGPathElement | null)[]>([])
  const goldEls = useRef<(SVGPathElement | null)[]>([])
  const glintEls = useRef<(SVGPathElement | null)[]>([])

  useEffect(() => {
    if (still) return
    const done = halves.map(() => false)
    const start = performance.now()
    let raf = 0
    const frame = (now: number) => {
      const t = (now - start) / 1000
      const angle = REST + SPIN * t
      meridianEls.current.forEach((el, i) => el?.setAttribute('d', meridianPath(angle + i * SPACING)))
      halves.forEach(({ strand, half }, i) => {
        if (done[i]) return
        const u = clamp01((t - GROW_START - strand * GROW_STAGGER) / growDuration(strand))
        goldEls.current[i]?.setAttribute('d', halfPath(half, u < 1 ? longest[strand] * easeOut(u) : Infinity))
        done[i] = u >= 1
      })
      halves.forEach(({ strand, half }, i) => {
        const el = glintEls.current[i]
        if (!el) return
        const distance = half.length + GLINT_LENGTH + 2 * GLINT_MARGIN
        const phase = t - GLINT_START - strand * GLINT_STAGGER
        const u = phase < 0 ? 0 : (phase % GLINT_PERIOD) / (distance / GLINT_SPEED)
        el.style.strokeDashoffset = String(GLINT_LENGTH + GLINT_MARGIN - distance * easeInOut(clamp01(u)))
      })
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [still])

  return (
    <svg viewBox={VIEW_BOX} className={className} aria-hidden="true">
      <defs>
        {STRANDS.map(({ gradient }, i) => (
          <linearGradient key={i} id={`${idPrefix}-gold-${i}`} gradientUnits="userSpaceOnUse" x1={gradient.x0} x2={gradient.x1} y1={0} y2={0}>
            {gradient.stops[theme].map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        ))}
        {!still && (
          <>
            <filter id={`${idPrefix}-glint-blur`} x="-10%" y="-10%" width="120%" height="120%">
              <feGaussianBlur stdDeviation="5" />
            </filter>
            {STRANDS.map(({ gradient }, i) => (
              <linearGradient key={i} id={`${idPrefix}-glint-${i}`} gradientUnits="userSpaceOnUse" x1={gradient.x0} x2={gradient.x1} y1={0} y2={0}>
                <stop offset={0} stopColor="#fffaf0" stopOpacity={0.95} />
                <stop offset={gradient.stops.dark[2][0]} stopColor="#fffaf0" stopOpacity={0.7} />
                <stop offset={1} stopColor="#fffaf0" stopOpacity={0} />
              </linearGradient>
            ))}
          </>
        )}
      </defs>

      <g fill="none" stroke={HERO_LINE[theme]}>
        <circle
          cx={GLOBE.cx}
          cy={GLOBE.cy}
          r={GLOBE.r}
          strokeWidth={OUTLINE_WIDTH}
          pathLength={1}
          transform={`rotate(180 ${GLOBE.cx} ${GLOBE.cy})`}
          className={still ? undefined : 'animate-hero-draw [stroke-dasharray:1_1]'}
        />
        <g strokeWidth={LINE_WIDTH}>
          {latitudePaths.map((d, i) => (
            <path
              key={i}
              d={d}
              pathLength={1}
              className={still ? undefined : 'animate-hero-draw [stroke-dasharray:1_1]'}
              style={still ? undefined : { animationDelay: `${0.2 + Math.abs(i - (latitudePaths.length - 1) / 2) * 0.06}s` }}
            />
          ))}
        </g>
        <g strokeWidth={LINE_WIDTH} strokeLinecap="round" className={still ? undefined : 'animate-hero-fade [animation-delay:0.4s]'}>
          {Array.from({ length: MERIDIAN_COUNT }, (_, i) => (
            <path
              key={i}
              ref={(el) => {
                meridianEls.current[i] = el
              }}
              d={meridianPath(REST + i * SPACING)}
            />
          ))}
        </g>
      </g>

      {halves.map(({ strand, half }, i) => (
        <path
          key={i}
          ref={(el) => {
            goldEls.current[i] = el
          }}
          d={still ? halfPath(half) : ''}
          fill={`url(#${idPrefix}-gold-${strand})`}
        />
      ))}

      {!still && (
        <g fill="none" strokeLinecap="round" filter={`url(#${idPrefix}-glint-blur)`} className="mix-blend-plus-lighter">
          {halves.map(({ strand, half, width }, i) => (
            <path
              key={i}
              ref={(el) => {
                glintEls.current[i] = el
              }}
              d={half.path}
              stroke={`url(#${idPrefix}-glint-${strand})`}
              strokeWidth={width * 0.7}
              strokeDasharray={`${GLINT_LENGTH} ${half.length + 2 * (GLINT_LENGTH + GLINT_MARGIN)}`}
              strokeDashoffset={GLINT_LENGTH + GLINT_MARGIN}
              opacity={0.8}
            />
          ))}
        </g>
      )}
    </svg>
  )
})
