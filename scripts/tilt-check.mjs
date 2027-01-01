/** 同一照明与接收面上的角色投影对照，使用生产引擎逐带导出。详见 docs/relighting/sun-fit.md。 */
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const { values } = parseArgs({ options: { webgl: { type: 'boolean' }, side: { type: 'boolean' }, out: { type: 'string' } } })
const output = path.resolve(values.out || 'node_modules/.cache/tilt-check.jpg')
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const server = await createServer({
  root, cacheDir: 'node_modules/.vite-tilt',
  server: { host: '127.0.0.1', port: 5363, hmr: false, watch: null },
  // 仅在本次测试的影子参数计算中替换竖直校正函数，生产代码不需要开关。
  plugins: [{
    name: 'tilt-control', enforce: 'pre',
    resolveId(id, importer) {
      if (id === './shadowMap' && importer?.endsWith('/src/fusion/shadow.ts')) return '\0tilt-control'
    },
    load(id) {
      if (id === '\0tilt-control') return `
        import { uprightCorners as upright } from '/src/fusion/shadowMap.ts'
        export * from '/src/fusion/shadowMap.ts'
        export function uprightCorners(points, ...args) {
          return globalThis.flatTest ? { points, tilt: 0 } : upright(points, ...args)
        }`
    },
  }],
})
let browser
try {
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({
    executablePath: process.env.BROWSER || undefined,
    args: process.platform === 'linux' ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan'] : [],
  })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.on('pageerror', console.error)
  await page.route('**/*', (r) => {
    const url = r.request().url()
    if (url === origin + '/tilt.html') return r.fulfill({
      contentType: 'text/html', body: '<!doctype html><canvas></canvas><input type=file>',
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' },
    })
    return url.startsWith(origin + '/') ? r.continue() : r.abort()
  })
  await page.goto(origin + '/tilt.html')
  await page.setInputFiles('input', path.join(root, 'docs/relighting/inputs/balance.webp'))
  const { url, results, backend } = await page.evaluate(render, { forceWebGL: !!values.webgl, azimuth: values.side ? -76 : -48 })
  console.log(backend, output)
  console.table(results)
  if (values.webgl && backend !== 'webgl2') throw Error('WebGL2 不可用')
  if (results.some(({ flat, upright }) => !(upright < 0.75 * flat && upright < 8))) throw Error('投影主轴偏离预期')
  await mkdir(path.dirname(output), { recursive: true })
  await writeFile(output, Buffer.from(url.split(',')[1], 'base64'))
} finally {
  await browser?.close()
  await server.close()
}

async function render({ forceWebGL, azimuth }) {
  const names = ['engine/Engine', 'app/engineSync', 'app/exporter', 'state/store', 'state/assets', 'state/ui', 'state/depth',
    'state/fusion', 'io/decode', 'lighting/model', 'fusion/placement', 'algo/camera', 'spatial/camera', 'depth/auxiliary']
  const api = Object.assign({}, ...await Promise.all(names.map((n) => import('/src/' + n + '.ts'))))
  const engine = await api.Engine.create(document.querySelector('canvas'), { forceWebGL, previewMaxEdge: 1200 })
  api.useDepth.getState().setSettings({ source: 'self', device: 'auto' })
  api.useUI.getState().setPane('fusion')
  const stop = api.startEngineSync(engine)
  const app = () => api.useApp.getState()
  const wait = () => api.waitForExport(new AbortController().signal)
  const width = 1024, height = 768, rad = Math.PI / 180
  const plate = new OffscreenCanvas(width, height), ctx = plate.getContext('2d', { willReadFrequently: true })
  ctx.fillStyle = 'rgb(210,208,201)'
  ctx.fillRect(0, 0, width, height)
  const file = new File([await plate.convertToBlob()], 'floor.png', { type: 'image/png' })
  for (const input of [file, document.querySelector('input').files[0]]) {
    const image = await api.decodeImage(input, engine.maxTextureSize)
    const asset = api.registerAsset(image.bitmap, input, image)
    if (input === file) app().setBackground(asset)
    else app().setCharacter(asset)
  }
  engine.setView({ panX: 0, panY: 0, zoom: 1 }, { width, height })
  await wait()
  const { character, background } = app().doc
  const raw = api.getDepthResult(background.id)
  if (!raw || !api.getDepthResult(character.id)) throw Error('未取得深度图，请检查本地模型与推理后端')
  const { bbox } = api.characterInfo(app().doc)
  const { u, v } = api.groundUV(app().doc, bbox)
  const scale = height * 0.57 / (character.height * (bbox.y1 - bbox.y0))
  app().setCharTransform({
    x: width * 0.35 - (u - 0.5) * character.width * scale,
    y: height * 0.72 - (v - 0.5) * character.height * scale,
    scale,
  })
  await wait()
  const base = app().doc
  const focal = width / (2 * Math.tan(31 * rad))
  const sheet = document.createElement('canvas')
  sheet.width = 1924
  sheet.height = 962
  const grid = sheet.getContext('2d')
  grid.fillStyle = 'white'
  grid.fillRect(0, 0, sheet.width, sheet.height)
  const results = []
  for (const [col, pitch] of [25, 42, 60].entries()) {
    const scene = { ...base.scene, pitch: -pitch * rad, roll: 0, yaw: 0, poseAuto: false, fovDeg: 62, fovAuto: false }
    const [, ny, nz] = api.cameraUp(scene)
    const d = structuredClone(raw)
    d.metricScale = { a: 0.48, b: 0, far: 200 }
    d.metricRange = { min: 2.08, max: 200 }
    d.sky.fill(0)
    d.coefHalf.fill(0)
    const normal = [128, Math.round(127.5 * (1 + ny)), Math.round(127.5 * (1 + nz)), 255]
    // 相机离地 3.15 m，朝下俯看一个无限平面。逆深度只随扫描行变化。
    const { width: w, height: h } = d.guideSize
    for (let i = 0; i < w * h; i++) {
      const y = (h / 2 - Math.floor(i / w) - 0.5) * width / (focal * w)
      d.depth[i] = Math.max(1 / 200, (nz - ny * y) / 3.15) / d.metricScale.a
      d.normal.set(normal, 4 * i)
    }
    d.auxHalf = api.packDepthAux(d.depth, d.sky)
    for (let i = 0; i < w * h; i++) d.coefHalf[4 * i + 3] = d.auxHalf[4 * i]
    api.setDepthResult(background.id, d)
    const direction = api.fromGround(scene, api.fromAngles(azimuth * rad, 43 * rad))
    const light = { ...api.newDirectionalLight(1.4), direction, softness: 0.08, enabled: true, color: [1, 0.96, 0.84] }
    const lighting = { ...base.lighting, ambient: 0.64, lights: [light] }
    const automation = { ...base.automation, receiveShadow: false, localLight: false }
    const capture = async (hideCharacter, cast) => {
      const fusion = structuredClone(base.fusion)
      Object.assign(fusion.influence, { hideCharacter, reflection: 0 })
      Object.assign(fusion.shadow, { cast, self: 0 })
      fusion.backgroundRelight.enabled = false
      app().update(() => ({ ...base, scene, lighting, fusion, automation }), false)
      await wait()
      await engine.renderExport({
        onBand: ({ pixels, y, height: rows }) => ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, rows), 0, y),
      })
      if (hideCharacter) return ctx.getImageData(0, 0, width, height).data
    }
    const stats = { pitch }
    for (const [row, mode] of ['flat', 'upright'].entries()) {
      window.flatTest = row === 0
      await capture(false, 1)
      grid.drawImage(plate, col * 642, row * 482, 640, 480)
      const shadow = await capture(true, 1), control = await capture(true, 0)
      // 把只因投影变暗的像素投回地面，计算二维协方差的第一主轴。
      let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0
      for (let i = 0; i < width * height; i++) {
        const j = 4 * i
        if (control[j] + control[j + 1] + control[j + 2] - shadow[j] - shadow[j + 1] - shadow[j + 2] <= 3 * 24) continue
        if (i % width === width - 1) throw Error('投影延伸出画面右侧')
        const ry = (height / 2 - Math.floor(i / width) - 0.5) / focal
        const z = 3.15 / (nz - ny * ry)
        const x = z * (i % width + 0.5 - width / 2) / focal, y = -z * (ny + nz * ry)
        n++
        sx += x
        sy += y
        xx += x * x
        yy += y * y
        xy += x * y
      }
      if (n < 1000) throw Error('未测到有效投影')
      const angle = Math.atan2(2 * (xy - sx * sy / n), xx - yy - (sx * sx - sy * sy) / n) / (2 * rad)
      stats[mode] = +Math.abs(angle + 90 + azimuth).toFixed(1)
    }
    results.push(stats)
  }
  stop()
  engine.dispose()
  return { url: sheet.toDataURL('image/jpeg', 0.94), results, backend: engine.capabilities.backend }
}
