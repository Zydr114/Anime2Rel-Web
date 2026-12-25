/**
 * 轻量零依赖 EXIF 焦距读取器（支持 JPEG APP1 与 WebP EXIF 块，兼容大端/小端 TIFF）：
 * - 优先读取 FocalLengthIn35mmFilm (0xA405)；
 * - 若缺失则尝试由 FocalLength (0x920A) + FocalPlaneXResolution (0xA20E) + PixelXDimension (0xA002) 换算 35mm 等效焦距；
 * - 换算为全画幅 36mm 长边视场角 fovDeg，与项目长边 FOV 定义完全一致。
 */
import { clamp } from '@/algo/geometry'

export interface ExifCameraInfo {
  /** 等效 35mm 全画幅焦距（毫米） */
  focalLength35mm: number
  /** 对应的长边视场角（度） */
  fovDeg: number
}

const FULL_FRAME_LONG_MM = 36

export function focal35mmToFovDeg(focal35mm: number): number {
  const f = clamp(focal35mm, 8, 400)
  return (2 * Math.atan(FULL_FRAME_LONG_MM / (2 * f)) * 180) / Math.PI
}

function readRational(view: DataView, offset: number, little: boolean): number | null {
  if (offset < 0 || offset + 8 > view.byteLength) return null
  const num = view.getUint32(offset, little)
  const den = view.getUint32(offset + 4, little)
  if (!den) return null
  return num / den
}

function parseTiffExif(view: DataView, tiffStart: number): ExifCameraInfo | null {
  if (tiffStart + 8 > view.byteLength) return null
  const byteOrder = view.getUint16(tiffStart, false)
  let little: boolean
  if (byteOrder === 0x4949) little = true
  else if (byteOrder === 0x4d4d) little = false
  else return null

  if (view.getUint16(tiffStart + 2, little) !== 42) return null
  const ifd0Rel = view.getUint32(tiffStart + 4, little)
  const ifd0 = tiffStart + ifd0Rel
  if (ifd0 + 2 > view.byteLength) return null

  let exifIfdOffset: number | null = null
  const ifd0Count = view.getUint16(ifd0, little)
  for (let i = 0; i < ifd0Count; i++) {
    const entry = ifd0 + 2 + i * 12
    if (entry + 12 > view.byteLength) break
    const tag = view.getUint16(entry, little)
    if (tag === 0x8769) {
      exifIfdOffset = tiffStart + view.getUint32(entry + 8, little)
      break
    }
  }
  if (exifIfdOffset === null || exifIfdOffset + 2 > view.byteLength) return null

  let focal35: number | null = null
  let focalMm: number | null = null
  let fpXRes: number | null = null
  let fpUnit: number | null = null
  let pixelX: number | null = null

  const exifCount = view.getUint16(exifIfdOffset, little)
  for (let i = 0; i < exifCount; i++) {
    const entry = exifIfdOffset + 2 + i * 12
    if (entry + 12 > view.byteLength) break
    const tag = view.getUint16(entry, little)
    const type = view.getUint16(entry + 2, little)
    const valOff = entry + 8

    if (tag === 0xa405 && (type === 3 || type === 4)) {
      const v = type === 3 ? view.getUint16(valOff, little) : view.getUint32(valOff, little)
      if (v >= 8 && v <= 400) focal35 = v
    } else if (tag === 0x920a && type === 5) {
      const r = readRational(view, tiffStart + view.getUint32(valOff, little), little)
      if (r && r > 0.5 && r < 1000) focalMm = r
    } else if (tag === 0xa20e && type === 5) {
      const r = readRational(view, tiffStart + view.getUint32(valOff, little), little)
      if (r && r > 0) fpXRes = r
    } else if (tag === 0xa210 && type === 3) {
      fpUnit = view.getUint16(valOff, little)
    } else if (tag === 0xa002 && (type === 3 || type === 4)) {
      const v = type === 3 ? view.getUint16(valOff, little) : view.getUint32(valOff, little)
      if (v > 0) pixelX = v
    }
  }

  if (focal35 === null && focalMm !== null && fpXRes !== null && pixelX !== null) {
    // 2 = inch (25.4 mm), 3 = cm (10 mm), 4 = mm (1 mm)
    const unitMm = fpUnit === 2 ? 25.4 : fpUnit === 3 ? 10 : fpUnit === 4 ? 1 : 0
    if (unitMm > 0) {
      const sensorWidthMm = (pixelX / fpXRes) * unitMm
      if (sensorWidthMm >= 2 && sensorWidthMm <= 70) {
        const equiv = (focalMm * FULL_FRAME_LONG_MM) / sensorWidthMm
        if (equiv >= 8 && equiv <= 400) focal35 = Math.round(equiv * 10) / 10
      }
    }
  }

  if (focal35 === null) return null
  const fovDeg = Math.round(focal35mmToFovDeg(focal35) * 10) / 10
  if (fovDeg < 12 || fovDeg > 130) return null
  return { focalLength35mm: focal35, fovDeg }
}

function findExifInJpeg(view: DataView): ExifCameraInfo | null {
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return null
  let offset = 2
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break
    const marker = view.getUint8(offset + 1)
    if (marker === 0xda || marker === 0xd9) break // SOS / EOI
    const segLen = view.getUint16(offset + 2, false)
    if (segLen < 2 || offset + 2 + segLen > view.byteLength) break
    if (marker === 0xe1 && segLen >= 10) {
      // "Exif\0\0"
      if (
        view.getUint32(offset + 4, false) === 0x45786966 &&
        view.getUint16(offset + 8, false) === 0x0000
      ) {
        const res = parseTiffExif(view, offset + 10)
        if (res) return res
      }
    }
    offset += 2 + segLen
  }
  return null
}

function findExifInWebP(view: DataView): ExifCameraInfo | null {
  if (view.byteLength < 12) return null
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57454250) return null
  let offset = 12
  while (offset + 8 <= view.byteLength) {
    const fourcc = view.getUint32(offset, false)
    const size = view.getUint32(offset + 4, true)
    const dataStart = offset + 8
    if (dataStart + size > view.byteLength) break
    if (fourcc === 0x45584946 && size >= 8) {
      // WebP EXIF 块可能带 "Exif\0\0" 头或直接是 TIFF 头
      const hasPrefix =
        size >= 14 &&
        view.getUint32(dataStart, false) === 0x45786966 &&
        view.getUint16(dataStart + 4, false) === 0x0000
      const res = parseTiffExif(view, hasPrefix ? dataStart + 6 : dataStart)
      if (res) return res
    }
    offset = dataStart + size + (size & 1)
  }
  return null
}

/** 从二进制字节中解析 EXIF 等效焦距与视场角（同步纯函数，方便单元测试）。 */
export function parseExifCameraFromBuffer(buffer: ArrayBuffer): ExifCameraInfo | null {
  const view = new DataView(buffer)
  return findExifInJpeg(view) ?? findExifInWebP(view)
}

/** 从图片文件/Blob 前 256 KB 快速读取 EXIF 相机焦距信息（无 EXIF 或非支持格式返回 null）。 */
export async function readExifCamera(blob: Blob): Promise<ExifCameraInfo | null> {
  try {
    const slice = blob.slice(0, Math.min(blob.size, 262_144))
    const buffer = await slice.arrayBuffer()
    return parseExifCameraFromBuffer(buffer)
  } catch {
    return null
  }
}
