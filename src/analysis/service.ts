/**
 * 主线程侧的光源分析调度：背景的深度结果就绪、相机标定确认后自动分析（分析要用到视场角），
 * 分析完成后，如果当前光源列表不是来自这张背景，就用候选替换。
 */
import * as Comlink from 'comlink'
import { fitWithin } from '@/algo/geometry'
import type { DepthResult } from '@/depth/protocol'
import { lightsFromCandidates, MAX_LIGHTS } from '@/lighting/model'
import { getAsset } from '@/state/assets'
import { getDepthResult, useDepth } from '@/state/depth'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import type { AnalysisWorkerApi } from './protocol'
import { ANALYSIS_MAX_EDGE } from './scene'

let worker: Comlink.Remote<AnalysisWorkerApi> | null = null
/** 每张背景最近一次分析所用的深度结果，以及该次分析的序号 */
const inputs = new WeakMap<DepthResult, { fovDeg: number; run: number }>()
let runs = 0

function remote(): Comlink.Remote<AnalysisWorkerApi> {
  worker ??= Comlink.wrap<AnalysisWorkerApi>(new Worker(new URL('../workers/analysis.worker.ts', import.meta.url), { type: 'module', name: 'analysis' }))
  return worker
}

/**
 * 把分析候选写入文档。force 为 true 表示用户主动重新分析，产生撤销记录；
 * 否则只在光源列表不是来自这张背景时原地替换。
 */
function applyCandidates(assetId: string, force: boolean): void {
  const { doc, replaceLights } = useApp.getState()
  if (doc.background?.id !== assetId) return
  const status = useLighting.getState().analyses[assetId]
  if (status?.state !== 'done') return
  if (!force && doc.lighting.analyzedFor === assetId) return
  // 背景重估及手动重新分析只替换分析灯。用户补光独立保留，灯槽不足时优先保留手动灯。
  const manual = doc.lighting.lights.filter((light) => !light.origin)
  const lights = lightsFromCandidates(status.result.candidates, doc.background).slice(0, MAX_LIGHTS - manual.length)
  lights.push(...manual)
  replaceLights(lights, assetId, force)
  useLighting.getState().select(lights[0]?.id ?? null)
}

async function run(assetId: string, depth: DepthResult, apply: boolean): Promise<void> {
  const id = ++runs
  const { fovDeg } = useApp.getState().doc.scene
  inputs.set(depth, { fovDeg, run: id })
  const current = () => inputs.get(depth)?.run === id && getDepthResult(assetId) === depth
  const lighting = useLighting.getState()
  lighting.setAnalysis(assetId, { state: 'running' })
  try {
    const asset = getAsset(assetId)
    if (!asset) throw new Error('背景素材不可用')
    const size = fitWithin(asset, ANALYSIS_MAX_EDGE)
    const bitmap = await createImageBitmap(asset.bitmap, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' })
    if (!current()) {
      bitmap.close()
      return
    }
    const result = await remote().analyze(
      Comlink.transfer(
        {
          bitmap,
          depth: depth.depth,
          sky: depth.sky,
          normal: depth.normalSource === 'model' ? depth.normal : null,
          depthSize: depth.guideSize,
          fovDeg,
          normalShift: depth.metricScale ? 1e-4 : undefined,
        },
        [bitmap],
      ),
    )
    if (!current()) return
    useLighting.getState().setAnalysis(assetId, { state: 'done', result })
    applyCandidates(assetId, apply)
  } catch (e) {
    if (current()) useLighting.getState().setAnalysis(assetId, { state: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}

/** 当前背景有新的深度结果时立即自动分析（不再受任何相机标定确认步骤锁阻塞）。 */
function check(): void {
  const { background: bg, scene } = useApp.getState().doc
  if (!bg) return
  const depth = getDepthResult(bg.id)
  if (!depth) return
  if (inputs.get(depth)?.fovDeg === scene.fovDeg) applyCandidates(bg.id, false)
  else void run(bg.id, depth, false)
}

/** 用当前设置（如视场角）重新分析当前背景，并用新候选替换光源（可撤销）。 */
export function reanalyze(): void {
  const bg = useApp.getState().doc.background
  const depth = bg && getDepthResult(bg.id)
  if (bg && depth) void run(bg.id, depth, true)
}

/** 编辑器打开期间自动分析；返回取消订阅函数。 */
export function startAutoAnalysis(): () => void {
  check()
  const offDepth = useDepth.subscribe((s, prev) => {
    if (s.resultsVersion !== prev.resultsVersion) check()
  })
  const offApp = useApp.subscribe((s, prev) => {
    const { doc } = s
    // 校准手势结束后才刷新照片光照，避免滑动视场角时累积多组大数组。
    const calibrated = !s.gestureBase && doc.scene.fovDeg !== (prev.gestureBase ?? prev.doc).scene.fovDeg
    if (calibrated || doc.background?.id !== prev.doc.background?.id || doc.lighting.analyzedFor !== prev.doc.lighting.analyzedFor) check()
  })
  return () => {
    offDepth()
    offApp()
  }
}
