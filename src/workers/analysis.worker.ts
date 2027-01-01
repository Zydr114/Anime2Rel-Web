/** 光源分析 Worker：在分析分辨率上运行估计器 A–F 并融合候选。 */
import * as Comlink from 'comlink'
import { resizeBilinear } from '@/algo/raster'
import { analyze } from '@/analysis/analyze'
import type { AnalysisRequest, AnalysisResult, AnalysisWorkerApi } from '@/analysis/protocol'
import type { SceneNormalInput } from '@/analysis/scene'
import { cameraUp, estimateGravityPose } from '@/spatial/camera'

function unpackAndResizeNormal(packed: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): SceneNormalInput {
  // 逐通道复用展开缓冲，避免同时保留四张引导分辨率的浮点图。
  const channel = new Float32Array(srcW * srcH)
  const resize = (c: number) => {
    for (let i = 0; i < channel.length; i++) {
      const v = packed[i * 4 + c] / 255
      channel[i] = c === 3 ? v : 2 * v - 1
    }
    return resizeBilinear(channel, srcW, srcH, dstW, dstH)
  }
  const rx = resize(0)
  const ry = resize(1)
  const rz = resize(2)
  const rc = resize(3)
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
  async analyze({ bitmap, depth, sky, normal, depthSize, fovDeg, normalShift, samples, windows }: AnalysisRequest): Promise<AnalysisResult> {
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
    const pose = normal && estimateGravityPose({ normal, normalSource: 'model', sky, guideSize: depthSize })
    const result = analyze(rgba, width, height, d, s, fovDeg, normalShift, n, samples, {
      aperture: windows && { guideSize: depthSize, windows },
      up: pose && pose.confidence > 0.35 ? cameraUp(pose) : undefined,
    })
    const { sunField: field, transport } = result
    const buffers: Transferable[] = []
    if (field) buffers.push(field.gain.buffer, field.guide.buffer, field.transmission.buffer, field.projection.buffer, field.beams.buffer)
    if (transport) buffers.push(transport.geometry.buffer, transport.reflectance.buffer)
    if (result.puddles) buffers.push(result.puddles.mask.buffer)
    return Comlink.transfer(result, buffers)
  },
}

Comlink.expose(api)
