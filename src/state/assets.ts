/** 运行时图片资源表（ImageBitmap 与原始 File/Blob，不进入撤销历史；支持按内容哈希持久化去重）。 */

export interface AssetRef {
  id: string
  name: string
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
  hasTransparency: boolean
  /** EXIF 等效 35mm 焦距（毫米），不存在时为 null/undefined */
  exifFocal35mm?: number | null
  /** 由 EXIF 等效焦距换算的长边视场角（度） */
  exifFovDeg?: number | null
}

export interface AssetEntry extends AssetRef {
  bitmap: ImageBitmap
  source: Blob
}

const assets = new Map<string, AssetEntry>()
const hashes = new Map<string, Promise<string>>()
let seq = 0

export function registerAsset(
  bitmap: ImageBitmap,
  source: Blob,
  meta: {
    name: string
    sourceWidth: number
    sourceHeight: number
    hasTransparency: boolean
    exifFocal35mm?: number | null
    exifFovDeg?: number | null
  },
): AssetRef {
  const id = `asset-${++seq}-${Date.now().toString(36)}`
  const ref: AssetRef = {
    id,
    name: meta.name,
    width: bitmap.width,
    height: bitmap.height,
    sourceWidth: meta.sourceWidth,
    sourceHeight: meta.sourceHeight,
    hasTransparency: meta.hasTransparency,
    exifFocal35mm: meta.exifFocal35mm ?? null,
    exifFovDeg: meta.exifFovDeg ?? null,
  }
  assets.set(id, { ...ref, bitmap, source })
  return ref
}

export function getAsset(id: string | undefined | null): AssetEntry | undefined {
  return id ? assets.get(id) : undefined
}

/** 原始文件内容的哈希（十六进制），用于 .a2r 工程文件和 IndexedDB 自动保存中去重。 */
export function assetHash(id: string): Promise<string> {
  const asset = assets.get(id)
  if (!asset) return Promise.reject(new Error(`未知的资源 ${id}`))
  let hash = hashes.get(id)
  if (!hash) hashes.set(id, (hash = hashBlob(asset.source)))
  return hash
}

/** SHA-256；非安全上下文（例如局域网 HTTP）无 crypto.subtle 时退回 FNV-1a 加文件长度。 */
export async function hashBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
  }
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193)
  return `fnv-${(h >>> 0).toString(16).padStart(8, '0')}-${bytes.length.toString(16)}`
}

export function clearAssets(): void {
  for (const a of assets.values()) a.bitmap.close()
  assets.clear()
  hashes.clear()
}
