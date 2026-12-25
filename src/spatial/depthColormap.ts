/**
 * 深度视图伪彩色带预设（Single Source of Truth）：
 * GPU 256×1 查找表纹理与画布底部 HUD 色带共用同一份色标数组，保证视觉 100% 对齐。
 */

export type DepthColormapId = 'turbo' | 'cool-warm' | 'ocean-gold'

export const DEFAULT_DEPTH_COLORMAP: DepthColormapId = 'turbo'

export interface DepthColormapSpec {
  id: DepthColormapId
  label: string
  /** 17 个等距 sRGB 采样点（索引 0 为最远，索引 16 为最近） */
  stops: readonly number[]
}

export const DEPTH_COLORMAPS: readonly DepthColormapSpec[] = [
  {
    id: 'turbo',
    label: 'Google Turbo（深蓝 → 翠绿 → 橙红）',
    stops: [
      0x28185c, 0x383898, 0x455ed4, 0x4387f7, 0x2cb3f2, 0x1bd6cc, 0x2deaa0, 0x5df970, 0x97fc44, 0xc7ee34, 0xebd139,
      0xfdad35, 0xfd8725, 0xf56115, 0xe6410a, 0xd42b05, 0xbe1b02,
    ],
  },
  {
    id: 'cool-warm',
    label: '冷蓝暖橙（深海蓝 → 淡青 → 橘红）',
    stops: [
      0x102348, 0x183d6e, 0x205c94, 0x2b7db5, 0x3c9ec9, 0x58bbd4, 0x82d3d8, 0xb0e3d7, 0xd9eccb, 0xf2e6ad, 0xfad285,
      0xfbb55e, 0xf79240, 0xee6c2c, 0xdf4b21, 0xc9301b, 0xad1c18,
    ],
  },
  {
    id: 'ocean-gold',
    label: '深海冰蓝到暖金（极暗蓝 → 天青 → 琥珀金）',
    stops: [
      0x0b1936, 0x112a57, 0x18427c, 0x1f5fa0, 0x287ec2, 0x3b9dd9, 0x63bae8, 0x96d4f2, 0xc6e6f5, 0xe9eff0, 0xf7efd8,
      0xf9dfa9, 0xf6c873, 0xefa942, 0xe18824, 0xc96815, 0xa84c0d,
    ],
  },
] as const

export function isDepthColormapId(value: unknown): value is DepthColormapId {
  return DEPTH_COLORMAPS.some((c) => c.id === value)
}

export function getDepthColormap(id: DepthColormapId): DepthColormapSpec {
  return DEPTH_COLORMAPS.find((c) => c.id === id) ?? DEPTH_COLORMAPS[0]
}

/** 将指定色带插值写入 256×1 RGBA8 查找表（sRGB 编码，着色器中解码）。 */
export function fillColormapData(id: DepthColormapId, out: Uint8Array): void {
  const { stops } = getDepthColormap(id)
  const n = out.length / 4
  for (let i = 0; i < n; i++) {
    const t = (i / Math.max(1, n - 1)) * (stops.length - 1)
    const k = Math.min(stops.length - 2, Math.floor(t))
    const f = t - k
    for (let c = 0; c < 3; c++) {
      const a = (stops[k] >> (16 - 8 * c)) & 0xff
      const b = (stops[k + 1] >> (16 - 8 * c)) & 0xff
      out[i * 4 + c] = Math.round(a + (b - a) * f)
    }
    out[i * 4 + 3] = 255
  }
}

/** 生成与深度视图有效区间 [0.06, 0.98] 对齐的 CSS linear-gradient。 */
export function colormapCssGradient(id: DepthColormapId): string {
  const { stops } = getDepthColormap(id)
  const samples = 9
  const hexes: string[] = []
  for (let i = 0; i < samples; i++) {
    const u = 0.06 + (0.92 * i) / (samples - 1)
    const t = u * (stops.length - 1)
    const k = Math.min(stops.length - 2, Math.floor(t))
    const f = t - k
    let rgb = 0
    for (let c = 0; c < 3; c++) {
      const a = (stops[k] >> (16 - 8 * c)) & 0xff
      const b = (stops[k + 1] >> (16 - 8 * c)) & 0xff
      rgb = (rgb << 8) | Math.round(a + (b - a) * f)
    }
    hexes.push(`#${rgb.toString(16).padStart(6, '0')}`)
  }
  return `linear-gradient(90deg,${hexes.join(',')})`
}
