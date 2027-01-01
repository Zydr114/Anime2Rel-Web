/**
 * 深度估计 Worker（docs/Plan.md §3.1）：加载 ONNX Runtime 与所选深度模型（支持绝对/米制与相对深度），
 * 按降级链选择推理后端，完成推理和全部后处理。
 */
import * as Comlink from 'comlink'
import * as ort from 'onnxruntime-web/webgpu'
import runtime from 'virtual:ort-runtime'
import { toHalf } from '@/algo/half'
import { packDepthAux } from '@/depth/auxiliary'
import { windowEvidence } from '@/depth/windowEvidence'
import { cachedBytes, clearBlobCache, loadBlob } from '@/depth/blobStore'
import { getModel, modelUrls, planAttempts, type Attempt, type Device, type DeviceCaps, type ModelId, type ModelSpec, type Precision } from '@/depth/models'
import { mogeOutputsToGeometry, toMogeInput } from '@/depth/moge'
import { guideSize, modelInputSizeFor, postprocess, toGuide, toModelInput, type DepthKind, type PostOptions, type Size } from '@/depth/pipeline'
import type { AttemptFailure, DepthResult, DepthWorkerApi, LoadProgress, LoadRequest, LoadResult } from '@/depth/protocol'

let session: ort.InferenceSession | null = null
let active: Attempt | null = null
let activeModel: ModelSpec | null = null
let runtimeReady: Promise<void> | null = null
let threads = 1

interface CachedMogeBackground {
  points: Float32Array
  normal: Float32Array
  mask: Float32Array
  metricScale: number
  model: Size
  gSize: Size
  guidePx: { guide: Float32Array; alpha: Float32Array }
  modelId: ModelId
  depthType: DepthResult['depthType']
  maxDepth?: number
  device: Device
  precision: Precision
  inferenceMs: number
}

let cachedBgMoge: CachedMogeBackground | null = null

function buildResultFromMoge(cache: CachedMogeBackground, fixedFovLongDeg?: number, prepareMs = 0): DepthResult {
  const t2 = performance.now()
  const geom = mogeOutputsToGeometry({
    points: cache.points,
    normal: cache.normal,
    mask: cache.mask,
    metricScale: cache.metricScale,
    width: cache.model.width,
    height: cache.model.height,
    maxDepth: cache.maxDepth,
    fixedFovLongDeg,
  })
  const postOpts: PostOptions = {
    depthType: cache.depthType,
    maxDepth: cache.maxDepth,
    predictedNormal: { normal: geom.normal, confidence: geom.confidence },
    predictedSky: geom.skyMask,
    predictedFovDeg: geom.fovLongDeg,
  }
  const maps = postprocess('background', geom.depthMeters, cache.model, undefined, { size: cache.gSize, ...cache.guidePx }, postOpts)
  const n = cache.gSize.width * cache.gSize.height
  const coefHalf = new Uint16Array(n * 4)
  for (let i = 0; i < coefHalf.length; i++) coefHalf[i] = toHalf(maps.coef[i])
  const auxHalf = packDepthAux(maps.rawUp, maps.sky)
  const windows = windowEvidence(maps, cache.guidePx.guide)
  const t3 = performance.now()

  return {
    kind: 'background',
    modelId: cache.modelId,
    depthType: cache.depthType,
    normalSource: maps.normalSource,
    predictedFovDeg: maps.predictedFovDeg,
    device: cache.device,
    precision: cache.precision,
    model: cache.model,
    guideSize: cache.gSize,
    depth: maps.depth,
    normal: maps.normal,
    sky: maps.sky,
    metricScale: maps.metricScale,
    metricRange: maps.metricRange,
    coefHalf,
    auxHalf,
    windows,
    timings: { prepare: prepareMs, inference: cache.inferenceMs, post: t3 - t2 },
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function deviceCaps(): Promise<DeviceCaps> {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    return { webgpu: !!adapter, shaderF16: !!adapter?.features.has('shader-f16') }
  } catch {
    return { webgpu: false, shaderF16: false }
  }
}

/** 下载并配置 WebAssembly 运行时；只需一次，失败后允许重试。 */
function initRuntime(siteBase: string, onProgress: (p: LoadProgress) => void): Promise<void> {
  runtimeReady ??= (async () => {
    const urls = runtime.files.map((f) => new URL(f, siteBase).href)
    const { bytes } = await loadBlob({ urls, size: runtime.size, sha256: runtime.sha256 }, (loaded, total) => onProgress({ phase: 'runtime', loaded, total }))
    ort.env.wasm.wasmBinary = bytes
    ort.env.wasm.wasmPaths = { mjs: new URL(runtime.glue, siteBase).href }
    // 多线程需要跨源隔离（COOP/COEP）；留一半核心给页面
    threads = self.crossOriginIsolated ? Math.max(1, Math.min(8, Math.floor((navigator.hardwareConcurrency || 4) / 2))) : 1
    ort.env.wasm.numThreads = threads
    ort.env.logLevel = 'error'
  })().catch((e) => {
    runtimeReady = null
    throw e
  })
  return runtimeReady
}

async function release(): Promise<void> {
  const s = session
  session = null
  active = null
  activeModel = null
  await s?.release().catch(() => {})
}

/** 用一张小尺寸（或模型固定尺寸）渐变图试跑，确认算子受支持且输出有限（fp16 在部分设备上会溢出）。 */
async function selfTest(s: ort.InferenceSession, spec: ModelSpec): Promise<void> {
  const width = spec.inputSize.mode === 'fixed' ? spec.inputSize.width : 112
  const height = spec.inputSize.mode === 'fixed' ? spec.inputSize.height : 112
  const n = width * height
  const data = new Float32Array(3 * n)
  const isMoge2 = spec.architecture === 'moge2'
  for (let i = 0; i < n; i++) {
    const t = (i % width) / width
    if (isMoge2) {
      data[i] = t
      data[n + i] = t * 0.8 + 0.1
      data[2 * n + i] = 1 - t * 0.5
    } else {
      const v = (t - 0.45) / 0.226
      data[i] = v
      data[n + i] = v * 0.8
      data[2 * n + i] = -v
    }
  }
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, height, width]) })
  try {
    const names = isMoge2 ? s.outputNames : [s.outputNames[0]]
    for (const name of names) {
      const t = out[name]
      if (!t) throw new Error(`缺少输出张量 ${name}`)
      const values = (await t.getData()) as Float32Array
      if (!values.length || !values.every(Number.isFinite)) throw new Error(`自检输出 ${name} 包含无效数值`)
    }
  } finally {
    for (const name of Object.keys(out)) out[name]?.dispose()
  }
}

function draw(bitmap: ImageBitmap, size: Size): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(size.width, size.height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('无法创建 2D 画布')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, size.width, size.height)
  return ctx.getImageData(0, 0, size.width, size.height).data
}

async function loadModel(request: LoadRequest, onProgress: (p: LoadProgress) => void): Promise<LoadResult> {
  await release()
  try {
    await initRuntime(request.siteBase, onProgress)
  } catch (e) {
    return { ok: false, failures: [], message: `推理运行时加载失败：${message(e)}` }
  }
  const spec = getModel(request.modelId)
  const caps = await deviceCaps()
  const attempts = planAttempts(spec.id, request.device, request.precision, caps)
  if (attempts.length === 0) {
    const reason = request.device === 'webgpu' ? '当前浏览器不支持 WebGPU' : '所选精度需要 WebGPU 的 shader-f16 特性'
    return { ok: false, failures: [], message: reason }
  }
  const failures: AttemptFailure[] = []
  for (const attempt of attempts) {
    const variant = spec.variants[attempt.precision]
    if (!variant) continue
    let created: ort.InferenceSession | null = null
    try {
      const t0 = performance.now()
      const { bytes, fromCache } = await loadBlob(
        { urls: modelUrls(spec.id, attempt.precision, request.source, request.siteBase), size: variant.size, sha256: variant.sha256 },
        (loaded, total) => onProgress({ phase: 'model', attempt, loaded, total }),
      )
      const t1 = performance.now()
      onProgress({ phase: 'init', attempt, loaded: 0, total: 0 })
      created = await ort.InferenceSession.create(bytes, {
        executionProviders: [attempt.device],
        graphOptimizationLevel: 'all',
        // 只输出错误：形状相关算子被分配到 CPU 的警告属于正常现象
        logSeverityLevel: 3,
      })
      await selfTest(created, spec)
      session = created
      active = attempt
      activeModel = spec
      return {
        ok: true,
        info: { ...attempt, depthType: spec.depthType, fromCache, loadMs: t1 - t0, initMs: performance.now() - t1, threads, failures },
      }
    } catch (e) {
      failures.push({ attempt, message: message(e) })
      await created?.release().catch(() => {})
    }
  }
  return { ok: false, failures, message: '所有推理方式均失败' }
}

const api: DepthWorkerApi = {
  async load(request: LoadRequest, onProgress): Promise<LoadResult> {
    try {
      return await loadModel(request, onProgress)
    } finally {
      // 主线程传来的回调是 Comlink 代理，用完释放其消息端口
      ;(onProgress as unknown as Comlink.Remote<unknown>)[Comlink.releaseProxy]?.()
    }
  },

  async estimate(bitmap: ImageBitmap, kind: DepthKind, fixedFovLongDeg?: number): Promise<DepthResult> {
    if (!session || !active || !activeModel) {
      bitmap.close()
      throw new Error('模型尚未加载')
    }
    const t0 = performance.now()
    const isMoge2 = activeModel.architecture === 'moge2'
    const model = modelInputSizeFor(bitmap.width, bitmap.height, activeModel.inputSize)
    const modelPx = toGuide(draw(bitmap, model), kind)
    const input = isMoge2 ? toMogeInput(modelPx.guide, model) : toModelInput(modelPx.guide, model)
    const gSize = guideSize(bitmap.width, bitmap.height)
    const guidePx = toGuide(draw(bitmap, gSize), kind)
    bitmap.close()

    const t1 = performance.now()
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, model.height, model.width]) })
    let raw: Float32Array
    const postOpts: PostOptions = {
      depthType: activeModel.depthType,
      maxDepth: activeModel.maxDepth,
    }
    try {
      if (isMoge2) {
        const pointsTensor = out.points ?? out[session.outputNames[0]]
        const normalTensor = out.normal ?? out[session.outputNames[1]]
        const maskTensor = out.mask ?? out[session.outputNames[2]]
        const scaleTensor = out.metric_scale ?? out[session.outputNames[3]]
        const points = Float32Array.from((await pointsTensor.getData()) as Float32Array)
        const normal = Float32Array.from((await normalTensor.getData()) as Float32Array)
        const mask = Float32Array.from((await maskTensor.getData()) as Float32Array)
        const scaleArr = (await scaleTensor.getData()) as Float32Array
        const expected = model.width * model.height
        if (points.length !== expected * 3 || normal.length !== expected * 3 || mask.length !== expected) {
          throw new Error(`MoGe-2 输出尺寸异常：points=${pointsTensor.dims.join('×')}`)
        }
        const geom = mogeOutputsToGeometry({
          points,
          normal,
          mask,
          metricScale: scaleArr[0] ?? 1,
          width: model.width,
          height: model.height,
          maxDepth: activeModel.maxDepth,
          fixedFovLongDeg: kind === 'background' ? fixedFovLongDeg : undefined,
        })
        if (kind === 'background') {
          cachedBgMoge = {
            points,
            normal,
            mask,
            metricScale: scaleArr[0] ?? 1,
            model,
            gSize,
            guidePx,
            modelId: activeModel.id,
            depthType: activeModel.depthType,
            maxDepth: activeModel.maxDepth,
            device: active.device,
            precision: active.precision,
            inferenceMs: performance.now() - t1,
          }
        }
        raw = geom.depthMeters
        postOpts.predictedNormal = { normal: geom.normal, confidence: geom.confidence }
        if (kind === 'background') {
          postOpts.predictedSky = geom.skyMask
          postOpts.predictedFovDeg = geom.fovLongDeg
        }
      } else {
        const tensor = out[session.outputNames[0]]
        raw = Float32Array.from((await tensor.getData()) as Float32Array)
        if (raw.length !== model.width * model.height) throw new Error(`模型输出尺寸异常：${tensor.dims.join('×')}`)
      }
    } finally {
      for (const name of Object.keys(out)) out[name]?.dispose()
    }

    const t2 = performance.now()
    const maps = postprocess(kind, raw, model, kind === 'character' ? modelPx.alpha : undefined, { size: gSize, ...guidePx }, postOpts)
    const n = gSize.width * gSize.height
    const coefHalf = new Uint16Array(n * 4)
    for (let i = 0; i < coefHalf.length; i++) coefHalf[i] = toHalf(maps.coef[i])
    const auxHalf = packDepthAux(maps.rawUp, maps.sky)
    const windows = kind === 'background' ? windowEvidence(maps, guidePx.guide) : undefined
    const t3 = performance.now()

    const result: DepthResult = {
      kind,
      modelId: activeModel.id,
      depthType: activeModel.depthType,
      normalSource: maps.normalSource,
      predictedFovDeg: maps.predictedFovDeg,
      device: active.device,
      precision: active.precision,
      model,
      guideSize: gSize,
      depth: maps.depth,
      normal: maps.normal,
      sky: maps.sky,
      metricScale: maps.metricScale,
      metricRange: maps.metricRange,
      coefHalf,
      auxHalf,
      windows,
      timings: { prepare: t1 - t0, inference: t2 - t1, post: t3 - t2 },
    }
    const buffers = [maps.depth.buffer, maps.normal.buffer, coefHalf.buffer, auxHalf.buffer]
    if (maps.sky) buffers.push(maps.sky.buffer)
    if (result.windows) buffers.push(result.windows.transmission.buffer)
    return Comlink.transfer(result, buffers as ArrayBuffer[])
  },

  async refitFocal(fovLongDeg: number): Promise<DepthResult | null> {
    if (!cachedBgMoge || !Number.isFinite(fovLongDeg)) return null
    const result = buildResultFromMoge(cachedBgMoge, fovLongDeg)
    const buffers = [result.depth.buffer, result.normal.buffer, result.coefHalf.buffer, result.auxHalf.buffer]
    if (result.sky) buffers.push(result.sky.buffer)
    if (result.windows) buffers.push(result.windows.transmission.buffer)
    return Comlink.transfer(result, buffers as ArrayBuffer[])
  },

  async unload() {
    cachedBgMoge = null
    await release()
  },

  clearCache: clearBlobCache,
  cacheSize: cachedBytes,
}

Comlink.expose(api)
