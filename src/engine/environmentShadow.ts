/**
 * 立绘接收实景投影。遮罩画在变形后的立绘纹理空间，独立于地面投影、自影、视口和导出分块。
 * RGBA8 按覆盖率预乘，分别存遮挡量、相对起伏、遮挡量 × 归一化遮挡距离、覆盖率。
 */
import * as THREE from 'three/webgpu'
import { abs, Break, cos, dot, float, Fn, fract, If, int, log2, Loop, max, min, normalize, saturate, screenCoordinate, screenUV, sin, smoothstep, texture, uniform, vec2, vec3, vec4 } from 'three/tsl'
import type { DepthScale } from '@/algo/camera'
import { environmentShadowPlan, type ReceiverInput } from '@/fusion/environmentShadow'
import { sceneRaySample } from './depthVisibility'
import { characterDepthNode, sampleLevel, type DofUniforms } from './dof'
import { applyTaggedLightUniforms, createTaggedLightUniforms, evalTaggedLight } from './lightEval'
import { material } from './nodes'
import type { DepthNodes, Placement } from './passes'

interface RenderInput extends ReceiverInput {
  scale: DepthScale
  /** 立绘纹理、变形或深度画笔数据变化时递增 */
  version: number
}

export function createEnvironmentShadow(placement: Placement, depth: DepthNodes, character: THREE.TextureNode, dof: DofUniforms) {
  const pu = placement.uniforms
  const u = {
    light: createTaggedLightUniforms(),
    lightIndex: uniform(-1),
    scale: uniform(new THREE.Vector3(1, 0, 0)),
    steps: uniform(8),
    reach: uniform(1),
    thickness: uniform(0.1),
    sourceLod: uniform(0),
    blur: uniform(1),
  }
  const pass = Fn(() => {
    // 反解 placement.toCharUV，包含变形包围盒的偏移、水平翻转和旋转。
    const local = screenUV.sub(0.5).mul(pu.charSize).add(pu.charOffset).mul(pu.charScale)
    const x = local.x.mul(pu.charFlip)
    const c = cos(pu.charRotation)
    const s = sin(pu.charRotation)
    const p = pu.charCenter.add(vec2(c.mul(x).sub(s.mul(local.y)), s.mul(x).add(c.mul(local.y))))
    const sample = sampleLevel(character, screenUV, u.sourceLod)
    const relief = depth.character.reliefAt(screenUV, sample)
    const occ = float(0).toVar()
    const blocker = float(0).toVar()
    If(sample.a.greaterThan(0.02), () => {
      // 使用与景深、前后遮挡一致的表面，包含深度修正。关掉地面阴影时仍有完整的几何参数。
      const inverse = characterDepthNode(dof, relief, depth.uniforms.hasCharDepth)
      const z = float(1).div(max(inverse.mul(u.scale.x).add(u.scale.y), max(u.scale.z, 1e-6)))
      const half = pu.docSize.mul(0.5)
      const front = vec3(p.x.sub(half.x), half.y.sub(p.y), dof.focal.negate()).mul(z.div(dof.focal))
      const ev = evalTaggedLight(u.light, front, vec3(0, 0, 1), normalize(front.negate()))
      const bias = max(z.mul(0.005), 0.006)
      const reach = min(u.reach, ev.dist.sub(bias))
      // 掠过一层薄几何时，轴向取样误差最多约一个步长。上限仍受相机距离约束。
      const dz = reach.div(u.steps).mul(abs(ev.dir.z))
      const thickness = max(bias.mul(4), u.thickness.add(dz.mul(0.6)))
      // 固定在立绘坐标上的分层抖动，预览、镜像和导出不会逐帧换噪声。
      const jitter = fract(float(52.9829189).mul(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715)))))
      If(reach.greaterThan(bias).and(ev.atten.greaterThan(1e-5)), () => {
        Loop(int(u.steps), ({ i }) => {
          const f = float(i).add(0.1).add(jitter.mul(0.8)).div(u.steps)
          const t = f.mul(f.mul(0.45).add(0.55))
          const q = front.add(ev.dir.mul(bias.add(reach.sub(bias).mul(t))))
          If(q.z.greaterThanEqual(-1e-3), () => { Break() })
          const { gap, confidence } = sceneRaySample(q, dof.focal, pu.docSize, u.scale, depth.textures.background.aux)
          const hit = smoothstep(bias, bias.mul(2.2), gap)
            .mul(float(1).sub(smoothstep(thickness.mul(0.48), thickness, gap)))
            .mul(confidence)
            .mul(float(1).sub(t.mul(0.15)))
          If(hit.greaterThan(occ), () => {
            occ.assign(hit)
            blocker.assign(t)
          })
          If(occ.greaterThan(0.95), () => { Break() })
        })
      })
    })
    return vec4(occ, saturate(relief), occ.mul(blocker), 1).mul(sample.a)
  })

  const rt = new THREE.RenderTarget(1, 1, {
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  })
  const map = texture(rt.texture)
  const quad = new THREE.QuadMesh(material(pass()))
  const lookup = Fn(() => {
    const occlusion = float(0).toVar()
    If(u.lightIndex.greaterThanEqual(0), () => {
      // 遮挡物离立绘越远，半影越宽。深度突变处退回细级别，预乘覆盖率避免轮廓边缘漏光。
      const fine = sampleLevel(map, placement.charUV)
      const distance = fine.b.div(max(fine.r, 1 / 255))
      const lod = log2(float(1.5).add(u.blur.mul(distance)))
      const soft = sampleLevel(map, placement.charUV, lod)
      const delta = abs(fine.g.div(max(fine.a, 1 / 255)).sub(soft.g.div(max(soft.a, 1 / 255))))
      const edge = smoothstep(0.04, 0.18, delta).mul(smoothstep(0.05, 0.5, fine.a))
      const filtered = soft.add(fine.sub(soft).mul(edge))
      occlusion.assign(saturate(filtered.r.div(max(filtered.a, 0.05))))
    })
    return occlusion
  })

  let cached = ''
  function render(renderer: THREE.WebGPURenderer, input: RenderInput | null): void {
    const plan = input && environmentShadowPlan(input)
    u.lightIndex.value = plan?.lightIndex ?? -1
    if (!plan || !input) {
      if (cached) rt.setSize(1, 1)
      cached = ''
      return
    }
    const { light, size, steps, reach, thickness, sourceLod, blur } = plan
    const { scale } = input
    u.blur.value = blur
    // 色温、强度、参考曝光及色调不影响光线几何。换灯槽只更新 lightIndex。
    const key = JSON.stringify([
      depth.textures.background.aux.value.uuid, scale, pu.docSize.value, dof.focal.value,
      input.version, input.transform, pu.charSize.value, pu.charOffset.value, depth.uniforms.edgeAlign.value,
      dof.planeZ.value, dof.depthShift.value, dof.reliefReference.value, dof.reliefScale.value,
      light.typeTag, light.position, light.direction, light.right, light.up, light.params.slice(1),
      size, steps, reach, thickness, sourceLod,
    ])
    if (cached === key) return
    applyTaggedLightUniforms(u.light, light, 1)
    u.scale.value.set(scale.a, scale.b, 1 / scale.far)
    u.steps.value = steps
    u.reach.value = reach
    u.thickness.value = thickness
    u.sourceLod.value = sourceLod
    rt.setSize(size.width, size.height)
    renderer.setRenderTarget(rt)
    quad.render(renderer)
    cached = key
  }
  return {
    receive: { lightIndex: u.lightIndex, occlusion: lookup() },
    render,
    dispose() {
      rt.dispose()
      ;(quad.material as THREE.Material).dispose()
    },
  }
}
