/** 接触区只在读入立绘时从原始 alpha 提取。拖动和变形时只变换少量 UV。 */
import { waterActive } from '@/focus/model'
import type { DocState } from '@/state/store'
import type { CharacterInfo, FootContact } from './protocol'
import { warpPoint } from './warp'

/**
 * 从腰部向下跟踪连通的横截面，记录每列最低的有效轮廓。
 * 两个长度为图宽的行缓冲足够，无需为整张图做连通域标记。
 */
export function detectFootContacts(alpha: Float32Array | Uint8Array, width: number, height: number, bbox: CharacterInfo['bbox']): FootContact[] {
  const y0 = Math.round(bbox.y0 * height)
  const y1 = Math.round(bbox.y1 * height)
  const h = y1 - y0
  if (h < 12) return []
  const ankle = Math.max(1, Math.round(0.012 * h))
  const sole = Math.max(2, Math.round(0.025 * h))
  const linked = new Uint16Array(width)
  const bottom = new Uint16Array(width)
  let base = 0
  const start = y0 + Math.floor(h * 0.45)
  for (let y = start; y < y1; y++) {
    const row = y * width
    let x = 0
    while (x < width) {
      if (alpha[row + x] <= 0.5) {
        x++
        continue
      }
      const left = x
      while (x < width && alpha[row + x] > 0.5) x++
      if (x - left < ankle) continue
      // 上一行的标记为 y，横向容许一个像素的斜向连接。
      let connected = y === start
      for (let i = Math.max(0, left - 1); i <= Math.min(x, width - 1) && !connected; i++) connected = linked[i] === y
      if (!connected) continue
      linked.fill(y + 1, left, x)
      if (x - left >= sole) {
        bottom.fill(y + 1, left, x)
        base = y + 1
      }
    }
  }
  // 连通性若早在膝盖处中断，无法可靠地区分脚和悬空的裙摆。
  if (base < y1 - 0.12 * h) return []

  // 只取最低处附近的脚底。合并同一只鞋的细小缝隙，抬起的脚不投接触阴影。
  const band = Math.max(1, Math.round(h * 0.025))
  const gap = Math.max(1, Math.round(h * 0.01))
  const feet: FootContact[] = []
  for (let x = 0; x < width; x++) {
    if (bottom[x] < base - band) continue
    const left = x
    let right = x
    let floor = bottom[x]
    for (let i = x + 1; i < width && i - right <= gap + 1; i++) {
      if (bottom[i] < base - band) continue
      floor = Math.max(floor, bottom[i])
      right = i
    }
    x = right
    const span = right + 1 - left
    // 及地的宽裙摆保留一个接触区，限制半影宽度，避免一大片阴影。
    if (span >= sole) feet.push({ u: (left + right + 1) / (2 * width), v: floor / height, width: Math.min(span, 0.24 * h) / width })
  }
  if (feet.length > 2) feet.sort((a, b) => b.width - a.width).splice(2)
  return feet.sort((a, b) => a.u - b.u)
}

/** 未变形的脚底锚点。双脚间距不受鞋宽差异影响。 */
export function contactAnchor(feet: FootContact[]): CharacterInfo['bbox']['anchor'] {
  if (!feet.length) return undefined
  const [a, b = a] = feet
  return { u: (a.u + b.u) / 2, v: Math.max(a.v, b.v) }
}

/** 求解器和阴影共用变形后的接触区。手动锚点仅在指定位置保留一个接触区。 */
export function contactPatches(doc: DocState, info: CharacterInfo): FootContact[] {
  const manual = doc.fusion.ground
  if (!doc.automation?.placement || (!manual && (info.cut || waterActive(doc.focus)))) return []
  const feet = info.contacts ?? []
  const raw = manual ? [{ ...manual, width: feet[0]?.width ?? 0.12 }] : feet
  return raw.map(({ u, v, width }) => {
    const p = warpPoint(doc.charWarp, { x: u, y: v })
    const x = Math.min(1 - width, Math.max(0, u - width / 2))
    const left = warpPoint(doc.charWarp, { x, y: v })
    const right = warpPoint(doc.charWarp, { x: x + width, y: v })
    return { u: p.x, v: p.y, width: Math.abs(right.x - left.x) }
  })
}
