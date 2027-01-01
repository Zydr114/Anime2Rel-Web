import { describe, expect, it } from 'vitest'
import type { DepthResult } from '@/depth/protocol'
import { applyShadowParams, createShadowUniforms } from '@/engine/shadow'
import { characterInfo, useFusion } from '@/state/fusion'
import { initialDoc, type DocState } from '@/state/store'
import { contactAnchor, contactPatches, detectFootContacts } from './contacts'
import { characterPoint, groundUV } from './placement'
import { ROW_BINS, type CharacterInfo } from './protocol'
import { shadowParams } from './shadow'
import { IDENTITY_WARP } from './warp'

const width = 100
const height = 200
const bounds = { x0: 0, y0: 0, x1: 1, y1: 1 }
const asset = { id: 'figure', name: 'figure', width, height, sourceWidth: width, sourceHeight: height, hasTransparency: true }
const doc: DocState = {
  ...initialDoc,
  automation: { ...initialDoc.automation, placement: true },
  background: { ...asset, id: 'bg', width: 800, height: 600 },
  character: asset,
  charTransform: { x: 400, y: 400, scale: 1, rotation: 0, flipX: false },
}

/** 脚底分别停在 192 和 rightY 行，另有一条发丝和完全悬空的装饰。 */
function footprint(rightY = 190) {
  const pixels = new Uint8Array(width * height)
  const fill = (x0: number, x1: number, y0: number, y1: number) => {
    for (let y = y0; y < y1; y++) pixels.fill(1, y * width + x0, y * width + x1)
  }
  fill(10, 75, 0, 130)
  fill(14, 15, 130, 200)
  fill(22, 32, 130, 192)
  fill(52, 66, 130, rightY)
  fill(80, 100, 182, 200)
  return detectFootContacts(pixels, width, height, bounds)
}

const contacts = footprint()
const info: CharacterInfo = {
  bbox: { ...bounds, anchor: contactAnchor(contacts) },
  cut: false,
  reliefMedian: 0.5,
  rows: new Float32Array(2 * ROW_BINS).fill(-1),
  rowSpan: [0, 1],
  contacts,
}
const shadow = (d: DocState, figure = info) => shadowParams({ doc: d, info: figure, background: undefined, ambient: undefined })

describe('foot contacts', () => {
  it('tracks the body, rejects disconnected decorations and ignores a raised foot', () => {
    expect(contacts).toEqual([{ u: 0.27, v: 0.96, width: 0.1 }, { u: 0.59, v: 0.95, width: 0.14 }])
    expect(footprint(170)).toEqual([contacts[0]])
    const anchor = groundUV(doc, info.bbox)
    expect(anchor.u).toBeCloseTo(0.43)
    expect(anchor.v).toBe(0.96)
    expect(doc.fusion.ground).toBeNull()
  })

  it('caps a floor-length skirt and keeps empty masks on the legacy fallback', () => {
    const pixels = new Uint8Array(width * height)
    expect(contactAnchor(detectFootContacts(pixels, width, height, bounds))).toBeUndefined()
    expect(detectFootContacts(pixels.fill(1), width, height, bounds)).toEqual([{ u: 0.5, v: 1, width: 0.48 }])
  })

  it('warps each original UV once and rejects a stale geometry cache', () => {
    const warp = { ...IDENTITY_WARP, corners: IDENTITY_WARP.corners.map(({ x, y }) => ({ x: 0.1 + 0.75 * x, y })) }
    const d = { ...doc, charWarp: warp, charTransform: { ...doc.charTransform, flipX: true, rotation: 0.5 } }
    const state = useFusion.getState()
    state.setCharacter({ id: asset.id, info })
    state.setWarped({ id: asset.id, warp, geometry: { bbox: { ...bounds, x0: 0.1, x1: 0.85 }, rows: info.rows, rowSpan: [0, 1] } })
    try {
      expect(characterInfo({ ...d, charWarp: { ...warp } })).toBe(info)
      const warped = characterInfo(d)!
      expect(warped.bbox.x0).toBe(0.1)
      expect(groundUV(d, warped.bbox).u).toBeCloseTo(0.1 + 0.75 * 0.43)
      const params = shadow(d, warped)!
      expect(params.contact.center).toEqual(characterPoint(d, { x: 0.27, y: 0.96 }))
      expect(params.contact.axes[0]).toBeCloseTo(5 * 0.75 * 1.15)
      expect(params.contact.secondary?.center).toEqual(characterPoint(d, { x: 0.59, y: 0.95 }))
    } finally {
      state.setCharacter(state.character)
      state.setWarped(state.warped)
    }
  })

  it('respects a manual override and clears the second ellipse when returning to legacy mode', () => {
    const u = createShadowUniforms()
    const params = shadow(doc)!
    applyShadowParams(u, params)
    expect(u.contactSecond.value.z).toBeCloseTo(7 * 1.15)
    const manual = { ...doc, fusion: { ...doc.fusion, ground: { u: 0.75, v: 0.8 } } }
    expect(shadow(manual)?.contact.center).toEqual(characterPoint(manual, { x: 0.75, y: 0.8 }))
    expect(shadow(manual)?.contact.secondary).toBeUndefined()
    const legacy = { ...doc, automation: { ...doc.automation, placement: false } }
    expect(groundUV(legacy, info.bbox)).toEqual({ u: 0.5, v: 1 })
    applyShadowParams(u, shadow(legacy)!)
    expect(u.contactSecond.value.z).toBe(0)
  })

  it('preserves a sloping heel in reflections without changing the support point or the manual override', () => {
    const alpha = new Uint8Array(width * height)
    for (let x = 20; x < 60; x++) {
      const edge = 192 - Math.floor(Math.max(0, x - 24) * 0.25)
      for (let y = 0; y < edge; y++) alpha[y * width + x] = 1
    }
    const detected = detectFootContacts(alpha, width, height, bounds)
    const shoe = detected[0]
    expect(detected.length).toBe(1)
    expect(shoe.v).toBe(192 / height)
    expect(shoe.sole?.[0].x).toBe(0.2)
    expect(shoe.sole?.[2].x).toBe(0.6)
    expect(shoe.sole![0].y).toBeGreaterThan(shoe.sole![2].y)
    const figure = { ...info, bbox: { ...bounds, anchor: contactAnchor(detected) }, contacts: detected }
    const bg = {
      guideSize: { width: 4, height: 4 }, depth: new Float32Array(16).fill(0.5), metricScale: { a: 0.5, b: 0, far: 100 },
    } as DepthResult
    const fusion = { ...doc.fusion, influence: { ...doc.fusion.influence, reflection: 1 } }
    const params = (d: DocState) => shadowParams({ doc: d, background: bg, ambient: undefined, info: figure })!
    const first = params({ ...doc, fusion })
    const arc = first.influence!.soles[0]
    expect(first.ground).toEqual(params(doc).ground)
    expect(arc.depth[1]).toBeGreaterThan(0)
    const flipped = params({ ...doc, fusion, charTransform: { ...doc.charTransform, flipX: true } })
    expect(flipped.influence!.soles[0].depth[1]).toBeCloseTo(-arc.depth[1])
    const manual = params({ ...doc, fusion: { ...fusion, ground: { u: shoe.u, v: shoe.v } } })
    expect(manual.influence!.soles).toEqual([])
    const u = createShadowUniforms()
    applyShadowParams(u, first)
    expect(u.influence.soles[0].span.value.y).toBeGreaterThan(0)
    applyShadowParams(u, manual)
    expect(u.influence.soles[0].span.value.y).toBe(0)
    expect(u.influence.soles[0].depth.value.length()).toBe(0)
  })

  it('skips half portraits without an override and preserves water mode', () => {
    const cut = { ...info, cut: true, bbox: bounds, contacts: [] }
    expect(contactPatches(doc, cut)).toEqual([])
    expect(shadow(doc, cut)).toBeNull()
    const water: DocState = { ...doc, focus: { ...doc.focus, occlusion: { ...doc.focus.occlusion, mode: 'water' } } }
    expect(groundUV(water, info.bbox)).toEqual({ u: 0.5, v: 1 })
    expect(shadow(water)).toBeNull()
  })
})
