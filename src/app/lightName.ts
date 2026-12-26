/** 按光源类型分别编号命名，供光源列表、丁达尔光束与镜头光晕下拉框共用。 */
import type { Light } from '@/lighting/model'
import { getLightSpec } from '@/lighting/registry'

export function lightName(lights: readonly Light[], light: Light): string {
  const index = lights.filter((l) => l.type === light.type).indexOf(light)
  const label = getLightSpec(light.type).label
  return index >= 0 ? `${label} ${index + 1}` : label
}
