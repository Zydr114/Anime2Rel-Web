import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three/webgpu'
import { texture } from 'three/tsl'
import { environmentShadowPlan, type ReceiverInput } from '@/fusion/environmentShadow'
import { packFusionLight } from '@/fusion/params'
import { newAreaLight, newDirectionalLight, newPointLight, newRimLight, newSpotLight, type Light } from '@/lighting/model'
import { createDofUniforms } from './dof'
import { createEnvironmentShadow } from './environmentShadow'
import { createTileMapping } from './nodes'
import { createDepthNodes, createPlacement } from './passes'

const scale = { a: 1, b: 0, far: 100 }
const document = { width: 800, height: 600 }
const position = { x: 400, y: 300, depth: 0.5 }
const pack = (light: Light) => packFusionLight(light, document, 60, scale, 4)
const sun = pack(newDirectionalLight(1))
const scene: ReceiverInput = {
  document,
  lights: [sun],
  plane: { k: 0.005, depth: 4 },
  transform: { x: 400, y: 300, scale: 0.5, rotation: 0, flipX: false },
  heightPx: 400,
  texture: { width: 600, height: 1200 },
  maxEdge: 1024,
  dragging: false,
}

describe('实景投影遮罩', () => {
  it('按实际贡献选灯，忽略轮廓光、未照到人物的聚光灯和背向面光源，保留原灯槽编号', () => {
    const rim = pack(newRimLight([1, 0, 0], 100))
    const spot = pack(newSpotLight(position, [0, 0, 1], 100))
    const back = pack(newAreaLight(position, [0, 0, 1], 100))
    const far = pack(newPointLight(position, 8, 0.05))
    expect(environmentShadowPlan({ ...scene, lights: [rim, spot, back] })).toBeNull()
    expect(environmentShadowPlan({ ...scene, lights: [rim, spot, back, sun, far] })?.lightIndex).toBe(3)
    const front = pack(newAreaLight(position, [0, 0, -1], 8))
    expect(environmentShadowPlan({ ...scene, lights: [sun, front] })?.lightIndex).toBe(1)
  })

  it('只照到头部的窄光束也能投影', () => {
    const spot = newSpotLight(position, [0, 0.7, -2], 5)
    const light = pack({ ...spot, innerAngle: 0.05, outerAngle: 0.1 })
    expect(environmentShadowPlan({ ...scene, lights: [light] })?.lightIndex).toBe(0)
    expect(environmentShadowPlan({ ...scene, lights: [light], transform: { ...scene.transform, rotation: Math.PI / 2 } })).toBeNull()
  })

  it('保持立绘纵横比，交互期降档，限制显存、射程和步数', () => {
    const still = environmentShadowPlan(scene)!
    const moving = environmentShadowPlan({ ...scene, dragging: true })!
    expect(still.size).toEqual({ width: 160, height: 320 })
    expect(moving.size.height).toBe(128)
    expect(moving.steps).toBe(12)
    expect(still.steps).toBe(24)
    expect(still.thickness).toBeLessThan(still.reach)
    expect(still.reach).toBeLessThan(scene.plane.depth)
    expect(environmentShadowPlan({ ...scene, maxEdge: 80 })?.size.height).toBe(80)
    expect(environmentShadowPlan({ ...scene, heightPx: 0 })).toBeNull()
  })

  it('受影遮罩对齐到实际读取的 mip，支持横竖画幅和窄长立绘', () => {
    const portrait = { ...scene, texture: { width: 1024, height: 1536 } }
    const landscape = { ...scene, texture: { width: 1536, height: 1024 } }
    expect(environmentShadowPlan(portrait)?.size).toEqual({ width: 216, height: 320 })
    expect(environmentShadowPlan({ ...portrait, dragging: true })?.size).toEqual({ width: 84, height: 128 })
    expect(environmentShadowPlan(landscape)?.size).toEqual({ width: 320, height: 216 })
    expect(environmentShadowPlan({ ...portrait, maxEdge: 253 })?.size).toEqual({ width: 168, height: 248 })
    expect(environmentShadowPlan({ ...portrait, texture: { width: 1, height: 600 } })?.size.width).toBe(1)
  })

  it('分块、镜像、亮度变化复用一张贴图，光向、深度、笔刷、交互质量变化触发重绘', () => {
    const placement = createPlacement(createTileMapping())
    const layers = () => ({ coef: new THREE.Texture(), aux: new THREE.Texture(), normal: new THREE.Texture() })
    const character = texture(new THREE.Texture())
    const depth = createDepthNodes(placement, texture(new THREE.Texture()), character, { background: layers(), character: layers() }, new THREE.Texture())
    const shadow = createEnvironmentShadow(placement, depth, character, createDofUniforms())
    const render = vi.fn()
    const renderer = { render, setRenderTarget: vi.fn() } as unknown as THREE.WebGPURenderer
    const input = { ...scene, scale, version: 1 }
    try {
      shadow.render(renderer, input)
      placement.tile.uniforms.offset.value.set(0.5, 0)
      placement.tile.uniforms.scale.value.set(0.5, 0.5)
      placement.tile.uniforms.mirror.value.scale(1, -1)
      shadow.render(renderer, { ...input, lights: [{ ...sun, color: [2, 2, 2] }] })
      expect(render).toHaveBeenCalledTimes(1)
      shadow.render(renderer, { ...input, lights: [{ ...sun, direction: [1, 0, 0] }] })
      expect(render).toHaveBeenCalledTimes(2)
      depth.textures.background.aux.value = new THREE.Texture()
      shadow.render(renderer, { ...input, lights: [{ ...sun, direction: [1, 0, 0] }] })
      expect(render).toHaveBeenCalledTimes(3)
      shadow.render(renderer, { ...input, version: 2, lights: [{ ...sun, direction: [1, 0, 0] }] })
      expect(render).toHaveBeenCalledTimes(4)
      shadow.render(renderer, { ...input, dragging: true })
      shadow.render(renderer, input)
      expect(render).toHaveBeenCalledTimes(6)
      expect(shadow.receive.lightIndex.value).toBe(0)
      shadow.render(renderer, null)
      expect(shadow.receive.lightIndex.value).toBe(-1)
      expect(render).toHaveBeenCalledTimes(6)
    } finally {
      shadow.dispose()
    }
  })
})
