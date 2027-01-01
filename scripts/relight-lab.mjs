/**
 * 浏览器端视觉回归。用本地模型、应用的 store、Worker、Engine 和逐带导出路径。
 * 用法见 docs/relighting/README.md。playwright-core 仅供研发，不随应用发布。
 */
import { createRequire } from 'node:module'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import path from 'node:path'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const inputDir = path.join(root, 'docs/relighting/inputs')
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'node_modules/.cache/relight' },
    frames: { type: 'string' }, port: { type: 'string' }, tile: { type: 'string' },
    baseline: { type: 'boolean' }, webgl: { type: 'boolean' }, wasm: { type: 'boolean' },
    projects: { type: 'boolean' }, bench: { type: 'boolean' }, study: { type: 'boolean' },
    pairs: { type: 'string' }, control: { type: 'boolean' },
  },
})
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const out = path.resolve(args.out)
const scenes = {
  // 角色、脚底锚点 x/y 与立绘有效高度（相对背景），地面倒影只在光洁地面手动打开。
  court:   { actor: 'walk',    anchor: [0.51, 0.835, 0.58], project: 'sunset-char' },
  lane:    { actor: 'walk',    anchor: [0.45, 0.78, 0.48], project: 'sunset-char' },
  loft:    { actor: 'crouch',  anchor: [0.5, 0.81, 0.35], project: 'char' },
  corner:  { actor: 'walk',    anchor: [0.435, 0.87, 0.56], project: 'sunset-char' },
  bridge:  { actor: 'balance', anchor: [0.52, 0.766, 0.487], project: 'char', local: true },
  gallery: { actor: 'reach',   anchor: [0.49, 0.60, 0.31], project: 'echo', gloss: true },
  arcade:  { actor: 'reach',   anchor: [0.471, 0.735, 0.431], project: 'char' },
  rain:    { actor: 'umbrella', anchor: [0.563, 0.522, 0.416], project: 'sunset-char', gloss: true },
  tennis:  { actor: 'volley',  anchor: [0.63, 0.793, 0.411], project: 'char' },
}
// 画册里用到的单项对照。其余控制和该场景主序列保持一致。
const extras = {
  loft: ['tilt-15', 'beam-char', 'edge-char', 'off-echo', 'off-echo-solo', 'sunset-char-flat', 'sunset-echo-solo'],
  rain: ['char-bank-whole', 'char-bank', 'sunset-char-dry', 'sunset-echo-dry', 'sunset-char-flat'],
  bridge: ['tilt-15', 'tilt15-char', 'noon-char', 'west-echo'],
  gallery: ['char-dry', 'echo-dry', 'echo-solo', 'char-flat', 'noon-char'],
  court: ['noon-char', 'tilt6-char', 'tilt15-char', 'sunset-char-flat', 'sunset-echo-solo'],
  lane: ['noon-char', 'sunset-char-flat', 'tilt-15', 'west-echo'],
  corner: ['noon-char', 'west-echo', 'sunset-echo-solo', 'sunset-char-flat'],
  arcade: ['noon-char', 'off-echo'],
  tennis: ['west-echo', 'noon-char'],
}
const list = positionals.length ? positionals : args.pairs
  ? (await readdir(args.pairs)).filter((key) => /^\d{3}$/.test(key)).sort() : Object.keys(scenes)
if (!list.length) throw Error('没有可用的输入')
for (const key of list) {
  if (args.pairs ? !/^\d{3}$/.test(key) : !Object.hasOwn(scenes, key)) throw Error('未知场景 ' + key)
}
if (args.pairs && (args.projects || args.bench || args.frames)) throw Error('实拍对照只导出无角色、关闭太阳的照片')
if (args.control && !args.pairs) throw Error('请用 --pairs 指定实拍对照目录')
if (args.study && (args.frames || args.pairs || args.baseline)) throw Error('--study 要求当前版本的完整帧序列')
const frames = args.frames?.split(',') ?? (args.pairs ? ['off'] : args.baseline
  ? ['original', 'off', 'west', 'char', 'west-char']
  : ['original', 'off', 'noon', 'sunset', 'west', 'tilt6', 'tilt15', 'char', 'echo', 'off-char', 'sunset-char', 'sunset-echo', 'west-char'])
for (const f of frames) {
  if (!/^(original|off|noon|sunset|west|east|tilt-?\d+|char|echo|beam|edge)(-(char|echo|flat|dry|solo|empty|edge|beam|bank|whole))*$/.test(f)) {
    throw Error('帧名非法 ' + f)
  }
  if (args.baseline && /echo|sunset|noon|flat|dry|solo/.test(f)) throw Error('旧引擎没有相应控制 ' + f)
}
const tile = Number(args.tile) || undefined
if (args.tile && !(Number.isInteger(tile) && tile >= 256)) throw Error('分块尺寸最小 256')
const server = args.port ? null : await createServer({
  root, cacheDir: 'node_modules/.vite-relight',
  server: { host: '127.0.0.1', port: 5358, hmr: false, watch: null },
})
let browser
try {
  await server?.listen()
  const origin = 'http://127.0.0.1:' + (args.port || server.httpServer.address().port)
  browser = await chromium.launch({
    executablePath: process.env.BROWSER || undefined,
    args: process.platform === 'linux' ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan'] : [],
  })
  const page = await browser.newPage({ viewport: { width: 1500, height: 1020 }, serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' || /validation error|error while parsing|invalid shader|device lost/i.test(m.text())) {
      errors.push(m.text().slice(0, 1600))
    }
  })
  await page.route('**/*', (route) => {
    const url = route.request().url()
    if (url === origin + '/relight-lab.html') return route.fulfill({
      status: 200, contentType: 'text/html',
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' },
      body: '<!doctype html><title>Anime2Rel</title><canvas></canvas><input type=file multiple>',
    })
    if (!url.startsWith(origin + '/')) {
      errors.push('阻止非本地请求 ' + url)
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(origin + '/relight-lab.html')
  const capabilities = await page.evaluate(init, { ...args, tile })
  console.log(await browser.version(), capabilities)
  if (args.webgl && capabilities.backend !== 'webgl2') throw Error('WebGL2 不可用')
  for (const key of list) {
    const config = args.pairs ? {} : scenes[key]
    const dir = path.join(out, key)
    await mkdir(dir, { recursive: true })
    await page.setInputFiles('input', args.pairs
      ? [path.join(args.pairs, key, args.control ? 'target.jpg' : 'image.jpg')]
      : [key, config.actor].map((f) => path.join(inputDir, f + '.webp')))
    const { maps, ...meta } = await page.evaluate(prepare, { ...config, ...args })
    const save = (name, url) => writeFile(path.join(dir, name + '.png'), Buffer.from(url.split(',')[1], 'base64'))
    for (const [name, url] of Object.entries(maps)) await save(name, url)
    meta.browser = browser.version()
    meta.capabilities = capabilities
    meta.frames = {}
    const controls = ['echo-empty', 'sunset-echo-empty', 'west-echo-empty', 'off-echo-empty']
    for (const name of (args.study ? frames.concat(extras[key], controls) : frames)) {
      const { url, ...info } = await page.evaluate((f) => window.lab.frame(f), name)
      await save(name, url)
      meta.frames[name] = info
      if (errors.length) throw Error(errors.join('\n'))
    }
    if (args.bench && !args.baseline) meta.preview = await page.evaluate(benchmark)
    if (args.projects && !args.baseline) {
      await page.evaluate(async (f) => { await window.lab.frame(f, true) }, config.project)
      const download = page.waitForEvent('download')
      if (!await page.evaluate(() => window.lab.api.saveProjectFile())) throw Error('工程保存失败')
      const file = path.join(dir, key + '.a2r')
      await (await download).saveAs(file)
      await page.setInputFiles('input', file)
      const { url, ...check } = await page.evaluate(async () => {
        const { app, api, frame, wait } = window.lab
        app().resetDocument()
        if (!await api.openProjectFile(document.querySelector('input').files[0])) throw Error('工程重开失败')
        await wait()
        return frame(null)
      })
      meta.project = { name: config.project, ...check }
      if (check.max > 1) await save('reopened', url)
    }
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
    console.log(key, Math.round(meta.ms) + 'ms', meta.sun, meta.preview || '', meta.project || '')
    if (meta.project?.max > 1) throw Error(key + ' 重开像素偏差超过 1/255')
  }
  await page.evaluate(() => { window.lab.stop(); window.lab.engine.dispose() })
  if (errors.length) throw Error(errors.join('\n'))
} finally {
  await browser?.close()
  await server?.close()
}

// 以下在浏览器上下文运行。无需给生产页面暴露测试接口。
async function init({ webgl, wasm, baseline, tile }) {
  const modules = [
    'engine/Engine', 'app/engineSync', 'app/exporter', 'app/project', 'io/decode',
    'state/store', 'state/assets', 'state/ui', 'state/depth', 'state/lighting', 'state/fusion',
    'fusion/placement', 'lighting/model', 'algo/camera', 'spatial/camera',
  ]
  if (!baseline) modules.push('fusion/daylight', 'analysis/diagnostics')
  const api = Object.assign({}, ...await Promise.all(modules.map((m) => import('/src/' + m + '.ts'))))
  const engine = await api.Engine.create(document.querySelector('canvas'), {
    forceWebGL: !!webgl, previewMaxEdge: 1200, exportTile: tile,
  })
  api.useDepth.getState().setSettings({ source: 'self', device: wasm ? 'wasm' : 'auto' })
  api.useUI.getState().setPane('fusion')
  window.lab = {
    api, engine, stop: api.startEngineSync(engine), app: () => api.useApp.getState(),
    wait: () => api.waitForExport(new AbortController().signal),
  }
  return engine.capabilities
}

async function prepare({ anchor, gloss, baseline, pairs, local }) {
  const { api, engine, app, wait } = window.lab
  // 更换照片正常会保留用户设置。每组回归用新文档，避免沿用上个场景的材质和灯光。
  app().resetDocument()
  const assets = []
  for (const file of document.querySelector('input').files) {
    const input = await api.decodeImage(file, engine.maxTextureSize)
    assets.push(api.registerAsset(input.bitmap, file, input))
  }
  const [bg, ch] = assets
  app().setBackground(bg)
  if (ch) app().setCharacter(ch)
  const zoom = Math.min(1200 / bg.width, 900 / bg.height)
  engine.setView({ panX: 0, panY: 0, zoom }, { width: Math.round(bg.width * zoom), height: Math.round(bg.height * zoom) })
  await wait()
  const jobs = assets.map(({ id }) => api.useDepth.getState().jobs[id])
  const state = api.useLighting.getState().analyses[bg.id]
  if (state?.state !== 'done' || jobs.some((j) => j?.state !== 'done')) {
    throw Error('请检查本地深度模型、推理后端和分析任务 ' + JSON.stringify([jobs, state?.error]))
  }
  const analysis = state.result
  const { size, candidates, diffuse, report, ms, sunField: field } = analysis
  const bbox = ch && api.characterInfo(app().doc).bbox
  const ground = ch && api.groundUV(app().doc, bbox)
  const placement = ([x, y, h]) => {
    const scale = bg.height * h / (ch.height * (bbox.y1 - bbox.y0))
    return {
      x: bg.width * x - (ground.u - 0.5) * ch.width * scale,
      y: bg.height * y - (ground.v - 0.5) * ch.height * scale, scale,
    }
  }
  if (ch) app().setCharTransform(placement(anchor))
  if (local) app().patchScene({ localGroundNormal: true }, false)
  await wait()
  const base = app().doc
  const source = candidates.find((c) => c.type === 'directional')
  const rad = Math.PI / 180
  const maps = {}
  if (!baseline && !pairs) for (const type of ['visibility', 'confidence', 'occlusion', 'bounce', 'window', 'puddles']) {
    const view = api.sunDiagnostic(analysis, type)
    if (!view) continue
    const canvas = document.createElement('canvas')
    canvas.width = view.width
    canvas.height = view.height
    canvas.getContext('2d').putImageData(new ImageData(view.data, view.width, view.height), 0, 0)
    maps[type] = canvas.toDataURL()
  }
  const select = async (name) => {
    const kind = name.match(/^tilt-?\d+|^[^-]+/)[0]
    const tokens = [kind, ...name.slice(kind.length).split('-')]
    const hide = tokens.includes('echo')
    const figure = hide || tokens.includes('char')
    const side = kind === 'west' || kind === 'east'
    const lights = base.lighting.lights.map((lamp) => {
      if (lamp.type !== 'directional' || !lamp.enabled) return lamp
      if (kind === 'off') return { ...lamp, enabled: false }
      if (kind === 'sunset' || kind === 'noon') return { ...lamp, ...api.sunPatch(kind, lamp, source, base.scene) }
      if (side) return {
        ...lamp, direction: api.fromAngles((kind === 'west' ? 65 : -65) * rad, 13 * rad),
        color: [1, 0.47, 0.17], intensity: 0.82, softness: 0.1, kelvin: null,
      }
      if (kind.startsWith('tilt')) {
        const a = api.toAngles(lamp.direction)
        return { ...lamp, direction: api.fromAngles(a.azimuth + parseFloat(kind.slice(4)) * rad, a.elevation) }
      }
      return lamp
    })
    const fusion = structuredClone(base.fusion)
    Object.assign(fusion.backgroundRelight, { enabled: true, mode: 'replace', strength: 1, shadow: 0.9 })
    if (!baseline) {
      fusion.influence.hideCharacter = hide
      if (tokens.includes('whole')) fusion.backgroundRelight.puddles = false
      if (gloss) Object.assign(fusion.influence, { reflection: 1, roughness: 0.15 })
      if (tokens.includes('dry')) fusion.influence.reflection = 0
      if (tokens.includes('solo') || tokens.includes('empty')) {
        fusion.influence.occlusion = fusion.influence.bounce = fusion.influence.reflection = 0
      }
      // 保留立绘的对焦距离。直接移除立绘会触发重新对焦，污染环境影响的差分。
      if (tokens.includes('empty')) fusion.shadow.contact = fusion.shadow.cast = fusion.shadow.self = 0
      if (tokens.includes('flat')) fusion.relight.surfaceLight = 0
    }
    const charTransform = { ...base.charTransform }
    if (tokens.includes('beam')) Object.assign(charTransform, placement([0.24, 0.69, 0.5]))
    if (tokens.includes('edge')) Object.assign(charTransform, placement([0.37, 0.69, 0.5]))
    if (tokens.includes('bank')) Object.assign(charTransform, placement([0.39, 0.54, 0.407]))
    const lighting = { ...base.lighting, lights, ambient: side ? 0.66 : 1 }
    const automation = { ...base.automation, localLight: true, receiveShadow: true }
    app().update(() => ({ ...base, lighting, fusion, automation, character: figure ? ch : null, charTransform }), false)
    await wait()
    return lighting
  }
  let reference
  const frame = async (name, remember = false) => {
    const lighting = name && await select(name)
    const { width, height } = engine.exportSize()
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    const t = performance.now()
    await engine.renderExport({
      onBand: ({ pixels, y, height: rows }) => ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, rows), 0, y),
    })
    const duration = performance.now() - t
    if (remember || !name) {
      const data = ctx.getImageData(0, 0, width, height).data
      if (remember) {
        reference = data
        return
      }
      if (data.length !== reference.length) throw Error('工程重开尺寸发生变化')
      let max = 0, sum = 0
      for (let i = 0; i < data.length; i++) {
        if (i % 4 === 3) continue
        const diff = Math.abs(data[i] - reference[i])
        max = Math.max(max, diff)
        sum += diff
      }
      return { max, mae: sum / (width * height * 3), url: max > 1 ? canvas.toDataURL() : undefined }
    }
    const sun = lighting.lights.find((lamp) => lamp.type === 'directional' && lamp.enabled)
    const day = api.daylightFor?.(base.fusion.backgroundRelight, lighting, base.scene, analysis)
    return { ms: duration, direction: sun?.direction, daylight: day?.state, url: canvas.toDataURL() }
  }
  Object.assign(window.lab, { select, frame })
  const sun = field ? { coverage: field.coverage, stops: field.stops, surfaces: field.surfaces, posts: field.posts?.length } : null
  return { maps, size, sun, candidates, diffuse, report, ms, jobs, pose: base.scene, anchor, actor: ch?.name }
}

/** 强制等待提交的 GPU 工作完成，计事件处理到图像绘制的开销。排除显示器刷新等待。 */
async function benchmark() {
  const { engine, app, select, api, wait } = window.lab
  const pixel = new Uint8Array(4)
  const sync = async () => {
    engine.renderFrame()
    const backend = engine.renderer.backend
    if (backend.device) await backend.device.queue.onSubmittedWorkDone()
    else {
      // Chromium 的 WebGL 指令会经过浏览器的 GPU 进程。同步读回一个像素，
      // 避免只量到命令入队时间；该后端的测量包含这次读回的固定开销。
      const gl = backend.gl
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
      if (gl.getError() !== gl.NO_ERROR) throw Error('无法同步读回 WebGL 帧')
    }
  }
  const measure = async (mode) => {
    await select('sunset-char')
    const doc = app().doc
    const light = doc.lighting.lights.find((l) => l.type === 'directional' && l.enabled)
    if (!light) return null
    const angles = api.toAngles(light.direction)
    const samples = []
    app().beginGesture()
    try {
      for (let i = 0; i < 40; i++) {
        const d = Math.sin(i * 0.24)
        const t = performance.now()
        if (mode === 'sun') app().updateLight(light.id, { direction: api.fromAngles(angles.azimuth + d * 0.45, angles.elevation) }, false)
        else app().setCharTransform({ x: doc.charTransform.x + 75 * d }, false)
        await sync()
        if (i >= 8) samples.push(performance.now() - t)
      }
    } finally {
      app().endGesture()
      await wait()
    }
    samples.sort((a, b) => a - b)
    return { median: (samples[15] + samples[16]) / 2, p95: samples[30] }
  }
  return { sun: await measure('sun'), actor: await measure('actor') }
}
