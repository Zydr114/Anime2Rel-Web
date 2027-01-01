/** 浏览器开发页，使用真实 GPU 材质。只为解析几何生成测试深度，不调用推理模型。 */
import * as THREE from 'three/webgpu'
import { abs, Break, dot, float, Fn, fract, If, Loop, max, min, mix, normalize, pow, saturate, screenCoordinate, screenUV, smoothstep, step, texture, uniform, vec2, vec3, vec4 } from 'three/tsl'
import { fromAngles } from '@/algo/camera'
import { rowStride, unpackRows } from '@/algo/readback'
import type { Vec3 } from '@/algo/sh'
import type { SunPost } from '@/analysis/sunFit'
import { packDepthAux } from '@/depth/auxiliary'
import { detectCapabilities } from '@/engine/capabilities'
import { traceCharacterShadow, traceSceneShadow } from '@/engine/depthVisibility'
import { sampleLevel } from '@/engine/dof'
import { material } from '@/engine/nodes'
import { createSunMap, sampleSurfaceMap } from '@/engine/sunMap'
import { buildSunSurface } from '@/engine/sunSurface'

const width = 768
const height = 512
const focal = width * 0.8
const size = { width, height }
const length = width * height
const scale = { a: 1, b: 0, far: 100 }
const params = new URLSearchParams(location.search)
const receiver = params.has('receiver')
const rail = params.has('rail')
const noisy = rail && !params.has('clean')
const alternate = params.has('alternate')
const local = params.has('local')
// 沿一条与成像面平行的直线连续移动立绘，测试脚底到头顶各点，排除被前景挡住的位置。
const actor = { depth: 5.6, height: 1.8 }
const lights = rail && alternate
  ? [[-8, 6, 0.13], [25, 14, 0.20], [-31, 18, 0.12], [43, 25, 0.01], [54, 19, 0.08], [-18, 35, 0.09], [2, 49, 0.18]]
  : rail
    ? [[5, 15, 0.02], [-23, 12, 0.04], [37, 24, 0.08], [-48, 33, 0.13], [59, 16, 0.2], [-43, 10, 0.06], [24, 40, 0.15]]
    : alternate
      ? [[48, 22, 0.05], [-35, 26, 0.3], [70, 39, 0.05], [-99, 28, 0.24], [138, 16, 0.14], [-160, 8, 0.02], [165, 55, 0.35]]
      : [[65, 13, 0.1], [-65, 13, 0.1], [115, 18, 0.1], [-115, 18, 0.1], [90, 10, 0.1], [130, 50, 0.1], [-120, 10, 0.8]]
type Box = [Vec3, Vec3]
// 独立复测用斜视门架、悬挑板、低栏杆，远墙伸到视锥之外。沿用相同的分辨率和焦距。
const boxes: Box[] = alternate ? [
  [[-8, -1.5, -8.02], [8, 5, -8]],
  [[-1.4, -1.5, -5.8], [-1.19, 1.25, -5.5]],
  [[1.19, -1.5, -5.8], [1.4, 1.25, -5.5]],
  [[-1.4, 1.25, -6.2], [1.4, 1.55, -5.1]],
  [[1.58, 0.2, -5.7], [3.3, 0.35, -4.7]],
  [[-2.6, -1.5, -3.3], [-1.3, -0.25, -2.9]],
  [[-1.4, -0.86, -3.5], [1.34, -0.81, -3.4]],
  [[1.27, -1.5, -3.5], [1.34, -0.85, -3.4]],
] : [
  // 主测试场景。相机位于原点，地面 y = −1.5m。
  [[-4 / 0.8, -1.5, -8.02], [4 / 0.8, 4 * height / focal, -8]],
  [[-1.25, -1.5, -5.25], [-0.9, 1.6, -4.9]],
  [[0.75, -1.5, -6.55], [1.2, -0.3, -6.1]],
  [[0.55, -1.5, -4.06], [0.61, 0.4, -4]],
  [[-3.6, -1.5, -7.4], [-2.5, 1, -6]],
  [[-3.6, -1.5, -3.4], [-0.5, -0.5, -3]],
]

// 解析栏杆。仅提供四根粗柱和上梁作为已通过标定的输入，无细杆、下梁或原影线提示。
// 接收面与求交真值不加扰动。噪声模式在输入杆件深度上叠加确定性起伏与缺失行。
const posts: SunPost[] = []
if (rail) {
  boxes.splice(1)
  const z = -4.2, y = 0.25, r = 0.038
  for (const x of [-1.8, -0.65, 0.55, 1.75]) {
    boxes.push([[x - r, -1.5, z - r], [x + r, y + r, z + r]])
    posts.push({ base: [x, -1.5, z], tip: [x, y, z], radius: r, confidence: 1 })
  }
  for (const x of [-1.55, -1.29, -0.96, -0.37, -0.1, 0.24, 0.91, 1.39]) {
    boxes.push([[x - 0.014, -1.15, z - 0.014], [x + 0.014, y, z + 0.014]])
  }
  for (const h of [y, -1.15]) boxes.push([[-1.8, h - r, z - r], [1.75, h + r, z + r]])
  posts.push({ base: posts[0].tip, tip: posts[3].tip, radius: r, confidence: 1, kind: 'beam' })
}
const postField = rail ? {
  width, height, posts, gain: new Float32Array(), guide: new Float32Array(), projection: new Uint8Array(), direction: [0, 1, 0] as Vec3,
} : undefined

const yaw = (alternate ? (rail ? 8 : 12) : 0) * Math.PI / 180
if (rail && alternate) {
  // 斜视复测刻意扰动标定信息。柱脚和柱顶沿各自相机射线前后偏移，仍投到同一像素。
  for (const [i, post] of posts.entries()) {
    const k = i % 2 ? -1 : 1
    const camera = (v: Vec3) => rotate(v, -yaw).map((a) => a * (1 + k * 0.01)) as Vec3
    post.base = camera(post.base)
    post.tip = camera(post.tip)
    post.radius *= 1 - k * 0.1
  }
}
function rotate([x, y, z]: Vec3, angle: number): Vec3 {
  return [Math.cos(angle) * x + Math.sin(angle) * z, y, Math.cos(angle) * z - Math.sin(angle) * x]
}

function intersect(p: Vec3, d: Vec3, box: Box) {
  let near = -Infinity, far = Infinity, axis = 0
  for (let k = 0; k < 3; k++) {
    const a = (box[0][k] - p[k]) / (d[k] || 1e-12)
    const b = (box[1][k] - p[k]) / (d[k] || 1e-12)
    if (Math.min(a, b) > near) {
      near = Math.min(a, b)
      axis = k
    }
    far = Math.min(far, Math.max(a, b))
    if (near > far) return null
  }
  return near > 0 ? { near, axis } : null
}

function ray(i: number): Vec3 {
  return [(i % width + 0.5 - width / 2) / focal, (height / 2 - Math.floor(i / width) - 0.5) / focal, -1]
}

function fixture() {
  const depth = new Float32Array(length)
  const normal = new Uint8Array(length * 4)
  const sky = new Float32Array(length)
  const score = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    const d = rotate(ray(i), yaw)
    let z = d[1] < 0 ? -1.5 / d[1] : Infinity
    let axis = 1
    score[i] = 1
    for (let j = 0; j < boxes.length; j++) {
      const hit = intersect([0, 0, 0], d, boxes[j])
      if (hit && hit.near < z) {
        z = hit.near
        axis = hit.axis
        score[i] = Number(j === 0)
      }
    }
    depth[i] = 1 / z
    if (noisy && !score[i]) {
      const x = i % width, y = Math.floor(i / width)
      depth[i] *= (y + 3 * Math.floor(x / 37)) % 41 < 3 ? 0 : 1 + 0.036 * Math.sin(0.025 * x + 0.064 * y)
    }
    const n: Vec3 = [0, 0, 0]
    n[axis] = d[axis] < 0 ? 1 : -1
    normal.set([...rotate(n, -yaw).map((v) => Math.round(127.5 * (1 + v))), 255], 4 * i)
  }
  return { score, guideSize: size, depth, normal, sky, auxHalf: packDepthAux(depth, sky) }
}

const input = fixture()

/** 局部光绕地面上的定点转动。使用相同角度时，定点看见的方向与方向光相同。 */
function source(azimuth: number, elevation: number): Vec3 {
  const d = fromAngles(azimuth, elevation)
  return local ? [4 * d[0], 4 * d[1] - 1.5, 4 * d[2] - actor.depth] : d
}

function reference(light: Vec3) {
  const truth = new Uint8Array(length)
  const valid = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    if (noisy && !input.depth[i]) continue
    const z = receiver ? actor.depth : 1 / input.depth[i]
    const d = ray(i)
    const to = local ? light.map((v, k) => v - z * d[k]) as Vec3 : light
    const dist = local ? Math.hypot(...to) : Infinity
    const dir = local ? to.map((v) => v / dist) as Vec3 : to
    const ndl = dir.reduce((v, c, k) => v + (input.normal[i * 4 + k] / 127.5 - 1) * c, 0)
    if (receiver ? d[1] * z < -1.5 || d[1] * z > actor.height - 1.5 || z >= 1 / input.depth[i] : ndl <= 0.015) continue
    valid[i] = receiver ? 1 : input.score[i]
    const p = d.map((v, k) => v * z + dir[k] * 1e-4) as Vec3
    const worldPoint = rotate(p, yaw)
    const worldLight = rotate(dir, yaw)
    truth[i] = boxes.some((box) => {
      const hit = intersect(worldPoint, worldLight, box)
      return hit && hit.near < dist - 1e-4
    }) ? 255 : 0
  }
  return { truth, valid }
}

function compare({ truth, valid }: ReturnType<typeof reference>, actual: Uint8Array) {
  let samples = 0, positive = 0, intersection = 0, union = 0, error = 0
  for (let i = 0; i < length; i++) if (valid[i]) {
    samples++
    if (truth[i]) positive++
    if (actual[i] > 127 && truth[i]) intersection++
    if (actual[i] > 127 || truth[i]) union++
    error += Math.abs(actual[i] - truth[i]) / 255
  }
  return { samples, positive, intersection, union, iou: union ? intersection / union : null, mae: error / samples }
}

function layer(data: Uint8Array | Uint16Array, type: THREE.TextureDataType, mip = false) {
  const t = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, type)
  t.generateMipmaps = mip
  t.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter
  t.magFilter = THREE.LinearFilter
  t.needsUpdate = true
  return texture(t, screenUV).level(float(0))
}

const aux = layer(input.auxHalf, THREE.HalfFloatType, true)
const normal = layer(input.normal, THREE.UnsignedByteType)
const N = normalize(normal.rgb.mul(2).sub(1))
const Z = receiver ? float(actor.depth) : float(1).div(max(aux.r, 1 / scale.far))
const P = vec3(screenUV.sub(0.5).mul(vec2(width, -height)).div(focal), -1).mul(Z)
const lamp = uniform(new THREE.Vector3())
const L = local ? normalize(lamp.sub(P)) : lamp
const distance = local ? dot(lamp.sub(P), L) : float(1e6)
const softness = uniform(0.1)
const common = {
  point: P, direction: L, distance, softness, focal: float(focal),
  docSize: vec2(width, height), scale: vec3(scale.a, scale.b, 1 / scale.far), aux,
}
const map = createSunMap()
const random = fract(float(52.9829189).mul(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715)))))

/** fb07475 中背景分支的几何遮挡公式，只保留一个光源，投影强度和变化权重固定为 1。 */
function original() {
  const ndl = dot(N, L)
  const p = P.add(N.mul(max(Z.mul(0.008), 0.008).mul(float(1.5).sub(saturate(ndl)))))
  const limit = local ? min(distance, Z.mul(0.55)) : Z.mul(0.42)
  const reach = max(min(limit.mul(0.48), Z.mul(0.28)), 0.06)
  const thickness = Z.mul(0.22).clamp(0.12, 2.5)
  const slope = min(float(1).div(max(ndl, 0.18)), 3)
  const occ = float(0).toVar()
  Loop(16, ({ i }) => {
    const s = float(i).add(0.15).add(random.mul(0.85)).div(16)
    const q = p.add(L.mul(pow(s, 1.45).mul(reach)))
    const z = q.z.negate()
    const uv = q.xy.div(z).mul(vec2(focal / width, -focal / height)).add(0.5)
    const gap = z.sub(float(1).div(max(sampleLevel(aux, uv).r, 1 / scale.far)))
    const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1))
    const bias = max(z.mul(0.012), 0.012).mul(slope)
    const end = bias.mul(float(2.4).add(softness.mul(2.2)))
    const hit = smoothstep(bias, end, gap).mul(smoothstep(thickness.mul(0.55), thickness, gap).oneMinus())
    occ.assign(max(occ, hit.mul(inside).mul(float(1).sub(s.mul(0.45)))))
  })
  return occ.mul(mix(1, 0.68, softness))
}

/** fb07475 的静止立绘遮挡查询。比较的都是写入遮罩前的遮挡量，不包含立绘空间的后续滤波。 */
function originalReceiver(steps: number) {
  const bias = Math.max(actor.depth * 0.005, 0.006)
  const reach = min(distance.sub(bias), Math.min(actor.depth * 0.55, actor.height * 1.75))
  const thickness = max(bias * 4, abs(L.z).mul(reach.div(steps).mul(0.6)).add(Math.min(actor.depth * 0.16, actor.height * 0.3)))
  const occ = float(0).toVar()
  Loop(steps, ({ i }) => {
    const f = float(i).add(0.1).add(random.mul(0.8)).div(steps)
    const t = f.mul(f.mul(0.45).add(0.55))
    const q = P.add(L.mul(t.mul(reach.sub(bias)).add(bias)))
    const z = q.z.negate()
    const uv = q.xy.div(z).mul(vec2(focal / width, -focal / height)).add(0.5)
    const gap = z.sub(float(1).div(max(sampleLevel(aux, uv).r, 1 / scale.far)))
    const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1))
    const hit = smoothstep(bias, bias * 2.2, gap).mul(smoothstep(thickness.mul(0.48), thickness, gap).oneMinus())
    occ.assign(max(occ, hit.mul(inside).mul(t.mul(0.15).oneMinus())))
    If(occ.greaterThan(0.95), () => { Break() })
  })
  return occ.mul(step(bias, reach))
}

type Method = 'original' | 'projected' | 'sun' | 'mesh'
function shader(method: Method, gl: boolean) {
  const pass = Fn(() => {
    const occ = float(0).toVar()
    const ray = { ...common, sunMap: method === 'sun' || method === 'mesh' ? map.sampling : undefined }
    const valid = receiver
      ? P.y.greaterThanEqual(-1.5).and(P.y.lessThanEqual(actor.height - 1.5)).and(aux.r.lessThan(1 / actor.depth))
      : dot(N, L).greaterThan(0.015)
    If(valid, () => {
      if (receiver) {
        occ.assign(method === 'original' ? originalReceiver(gl ? 14 : 18) : traceCharacterShadow({
          ...ray, steps: float(24),
          reach: float(Math.min(actor.depth * 0.95, actor.height * 3.5)),
          thickness: float(Math.min(actor.depth * 0.16, actor.height * 0.48)),
        }).occlusion)
      } else if (method === 'sun' || method === 'mesh') occ.assign(sampleSurfaceMap(map.sampling, P.toVar(), N.toVar()).x)
      else occ.assign(method === 'original' ? original() : traceSceneShadow({ ...common, normal: N, pixel: screenCoordinate.xy }))
    })
    return vec4(occ, occ, occ, 1)
  })
  return new THREE.QuadMesh(material(pass()))
}

const status = document.querySelector('#status')!
const select = document.querySelector('select')!
const canvases = Array.from(document.querySelectorAll('canvas'))
const results: Uint8Array[][] = []

function display() {
  const record = results[select.selectedIndex]
  canvases.forEach((canvas, k) => {
    canvas.width = width
    canvas.height = height
    const image = new ImageData(width, height)
    for (let i = 0; i < length; i++) {
      const v = 255 - record[k][i]
      image.data.set([v, v, v, 255], i * 4)
    }
    canvas.getContext('2d')!.putImageData(image, 0, 0)
  })
}

async function run() {
  const renderer = new THREE.WebGPURenderer({ forceWebGL: params.has('gl') })
  const target = new THREE.RenderTarget(width, height, { depthBuffer: false })
  await renderer.init()
  const caps = await detectCapabilities(renderer)
  const gl = caps.backend === 'webgl2'
  if (receiver) {
    document.querySelector('#description')!.textContent = '黑色表示立绘受影。统计一张 1.8 m 高的立绘在轴深 5.6 m 处横向移动时，头顶到脚底可见部分的阴影交并比。'
    document.querySelectorAll('.baseline').forEach((element) => { element.textContent = `原版 ${gl ? 14 : 18} 步` })
  }
  if (alternate && !rail) document.querySelector('#description')!.append(' 斜视复测使用另一组光照方向和门架场景，相机偏航 12°。')
  if (local) {
    document.title = document.querySelector('h1')!.textContent = 'Anime2Rel · 局部光可见度验证'
    document.querySelector('#description')!.append(' 点光源在距地面基准点 4 m 的半球上移动。')
  }
  if (rail) {
    document.querySelector('#description')!.append(noisy ? ' 栏杆深度含 3.6% 起伏和缺行。' : ' 栏杆使用无噪声深度。')
    if (alternate) document.querySelector('#description')!.append(' 偏航 8°，标定轴深 ±1%，半径 ±10%。')
    document.querySelectorAll('.baseline').forEach((element) => { element.textContent = '透视步进' })
    document.querySelectorAll('.intermediate').forEach((element) => { element.textContent = '光源空间' })
    document.querySelectorAll('.current').forEach((element) => { element.textContent = '光源空间 + 梁柱' })
  }
  const methods: Method[] = rail ? ['projected', 'mesh', 'sun'] : ['original', 'projected', 'sun']
  const passes = methods.map((method) => shader(method, gl))
  const frame = { document: size, depth: input, focal, scale, maxEdge: caps.maxTextureSize }
  function draw(k: number, dir: Vec3, soft: number) {
    lamp.value.set(...dir)
    softness.value = soft
    if (methods[k] === 'sun' || methods[k] === 'mesh') map.render(renderer, {
      ...frame, postField: methods[k] === 'sun' ? postField : undefined, lights: [{ local, vector: dir, softness: soft }], background: 1, receiver: 0,
    })
    renderer.setRenderTarget(target)
    passes[k].render(renderer)
  }
  const read = () => renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)
  try {
    const stats = []
    for (const [az, el, soft] of lights) {
      const dir = source(az * Math.PI / 180, el * Math.PI / 180)
      const ref = reference(dir)
      const images = [ref.truth]
      const label = `${az}° / ${el}° / ${soft}`
      select.add(new Option(label))
      const row = document.querySelector('tbody')!.insertRow()
      row.insertCell().textContent = label
      for (let k = 0; k < methods.length; k++) {
        draw(k, dir, soft)
        const pixels = unpackRows(await read() as Uint8Array, width, height, 4, rowStride(width, 4, 1, gl ? 1 : 256), gl)
        const values = Uint8Array.from({ length }, (_, i) => pixels[4 * i])
        const score = compare(ref, values)
        images.push(values)
        const cell = row.insertCell()
        cell.textContent = score.iou === null ? '两者皆空' : `${(100 * score.iou).toFixed(1)}%`
        cell.title = `平均绝对误差 ${(100 * score.mae).toFixed(2)}%，共 ${score.samples} 个有效像素`
        stats.push({ label, method: methods[k], ...score })
      }
      results.push(images)
    }
    console.table(stats)
    const timings = []
    const frames = 120
    for (let k = 0; k < methods.length; k++) {
      if (rail) {
        // 切换两版代理网格会重建一次几何，先单独暖机。
        draw(k, source(0, 0.18), 0.1)
        await read()
      }
      const start = performance.now()
      for (let i = 0; i < frames; i++) draw(k, source(i * 0.034, 0.18), 0.1)
      await read()
      timings.push((performance.now() - start) / frames)
    }
    // 单独复测静态代理网格的 CPU 构建开销，避免它混入移动太阳时的分项计时。
    const start = performance.now()
    const mesh = buildSunSurface(input, { ...frame, postField })!
    const geometry = { ms: performance.now() - start, vertices: mesh.position.length / 3, triangles: mesh.index.length / 3 }
    console.log(JSON.stringify({ caps, receiver, alternate, local, rail, noisy, stats, timings, geometry }))
    select.addEventListener('change', display)
    select.disabled = false
    display()
    status.textContent = `${caps.backend} · ${caps.adapter} · 每帧平均耗时依次为 ${timings.map(v => v.toFixed(2)).join(' / ')} ms`
  } finally {
    for (const pass of passes) (pass.material as THREE.Material).dispose()
    map.dispose()
    aux.value.dispose()
    normal.value.dispose()
    target.dispose()
    renderer.dispose()
  }
}
run().catch((e) => {
  status.textContent = String(e)
  console.error(e)
})
