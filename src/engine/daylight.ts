/** 以画面射线的仰角和与当前太阳的夹角重建暮色。保留实拍云层亮度和遮挡轮廓。 */
import * as THREE from 'three/webgpu'
import { dot, float, If, max, min, mix, normalize, pow, saturate, smoothstep, uniform, vec3 } from 'three/tsl'
import type { Daylight } from '@/fusion/daylight'
import type { FloatNode, Vec3Node } from './nodes'

export function daylightUniforms() {
  return {
    up: uniform(new THREE.Vector3(0, 1, 0)),
    direction: uniform(new THREE.Vector3(0, 1, 0)),
    dusk: uniform(0),
    overcast: uniform(0),
    outdoor: uniform(0),
    window: uniform(0),
  }
}

type Uniforms = ReturnType<typeof daylightUniforms>

export function applyDaylight(u: Uniforms, state?: Daylight) {
  u.dusk.value = state?.dusk ?? 0
  u.overcast.value = state?.overcast ?? 0
  u.outdoor.value = state?.outdoor ?? 0
  u.window.value = state?.window ? 1 : 0
  if (state) {
    u.up.value.set(...state.up)
    u.direction.value.set(...state.direction)
  }
}

const luma = (c: Vec3Node) => dot(c, vec3(0.2126, 0.7152, 0.0722))

export function skyRadiance(
  u: Uniforms, photo: Vec3Node, relit: Vec3Node, sky: FloatNode, ray: Vec3Node, depth: FloatNode, strength: FloatNode,
  { aperture, reflection, water }: { aperture: FloatNode; reflection: FloatNode; water: FloatNode },
) {
  const color = relit.toVar()
  If(max(u.window, u.outdoor.mul(u.dusk.add(u.overcast))).mul(strength).greaterThan(0.001), () => {
    // 地面的天空倒影朝向上半球。沿镜像射线估计地平线暖色。
    const mirror = max(reflection, smoothstep(0.04, 0.37, water))
    const incident = normalize(ray.sub(u.up.mul(dot(u.up, ray)).mul(mirror).mul(2)))
    const elevation = dot(incident, u.up)
    const horizon = smoothstep(0.015, 0.62, elevation).oneMinus()
    const cosine = dot(incident, u.direction)
    const sun = pow(saturate(cosine.mul(0.5).add(0.5)), 5)
    const glow = horizon.mul(sun.mul(0.55).add(0.45))
    const air = mix(vec3(0.29, 0.36, 0.58), vec3(0.92, 0.39, 0.18), glow)
    const y = luma(photo)
    // 亮且低饱和的云能比天空背景更早接收到低角度的暖光。
    const cloud = smoothstep(0.34, 0.86, min(photo.r, photo.g).div(max(photo.b, 0.01)))
    const altitude = smoothstep(0.025, 0.32, elevation)
    const warmth = saturate(glow.mul(altitude.mul(0.62).oneMinus()).mul(0.81).add(cloud.mul(0.59)))
    const tint = mix(vec3(0.15, 0.31, 0.68), vec3(1, 0.395, 0.155), warmth)
    const luminance = y.mul(float(0.46).add(horizon.mul(0.19)).add(sun.mul(0.31)))
    const colored = tint.mul(luminance.div(luma(tint)))
    const peak = max(max(colored.r, colored.g), colored.b)
    const excess = max(peak.sub(0.73), 0)
    const compressed = colored.mul(peak.sub(excess.mul(excess).div(excess.add(0.27))).div(max(peak, 1e-4)))
    const clouded = mix(photo, vec3(0.86, 0.97, 1.06).mul(y), u.overcast.mul(0.72))
    const skyResult = mix(clouded, compressed, u.dusk)
    // 近景保持对比度。远处薄雾随光向变化，和独立的艺术雾效相互独立。
    const distance = max(depth.sub(5), 0)
    const scattering = distance.div(distance.add(52)).mul(u.dusk).mul(0.54)
    const strengthOut = strength.mul(u.outdoor)
    const surface = mix(relit, air, scattering.mul(strengthOut).mul(sky.oneMinus()))
    color.assign(surface.add(skyResult.sub(photo).mul(sky).mul(strengthOut)))
    // 透过玻璃看见的远景已经含有日光，不能把它当向室内的墙再乘一次照度。
    // 对反射只替换估计的天光部分，地板本色仍参与光照。
    const transmission = max(aperture, reflection.mul(0.8)).mul(u.window).mul(strength)
    const skyline = smoothstep(-0.09, 0.025, elevation)
    const height = smoothstep(0.045, 0.49, elevation)
    const skyHeat = sun.mul(0.58).add(0.31).mul(float(1).sub(height.mul(0.78)))
    const glassSky = mix(photo.mul(vec3(0.44, 0.52, 0.73)), compressed, skyHeat)
    const reflected = mix(photo.mul(vec3(0.51, 0.57, 0.68)), compressed, sun.mul(0.29))
    const glass = mix(reflected, glassSky, skyline.mul(smoothstep(0.32, 0.72, y)))
    color.assign(mix(color, mix(clouded, glass, u.dusk), transmission))
    // 地面静水中已经拍到另一条天空射线。保留它自身的云层和亮度细节，只更新辐亮度。
    color.assign(mix(color, skyResult, water.mul(strengthOut)))
  })
  return color
}
