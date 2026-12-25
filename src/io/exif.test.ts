import { describe, expect, it } from 'vitest'
import { focal35mmToFovDeg, parseExifCameraFromBuffer } from './exif'

/** 构造包含 APP1 Exif (0xA405 FocalLengthIn35mmFilm) 的最小合法 JPEG 二进制 */
function makeJpegWithFocal35(focal35: number, littleEndian: boolean): ArrayBuffer {
  const buf = new ArrayBuffer(128)
  const view = new DataView(buf)
  let o = 0
  view.setUint16(o, 0xffd8, false) // SOI
  o += 2
  view.setUint16(o, 0xffe1, false) // APP1
  view.setUint16(o + 2, 100, false) // length
  // "Exif\0\0"
  view.setUint32(o + 4, 0x45786966, false)
  view.setUint16(o + 8, 0x0000, false)
  const tiff = o + 10
  view.setUint16(tiff, littleEndian ? 0x4949 : 0x4d4d, false)
  view.setUint16(tiff + 2, 42, littleEndian)
  view.setUint32(tiff + 4, 8, littleEndian) // IFD0 offset

  // IFD0 at tiff + 8: 1 entry pointing to ExifIFD at tiff + 26
  const ifd0 = tiff + 8
  view.setUint16(ifd0, 1, littleEndian)
  view.setUint16(ifd0 + 2, 0x8769, littleEndian) // ExifIFDPointer
  view.setUint16(ifd0 + 4, 4, littleEndian) // LONG
  view.setUint32(ifd0 + 6, 1, littleEndian)
  view.setUint32(ifd0 + 10, 26, littleEndian)
  view.setUint32(ifd0 + 14, 0, littleEndian)

  // ExifIFD at tiff + 26: 1 entry (0xA405 = focal35)
  const exif = tiff + 26
  view.setUint16(exif, 1, littleEndian)
  view.setUint16(exif + 2, 0xa405, littleEndian)
  view.setUint16(exif + 4, 3, littleEndian) // SHORT
  view.setUint32(exif + 6, 1, littleEndian)
  view.setUint16(exif + 10, focal35, littleEndian)
  view.setUint32(exif + 14, 0, littleEndian)
  return buf
}

describe('EXIF focal length parser', () => {
  it('parses little-endian and big-endian JPEG 35mm focal length accurately', () => {
    const le = parseExifCameraFromBuffer(makeJpegWithFocal35(35, true))
    expect(le).not.toBeNull()
    expect(le!.focalLength35mm).toBe(35)
    expect(le!.fovDeg).toBeCloseTo(focal35mmToFovDeg(35), 1)

    const be = parseExifCameraFromBuffer(makeJpegWithFocal35(50, false))
    expect(be).not.toBeNull()
    expect(be!.focalLength35mm).toBe(50)
    expect(be!.fovDeg).toBeCloseTo(39.6, 1)
  })

  it('returns null for non-EXIF buffers', () => {
    expect(parseExifCameraFromBuffer(new ArrayBuffer(32))).toBeNull()
  })
})
