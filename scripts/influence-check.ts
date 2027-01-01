/** 浏览器 GPU 回归页。用解析场景验证生产投影 pass，无外部模型或图像。 */
import * as THREE from 'three/webgpu'
import { float, screenUV, texture, uniform, vec4 } from 'three/tsl'
import { rowStride, unpackRows } from '@/algo/readback'
import { packDepthAux } from '@/depth/auxiliary'
import { detectCapabilities } from '@/engine/capabilities'
import { createCharacterMips } from '@/engine/characterMips'
import { applyInfluenceParams } from '@/engine/influence'
import { createTileMapping, material, type Vec4Node } from '@/engine/nodes'
import { createPlacement } from '@/engine/passes'
import { createShadowPass, createShadowUniforms } from '@/engine/shadow'
import { createShadowMapUniforms } from '@/engine/shadowMap'
import { detectFootContacts } from '@/fusion/contacts'
import { figurePatches, influenceParams, reflectedSoles } from '@/fusion/influence'
import { createInitialDoc } from '@/state/store'

const side = 512
const size = 128
const focus = 320
const z = 4
const floorY = -0.6
const ground = side / 2 - floorY * focus / z
const gray = 56
const up = new THREE.Vector3(0, 1, 0)
const incline = new THREE.Vector3(-0.065, 1, 0.12).normalize()
const anchor = new THREE.Vector3(0, floorY, -z)
const status = document.querySelector<HTMLParagraphElement>('#status')!
const tile = createTileMapping()
const placement = createPlacement(tile)
const u = createShadowUniforms()
const map = createShadowMapUniforms()

function layer(data: Uint8Array | Uint16Array, n: number, mip = false, height = n) {
  const t = new THREE.DataTexture(data, n, height, THREE.RGBAFormat, data instanceof Uint8Array ? THREE.UnsignedByteType : THREE.HalfFloatType)
  t.generateMipmaps = mip
  t.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter
  t.magFilter = THREE.LinearFilter
  t.needsUpdate = true
  return t
}

// 相机看向 -z。主体在 z=-4，墙在 z=-4.31。可在左侧光路中间插入竖直隔板。
function geometry(barrier: boolean, n = up) {
  const depth = new Float32Array(side * side)
  const normal = new Uint8Array(depth.length * 4)
  const encoded = [...n.toArray().map((v) => Math.round((v + 1) * 127.5)), 255]
  for (let i = 0; i < depth.length; i++) {
    const u = (i % side + 0.5 - side / 2) / focus
    const v = (side / 2 - (Math.floor(i / side) + 0.5)) / focus
    const denom = n.x * u + n.y * v - n.z
    const floor = denom < 0 ? n.dot(anchor) / denom : Infinity
    const wall = barrier && i % side < side / 2 ? 3.4 : 4.31
    depth[i] = 1 / Math.min(floor, wall)
    normal.set(floor < wall ? encoded : [128, 128, 255, 255], i * 4)
  }
  return { aux: layer(packDepthAux(depth, new Float32Array(depth.length)), side), normal: layer(normal, side) }
}

const room = geometry(false)
const blocked = geometry(true)
const slope = geometry(false, incline)
const panels = [[12, 16, 48, 128], [78, 0, 115, 115]]
const alpha = new Float32Array(size * size)
const colors = new Uint8Array(alpha.length * 4)
for (let i = 0; i < alpha.length; i++) {
  const x = i % size, y = Math.floor(i / size)
  if (panels.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1)) {
    alpha[i] = 1
    colors.set(x < size / 2 ? [220, 28, 15, 255] : [12, 22, 228, 255], i * 4)
  }
}
const plates = layer(colors, size, true)
// 脚尖在 y=128，右侧鞋跟在 y=126。刚性平面倒影会留出双倍的离地间隔。
const shoe = new Uint8Array(colors.length)
for (let x = 16; x < 40; x++) {
  for (let y = 12; y < size - Math.floor((x - 16) / 8); y++) shoe.set([220, 28, 15, 255], (y * size + x) * 4)
}
const footprint = detectFootContacts(shoe.filter((_, i) => i % 4 === 3), size, size, { x0: 0, y0: 0, x1: 1, y1: 1 })
const heel = layer(shoe, size, true)
const base = layer(Uint8Array.of(gray, gray, gray, 255), 1)
const empty = layer(new Uint8Array(4), 1)
const emptyDepth = layer(new Uint16Array(4), 1)
const aux = texture(room.aux, tile.uv).level(float(0))
const normal = texture(room.normal, tile.uv)
const source = texture(plates)
const pass = createShadowPass(u, placement, source, { aux, sky: aux.g, normal, color: texture(base, screenUV) }, { uniforms: map, texture: texture(empty) }, source)
// 生产材质输出有符号差值。加上已知底色后可以无歧义地用 RGBA8 统计增减量。
pass.fragmentNode = vec4((pass.fragmentNode as Vec4Node).rgb.add(gray / 255), 1)
const quad = new THREE.QuadMesh(pass)
const target = new THREE.RenderTarget(side, side, { depthBuffer: false })
const patches = figurePatches(alpha, size, size)
const doc = createInitialDoc()
const asset = (n: number) => ({ id: String(n), name: String(n), width: n, height: n, sourceWidth: n, sourceHeight: n, hasTransparency: true })
doc.background = asset(side)
doc.character = asset(size)
doc.charTransform = { x: side / 2, y: ground - size / 2, scale: 1, rotation: 0, flipX: false }
placement.uniforms.docSize.value.set(side, side)
placement.uniforms.charSize.value.set(size, size)
u.depthScale.value.set(1, 0, 0.01)
u.groundZ.value = z
u.focal.value = focus
u.influence.density.value = focus / z
map.height.value = size * z / focus

interface Options {
  x?: number
  diffuse?: number
  ao?: number
  mirror?: number
  rough?: number
  barrier?: boolean
  tilted?: boolean
  dark?: boolean
  visible?: boolean
  planeOnly?: boolean
  shoe?: 'flat' | 'fitted'
  tile?: number
}

function show(title: string, pixels: Uint8Array) {
  const figure = document.createElement('figure')
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = side
  const data = new ImageData(side, side)
  data.data.set(pixels)
  canvas.getContext('2d')!.putImageData(data, 0, 0)
  figure.textContent = title
  figure.append(canvas)
  document.querySelector('article')!.append(figure)
}

let failures = 0
function check(label: string, value: string, pass: boolean) {
  const row = document.querySelector('tbody')!.insertRow()
  row.dataset.pass = String(pass)
  row.insertCell().textContent = label
  row.insertCell().textContent = value
  row.insertCell().textContent = pass ? '通过' : '失败'
  if (!pass) failures++
}

/** 区域内各通道相对底色的总变化量，粗糙度检查则统计横向梯度能量。 */
function measure(image: Uint8Array, c: number, x0: number, x1: number, y0: number, y1: number, gradient = false) {
  let sum = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * side + x) * 4 + c
    sum += gradient ? (image[i] - image[i + 4]) ** 2 : image[i] - gray
  }
  return sum
}

function maxError(a: Uint8Array, b: Uint8Array) {
  return a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0)
}

/** 线性 UV 梯度降采样后仍应落在对应的归一化纹素中心。两种长宽顺序分别跨越水平、竖直分块。 */
async function checkMips(renderer: THREE.WebGPURenderer, gl: boolean) {
  const input = new THREE.RenderTarget(1, 1, {
    type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
  })
  const n = 64
  const output = new THREE.RenderTarget(n, n, { depthBuffer: false })
  const inputMaterial = material(vec4(screenUV, 0, 1))
  const source = new THREE.QuadMesh(inputMaterial)
  const lod = uniform(0)
  const reading = texture(input.texture, screenUV).level(lod)
  const outputMaterial = material(vec4(reading.rg, 0, 1))
  const read = new THREE.QuadMesh(outputMaterial)
  const mips = createCharacterMips(input)
  const error = async (source: THREE.Texture, w: number, h: number) => {
    reading.value = source
    let worst = 0
    for (const level of [1, 3, 6, 10]) {
      lod.value = level
      renderer.setRenderTarget(output)
      read.render(renderer)
      const data = await renderer.readRenderTargetPixelsAsync(output, 0, 0, n, n)
      const pixels = unpackRows(data as Uint8Array, n, n, 4, n * 4, gl)
      const expected = (x: number, size: number) => {
        const edge = 0.5 / Math.max(1, size >> level)
        return Math.round(255 * Math.max(edge, Math.min(1 - edge, (x + 0.5) / n)))
      }
      for (let i = 0; i < n * n; i++) {
        worst = Math.max(worst, Math.abs(pixels[i * 4] - expected(i % n, w)), Math.abs(pixels[i * 4 + 1] - expected(i / n | 0, h)))
      }
    }
    return worst
  }
  let worst = 0, guideError = 0
  try {
    for (const [w, h] of [[2071, 95], [95, 2071]]) {
      input.setSize(w, h)
      renderer.setRenderTarget(input)
      source.render(renderer)
      if (gl) mips.render(renderer)
      worst = Math.max(worst, await error(input.texture, w, h))
      const data = new Uint8Array(w * h * 4)
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = Math.round(255 * ((i % w) + 0.5) / w)
        data[i * 4 + 1] = Math.round(255 * ((i / w | 0) + 0.5) / h)
      }
      const guide = layer(data, w, true, h)
      try {
        if (gl) mips.render(renderer, guide)
        guideError = Math.max(guideError, await error(guide, w, h))
      } finally {
        guide.dispose()
      }
    }
    check('奇数尺寸立绘的多级 UV 梯度最大误差（8 位）', String(worst), worst <= 2)
    check('法线与边缘带纹理的多级 UV 梯度最大误差（8 位）', String(guideError), guideError <= 3)
  } finally {
    renderer.setRenderTarget(null)
    inputMaterial.dispose()
    outputMaterial.dispose()
    mips.dispose()
    output.dispose()
    input.dispose()
  }
}

/** 独立参考。将色板四角沿平面法线镜像，再正向投影虚像。GPU 则从地面逆向追踪反射线。 */
function mirrorIoU(image: Uint8Array, n: THREE.Vector3) {
  const project = (u: number, v: number) => {
    const q = new THREE.Vector3((u - size / 2) * z / focus, floorY + (size - v) * z / focus, -z)
    q.addScaledVector(n, -2 * (n.dot(q) - n.dot(anchor)))
    return [side / 2 - focus * q.x / q.z, side / 2 + focus * q.y / q.z]
  }
  const polygons = panels.map(([a, b, c, d]) => [project(a, b), project(c, b), project(c, d), project(a, d)])
  let hit = 0, union = 0
  for (let i = 0; i < side * side; i++) {
    const x = i % side + 0.5, y = Math.floor(i / side) + 0.5
    const correct = polygons.some((quad) => quad.every(([a, b], j) => {
      const [c, d] = quad[(j + 1) % quad.length]
      return (x - a) * (d - b) - (y - b) * (c - a) >= 0
    }))
    const actual = Math.abs(image[4 * i] - gray) > 8
    if (correct || actual) union++
    if (correct && actual) hit++
  }
  return hit / union
}

async function run() {
  const renderer = new THREE.WebGPURenderer({ forceWebGL: new URLSearchParams(location.search).has('gl') })
  await renderer.init()
  const caps = await detectCapabilities(renderer)
  const gl = caps.backend === 'webgl2'
  const draw = async (o: Options) => {
    const center = o.x ?? side / 2
    u.ground.value.set(center, ground)
    doc.charTransform.x = center
    placement.uniforms.charCenter.value.set(center, doc.charTransform.y)
    placement.uniforms.hasChar.value = o.visible ? 1 : 0
    doc.fusion.influence = { occlusion: o.ao ?? 0, bounce: o.diffuse ?? 0, reflection: o.mirror ?? 0, roughness: o.rough ?? 0, hideCharacter: !o.visible }
    source.value = o.shoe ? heel : plates
    const effects = influenceParams(doc, patches, z, focus, o.dark ? 0 : 0.72, 0)
    if (effects && o.shoe === 'fitted') {
      effects.soles = reflectedSoles(doc, footprint, { x: center, y: ground }, [0, 1, 0], { x: 1, y: 0 }, z, focus, map.height.value)
    }
    applyInfluenceParams(u.influence, effects, map.height.value)
    const shape = o.tilted ? slope : o.barrier ? blocked : room
    u.normal.value.copy(o.tilted ? incline : up)
    u.hasDepth.value = o.planeOnly ? 0 : 1
    u.along.value.set(0, 0, 1)
    u.castTint.value.setScalar(0.3)
    u.castStrength.value = o.planeOnly ? 1 : 0
    aux.value = o.planeOnly ? emptyDepth : shape.aux
    normal.value = shape.normal
    const width = o.tile !== undefined ? side / 2 : side
    tile.uniforms.scale.value.x = width / side
    tile.uniforms.offset.value.x = (o.tile ?? 0) / 2
    target.setSize(width, side)
    renderer.setRenderTarget(target)
    quad.render(renderer)
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, side)
    return unpackRows(pixels as Uint8Array, width, side, 4, rowStride(width, 4, 1, gl ? 1 : 256), gl)
  }
  try {
    await checkMips(renderer, gl)
    const mirror = await draw({ mirror: 1 })
    const tilted = await draw({ mirror: 1, tilted: true })
    const flatHeel = await draw({ mirror: 1, shoe: 'flat' })
    const fittedHeel = await draw({ mirror: 1, shoe: 'fitted' })
    const rough = await draw({ mirror: 1, rough: 0.65 })
    const obstructed = await draw({ mirror: 1, barrier: true })
    const ambient = await draw({ ao: 1 })
    const bounce = await draw({ diffuse: 1 })
    const offscreen = await draw({ diffuse: 1, x: -size / 2 })
    const empty = await draw({})
    const dark = await draw({ diffuse: 1, dark: true })
    const plane = await draw({ planeOnly: true })
    const all = { ao: 0.6, diffuse: 0.8, mirror: 1, rough: 0.25 }
    const full = await draw(all)
    const shown = await draw({ ...all, visible: true })
    const tiled = new Uint8Array(full.length)
    for (const tile of [0, 1]) {
      const part = await draw({ ...all, tile })
      for (let y = 0; y < side; y++) tiled.set(part.subarray(y * side * 2, (y + 1) * side * 2), (y * 2 + tile) * side * 2)
    }

    const iou = mirrorIoU(mirror, up), tiltedIoU = mirrorIoU(tilted, incline)
    check('无投影时镜面与理论轮廓的交并比', iou.toFixed(4), iou > 0.99)
    check('俯仰和侧倾后镜面与理论轮廓的交并比', tiltedIoU.toFixed(4), tiltedIoU > 0.95)
    const gap = (im: Uint8Array) => {
      const x = side / 2 - size / 2 + 36
      let y = ground - 2
      while (y < side && im[(y * side + x) * 4] <= gray + 8) y++
      return y - (ground - 2)
    }
    check('倾斜鞋底与倒影的间隔，拟合前后（像素）', gap(flatHeel) + ' → ' + gap(fittedHeel), gap(flatHeel) >= 3 && gap(fittedHeel) <= 1)
    const gradient = (im: Uint8Array) => measure(im, 0, 140, 365, 320, 450, true)
    const ratio = gradient(rough) / gradient(mirror)
    check('粗糙地面与光滑地面的边缘梯度能量比', ratio.toFixed(4), ratio < 0.65 && ratio > 0)
    const red = (im: Uint8Array) => measure(im, 0, 198, 248, 323, 410)
    const blue = (im: Uint8Array) => measure(im, 2, 265, 315, 323, 410)
    const left = red(obstructed) / red(mirror), right = blue(obstructed) / blue(mirror)
    check('隔板后的红色倒影与未遮挡蓝色倒影保留率', [left, right].map((x) => x.toFixed(3)).join(' / '), left < 0.15 && right > 0.98)
    const r = measure(bounce, 0, 195, 245, 206, 274) - measure(bounce, 2, 195, 245, 206, 274)
    const b = measure(bounce, 2, 264, 314, 206, 274) - measure(bounce, 0, 264, 314, 206, 274)
    check('墙上左区红减蓝、右区蓝减红的均值', [r, b].map((v) => (v / (50 * 68)).toFixed(2)).join(' / '), r > 1000 && b > 1000)
    const shade = measure(ambient, 0, 195, 314, 206, 340)
    check('环境遮蔽只减光，中心区域平均变化', (shade / (119 * 134)).toFixed(2), shade < -1000 && ambient.every((v, i) => i % 4 === 3 || v <= gray))
    const edge = measure(offscreen, 2, 0, 80, 190, 300)
    check('画外色板照亮近墙的蓝通道平均变化', (edge / (80 * 110)).toFixed(2), edge > 1000)
    check('零入射光时回光消失', String(maxError(empty, dark)), maxError(empty, dark) === 0)
    const planePixels = plane.reduce((count, value, i) => count + Number(i % 4 === 0 && value < gray - 4), 0)
    check('无深度时平面投影覆盖像素', String(planePixels), planePixels > 200)
    check('本体显隐不改变环境影响', String(maxError(full, shown)), maxError(full, shown) === 0)
    check('整图与左右分块最大差值', String(maxError(full, tiled)), maxError(full, tiled) <= 1)
    show('光滑地面', mirror)
    show('粗糙地面', rough)
    show('左侧插入隔板', obstructed)
    show('环境遮蔽', ambient)
    show('有色漫反射', bounce)
    show('合并结果', full)
    status.textContent = caps.backend + ' · ' + (failures ? failures + ' 项未通过' : '全部通过')
    status.dataset.state = failures ? 'failed' : 'passed'
  } finally {
    renderer.setRenderTarget(null)
    for (const t of [target, pass, room.aux, room.normal, blocked.aux, blocked.normal, slope.aux, slope.normal, plates, heel, base, empty, emptyDepth]) t.dispose()
    renderer.dispose()
  }
}

run().catch((e) => {
  status.dataset.state = 'failed'
  status.textContent = String(e)
  console.error(e)
})
