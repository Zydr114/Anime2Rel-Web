/**
 * 全新物理米制 3D 视口渲染器：
 * - 相机位于世界原点 (0, 0, 0)，彻底清除 1.6 m 假地板与 DEPTH_SHIFT 硬编码；
 * - 背景按 MoGe-2 真实米制深度重建为 2.5D 表面网格；
 * - 立绘浮雕与 2D 物理身高误差为 0；
 * - 参考网格自动对齐立绘接地点真实高度 gridY；
 * - 内置点光源半衰光球（Bubble）、3D 灰球预览、原相机视锥与右下角 2D 实时合成画中画小预览！
 */
import * as THREE from 'three/webgpu'
import { abs, cameraPosition, dot, float, fract, fwidth, max, min, mix, normalize, normalWorld, positionGeometry, positionLocal, positionWorld, pow, screenUV, smoothstep, step, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl'
import { sceneDepth } from '@/algo/camera'
import type { Point, Size } from '@/algo/geometry'
import { shade } from '@/algo/shading'
import type { Vec3 } from '@/algo/sh'
import type { DepthResult } from '@/depth/protocol'
import type { BallPreview } from '@/lighting/preview'
import type { SceneLayout } from '@/scene3d/layout'
import { directionToCamera, directionToWorld, docToWorld, pipPreviewRect, type Projection } from '@/scene3d/space'
import { cameraFocal, type SceneSpatialDoc } from '@/spatial/camera'
import { DOME, type Backdrop } from './backdrop'
import { material } from './nodes'

export interface Scene3dInput {
  projection: Projection
  cameraView: boolean
  showPip: boolean
  layout: SceneLayout
  scene: SceneSpatialDoc
  size: Size
  depth: DepthResult | undefined
  ball: BallPreview | null
  selected: string | null
}

export interface Scene3dLayers {
  character: THREE.Texture
  characterDepth: THREE.Texture
  document: THREE.Texture
}

const VERTICES = 300
const JUMP = 0.25
const SKY = 0.5
const CHARACTER_VERTICES = 160
const CHARACTER_MARGIN = 0.1
const GRID_PULL = 0.96
const FRUSTUM_COLOR = new THREE.Color(0xc9a96e)
const PREVIEW_FRAME = new THREE.Color(0xc9a96e)
const BUBBLE_OPACITY = { base: 0.03, rim: 0.18, selected: 1.8, disabled: 0.35 }

class Bubble {
  readonly color = uniform(new THREE.Color())
  readonly strength = uniform(1)
  readonly center = uniform(new THREE.Vector3())
  readonly radius = uniform(1)
  readonly mesh: THREE.Mesh

  constructor(geometry: THREE.SphereGeometry) {
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
    const view = normalize(cameraPosition.sub(positionWorld))
    const rim = pow(float(1).sub(abs(dot(normalWorld, view))), 3)
    const fade = smoothstep(1.05, 1.6, cameraPosition.sub(this.center).length().div(this.radius))
    m.colorNode = this.color
    m.opacityNode = rim.mul(BUBBLE_OPACITY.rim).add(BUBBLE_OPACITY.base).mul(this.strength).mul(fade)
    this.mesh = new THREE.Mesh(geometry, m)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 1
  }
}

function grayTexture(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1)
  t.colorSpace = THREE.SRGBColorSpace
  t.needsUpdate = true
  return t
}

function backgroundGeometry(scene: SceneSpatialDoc, size: Size, depth: DepthResult, layout: SceneLayout): THREE.BufferGeometry {
  const { width: gw, height: gh } = depth.guideSize
  const STEP = Math.max(1, Math.round(Math.max(gw, gh) / VERTICES))
  const cols = Math.floor((gw - 1) / STEP) + 2
  const rows = Math.floor((gh - 1) / STEP) + 2
  const position = new Float32Array(cols * rows * 3)
  const uvs = new Float32Array(cols * rows * 2)
  const dist = new Float32Array(cols * rows)
  const sky = new Uint8Array(cols * rows)
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const x = Math.min(i * STEP, gw - 1)
      const y = Math.min(j * STEP, gh - 1)
      const k = j * cols + i
      const s = y * gw + x
      const p = { x: ((x + 0.5) * size.width) / gw, y: ((y + 0.5) * size.height) / gh }
      const z = sceneDepth(depth.depth[s], layout.scale)
      position.set(docToWorld(scene, size, p, z), k * 3)
      uvs[k * 2] = p.x / size.width
      uvs[k * 2 + 1] = p.y / size.height
      dist[k] = z
      sky[k] = depth.sky && depth.sky[s] > SKY ? 1 : 0
    }
  }
  const index: number[] = []
  const ok = (a: number, b: number, c: number) => {
    if (sky[a] || sky[b] || sky[c]) return false
    const lo = Math.min(dist[a], dist[b], dist[c])
    const hi = Math.max(dist[a], dist[b], dist[c])
    return hi <= lo * (1 + JUMP)
  }
  for (let j = 0; j + 1 < rows; j++) {
    for (let i = 0; i + 1 < cols; i++) {
      const a = j * cols + i
      const b = a + 1
      const c = a + cols
      const d = c + 1
      if (ok(a, c, b)) index.push(a, c, b)
      if (ok(b, c, d)) index.push(b, c, d)
    }
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(position, 3))
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1))
  g.computeBoundingSphere()
  return g
}

type DocRect = { x0: number; y0: number; x1: number; y1: number }

function characterRect(box: Point[], size: Size): DocRect {
  const xs = box.map((p) => p.x)
  const ys = box.map((p) => p.y)
  const mx = (Math.max(...xs) - Math.min(...xs)) * CHARACTER_MARGIN
  const my = (Math.max(...ys) - Math.min(...ys)) * CHARACTER_MARGIN
  return {
    x0: Math.max(0, Math.min(...xs) - mx),
    y0: Math.max(0, Math.min(...ys) - my),
    x1: Math.min(size.width, Math.max(...xs) + mx),
    y1: Math.min(size.height, Math.max(...ys) + my),
  }
}

function characterGeometry(scene: SceneSpatialDoc, size: Size, r: DocRect): THREE.BufferGeometry {
  const w = r.x1 - r.x0
  const h = r.y1 - r.y0
  const n = CHARACTER_VERTICES / Math.max(w, h, 1)
  const cols = Math.max(2, Math.round(w * n) + 1)
  const rows = Math.max(2, Math.round(h * n) + 1)
  const position = new Float32Array(cols * rows * 3)
  const uvs = new Float32Array(cols * rows * 2)
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i
      const p = { x: r.x0 + (w * i) / (cols - 1), y: r.y0 + (h * j) / (rows - 1) }
      position.set(docToWorld(scene, size, p, 1), k * 3)
      uvs[k * 2] = p.x / size.width
      uvs[k * 2 + 1] = p.y / size.height
    }
  }
  const index: number[] = []
  for (let j = 0; j + 1 < rows; j++) {
    for (let i = 0; i + 1 < cols; i++) {
      const a = j * cols + i
      index.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1)
    }
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(position, 3))
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1))
  return g
}

function skyTexture(depth: DepthResult): THREE.DataTexture {
  const { width, height } = depth.guideSize
  const data = new Uint8Array(width * height * 4)
  if (depth.sky) for (let i = 0; i < width * height; i++) data[i * 4] = Math.round(depth.sky[i] * 255)
  const t = new THREE.DataTexture(data, width, height)
  t.colorSpace = THREE.NoColorSpace
  t.flipY = false
  t.magFilter = t.minFilter = THREE.LinearFilter
  t.needsUpdate = true
  return t
}

export class Scene3D {
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera()
  private readonly target = new THREE.RenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType })
  private readonly blit: THREE.QuadMesh
  private readonly placeholders = [grayTexture(), grayTexture(), grayTexture()] as const
  private readonly backgroundMap = texture(this.placeholders[0])
  private readonly background: THREE.Mesh
  private backgroundKey = ''
  private readonly dome: THREE.Mesh
  private readonly domeUniforms = {
    right: uniform(new THREE.Vector3(1, 0, 0)),
    up: uniform(new THREE.Vector3(0, 1, 0)),
    back: uniform(new THREE.Vector3(0, 0, 1)),
    size: uniform(new THREE.Vector2(1, 1)),
    focal: uniform(1),
    low: uniform(new THREE.Color(...DOME.dark.low)),
    high: uniform(new THREE.Color(...DOME.dark.high)),
  }
  private readonly domeMap = texture(this.placeholders[1])
  private skyMap: THREE.DataTexture | null = null
  private readonly skyNode = texture(this.placeholders[2])
  private readonly grid: THREE.Mesh
  private readonly gridUniforms = { center: uniform(new THREE.Vector2()), radius: uniform(10), step: uniform(0.5) }
  private gridKey = ''
  private readonly frustum: THREE.LineSegments
  private frustumKey = ''
  private readonly character: THREE.Mesh
  private readonly characterUniforms = { scale: uniform(1), depthShift: uniform(0) }
  private characterKey = ''
  private readonly ball: THREE.Mesh<THREE.SphereGeometry>
  private readonly bubbleGeometry = new THREE.SphereGeometry(1, 40, 20)
  private readonly bubbles: Bubble[] = []
  private readonly previewUniforms = { viewport: uniform(new THREE.Vector2(1, 1)), rect: uniform(new THREE.Vector4(0, 0, 0, 0)) }

  constructor(layers: Scene3dLayers) {
    const bgMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide })
    bgMaterial.colorNode = this.backgroundMap.sample(uv())
    this.background = new THREE.Mesh(new THREE.BufferGeometry(), bgMaterial)
    this.background.frustumCulled = false
    this.scene.add(this.background)

    const d = this.domeUniforms
    const dir = normalize(positionWorld)
    const zc = dot(dir, d.back).negate()
    const px = vec2(d.size.x.mul(0.5).add(d.focal.mul(dot(dir, d.right)).div(zc)), d.size.y.mul(0.5).sub(d.focal.mul(dot(dir, d.up)).div(zc)))
    const q = px.div(d.size)
    const inside = step(0.001, zc).mul(step(0, q.x)).mul(step(q.x, 1)).mul(step(0, q.y)).mul(step(q.y, 1))
    const isSky = inside.mul(smoothstep(0.3, 0.7, this.skyNode.sample(q).r))
    const fallback = mix(d.low, d.high, smoothstep(-0.1, 0.6, dir.y))
    const domeMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false })
    domeMaterial.colorNode = mix(fallback, this.domeMap.sample(q).rgb, isSky)
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), domeMaterial)
    this.dome.renderOrder = -1
    this.dome.frustumCulled = false
    this.scene.add(this.dome)

    // 动态物理米制网格（香槟暖金色细线，自动贴合接地点 gridY）
    const gu = this.gridUniforms
    const w = vec2(positionGeometry.x, positionGeometry.z)
    const g = w.div(gu.step)
    const width = max(fwidth(g), vec2(1e-4))
    const line = vec2(abs(fract(g.sub(0.5)).sub(0.5))).div(width)
    const strength = float(1).sub(min(min(line.x, line.y), 1))
    const dense = float(1).sub(smoothstep(0.15, 0.4, max(width.x, width.y)))
    const fade = float(1).sub(smoothstep(gu.radius.mul(0.45), gu.radius, w.sub(gu.center).length()))
    const gridMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide })
    gridMaterial.positionNode = mix(cameraPosition, positionLocal, GRID_PULL)
    gridMaterial.colorNode = vec3(0.84, 0.75, 0.56)
    gridMaterial.opacityNode = strength.mul(dense).mul(fade).mul(0.36)
    this.grid = new THREE.Mesh(new THREE.BufferGeometry(), gridMaterial)
    this.grid.renderOrder = 1
    this.grid.frustumCulled = false
    this.scene.add(this.grid)

    const frustumMaterial = new THREE.LineBasicNodeMaterial({ color: FRUSTUM_COLOR, depthTest: false, transparent: true, opacity: 0.9 })
    this.frustum = new THREE.LineSegments(new THREE.BufferGeometry(), frustumMaterial)
    this.frustum.renderOrder = 2
    this.frustum.frustumCulled = false
    this.scene.add(this.frustum)

    const cu = this.characterUniforms
    const relief = texture(layers.characterDepth).sample(uv()).level(float(0)).r
    const characterMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, alphaToCoverage: true })
    characterMaterial.positionNode = positionGeometry.mul(cu.scale.div(max(relief.add(cu.depthShift), float(1e-3))))
    const color = texture(layers.character).sample(uv())
    characterMaterial.colorNode = color.rgb.div(max(color.a, 1e-4))
    characterMaterial.opacityNode = color.a
    this.character = new THREE.Mesh(new THREE.BufferGeometry(), characterMaterial)
    this.character.frustumCulled = false
    this.scene.add(this.character)

    // 3D 灰球
    const ballGeometry = new THREE.SphereGeometry(1, 48, 24)
    ballGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(ballGeometry.attributes.position.count * 3), 3))
    this.ball = new THREE.Mesh(ballGeometry, new THREE.MeshBasicNodeMaterial({ vertexColors: true }))
    this.ball.frustumCulled = false
    this.ball.visible = false
    this.scene.add(this.ball)

    // 右下角叠加 2D 最终合成小预览（PiP）+ 香槟金边框
    const pu = this.previewUniforms
    const view = texture(this.target.texture, screenUV)
    const screen = screenUV.mul(pu.viewport)
    const local = screen.sub(pu.rect.xy).div(max(pu.rect.zw, vec2(1)))
    const shown = step(1, pu.rect.z)
    const within = step(0, local.x).mul(step(local.x, 1)).mul(step(0, local.y)).mul(step(local.y, 1)).mul(shown)
    const outside = max(max(pu.rect.x.sub(screen.x), screen.x.sub(pu.rect.x.add(pu.rect.z))), max(pu.rect.y.sub(screen.y), screen.y.sub(pu.rect.y.add(pu.rect.w))))
    const frame = step(0, outside).mul(step(outside, 2)).mul(shown)
    const framed = mix(view.rgb, vec3(PREVIEW_FRAME.r, PREVIEW_FRAME.g, PREVIEW_FRAME.b), frame.mul(0.85))
    this.blit = new THREE.QuadMesh(material(vec4(mix(framed, texture(layers.document, local).rgb, within), 1)))
  }

  setBackground(map: THREE.Texture | null): void {
    this.backgroundMap.value = map ?? this.placeholders[0]
    this.domeMap.value = map ?? this.placeholders[1]
  }

  update(input: Scene3dInput): void {
    const { scene, size, depth, layout, projection: p } = input
    const s = layout.scale
    const key = depth ? [scene.fovDeg, scene.pitch, scene.roll, size.width, size.height, s.a, s.b, s.far].join() : ''
    if (depth && (key !== this.backgroundKey || !this.skyMap)) {
      this.background.geometry.dispose()
      this.background.geometry = backgroundGeometry(scene, size, depth, layout)
      this.skyMap?.dispose()
      this.skyMap = skyTexture(depth)
      this.skyNode.value = this.skyMap
    }
    this.backgroundKey = key
    this.background.visible = !!depth

    const domeRadius = Math.max(layout.zMax * 2.5, layout.reference * 6, 12)
    const d = this.domeUniforms
    d.right.value.set(...directionToWorld(scene, [1, 0, 0]))
    d.up.value.set(...directionToWorld(scene, [0, 1, 0]))
    d.back.value.set(...directionToWorld(scene, [0, 0, 1]))
    d.size.value.set(size.width, size.height)
    d.focal.value = cameraFocal(scene, size)
    this.dome.scale.setScalar(domeRadius)

    const g = this.gridUniforms
    const [cx, , cz] = layout.target
    const radius = Math.max(layout.reference * 2.8, layout.zMax * 1.1, 3)
    const stepM = layout.reference < 2.2 ? 0.25 : layout.reference < 6 ? 0.5 : 1.0
    g.center.value.set(cx, cz)
    g.radius.value = radius
    g.step.value = stepM
    const gy = layout.gridY
    const gridKey = [cx.toFixed(3), gy.toFixed(3), cz.toFixed(3), radius.toFixed(2)].join()
    if (gridKey !== this.gridKey) {
      this.gridKey = gridKey
      this.grid.geometry.dispose()
      this.grid.geometry = new THREE.BufferGeometry()
        .setAttribute(
          'position',
          new THREE.Float32BufferAttribute([cx - radius, gy, cz - radius, cx + radius, gy, cz - radius, cx + radius, gy, cz + radius, cx - radius, gy, cz + radius], 3),
        )
        .setIndex([0, 2, 1, 0, 3, 2])
    }

    const ch = layout.character
    this.character.visible = !!ch
    if (ch) {
      const rect = characterRect(ch.box, size)
      const cKey = [scene.fovDeg, scene.pitch, scene.roll, size.width, size.height, rect.x0, rect.y0, rect.x1, rect.y1].join()
      if (cKey !== this.characterKey) {
        this.character.geometry.dispose()
        this.character.geometry = characterGeometry(scene, size, rect)
        this.characterKey = cKey
      }
      this.characterUniforms.depthShift.value = layout.depthShift
      this.characterUniforms.scale.value = ch.depthMeters * (ch.plane + layout.depthShift)
    }

    // 3D 灰球
    const ball = input.ball
    this.ball.visible = !!ball
    if (ball) {
      this.ball.position.set(...layout.ball.center)
      this.ball.scale.setScalar(layout.ball.radius)
      const normals = this.ball.geometry.attributes.normal
      const colors = this.ball.geometry.attributes.color as THREE.BufferAttribute
      for (let i = 0; i < normals.count; i++) {
        const c = shade(directionToCamera(scene, [normals.getX(i), normals.getY(i), normals.getZ(i)]), ball.ambient, ball.lights)
        colors.setXYZ(i, c[0], c[1], c[2])
      }
      colors.needsUpdate = true
    }

    // 空间光源（点光源 / 聚光灯 / 矩形面光源）衰减范围光球
    const lamps = layout.lights.filter((l) => l.type === 'point' || l.type === 'spot' || l.type === 'area')
    while (this.bubbles.length < lamps.length) {
      const b = new Bubble(this.bubbleGeometry)
      this.bubbles.push(b)
      this.scene.add(b.mesh)
    }
    this.bubbles.forEach((b, i) => {
      const l = lamps[i]
      b.mesh.visible = !!l
      if (!l) return
      b.mesh.position.set(...l.position)
      b.mesh.scale.setScalar(l.radius)
      b.center.value.set(...l.position)
      b.radius.value = l.radius
      b.color.value.setRGB(...l.color)
      b.strength.value = (l.id === input.selected ? BUBBLE_OPACITY.selected : 1) * (l.enabled ? 1 : BUBBLE_OPACITY.disabled)
    })

    // 右下角 2D 合成小预览
    const r = pipPreviewRect(p.viewport, size, input.showPip && !input.cameraView)
    this.previewUniforms.viewport.value.set(p.viewport.width, p.viewport.height)
    this.previewUniforms.rect.value.set(r.x, r.y, r.width, r.height)

    // 原相机视锥
    this.frustum.visible = !input.cameraView
    const frustumKey = [scene.fovDeg, scene.pitch, scene.roll, size.width, size.height, layout.reference.toFixed(2)].join()
    if (!input.cameraView && frustumKey !== this.frustumKey) {
      this.frustumKey = frustumKey
      const reach = Math.max(0.15, layout.reference * 0.25)
      const corners = [
        { x: 0, y: 0 },
        { x: size.width, y: 0 },
        { x: size.width, y: size.height },
        { x: 0, y: size.height },
      ].map((c) => docToWorld(scene, size, c, reach))
      const origin: Vec3 = [0, 0, 0]
      const lines: number[] = []
      corners.forEach((c, i) => lines.push(...origin, ...c, ...c, ...corners[(i + 1) % 4]))
      this.frustum.geometry.dispose()
      this.frustum.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(lines, 3))
    }

    const cam = this.camera
    const { viewport, focal, principal } = p
    cam.fov = (2 * Math.atan(viewport.height / 2 / focal) * 180) / Math.PI
    cam.aspect = viewport.width / viewport.height
    cam.setViewOffset(viewport.width, viewport.height, viewport.width / 2 - principal.x, viewport.height / 2 - principal.y, viewport.width, viewport.height)
    cam.near = Math.max(0.01, Math.min(0.1, layout.zMin * 0.08))
    cam.far = domeRadius * 2.2
    cam.updateProjectionMatrix()
    cam.position.set(...p.position)
    cam.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3(...p.right), new THREE.Vector3(...p.up), new THREE.Vector3(...p.back)))
    cam.updateMatrixWorld()
  }

  setBackdrop(backdrop: Backdrop): void {
    this.domeUniforms.low.value.setRGB(...DOME[backdrop].low)
    this.domeUniforms.high.value.setRGB(...DOME[backdrop].high)
  }

  render(renderer: THREE.WebGPURenderer): void {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2())
    if (this.target.width !== size.x || this.target.height !== size.y) this.target.setSize(size.x, size.y)
    renderer.setRenderTarget(this.target)
    renderer.setClearColor(0x0c0b0a, 1)
    renderer.clear()
    renderer.render(this.scene, this.camera)
    renderer.setRenderTarget(null)
    this.blit.render(renderer)
  }

  dispose(): void {
    for (const object of [this.background, this.dome, this.grid, this.frustum, this.character, this.ball]) {
      object.geometry.dispose()
      ;(object.material as THREE.Material).dispose()
    }
    for (const b of this.bubbles) (b.mesh.material as THREE.Material).dispose()
    this.bubbleGeometry.dispose()
    this.skyMap?.dispose()
    for (const t of this.placeholders) t.dispose()
    this.target.dispose()
  }
}
