import type { TextureNode } from 'three/webgpu'
import { float, max, step, vec2 } from 'three/tsl'
import { sampleLevel } from './dof'
import type { FloatNode, Vec2Node, Vec3Node } from './nodes'

/** 投影相机前方的光线采样点，读取整幅场景的辅助深度。分块导出时不能采样裁剪后的背景。 */
export function sceneRaySample(q: Vec3Node, focal: FloatNode, docSize: Vec2Node, scale: Vec3Node, aux: TextureNode) {
  const z = q.z.negate()
  const uv = vec2(
    float(0.5).add(q.x.div(z).mul(focal).div(docSize.x)),
    float(0.5).sub(q.y.div(z).mul(focal).div(docSize.y)),
  )
  const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1))
  const sample = sampleLevel(aux, uv)
  const inverse = max(sample.r.mul(scale.x).add(scale.y), max(scale.z, 1e-6))
  // gap > 0 表示采样点在可见表面之后。画外和天空都不能提供遮挡证据。
  return { gap: z.sub(float(1).div(inverse)), confidence: float(1).sub(sample.g).mul(inside) }
}
