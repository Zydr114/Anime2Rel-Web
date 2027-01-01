/** 照片可见表面从光源方向投影一次，背景、角色受光和角色的投影共用。 */
import * as THREE from 'three/webgpu'
import { abs, attribute, Discard, dot, float, Fn, If, instanceIndex, int, length, log2, Loop, max, min, positionGeometry, saturate, select, smoothstep, step, texture, uniform, uniformArray, varying, vec2, vec3, vec4 } from 'three/tsl'
import { BG_SHADOW_LIGHTS } from '@/fusion/bgRelight'
import { sampleLevel } from './dof'
import { atlasLayout, type LightPlan } from './lightAtlas'
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from './nodes'
import { buildSunSurface, DISTANT_LOSS, sunProjection, type SurfaceCamera, type SurfaceDepth } from './sunSurface'

const PCF_SAMPLES = 8
// 双抛物面在赤道附近重叠。保留外圈给重叠的三角形和滤波核。
const RADIUS = 0.88
const STRIDE = 5

export interface SunMapFrame extends SurfaceCamera, LightPlan {
  depth: SurfaceDepth
  maxEdge: number
  /** 场景的全局等比缩放。网格保留深度模型给出的原始单位。 */
  worldScale?: number
}

function samplingNodes(map: THREE.Texture) {
  const frames = Array.from({ length: BG_SHADOW_LIGHTS }, () => new THREE.Matrix4())
  const params = Array.from({ length: BG_SHADOW_LIGHTS * STRIDE }, () => new THREE.Vector4())
  return {
    map: texture(map),
    active: uniform(0),
    windows: uniform(0),
    windowBounds: uniform(new THREE.Vector4()),
    count: uniform(0, 'int'),
    receive: uniform(-1, 'int'),
    cast: uniform(new THREE.Vector2()),
    version: 0,
    frames, params,
    matrices: uniformArray(frames, 'mat4'),
    data: uniformArray(params, 'vec4'),
    disk: uniformArray(Array.from({ length: PCF_SAMPLES }, (_, i) => {
      const phi = i * Math.PI * (3 - Math.sqrt(5))
      const r = Math.sqrt((i + 0.5) / PCF_SAMPLES)
      return new THREE.Vector2(Math.cos(phi) * r, Math.sin(phi) * r)
    }), 'vec2'),
  }
}

export type SunMapSampling = ReturnType<typeof samplingNodes>
type Index = THREE.Node<'int'>

function slotNodes(u: SunMapSampling, slot: Index) {
  // 每灯五个 vec4，跨后端都能用同样的动态索引，不为第二、第三盏灯展开采样代码。
  // rect 为 UV 矩形，light 为位置或方向及类型，range 为横纵跨度、纵深和柔度。
  // 局部灯复用横跨度存等效发光半径。两轴的 w 分别为透视系数与分辨率。
  const v = (i: number) => u.data.element(slot.mul(int(STRIDE)).add(int(i))) as unknown as Vec4Node
  return {
    rect: v(0), light: v(1), range: v(2), axisU: v(3), axisV: v(4),
    matrix: u.matrices.element(slot) as unknown as THREE.Node<'mat4'>,
  }
}

export function createSunMap() {
  const target = new THREE.RenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: true,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  })
  const sampling = samplingNodes(target.texture)
  const mat = new THREE.NodeMaterial()
  mat.side = THREE.DoubleSide
  // 单次实例化绘制整张图集。pass.x 选灯，y = ±1 选局部灯的两个半球，方向光为 0。
  const instances = Array.from({ length: 2 * BG_SHADOW_LIGHTS }, () => new THREE.Vector2())
  const batch = uniformArray(instances, 'vec2')
  const unit = uniform(1)
  const pass = batch.element(instanceIndex) as unknown as Vec2Node
  const { rect, light, range, matrix } = slotNodes(sampling, int(pass.x))
  const position = positionGeometry.mul(unit)
  const c = matrix.mul(vec4(position, 1))
  const q = position.sub(light.xyz)
  const d = max(length(q), 1e-6)
  // p = q.xy / (|q| + |q.z|)，按半球分别压进灯位左右两半。把背面的点裁到远平面外。
  const r = q.z.div(d).mul(pass.y)
  const p = q.xy.div(d.mul(max(r.add(1), RADIUS))).mul(RADIUS)
  const z = select(r.lessThan(-0.115), float(2), d.div(range.z))
  const radial = vec4(p.x.add(pass.y).mul(0.25).add(0.5), p.y.mul(-0.5).add(0.5), z, 1)
  const local = select(light.w.greaterThan(0.5), radial, c)
  const uv = local.xy.mul(rect.zw).add(rect.xy.mul(local.w))
  mat.vertexNode = vec4(uv.x.mul(2).sub(local.w), local.w.sub(uv.y.mul(2)), local.z, local.w)
  const projected = varying(local)
  // 当光线近乎平行于表面，且法线与深度斜率不一致时，网格的轻微波动也会投出长条自影。
  // 只降低这些投影点的可信度，保留同样擦过地面但确实穿过立柱的阴影。
  const normal = attribute('sourceNormal', 'vec4')
  const ndl = abs(dot(normal.rgb.mul(2).sub(1), select(light.w.greaterThan(0.5), q.div(d), light.xyz)))
  const graze = smoothstep(0.22, 0.36, ndl)
  const risk = graze.oneMinus().mul(smoothstep(0.25, 0.75, normal.a))
  const uncertainty = attribute('uncertainty', 'float')
  const encoded = max(uncertainty, risk)
  mat.fragmentNode = Fn(() => {
    const sample = projected.xyz.div(projected.w)
    If(max(abs(sample.x.sub(0.5)), abs(sample.y.sub(0.5))).greaterThan(0.5).or(sample.z.lessThan(0)), () => { Discard() })
    // RG 是深度矩，B 是深度风险，A 是覆盖率。清屏为 0，可在 mip 上按 A 归一化。
    return vec4(sample.z, sample.z.mul(sample.z), varying(encoded), 1)
  })()
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const clearColor = new THREE.Color()
  let mesh: THREE.Mesh<THREE.InstancedBufferGeometry> | undefined
  let surface: ReturnType<typeof buildSunSurface> = null
  let source: SurfaceDepth | undefined
  let postField: SurfaceCamera['postField']
  let meshKey = ''
  let mapKey = ''

  function disable() {
    sampling.active.value = 0
    sampling.windows.value = 0
    sampling.count.value = 0
    sampling.receive.value = -1
  }

  function reset() {
    mesh?.geometry.dispose()
    mesh = undefined
    surface = null
    source = undefined
    postField = undefined
    meshKey = mapKey = ''
    disable()
  }

  function render(renderer: THREE.WebGPURenderer, frame: SunMapFrame | null) {
    disable()
    if (!frame || !frame.lights.length || frame.lights.length > BG_SHADOW_LIGHTS) return
    const { depth, scale, document, focal, lights } = frame
    const units = frame.worldScale ?? 1
    if (!Number.isFinite(units) || units <= 0 || !Number.isFinite(focal)) return
    if (lights.some((l) => !l.vector.every(Number.isFinite) || (!l.local && Math.hypot(...l.vector) < 1e-6))) return
    const layout = atlasLayout(lights, frame.maxEdge)
    if (layout.width < 2 || layout.height < 2) return
    const key = JSON.stringify([scale, document.width, document.height, focal])
    if (source !== depth || postField !== frame.postField || meshKey !== key) {
      reset()
      source = depth
      postField = frame.postField
      meshKey = key
      surface = buildSunSurface(depth, frame)
      if (surface) {
        const geometry = new THREE.InstancedBufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(surface.position, 3))
        geometry.setAttribute('uncertainty', new THREE.BufferAttribute(surface.uncertainty, 1))
        geometry.setAttribute('sourceNormal', new THREE.BufferAttribute(surface.sourceNormal, 4, true))
        geometry.setIndex(new THREE.BufferAttribute(surface.index, 1))
        mesh = new THREE.Mesh(geometry, mat)
        mesh.frustumCulled = false
      } else target.setSize(1, 1)
    }
    if (!surface || !mesh) return
    // 等比变换只需更新采样坐标。柔度和面光半径只改变滤波核，也不必重绘。
    const next = JSON.stringify([layout.width, lights.map((l) => l.local ? l.vector.map((x) => x / units) : [...l.vector, 0])])
    const update = mapKey !== next || units !== unit.value
    unit.value = units
    let count = 0
    for (let i = 0; i < lights.length; i++) {
      const { local, vector, softness, radius } = lights[i]
      const box = layout.slots[i]
      const j = i * STRIDE
      const p = sampling.params
      if (!update) {
        p[j + 2].setW(softness)
        if (local) p[j + 2].setX(radius ?? 0)
        continue
      }
      p[j].set(0, box.y, box.width, box.height)
      p[j + 1].set(...vector, Number(local))
      if (local) {
        const dist = Math.hypot(...vector) + surface.far * Math.hypot(1, surface.halfX, surface.halfY) * units
        sampling.frames[i].identity()
        p[j + 2].set(radius ?? 0, 1, dist, softness)
        p[j + 3].set(1, 0, 0, 0)
        p[j + 4].set(0, 1, 0, box.size)
        instances[count++].set(i, -1)
        instances[count++].set(i, 1)
      } else {
        const projection = sunProjection(vector, surface)
        sampling.frames[i].copy(projection.matrix).scale(new THREE.Vector3().setScalar(1 / units))
        p[j + 2].set(...projection.range, 0).multiplyScalar(units).setW(softness)
        p[j + 3].set(...projection.u.toArray(), projection.warp / units)
        p[j + 4].set(...projection.v.toArray(), box.size)
        instances[count++].set(i, 0)
      }
    }
    if (mapKey !== next) {
      mesh.geometry.instanceCount = count
      target.setSize(layout.width, layout.height)
      mapKey = ''
      const alpha = renderer.getClearAlpha()
      const previous = renderer.getRenderTarget()
      renderer.getClearColor(clearColor)
      try {
        renderer.setClearColor(0, 0)
        renderer.setRenderTarget(target)
        renderer.render(mesh, camera)
        sampling.version++
        mapKey = next
      } finally {
        renderer.setRenderTarget(previous)
        renderer.setClearColor(clearColor, alpha)
      }
    }
    sampling.active.value = 1
    sampling.windows.value = depth.windows?.confidence ?? 0
    if (depth.windows) sampling.windowBounds.value.set(...depth.windows.bounds)
    sampling.count.value = frame.background
    sampling.receive.value = frame.receiver
  }
  return {
    sampling, render,
    clear() {
      reset()
      target.setSize(1, 1)
    },
    dispose() {
      reset()
      target.dispose()
      mat.dispose()
    },
  }
}

/** 立绘不在这张网格内，无需做接收平面校正，直接传入 null 法线。 */
export function sampleSunMap(u: SunMapSampling, slot: Index, point: Vec3Node, normal: Vec3Node | null, softness?: FloatNode) {
  const { rect, light, range, axisU, axisV, matrix } = slotNodes(u, slot)
  const size = axisV.w
  const radial = light.w.greaterThan(0.5)
  const rel = point.sub(light.xyz)
  const d = max(length(rel), 1e-5).toVar()
  const dir = rel.div(d).toVar()
  const incoming = select(radial, dir.negate(), light.xyz)
  const cosine = normal ? dot(normal, incoming) : float(1)
  const occ = float(0).toVar()
  const gap = float(0).toVar()
  If(cosine.greaterThan(0.015), () => {
    const ndl = max(cosine, 0.08).toVar()
    const c = matrix.mul(vec4(point, 1))
    const w = select(radial, float(1), max(c.w, 1e-5)).toVar()
    const side = step(0, dir.z).mul(2).sub(1)
    const den = abs(dir.z).add(1)
    const p = dir.xy.div(den)
    const uv = vec2(side.mul(0.25).add(0.5), 0.5).add(p.mul(vec2(RADIUS * 0.25, -RADIUS * 0.5)))
    const q = select(radial, vec3(uv, d.div(range.z)), c.xyz.div(w)).toVar()
    // 采样偏移对应的接收平面深度变化。方向光使用透视投影基向量，局部灯用逆抛物映射的导数。
    const sunSlope = normal ? vec2(dot(normal, axisU.xyz), dot(normal, axisV.xyz.add(point.mul(axisU.w)))).mul(range.xy) : vec2(0)
    const lampSlope = normal ? normal.xy.sub(p.mul(normal.z.mul(side).sub(ndl))).mul(den).mul(d).mul(vec2(4 / RADIUS, -2 / RADIUS)) : vec2(0)
    const slope = select(radial, lampSlope, sunSlope).div(ndl).toVar()
    const texel = w.mul(max(range.x, range.y)).div(size)
    const pixel = float(2 / RADIUS).div(size)
    const sunBias = point.z.negate().mul(0.003).add(texel.mul(0.53).div(ndl))
    const lampBias = point.z.negate().mul(0.0025).add(den.mul(pixel).mul(d).mul(0.44).div(max(ndl, 0.12)))
    const bias = select(radial, lampBias, sunBias).toVar()
    const guard = smoothstep(0.2, 0.35, cosine).oneMinus().toVar()
    const sample = (offset: Vec2Node, lod: FloatNode | number) => {
      const xy = q.xy.add(offset)
      const tex = sampleLevel(u.map, xy.mul(rect.zw).add(rect.xy), lod)
      const coverage = max(tex.a, 1e-5)
      const mean = tex.r.div(coverage)
      const shift = dot(slope, offset)
      const diff = q.z.sub(mean).mul(range.z).add(shift).mul(w)
      // 只在有明显混层的滤波足迹上衰减，免得半浮点舍入导致单层遮挡物漏光。
      const variance = max(0, tex.g.div(coverage).sub(mean.mul(mean).mul(1.001)))
      const dist = diff.div(range.z).div(w)
      const mixed = saturate(variance.div(max(1e-7, variance.add(dist.mul(dist)))))
      const distant = smoothstep(point.z.mul(-0.02), point.z.mul(-0.2), diff)
      const opacity = max(0, tex.a.sub(tex.b.mul(max(distant.mul(DISTANT_LOSS), guard))))
      const inside = step(max(abs(xy.x.sub(0.5)), abs(xy.y.sub(0.5))), 0.5)
      const shadow = smoothstep(bias, bias.mul(2.2), diff).mul(opacity).mul(float(1).sub(mixed.mul(0.72))).mul(inside)
      return { shadow, gap: diff.mul(shadow) }
    }
    // 用中心粗采样估计遮挡物距离，远离接触处再放大圆盘采样半径。
    const center = sample(vec2(0), select(radial, float(1.85), float(2.5)))
    gap.assign(max(center.gap, 0))
    const s = softness ?? range.w
    const penumbra = gap.mul(s.mul(s).mul(0.077).add(0.014))
    const sunRadius = penumbra.div(w).div(max(range.xy, vec2(1e-5))).add(float(0.85).div(size))
    const angle = s.mul(s).mul(0.065).add(0.009).add(min(0.15, range.x.div(d)))
    const lampRadius = min(0.055, gap.div(max(d.sub(gap), d.mul(0.2))).mul(angle).div(den)).add(pixel.mul(0.72)).mul(vec2(RADIUS * 0.25, RADIUS * 0.5))
    const radius = select(radial, lampRadius, sunRadius).toVar()
    const lod = log2(max(select(radial, radius.y.mul(0.66), radius.x.mul(0.72)).mul(size), 1)).toVar()
    Loop(PCF_SAMPLES, ({ i }) => {
      const offset = u.disk.element(i) as unknown as Vec2Node
      occ.addAssign(sample(offset.mul(radius), lod).shadow)
    })
    occ.mulAssign(step(0, q.z).mul(step(q.z, 1)))
    occ.mulAssign(smoothstep(0.015, 0.08, cosine))
  })
  return { occlusion: occ.div(PCF_SAMPLES), distance: gap }
}

/**
 * 显著偏远的亮面可能是窗外景物。它不应像室内幕墙那样接收近处的几何投影。
 * 仍使用原片的局部亮度与法线，保留暗框、立柱和相邻表面的受影。
 */
export function distantReceiver(u: SunMapSampling, uv: Vec2Node, depthRatio: FloatNode, normal: Vec3Node, base: Vec3Node, luma: FloatNode) {
  const front = smoothstep(0.55, 0.89, normal.z).mul(smoothstep(0.66, 0.88, depthRatio))
  const neutral = smoothstep(0.62, 1.02, base.b.div(max(base.r, 0.01))).mul(0.36).add(0.64)
  const bright = smoothstep(0.11, 0.36, luma)
  const distance = min(uv.sub(u.windowBounds.xy), u.windowBounds.zw.sub(uv))
  const frame = smoothstep(-0.05, -0.012, min(distance.x, distance.y))
  return u.windows.mul(frame).mul(front).mul(neutral).mul(bright).mul(0.98).oneMinus()
}

export function sampleSurfaceMap(u: SunMapSampling, point: Vec3Node, normal: Vec3Node) {
  const blocked = vec3(0).toVar()
  Loop(u.count, ({ i }) => {
    // 内层 PCF 的 TSL Loop 也命名为 i，进入内层前必须保存外层序号。
    const occ = sampleSunMap(u, i.toVar(), point, normal).occlusion
    const slot = step(abs(vec3(0, 1, 2).sub(float(i))), vec3(0.5))
    blocked.addAssign(slot.mul(occ))
  })
  return blocked
}
