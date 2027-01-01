/**
 * WebGL2 的自动 mipmap 在上一级尺寸为奇数时可能丢掉最外一行或一列。
 * 例如 1254 → 627 → 313，透明轮廓在第二级开始相对 WebGPU 偏移。
 * 保留原始图和所有对齐的级别，用与 WebGPU 一致的归一化纹素中心逐级重采样。
 * 只在更新立绘或法线数据时执行，不改变文档、立绘或变形的 UV，也不读取 GPU 像素。
 */
import * as THREE from 'three/webgpu'
import { screenCoordinate, texture, uniform } from 'three/tsl'
import { material, type Vec4Node } from './nodes'

/** RGBA16F 临时缓冲最多 8 MiB。 */
const TILE = 1024

export function characterMipPlan(width: number, height: number) {
  const levels = []
  let rebuild = false
  for (let level = 1; width > 1 || height > 1; level++) {
    if ((width > 1 && width % 2) || (height > 1 && height % 2)) rebuild = true
    width = Math.max(1, width >> 1)
    height = Math.max(1, height >> 1)
    if (rebuild) levels.push({ level, width, height })
  }
  return levels
}

export function createCharacterMips(target: THREE.RenderTarget) {
  const lod = uniform(0)
  const at = uniform(new THREE.Vector2())
  const size = uniform(new THREE.Vector2())
  const uv = screenCoordinate.add(at).div(size)
  // TSL 在 WebGL 上自动翻转 RenderTarget 的纵轴。法线与边缘带是未经翻转的 DataTexture，
  // 写入临时帧缓冲再复制回原纹理时也要保留它们在显存中的行序。
  const dataY = uniform(false)
  const source = texture(target.texture, dataY.select(uv.flipY(), uv)).level(lod)
  const pass = material(source as unknown as Vec4Node)
  const quad = new THREE.QuadMesh(pass)

  function render(renderer: THREE.WebGPURenderer, guide?: THREE.DataTexture): void {
    const src = guide ?? target.texture
    const { width, height } = guide?.image ?? target
    const levels = characterMipPlan(width, height)
    if (!levels.length) return
    const w = Math.min(TILE, levels[0].width)
    const h = Math.min(TILE, levels[0].height)
    // 读上一层时不能同时把同一张纹理绑定为写目标。每块先画入临时缓冲，再复制到对应 mip。
    const tile = new THREE.RenderTarget(w, h, { type: src.type, depthBuffer: false })
    const region = new THREE.Box2()
    const offset = new THREE.Vector2()
    const previous = renderer.getRenderTarget()
    const clear = renderer.autoClear
    try {
      source.value = src
      dataY.value = !!guide
      renderer.autoClear = false
      renderer.setRenderTarget(tile)
      for (const { level, width, height } of levels) {
        lod.value = level - 1
        size.value.set(width, height)
        for (let y = 0; y < height; y += h) {
          for (let x = 0; x < width; x += w) {
            const cw = Math.min(w, width - x), ch = Math.min(h, height - y)
            at.value.set(x, y)
            tile.viewport.set(0, 0, cw, ch)
            quad.render(renderer)
            // screenCoordinate 和 viewport 从左上计，WebGL 的帧缓冲复制从左下计。
            region.min.set(0, h - ch)
            region.max.set(cw, h)
            offset.set(x, height - y - ch)
            renderer.copyTextureToTexture(tile.texture, src, region, offset, 0, level)
          }
        }
      }
    } finally {
      source.value = target.texture
      renderer.autoClear = clear
      renderer.setRenderTarget(previous)
      tile.dispose()
    }
  }
  return { render, dispose: () => pass.dispose() }
}
