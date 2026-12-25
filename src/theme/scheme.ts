/**
 * Compact MD3 动态配色引擎：
 * - champagne-film（默认）：原版 Anime2Real 暖灰底 + 香槟金胶片感色板（深色/浅色双模式完整校准）；
 * - studio-neutral：低彩度中性暗灰工作室色板；
 * - photo-dynamic：从当前背景照片用 QuantizerCelebi + Score 动态提取 MD3 种子色；
 * - sky-teal：晴空青蓝 Tonal Spot。
 */
import {
  argbFromHex,
  Hct,
  hexFromArgb,
  QuantizerCelebi,
  SchemeTonalSpot,
  Score,
  type DynamicScheme,
} from '@material/material-color-utilities'
import type { ColorMode, ThemePreset } from '@/state/ui'

export interface Md3Roles {
  surface: string
  'surface-container-low': string
  'surface-container': string
  'surface-container-high': string
  'on-surface': string
  'on-surface-variant': string
  'outline-variant': string
  primary: string
  'on-primary': string
  'primary-container': string
  'on-primary-container': string
  'secondary-container': string
  'on-secondary-container': string
  tertiary: string
  'tertiary-container': string
  'on-tertiary-container': string
  error: string
  'error-container': string
  'stage-bg': string
}

/** 原版 Anime2Real 暖灰 + 香槟金（深色） */
const CHAMPAGNE_DARK: Md3Roles = {
  surface: '#121110',
  'surface-container-low': '#1b1a18',
  'surface-container': '#211f1d',
  'surface-container-high': '#2b2926',
  'on-surface': '#ece7de',
  'on-surface-variant': '#beb7ab',
  'outline-variant': '#48443d',
  primary: '#c9a96e',
  'on-primary': '#32250c',
  'primary-container': '#524226',
  'on-primary-container': '#f4e2be',
  'secondary-container': '#4a3f2c',
  'on-secondary-container': '#f5e6ca',
  tertiary: '#b2c4a8',
  'tertiary-container': '#384834',
  'on-tertiary-container': '#d4e8c8',
  error: '#ffb4ab',
  'error-container': '#93000a',
  'stage-bg': '#0c0b0a',
}

/** 原版 Anime2Real 暖灰 + 香槟金（浅色） */
const CHAMPAGNE_LIGHT: Md3Roles = {
  surface: '#faf8f4',
  'surface-container-low': '#f5f2ec',
  'surface-container': '#efece6',
  'surface-container-high': '#e9e6e0',
  'on-surface': '#1e1c19',
  'on-surface-variant': '#4e483f',
  'outline-variant': '#d1c7b8',
  primary: '#7e6330',
  'on-primary': '#ffffff',
  'primary-container': '#f4e2be',
  'on-primary-container': '#2a1d05',
  'secondary-container': '#f0e2c9',
  'on-secondary-container': '#241b0c',
  tertiary: '#50624a',
  'tertiary-container': '#d4e8c8',
  'on-tertiary-container': '#0f200c',
  error: '#ba1a1a',
  'error-container': '#ffdad6',
  'stage-bg': '#dedad3',
}

/** 中性暗灰工作室 MD3 */
const STUDIO_NEUTRAL_DARK: Md3Roles = {
  surface: '#131316',
  'surface-container-low': '#1b1b1f',
  'surface-container': '#212126',
  'surface-container-high': '#2b2b31',
  'on-surface': '#e5e5ea',
  'on-surface-variant': '#a0a0aa',
  'outline-variant': '#34343c',
  primary: '#a8c7fa',
  'on-primary': '#062e6f',
  'primary-container': '#1f375c',
  'on-primary-container': '#d3e3fd',
  'secondary-container': '#2e333d',
  'on-secondary-container': '#dce2ee',
  tertiary: '#f2c48d',
  'tertiary-container': '#4a351d',
  'on-tertiary-container': '#ffddb8',
  error: '#ffb4ab',
  'error-container': '#93000a',
  'stage-bg': '#0d0e11',
}

function rolesFromDynamicScheme(s: DynamicScheme, dark: boolean): Md3Roles {
  return {
    surface: hexFromArgb(s.surface),
    'surface-container-low': hexFromArgb(s.surfaceContainerLow),
    'surface-container': hexFromArgb(s.surfaceContainer),
    'surface-container-high': hexFromArgb(s.surfaceContainerHigh),
    'on-surface': hexFromArgb(s.onSurface),
    'on-surface-variant': hexFromArgb(s.onSurfaceVariant),
    'outline-variant': hexFromArgb(s.outlineVariant),
    primary: hexFromArgb(s.primary),
    'on-primary': hexFromArgb(s.onPrimary),
    'primary-container': hexFromArgb(s.primaryContainer),
    'on-primary-container': hexFromArgb(s.onPrimaryContainer),
    'secondary-container': hexFromArgb(s.secondaryContainer),
    'on-secondary-container': hexFromArgb(s.onSecondaryContainer),
    tertiary: hexFromArgb(s.tertiary),
    'tertiary-container': hexFromArgb(s.tertiaryContainer),
    'on-tertiary-container': hexFromArgb(s.onTertiaryContainer),
    error: hexFromArgb(s.error),
    'error-container': hexFromArgb(s.errorContainer),
    'stage-bg': dark ? '#0d0e11' : '#e0e2e6',
  }
}

export function buildThemeRoles(preset: ThemePreset, mode: ColorMode, dynamicSeed?: string | null): Md3Roles {
  const dark = mode === 'dark'
  if (preset === 'champagne-film') return dark ? CHAMPAGNE_DARK : CHAMPAGNE_LIGHT
  if (preset === 'studio-neutral' && dark) return STUDIO_NEUTRAL_DARK
  const seed =
    preset === 'photo-dynamic'
      ? (dynamicSeed ?? '#c9a96e')
      : preset === 'sky-teal'
        ? '#5BC2E7'
        : '#7a8fa8'
  const scheme = new SchemeTonalSpot(Hct.fromInt(argbFromHex(seed)), dark, 0)
  return rolesFromDynamicScheme(scheme, dark)
}

export function applyTheme(preset: ThemePreset, mode: ColorMode, dynamicSeed?: string | null): void {
  const roles = buildThemeRoles(preset, mode, dynamicSeed)
  const root = document.documentElement
  root.dataset.mode = mode
  root.dataset.scheme = preset
  for (const [k, v] of Object.entries(roles)) {
    root.style.setProperty(`--${k}`, v)
  }
}

export function extractSeedFromBitmap(bitmap: ImageBitmap): string | null {
  try {
    const size = 48
    const canvas = new OffscreenCanvas(size, size)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0, size, size)
    const data = ctx.getImageData(0, 0, size, size).data
    const pixels: number[] = []
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 200) continue
      pixels.push((0xff << 24) | (data[i] << 16) | (data[i + 1] << 8) | data[i + 2])
    }
    if (pixels.length === 0) return null
    const quantized = QuantizerCelebi.quantize(pixels, 32)
    const ranked = Score.score(quantized, { desired: 1, fallbackColorARGB: argbFromHex('#c9a96e') })
    return ranked.length ? hexFromArgb(ranked[0]) : null
  } catch {
    return null
  }
}
