/** 光源分析 Worker（docs/Plan.md §3.2）：在分析分辨率上运行估计器 A–D 并融合候选。 */
import * as Comlink from 'comlink'
import { resizeBilinear } from '@/algo/raster'
import { analyze } from '@/analysis/analyze'
import type { AnalysisRequest, AnalysisResult, AnalysisWorkerApi } from '@/analysis/protocol'
import type { SceneNormalInput } from '@/analysis/scene'

function unpackAndResizeNormal(packed: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): SceneNormalInput {
  const srcN = srcW * srcH
  const nx = new Float32Array(srcN)
  const ny = new Float32Array(srcN)
  const nz = new Float32Array(srcN)
  const conf = new Float32Array(srcN)
  for (let i = 0; i < srcN; i++) {
    nx[i] = (packed[i * 4] / 255) * 2 - 1
    ny[i] = (packed[i * 4 + 1] / 255) * 2 - 1
    nz[i] = (packed[i * 4 + 2] / 255) * 2 - 1
    conf[i] = packed[i * 4 + 3] / 255
  }
  const rx = resizeBilinear(nx, srcW, srcH, dstW, dstH)
  const ry = resizeBilinear(ny, srcW, srcH, dstW, dstH)
  const rz = resizeBilinear(nz, srcW, srcH, dstW, dstH)
  const rc = resizeBilinear(conf, srcW, srcH, dstW, dstH)
  const dstN = dstW * dstH
  const normal = new Float32Array(dstN * 3)
  for (let i = 0; i < dstN; i++) {
    const len = Math.hypot(rx[i], ry[i], rz[i])
    if (len > 1e-5) {
      normal[i * 3] = rx[i] / len
      normal[i * 3 + 1] = ry[i] / len
      normal[i * 3 + 2] = rz[i] / len
    } else {
      normal[i * 3] = 0
      normal[i * 3 + 1] = 0
      normal[i * 3 + 2] = 1
    }
  }
  return { normal, confidence: rc }
}

const api: AnalysisWorkerApi = {
  async analyze({ bitmap, depth, sky, normal, depthSize, fovDeg, normalShift }: AnalysisRequest): Promise<AnalysisResult> {
    const { width, height } = bitmap
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('无法创建 2D 画布')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    const rgba = ctx.getImageData(0, 0, width, height).data
    const d = resizeBilinear(depth, depthSize.width, depthSize.height, width, height)
    const s = sky ? resizeBilinear(sky, depthSize.width, depthSize.height, width, height) : null
    const n = normal ? unpackAndResizeNormal(normal, depthSize.width, depthSize.height, width, height) : undefined
    return analyze(rgba, width, height, d, s, fovDeg, normalShift, n)
  },
}

Comlink.expose(api)
