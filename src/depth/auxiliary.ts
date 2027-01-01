import { toHalf } from '@/algo/half'

// 逆深度已经归一化到 [0,1]。先乘 2 的幂，避免远处的小深度在半精度下平方、立方后下溢。
export const MOMENT_2_SCALE = 256
export const MOMENT_3_SCALE = 16384

/**
 * 保留原有的逆深度与天空通道。背景的 BA 同时保存二、三阶矩，缩小纹理时可区分
 * 两层交叠物体与真正位于均值处的单一表面。人物纹理不走场景追踪，无需计算高阶矩。
 */
export function packDepthAux(depth: Float32Array, sky: Float32Array | null): Uint16Array {
  const packed = new Uint16Array(depth.length * 4)
  for (let i = 0; i < depth.length; i++) {
    const d = depth[i]
    packed[4 * i] = toHalf(d)
    if (!sky) continue
    packed[4 * i + 1] = toHalf(sky[i])
    packed[4 * i + 2] = toHalf(d * d * MOMENT_2_SCALE)
    packed[4 * i + 3] = toHalf(d * d * d * MOMENT_3_SCALE)
  }
  return packed
}
