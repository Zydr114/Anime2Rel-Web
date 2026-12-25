/**
 * 把 onnxruntime-web 的 WebAssembly 运行时切成分片发布（docs/Plan.md §1.4），
 * 并将胶水脚本改为 .js 后缀输出，避免部分静态托管/对象存储（如 COS/EdgeOne）
 * 对 .mjs 返回 application/octet-stream 导致浏览器拒绝加载 ES 模块与 Module Worker。
 *
 * WebGPU 版运行时约 26 MB，超过 Cloudflare Pages 25 MiB 的单文件上限。这里把它切成
 * 不超过 20 MiB 的分片输出到 assets/ort-<哈希>/，并通过虚拟模块 `virtual:ort-runtime`
 * 向推理 Worker 提供分片清单（路径、大小、SHA-256）和胶水脚本路径。Worker 下载拼接后
 * 通过 `ort.env.wasm.wasmBinary` 与 `ort.env.wasm.wasmPaths.mjs` 交给 ONNX Runtime。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Plugin } from 'vite'

export const ORT_WASM = 'ort-wasm-simd-threaded.asyncify.wasm'
export const ORT_GLUE = 'ort-wasm-simd-threaded.asyncify.mjs'
const VIRTUAL_ID = 'virtual:ort-runtime'
const RESOLVED_ID = '\0' + VIRTUAL_ID
const PART_SIZE = 20 * 1024 * 1024

const require = createRequire(import.meta.url)
const wasmPath = require.resolve(`onnxruntime-web/${ORT_WASM}`)
const gluePath = require.resolve(`onnxruntime-web/${ORT_GLUE}`)

/** onnxruntime-web 中不内嵌运行时的 WebGPU 入口（运行时由 wasmBinary 提供）。 */
export const ortWebgpuEntry = join(dirname(wasmPath), 'ort.webgpu.min.mjs')

export function ortRuntime(): { main: Plugin; worker: Plugin } {
  const bytes = readFileSync(wasmPath)
  const glueBytes = readFileSync(gluePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const glueHash = createHash('sha256').update(glueBytes).digest('hex').slice(0, 8)
  const dir = `assets/ort-${sha256.slice(0, 8)}/`
  const count = Math.ceil(bytes.length / PART_SIZE)
  const parts = Array.from({ length: count }, (_, i) => ({
    fileName: dir + (count > 1 ? `${ORT_WASM}.${String(i).padStart(3, '0')}` : ORT_WASM),
    data: bytes.subarray(i * PART_SIZE, Math.min(bytes.length, (i + 1) * PART_SIZE)),
    contentType: 'application/octet-stream',
  }))
  const glueFileName = `${dir}ort-wasm-simd-threaded.asyncify-${glueHash}.js`
  const assets = [
    ...parts,
    { fileName: glueFileName, data: glueBytes, contentType: 'application/javascript; charset=utf-8' },
  ]
  const manifest = { files: parts.map((p) => p.fileName), glue: glueFileName, size: bytes.length, sha256 }

  const virtual: Plugin = {
    name: 'a2r-ort-runtime-manifest',
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined
    },
    load(id) {
      return id === RESOLVED_ID ? `export default ${JSON.stringify(manifest)}` : undefined
    },
  }

  const main: Plugin = {
    ...virtual,
    name: 'a2r-ort-runtime',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent(req.url?.split('?')[0] ?? '').replace(/^\//, '')
        const asset = assets.find((a) => a.fileName === path)
        if (!asset) return next()
        for (const [key, value] of Object.entries(server.config.server.headers ?? {})) {
          if (value !== undefined) res.setHeader(key, value)
        }
        res.setHeader('Content-Type', asset.contentType)
        res.setHeader('Content-Length', String(asset.data.length))
        res.end(asset.data)
      })
    },
    generateBundle() {
      for (const a of assets) this.emitFile({ type: 'asset', fileName: a.fileName, source: a.data })
    },
  }

  return { main, worker: virtual }
}
