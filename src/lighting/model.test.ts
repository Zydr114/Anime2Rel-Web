import { describe, expect, it } from 'vitest'
import {
  areaLightBasis,
  hasLightDirection,
  hasLightPosition,
  isAreaLight,
  isDirectionalLight,
  isPointLight,
  isRimLight,
  isSpotLight,
  lampPosition,
  LIGHT_TYPE_TAG,
  LIGHT_TYPES,
  newAreaLight,
  newDirectionalLight,
  newPointLight,
  newRimLight,
  newSpotLight,
  resolveActiveLight,
} from './model'
import { getLightSpec, LIGHT_TYPE_LIST, lightInspectorFields } from './registry'

const doc = { width: 1000, height: 800 }
const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
]

it('光色面板与吸管在当前灯删除后都回退到第一盏灯', () => {
  const first = newDirectionalLight()
  const second = newDirectionalLight()
  expect(resolveActiveLight([first, second], second.id)).toBe(second)
  expect(resolveActiveLight([first], second.id)).toBe(first)
  expect(resolveActiveLight([first], null)).toBe(first)
  expect(resolveActiveLight([], second.id)).toBeNull()
})

describe('lampPosition', () => {
  it('puts the lamp beside the head, on the roomier side of the picture', () => {
    // 人物在左半：灯在右侧，包围盒之外、靠近顶边
    const left = lampPosition(rect(100, 200, 300, 700), doc)
    expect(left.x).toBeCloseTo(320)
    expect(left.y).toBeCloseTo(250)
    // 人物在右半：灯在左侧
    const right = lampPosition(rect(700, 200, 900, 700), doc)
    expect(right.x).toBeCloseTo(680)
  })

  it('stays inside the picture and falls back to the upper middle without a character', () => {
    const p = lampPosition(rect(-200, -300, 400, 900), doc)
    expect(p.x).toBeGreaterThanOrEqual(0)
    expect(p.y).toBeGreaterThanOrEqual(0)
    expect(p.x).toBeLessThanOrEqual(doc.width)
    expect(lampPosition([], doc)).toEqual({ x: 500, y: 240 })
  })
})

describe('tagged light model & registry', () => {
  it('creates all 5 discriminated union variants with accurate type guards', () => {
    const pos = { x: 400, y: 200, depth: 0.5 }
    const sun = newDirectionalLight()
    const pt = newPointLight(pos)
    const spot = newSpotLight(pos)
    const area = newAreaLight(pos)
    const rim = newRimLight()

    expect(isDirectionalLight(sun)).toBe(true)
    expect(isPointLight(pt)).toBe(true)
    expect(isSpotLight(spot)).toBe(true)
    expect(isAreaLight(area)).toBe(true)
    expect(isRimLight(rim)).toBe(true)

    expect(hasLightPosition(sun)).toBe(false)
    expect(hasLightPosition(pt)).toBe(true)
    expect(hasLightPosition(spot)).toBe(true)
    expect(hasLightPosition(area)).toBe(true)
    expect(hasLightPosition(rim)).toBe(false)

    expect(hasLightDirection(pt)).toBe(false)
    expect(hasLightDirection(spot)).toBe(true)
    expect(hasLightDirection(area)).toBe(true)
    expect(hasLightDirection(rim)).toBe(true)
    expect(rim.affectsBackground).toBe(false)
    expect(spot.outerAngle).toBeGreaterThan(spot.innerAngle)
  })

  it('produces an orthonormal basis for area lights even when direction is vertical', () => {
    const { normal, right, up } = areaLightBasis([0, -1, 0], [0, 1, 0])
    const dot = (a: [number, number, number], b: [number, number, number]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    expect(Math.hypot(...normal)).toBeCloseTo(1, 6)
    expect(Math.hypot(...right)).toBeCloseTo(1, 6)
    expect(Math.hypot(...up)).toBeCloseTo(1, 6)
    expect(Math.abs(dot(normal, right))).toBeLessThan(1e-6)
    expect(Math.abs(dot(normal, up))).toBeLessThan(1e-6)
    expect(Math.abs(dot(right, up))).toBeLessThan(1e-6)
  })

  it('binds inspector fields to factory defaults and preserves paired cone limits in radians', () => {
    for (const spec of LIGHT_TYPE_LIST) {
      const light = spec.createDefault()
      const fields = lightInspectorFields(light)
      for (const field of fields) {
        expect(field.value).toBeCloseTo(field.defaultValue)
        expect(field.value).toBeGreaterThanOrEqual(field.min)
        expect(field.value).toBeLessThanOrEqual(field.max)
      }
    }
    const [inner, outer] = lightInspectorFields(getLightSpec('spot').createDefault())
    const rad = Math.PI / 180
    expect(inner.format(inner.value)).toBe('20°')
    expect(inner.patch(80)).toEqual({ innerAngle: 80 * rad, outerAngle: 82 * rad })
    expect(outer.patch(5)).toEqual({ innerAngle: 3 * rad, outerAngle: 5 * rad })
    const [width, height] = lightInspectorFields(getLightSpec('area').createDefault())
    expect(width.format(width.value)).toBe('1.20 m')
    expect(height.patch(1.35)).toEqual({ height: 1.35 })
    const [rimWidth, wrap] = lightInspectorFields(getLightSpec('rim').createDefault())
    expect(rimWidth.format(rimWidth.value)).toBe('1.00×')
    expect(wrap.format(wrap.value)).toBe('45%')
    expect(wrap.patch(0.6)).toEqual({ wrap: 0.6 })
  })

  it('registers all 5 light types with consistent tags and capabilities', () => {
    expect(LIGHT_TYPE_LIST).toHaveLength(LIGHT_TYPES.length)
    for (const type of LIGHT_TYPES) {
      const spec = getLightSpec(type)
      expect(spec.type).toBe(type)
      expect(spec.typeTag).toBe(LIGHT_TYPE_TAG[type])
      expect(spec.createDefault().type).toBe(type)
    }
    expect(getLightSpec('rim').capabilities.affectsBackground).toBe(false)
    expect(getLightSpec('rim').capabilities.castsShadow).toBe(false)
    expect(getLightSpec('spot').capabilities.hasTarget).toBe(true)
    expect(getLightSpec('area').capabilities.hasSize).toBe(true)
  })
})
