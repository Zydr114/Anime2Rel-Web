/** 摆放页自定义遮挡区域画笔：选用「遮挡区域」工具并选中区域时在画布上涂抹，4 种颜色实时标出各区域。 */
import { useMemo } from 'react'
import type { ViewTransform } from '@/algo/geometry'
import type { RegionMask } from '@/focus/regions'
import { currentRegionMask } from '@/focus/service'
import { REGION_COLORS, regionColor, useRegionTool } from '@/state/regions'
import { useApp } from '@/state/store'
import { StrokeBrush } from './StrokeBrush'

const ACTIVE_ALPHA = 0.55
const OTHER_ALPHA = 0.25

function tint(mask: RegionMask, active: number): ImageData {
  const { width, height, masks } = mask
  const img = new ImageData(width, height)
  for (let i = 0; i < width * height; i++) {
    let rest = 1
    const rgba = [0, 0, 0, 0]
    for (let k = masks.length - 1; k >= 0; k--) {
      const w = masks[k][i] * rest
      rest *= 1 - masks[k][i]
      const a = w * (k === active ? ACTIVE_ALPHA : OTHER_ALPHA)
      for (let c = 0; c < 3; c++) rgba[c] += REGION_COLORS[k % REGION_COLORS.length][c] * a
      rgba[3] += a
    }
    if (rgba[3] <= 0) continue
    for (let c = 0; c < 3; c++) img.data[i * 4 + c] = rgba[c] / rgba[3]
    img.data[i * 4 + 3] = rgba[3] * 255
  }
  return img
}

export function RegionBrush({ view, passThrough }: { view: ViewTransform; passThrough: boolean }) {
  const doc = useApp((s) => s.doc)
  const { active, tool, size } = useRegionTool()

  const regions = doc.focus.occlusion.regions
  const index = regions.findIndex((r) => r.id === active)
  const background = doc.background
  const visible = !!background && index >= 0
  const mask = visible ? currentRegionMask(doc) : null
  const overlay = useMemo(() => (mask ? tint(mask, index) : null), [mask, index])

  if (!visible) return null
  return (
    <StrokeBrush
      view={view}
      passThrough={passThrough}
      doc={background}
      size={size}
      tool={tool}
      color={regionColor(index, 0.6)}
      overlay={overlay}
      onStroke={(stroke) => useApp.getState().addRegionStroke(regions[index].id, stroke)}
      testId="region"
    />
  )
}
