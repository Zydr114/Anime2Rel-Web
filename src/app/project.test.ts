import { beforeEach, describe, expect, it, vi } from 'vitest'
import { writeZip } from '@/io/zip'
import { MANIFEST_NAME, PROJECT_FORMAT_VERSION } from '@/state/project'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'

const mockBitmap = { width: 100, height: 100, close: vi.fn() } as unknown as ImageBitmap

vi.mock('@/io/decode', () => ({
  decodeImage: vi.fn(async () => ({
    bitmap: mockBitmap,
    sourceWidth: 100,
    sourceHeight: 100,
    hasTransparency: true,
  })),
}))

vi.mock('@/io/exif', () => ({
  readExifCamera: vi.fn(async () => null),
}))

vi.mock('@/theme/scheme', () => ({
  extractSeedFromBitmap: vi.fn(() => null),
}))

const mockStorage = vi.hoisted(() => ({
  autosave: null as { manifest: string; savedAt: number; name: string; thumbnail: Blob | null } | null,
  assets: new Map<string, Blob>(),
}))

vi.mock('@/io/storage', () => ({
  readAutosave: vi.fn(async () => mockStorage.autosave),
  readAsset: vi.fn(async (key: string) => mockStorage.assets.get(key)),
  readLutBlob: vi.fn(async () => undefined),
  writeAutosave: vi.fn(async () => {}),
  writeLutBlob: vi.fn(async () => {}),
}))

import { formatRestoreNotification, openProjectFile, restoreAutosave } from './project'

function manifestWithUnknownLights(): string {
  return JSON.stringify({
    formatVersion: PROJECT_FORMAT_VERSION,
    app: 'Anime2Rel',
    savedAt: '2026-01-01T00:00:00.000Z',
    pane: 'fusion',
    assets: [
      { key: 'bg-key', name: 'bg.png', type: 'image/png' },
      { key: 'ch-key', name: 'ch.png', type: 'image/png' },
    ],
    slots: { background: 'bg-key', character: 'ch-key' },
    luts: [],
    doc: {
      lighting: {
        ambient: 1,
        analyzedFor: null,
        lights: [
          { id: 'u1', type: 'tube', enabled: true, intensity: 1, color: [1, 1, 1] },
          { id: 'u2', type: 'laser', enabled: true, intensity: 1, color: [1, 0, 0] },
        ],
      },
    },
  })
}

describe('project restore notifications', () => {
  beforeEach(() => {
    useUI.setState({ toast: null })
    mockStorage.autosave = null
    mockStorage.assets.clear()
  })

  it('formats unified warning notification with ignored count and types', () => {
    const ok = formatRestoreNotification('工程已打开并恢复全部参数', { entered: true, warnings: [] })
    expect(ok).toEqual({ message: '工程已打开并恢复全部参数', level: 'info' })

    const warn = formatRestoreNotification('工程已打开并恢复全部参数', {
      entered: true,
      warnings: [
        '检测到当前版本不支持的光源类型「tube」（ID: u1），已忽略该光源以避免错误渲染',
        '检测到当前版本不支持的光源类型「laser」（ID: u2），已忽略该光源以避免错误渲染',
      ],
    })
    expect(warn.level).toBe('warn')
    expect(warn.message).toContain('2 盏未知光源')
    expect(warn.message).toContain('tube')
    expect(warn.message).toContain('laser')
  })

  it('preserves unknown light warning toast when opening a .a2r project file', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pngBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    const zip = await writeZip(
      [
        { name: MANIFEST_NAME, data: new Blob([manifestWithUnknownLights()], { type: 'application/json' }) },
        { name: 'assets/bg-key.png', data: pngBlob },
        { name: 'assets/ch-key.png', data: pngBlob },
      ],
      'application/x-anime2rel-project',
    )

    const entered = await openProjectFile(zip)
    warnSpy.mockRestore()

    expect(entered).toBe(true)
    expect(useApp.getState().doc.lighting.lights).toHaveLength(0)
    const toast = useUI.getState().toast
    expect(toast?.tone).toBe('warn')
    expect(toast?.text).toContain('2 盏未知光源')
    expect(toast?.text).toContain('tube')
    expect(toast?.text).toContain('laser')
  })

  it('preserves unknown light warning toast when restoring from autosave', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pngBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    mockStorage.assets.set('bg-key', pngBlob)
    mockStorage.assets.set('ch-key', pngBlob)
    mockStorage.autosave = {
      manifest: manifestWithUnknownLights(),
      savedAt: Date.now(),
      name: 'bg.png',
      thumbnail: null,
    }

    const entered = await restoreAutosave()
    warnSpy.mockRestore()

    expect(entered).toBe(true)
    expect(useApp.getState().doc.lighting.lights).toHaveLength(0)
    const toast = useUI.getState().toast
    expect(toast?.tone).toBe('warn')
    expect(toast?.text).toContain('2 盏未知光源')
    expect(toast?.text).toContain('tube')
    expect(toast?.text).toContain('laser')
  })
})
