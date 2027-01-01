import { describe, expect, it } from 'vitest'
import { projectionMipmaps } from './sunField'

describe('原影重投影的多级采样', () => {
  it('逐层对齐奇数尺寸的纹素中心，同时保留四通道和原始数据', () => {
    const projection = new Uint8Array(5 * 3 * 4)
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 5; x++) projection.set([x * 40, y * 100, 200, 255], 4 * (y * 5 + x))
    }
    const [raw, half, last] = projectionMipmaps({ projection, width: 5, height: 3 })
    expect(raw.data).toBe(projection)
    expect(half).toMatchObject({ width: 2, height: 1 })
    expect(Array.from(half.data)).toEqual([30, 100, 200, 255, 130, 100, 200, 255])
    expect(Array.from(last.data)).toEqual([80, 100, 200, 255])
  })

  it('只上传重投影用到的四级，并处理单列输入', () => {
    const levels = projectionMipmaps({ projection: new Uint8Array(512 * 341 * 4), width: 512, height: 341 })
    expect(levels.map(({ width, height }) => [width, height])).toEqual([[512, 341], [256, 170], [128, 85], [64, 42]])
    const narrow = projectionMipmaps({ projection: new Uint8Array(4 * 8).fill(173), width: 1, height: 8 })
    expect(Array.from(narrow.at(-1)!.data)).toEqual([173, 173, 173, 173])
  })
})
