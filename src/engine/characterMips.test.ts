import * as THREE from 'three/webgpu'
import { describe, expect, it } from 'vitest'
import { characterMipPlan, createCharacterMips } from './characterMips'

describe('立绘奇数级 mipmap', () => {
  it('只从奇数父级开始，窄图短边不小于一，偶数级采样中心对齐时不处理', () => {
    expect(characterMipPlan(1024, 512)).toEqual([])
    expect(characterMipPlan(1, 1)).toEqual([])
    const square = characterMipPlan(1254, 1254)
    expect(square[0]).toEqual({ level: 2, width: 313, height: 313 })
    expect(square.at(-1)).toEqual({ level: 10, width: 1, height: 1 })
    expect(characterMipPlan(1, 7)).toEqual([{ level: 1, width: 1, height: 3 }, { level: 2, width: 1, height: 1 }])
  })

  it('分块边界从左上换算为 WebGL 复制坐标，出错时恢复渲染目标并释放临时纹理', () => {
    const original = new THREE.RenderTarget(2051, 2055)
    const mips = createCharacterMips(original)
    const copies: number[][] = []
    let disposed = 0
    let current = original
    const renderer = {
      autoClear: true,
      getRenderTarget: () => current,
      setRenderTarget(next: THREE.RenderTarget) {
        current = next
        if (next !== original) next.addEventListener('dispose', () => { disposed++ })
      },
      render() {},
      copyTextureToTexture(_src: THREE.Texture, dst: THREE.Texture, area: THREE.Box2, offset: THREE.Vector2, base: number, level: number) {
        expect(dst).toBe(original.texture)
        expect(base).toBe(0)
        expect(current.width * current.height).toBeLessThanOrEqual(1024 ** 2)
        copies.push([level, ...area.min.toArray(), ...area.max.toArray(), ...offset.toArray()])
      },
    }
    const draw = () => mips.render(renderer as unknown as THREE.WebGPURenderer)
    try {
      draw()
      expect(copies.slice(0, 5)).toEqual([
        [1, 0, 0, 1024, 1024, 0, 3],
        [1, 0, 0, 1, 1024, 1024, 3],
        [1, 0, 1021, 1024, 1024, 0, 0],
        [1, 0, 1021, 1, 1024, 1024, 0],
        [2, 0, 511, 512, 1024, 0, 0],
      ])
      expect(disposed).toBe(1)
      renderer.copyTextureToTexture = () => { throw Error('copy failed') }
      expect(draw).toThrow('copy failed')
      expect(disposed).toBe(2)
      expect(current).toBe(original)
      expect(renderer.autoClear).toBe(true)
    } finally {
      mips.dispose()
      original.dispose()
    }
  })

  it('法线与边缘带按各自尺寸写回字节纹理，原图尺寸及渲染目标保持不变', () => {
    const original = new THREE.RenderTarget(1024, 1024, { type: THREE.HalfFloatType })
    const guide = new THREE.DataTexture(new Uint8Array(7 * 16 * 4), 7, 16)
    const mips = createCharacterMips(original)
    const sizes: number[][] = []
    let current: THREE.RenderTarget | null = null
    const renderer = {
      autoClear: false,
      getRenderTarget: () => current,
      setRenderTarget(target: THREE.RenderTarget | null) { current = target },
      render() {},
      copyTextureToTexture(src: THREE.Texture, dst: THREE.Texture, area: THREE.Box2) {
        expect(src.type).toBe(THREE.UnsignedByteType)
        expect(dst).toBe(guide)
        sizes.push(area.getSize(new THREE.Vector2()).toArray())
      },
    }
    try {
      mips.render(renderer as unknown as THREE.WebGPURenderer, guide)
      mips.render(renderer as unknown as THREE.WebGPURenderer)
      expect(sizes).toEqual([[3, 8], [1, 4], [1, 2], [1, 1]])
      expect(current).toBeNull()
      expect(renderer.autoClear).toBe(false)
    } finally {
      mips.dispose()
      guide.dispose()
      original.dispose()
    }
  })
})
