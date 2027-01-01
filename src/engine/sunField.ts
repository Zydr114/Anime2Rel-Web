/** 共享照片的日照场。使用整幅文档 UV，预览、缩略图及分块导出复用同一组纹理。 */
import * as THREE from 'three/webgpu'
import { abs, dot, exp2, float, If, log2, max, min, mix, pow, saturate, smoothstep, sqrt, texture, uniform, vec2, vec3 } from 'three/tsl'
import type { SunField } from '@/analysis/sunField'
import type { Puddles } from '@/analysis/puddles'
import { toHalfArray } from '@/algo/half'
import { resizeBilinear } from '@/algo/raster'
import type { SceneTransport } from '@/analysis/transport'
import type { PhotoSun } from '@/fusion/sun'
import { sampleLevel } from './dof'
import { motionUniforms, projectedSun } from './sunMotion'
import type { FloatNode, Vec2Node, Vec3Node, TileMapping } from './nodes'

function fieldTexture(data: Uint8Array | Float32Array = new Uint8Array(4), w = 1, h = 1) {
  // 对数曝光的量化台阶会沿平滑墙面的窗影显现。保留半浮点精度，几何和遮挡仍用 RGBA8。
  const map = data instanceof Float32Array
    ? new THREE.DataTexture(toHalfArray(data), w, h, THREE.RGBAFormat, THREE.HalfFloatType)
    : new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType)
  map.magFilter = map.minFilter = THREE.LinearFilter
  map.needsUpdate = true
  return map
}

/** 原影重投影只用到第 3 层。按纹素中心对齐，避免 WebGL 自动缩小奇数高的图时偏移。 */
export function projectionMipmaps({ projection: data, width, height }: Pick<SunField, 'projection' | 'width' | 'height'>) {
  const levels = [{ data, width, height }]
  while (levels.length < 4 && (width > 1 || height > 1)) {
    const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1)
    const reduced = resizeBilinear(data, width, height, w, h, 4)
    data = new Uint8Array(reduced.length)
    for (let i = 0; i < data.length; i++) data[i] = Math.round(reduced[i])
    width = w
    height = h
    levels.push({ data, width, height })
  }
  return levels
}

export function createSunField() {
  const gain = texture(fieldTexture())
  const guide = texture(fieldTexture())
  const transmission = texture(fieldTexture())
  const projection = texture(fieldTexture())
  const beams = texture(fieldTexture())
  const geometry = texture(fieldTexture())
  const reflectance = texture(fieldTexture())
  const water = texture(fieldTexture())
  const hasPuddles = uniform(0)
  const motion = motionUniforms()
  const active = uniform(0)
  const cast = uniform(0)
  const relative = uniform(new THREE.Vector3())
  let field: SunField | undefined
  let transport: SceneTransport | undefined
  let pond: Puddles | undefined

  return {
    guide, gain, transmission, projection, beams, geometry, reflectance, active, motion,
    hasPuddles,
    set(next?: SunField, transfer?: SceneTransport, puddles?: Puddles) {
      if (field === next && transport === transfer && pond === puddles) return false
      const replace = (node: THREE.TextureNode, data?: Uint8Array | Float32Array, size?: { width: number; height: number }) => {
        node.value.dispose()
        node.value = fieldTexture(data, size?.width, size?.height)
      }
      if (field !== next) {
        field = next
        active.value = field ? 1 : 0
        replace(gain, field?.gain, field)
        replace(guide, field?.guide, field)
        replace(transmission, field?.transmission, field)
        replace(projection, field?.projection, field)
        replace(beams, field?.beams, field)
        if (field) {
          projection.value.mipmaps = projectionMipmaps(field)
          projection.value.minFilter = THREE.LinearMipmapLinearFilter
        }
      }
      if (transport !== transfer) {
        transport = transfer
        replace(geometry, transfer?.geometry, transfer)
        replace(reflectance, transfer?.reflectance, transfer)
      }
      if (pond !== puddles) {
        pond = puddles
        hasPuddles.value = pond ? 1 : 0
        replace(water, pond?.mask, pond)
      }
      return true
    },
    /** 细化干湿边界。只在照片支持的区域用原分辨率色度区分天光和砂砾。 */
    puddle(uv: Vec2Node, base: Vec3Node) {
      const data = sampleLevel(water, uv)
      const cool = smoothstep(1.25, 2.1, base.b.add(0.01).div(base.r.add(0.01)))
      const match = mix(float(1), cool, data.b.mul(data.a).mul(0.92))
      return data.rg.mul(match).mul(hasPuddles)
    },
    setCaster(index: number, sun: PhotoSun | null, ambient: number, strength: number) {
      const applies = sun && sun.characterIndex === index && index >= 0 && field
      cast.value = applies ? strength : 0
      if (applies) relative.value.set(...sun.ratio).divideScalar(Math.max(ambient, 0.03))
    },
    shadowTint(uv: Vec2Node, fallback: Vec3Node, position: Vec3Node, size: Vec2Node, aux: THREE.TextureNode) {
      const measured = sampleLevel(transmission, uv)
      const t = max(measured.rgb, vec3(0.025))
      // 已经在照片的影子里时，只能再挡去尚未被挡住的那部分直射光。
      const moved = projectedSun({ motion, projection }, aux, position, uv, size)
      const irradiance = t.oneMinus().mul(relative)
      const stationary = t.div(t.add(irradiance.mul(sampleLevel(projection, uv).r)))
      const shifted = t.div(t.add(irradiance.mul(moved.r).mul(moved.g)))
      const tint = mix(mix(fallback, stationary, motion.alignment), shifted, moved.b)
      return mix(fallback, tint, sampleLevel(gain, uv).a.mul(cast))
    },
    dispose() {
      gain.value.dispose()
      guide.value.dispose()
      transmission.value.dispose()
      projection.value.dispose()
      beams.value.dispose()
      geometry.value.dispose()
      reflectance.value.dispose()
      water.value.dispose()
    },
  }
}

export type SunTextures = ReturnType<typeof createSunField>

export interface PhotoSample {
  texture: THREE.TextureNode
  tile: TileMapping
  size: Vec2Node
}

/**
 * 弱化光照边缘的同时取回石纹、木纹等原始微对比。在四个方向分别比较对称的两点，
 * 渐变处二阶差分趋于零，跨越硬影的方向单独舍弃。纹理只取自原图，不生成噪声。
 */
function microContrast(photo: PhotoSample, uv: Vec2Node, base: Vec3Node) {
  const y = dot(base, vec3(0.2126, 0.7152, 0.0722)).toVar()
  const offset = vec2(1.05).div(photo.size.mul(photo.tile.uniforms.bgTexel))
  const tap = (q: Vec2Node) => dot(sampleLevel(photo.texture, photo.tile.toBackground(q)).rgb, vec3(0.2126, 0.7152, 0.0722))
  let sum: FloatNode = float(0)
  let total: FloatNode = float(0.12)
  for (const [x, yAxis] of [[1, 0], [0, 1], [0.71, 0.71], [0.71, -0.71]]) {
    const delta = offset.mul(vec2(x, yAxis))
    const a = tap(uv.add(delta)), b = tap(uv.sub(delta))
    // 对数亮度的二阶差分。几何均值能抵消乘性渐变，缩窄半影的暗边。
    const avg = sqrt(max(a.mul(b), 1e-8))
    const norm = float(1).div(avg.add(y).add(0.002))
    const d = y.sub(avg).mul(norm)
    const w = smoothstep(0.18, 0.52, abs(a.sub(b)).mul(norm)).oneMinus()
      .mul(smoothstep(0.18, 0.43, abs(d)).oneMinus())
    sum = sum.add(d.mul(w))
    total = total.add(w)
  }
  // 在低对比处 log₂(y/m) ≈ (2/ln2)·(y−m)/(y+m)。
  return sum.div(total).mul(4.31).clamp(-0.76, 0.68)
}

/**
 * P 是取色照片；D = P × gain 是仅含环境照明的底图。沿用的原光重放 P − D，
 * 其他光只照亮 D。增益大于 1 的部分是阴影提亮补偿，不能产生负的直射光。
 */
export function relightPlate(
  maps: SunTextures, photo: PhotoSample, uv: Vec2Node, base: Vec3Node,
  lighting: { ambient: Vec3Node; sun: Vec3Node; incidence: FloatNode; extra: Vec3Node; ambientTransfer: Vec3Node; alignment: FloatNode; relative: Vec3Node; scattered: FloatNode },
  surface: { aux: THREE.TextureNode; position: Vec3Node; normal: Vec3Node },
) {
  const { ambient, sun, extra, ambientTransfer, alignment, relative } = lighting
  const gain = sampleLevel(maps.gain, uv)
  const guide = sampleLevel(maps.guide, uv)
  const residual = guide.rgb.sub(log2(max(base, vec3(1 / 1024)))).clamp(-2.5, 2.5)
  // 仅在跨越日照边缘的足迹内用原分辨率亮度修正混合，保留平坦处的原始纹理。
  const grain = float(0).toVar()
  const slope = guide.a.toVar()
  const quality = gain.a.mul(maps.active).toVar()
  const transmission = sampleLevel(maps.transmission, uv).toVar()
  If(abs(slope).mul(quality).greaterThan(0.01), () => {
    grain.assign(microContrast(photo, uv, base))
  })
  const detail = grain.mul(mix(0.23, 1.04, transmission.a))
  const ratio = exp2(gain.rgb.add(residual.add(detail).mul(max(0, slope)))).clamp(0.04, 8)
  const restored = base.mul(ratio).toVar()
  // 饱和涂层有通道触底时，无法乘回缺失的能量。在原分辨率颜色上投影到
  // 暖冷轴，区分同一材质与标线。异色材质只采用邻近表面的曝光，不染上涂料色。
  If(slope.lessThan(-1), () => {
    const high = exp2(guide.rgb).toVar()
    const full = slope.negate().toVar()
    const t = max(transmission.rgb, vec3(1 / 255))
    const axis = log2(t.rb.div(t.g)).toVar()
    const hue = (c: Vec3Node) => log2(c.rb.add(0.003).div(c.g.add(0.003)))
    const color = hue(base).toVar()
    const original = hue(high).toVar()
    const delta = color.sub(original)
    const u = saturate(dot(delta, axis).div(max(dot(axis, axis), 0.05)))
    const d = delta.sub(axis.mul(u))
    const distance = dot(d, d)
    const match = dot(color, original).div(max(0.24, dot(original, original)))
    const similar = smoothstep(0.68, 1.06, match)
    const member = max(smoothstep(0.21, 0.79, distance).oneMinus(), similar.mul(smoothstep(1.04, 2.46, distance).oneMinus()))
    const y = (c: Vec3Node) => dot(c, vec3(0.2126, 0.7152, 0.0722)).add(0.0005)
    const v = log2(y(high).div(y(base))).div(full)
    const weight = member.mul(smoothstep(0.015, 0.112, v)).mul(smoothstep(1.57, 1.97, v).oneMinus())
    const near = sampleLevel(maps.projection, uv, 2)
    const photoScale = vec3(0.905, 1, 1.118).mul(exp2(full.mul(-0.52)))
    const edge = near.r.oneMinus().mul(0.78).mul(smoothstep(0.16, 0.63, near.g)).oneMinus()
    const other = base.div(mix(float(1), edge, member.oneMinus()))
    const textureRatio = exp2(grain.mul(mix(0.84, 0.23, smoothstep(0.035, 0.36, v))))
    restored.assign(mix(other, high.mul(textureRatio), weight).mul(photoScale))
  })
  const transfer = restored.mul(ambientTransfer)
  const maxLit = max(max(transfer.r, transfer.g), transfer.b)
  const bright = max(maxLit.sub(0.53), 0)
  const diffuse = transfer.mul(float(1).sub(bright.mul(bright).div(bright.add(0.4)).div(max(maxLit, 0.001))))
  const energy = saturate(max(relative.x, max(relative.y, relative.z)))
  const retained = mix(diffuse, min(diffuse, base), energy).mul(ambient)
    .add(max(base.sub(diffuse), vec3(0)).mul(relative))
  // 太阳点亮时，环境曝光由均匀散射逐渐回落到照片阴影里的照度；不能在
  // 已为阴天提亮的底图上再加一整份直射。亮度和色度的插值参数与分解端一致。
  const t = max(transmission.rgb, vec3(0.025))
  const yt = dot(t, vec3(0.2126, 0.7152, 0.0722))
  const shade = pow(t, vec3(0.62)).div(pow(yt, 0.14))
  const fill = mix(vec3(1), shade, energy).mul(ambient)
  // 大角度下，直接沿用照片测到的“无遮挡直射 / 漫射”比，并按新光向和可见性
  // 改变落在该面上的能量。掠射角不稳定时，保留一部分全局辐照度估计。
  const m = maps.motion
  const cosine = dot(surface.normal, m.start).add(m.softness).div(m.softness.add(1))
  const incidence = lighting.incidence.div(max(cosine, 0.33))
  const response = float(1).add(incidence.sub(1).div(max(incidence.sub(1), 0).mul(1.45).add(1)))
  const full = shade.mul(t.oneMinus()).div(t).mul(relative)
  const empirical = full.mul(response)
  const direct = mix(sun, empirical, smoothstep(0.0, 0.34, cosine).mul(0.85))
  const analytic = diffuse.mul(fill.add(direct))
  const fallback = mix(analytic, retained, alignment)
  const projected = projectedSun(maps, surface.aux, surface.position, uv, photo.size)
  const incoming = projected.r.mul(projected.g)
  const lit = full.mul(incoming)
  const moved = diffuse.mul(fill.add(lit))
  const regular = mix(fallback, moved, projected.b).add(diffuse.mul(extra))
  // 叶片、碎石等没有稳定接收面的局部，只改变纹理对比度中有日光证据的部分。
  // 不在这里锐化或平移影子。沿原方向恢复原片时仍应当精确重放分离的直射能量。
  const luminance = dot(base, vec3(0.2126, 0.7152, 0.0722))
  const ev = log2(max(luminance, 0.0005))
  const shift = smoothstep(-6.7, -0.65, ev).mul(-1.86).add(0.4)
  const coarse = exp2(vec3(1.1, 1, 0.79).mul(shift))
  const replay = mix(coarse, min(coarse, vec3(1)), energy).mul(ambient)
    .add(max(vec3(1).sub(coarse), vec3(0)).mul(relative))
  const broad = relative.mul(lighting.incidence.mul(1.19).add(0.11))
  const relit = coarse.mul(ambient.mul(energy.mul(0.4).oneMinus()).add(broad))
  const rough = mix(relit, replay, alignment).add(coarse.mul(extra))
  const scattered = lighting.scattered.mul(quality.oneMinus()).mul(maps.active)
  const weight = quality.add(scattered)
  const blend = quality.div(max(weight, 1e-5))
  return { color: mix(rough.mul(base), regular, blend), weight }
}
