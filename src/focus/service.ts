/** 主线程侧的景深参数换算。 */
import { assetPixels } from '@/lighting/sampling'
import { getDepthResult } from '@/state/depth'
import { characterInfo } from '@/state/fusion'
import type { DocState } from '@/state/store'
import type { BrushStroke, OcclusionRegion } from './model'
import { focusParams, type FocusInputs, type FocusParams } from './params'
import { guideStats, maskSize, packMasks, regionCoverage, SMOOTH_RADIUS, type Guide, type GuideStats, type RegionMask } from './regions'

export function focusInputs(doc: DocState): FocusInputs {
  return {
    doc,
    background: getDepthResult(doc.background?.id),
    character: getDepthResult(doc.character?.id),
    info: characterInfo(doc),
    edit: null,
  }
}

export function currentFocusParams(doc: DocState): FocusParams | null {
  return doc.background ? focusParams(focusInputs(doc)) : null
}

const coverageCache = new WeakMap<readonly BrushStroke[], { key: string; mask: Float32Array }>()
let statsCache: { key: string; stats: GuideStats } | null = null
let maskCache: { regions: readonly OcclusionRegion[]; key: string; mask: RegionMask } | null = null

export function snapStats(backgroundId: string, guide: Guide): GuideStats {
  if (statsCache?.key !== backgroundId) statsCache = { key: backgroundId, stats: guideStats(guide, SMOOTH_RADIUS) }
  return statsCache.stats
}

export function currentRegionMask(doc: DocState): RegionMask | null {
  const bg = doc.background
  const { regions, snap } = doc.focus.occlusion
  if (!bg || regions.every((r) => r.strokes.length === 0)) return null
  const guide = assetPixels(bg.id)
  const key = `${bg.id}|${snap && !!guide}`
  if (maskCache?.regions === regions && maskCache.key === key) return maskCache.mask
  const size = maskSize(bg, guide)
  const stats = snap && guide ? snapStats(bg.id, guide) : null
  const masks = regions.map((region) => {
    const cached = coverageCache.get(region.strokes)
    if (cached?.key === key) return cached.mask
    const mask = regionCoverage(region, bg, size, stats)
    coverageCache.set(region.strokes, { key, mask })
    return mask
  })
  const mask = packMasks(masks, size)
  maskCache = { regions, key, mask }
  return mask
}
