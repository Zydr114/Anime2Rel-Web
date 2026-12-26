/**
 * Anime2Rel v2 工程持久化（.a2r ZIP 工程文件保存/打开 + IndexedDB 防抖自动保存与起始页一键续作）。
 */
import { fitWithin } from '@/algo/geometry'
import { getLut, registerLut } from '@/grade/luts'
import { decodeImage } from '@/io/decode'
import { readExifCamera } from '@/io/exif'
import { downloadBlob } from '@/io/encode'
import { readAsset, readAutosave, readLutBlob, writeAutosave, writeLutBlob, type AutosaveRecord } from '@/io/storage'
import { readZip, writeZip } from '@/io/zip'
import { assetHash, getAsset, registerAsset, type AssetRef } from '@/state/assets'
import { textureLimit } from '@/state/engine'
import {
  conformProject,
  isV2ManifestText,
  MANIFEST_NAME,
  manifestAssets,
  manifestLuts,
  manifestPane,
  manifestSlots,
  ProjectError,
  projectManifest,
  readManifest,
  type ProjectAsset,
} from '@/state/project'
import { useApp, type DocState } from '@/state/store'
import { useUI, type WorkbenchPane } from '@/state/ui'
import { extractSeedFromBitmap } from '@/theme/scheme'

export const PROJECT_EXTENSION = '.a2r'
const AUTOSAVE_DELAY = 1000
const THUMBNAIL_EDGE = 200

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function assetPath(asset: ProjectAsset): string {
  const ext = /\.[a-z0-9]{1,5}$/i.exec(asset.name)?.[0].toLowerCase() ?? ''
  return `assets/${asset.key}${ext}`
}

function lutPath(id: string): string {
  return `luts/${id}.bin`
}

async function packAsset(ref: AssetRef): Promise<[ProjectAsset, Blob]> {
  const asset = getAsset(ref.id)
  if (!asset) throw new ProjectError(`找不到素材 ${ref.name}`)
  return [{ key: await assetHash(ref.id), name: ref.name, type: asset.source.type }, asset.source]
}

async function snapshot(doc: DocState, pane: WorkbenchPane) {
  if (!doc.background) throw new ProjectError('当前工程还没有背景照片')
  const [background, bgBlob] = await packAsset(doc.background)
  const character = doc.character ? await packAsset(doc.character) : null
  const activeLut = doc.grade.creative.lut ? getLut(doc.grade.creative.lut.id) ?? null : null
  const manifest = projectManifest(doc, pane, { background, character: character?.[0] ?? null }, activeLut)
  const files = new Map<string, { asset: ProjectAsset; blob: Blob }>([[background.key, { asset: background, blob: bgBlob }]])
  if (character) files.set(character[0].key, { asset: character[0], blob: character[1] })
  const lutBlob = activeLut
    ? new Blob([new Uint8Array(activeLut.data.buffer, activeLut.data.byteOffset, activeLut.data.byteLength).slice()], {
        type: 'application/octet-stream',
      })
    : null
  return { manifest, files, activeLut, lutBlob }
}

export interface RestoreManifestResult {
  entered: boolean
  warnings: string[]
}

/** 汇总工程恢复结果与未知光源告警，确保调用方只发送一次最终提示而不覆盖警告。 */
export function formatRestoreNotification(
  baseSuccess: string,
  result: RestoreManifestResult,
): { message: string; level: 'info' | 'warn' } {
  const { entered, warnings } = result
  if (warnings.length === 0) {
    return entered
      ? { message: baseSuccess, level: 'info' }
      : { message: '工程已加载背景，请再导入二次元立绘后进入工作台', level: 'warn' }
  }
  const types: string[] = []
  for (const w of warnings) {
    const m = /「([^」]+)」/.exec(w)
    if (m?.[1] && !types.includes(m[1])) types.push(m[1])
  }
  const detail = types.length > 0 ? `（${types.join('、')}）` : ''
  const summary = `已忽略 ${warnings.length} 盏未知光源${detail}`
  return entered
    ? { message: `${baseSuccess}，但${summary}`, level: 'warn' }
    : { message: `工程已加载背景（${summary}），请再导入二次元立绘后进入工作台`, level: 'warn' }
}

async function restoreFromManifest(
  manifestText: string,
  readFile: (asset: ProjectAsset) => Promise<Blob | undefined>,
  readLutData: (id: string) => Promise<Blob | undefined>,
): Promise<RestoreManifestResult> {
  const manifest = readManifest(manifestText)
  const slots = manifestSlots(manifest)
  if (!slots.background) throw new ProjectError('工程中缺少背景照片')
  const assetMap = new Map(manifestAssets(manifest).map((a) => [a.key, a]))

  const loadAsset = async (key: string, readExif: boolean): Promise<AssetRef> => {
    const meta = assetMap.get(key) ?? { key, name: 'image.png', type: '' }
    const blob = await readFile(meta)
    if (!blob) throw new ProjectError(`工程中缺少素材 ${meta.name}`)
    const source = new File([blob], meta.name, { type: meta.type || blob.type })
    const img = await decodeImage(source, textureLimit())
    const exif = readExif ? await readExifCamera(source) : null
    return registerAsset(img.bitmap, source, {
      name: meta.name,
      sourceWidth: img.sourceWidth,
      sourceHeight: img.sourceHeight,
      hasTransparency: img.hasTransparency,
      exifFocal35mm: exif?.focalLength35mm ?? null,
      exifFovDeg: exif?.fovDeg ?? null,
    })
  }

  const background = await loadAsset(slots.background, true)
  const character = slots.character ? await loadAsset(slots.character, false) : null

  for (const l of manifestLuts(manifest)) {
    const blob = await readLutData(l.id)
    if (!blob) continue
    const buf = await blob.arrayBuffer()
    if (buf.byteLength === l.size * l.size * l.size * 3 * 4) {
      registerLut(
        { title: l.name, size: l.size, domainMin: l.domainMin, domainMax: l.domainMax, data: new Float32Array(buf) },
        l.name,
      )
    }
  }

  const warnings: string[] = []
  const doc = conformProject(manifest, { background, character }, warnings)
  const bgEntry = getAsset(background.id)
  if (bgEntry) {
    useUI.getState().setDynamicSeed(extractSeedFromBitmap(bgEntry.bitmap))
  }
  useUI.getState().setPane(manifestPane(manifest))
  useApp.getState().loadDoc(doc, !!(background && character))
  if (background && character) {
    scheduleAutosave(0)
    return { entered: true, warnings }
  }
  return { entered: false, warnings }
}

export const isProjectFile = (file: File) => file.name.toLowerCase().endsWith(PROJECT_EXTENSION)

/** 导出保存 .a2r 工程文件 */
export async function saveProjectFile(): Promise<boolean> {
  const { doc } = useApp.getState()
  const { pane, notify } = useUI.getState()
  try {
    const { manifest, files, activeLut, lutBlob } = await snapshot(doc, pane)
    const entries: { name: string; data: Blob }[] = [
      { name: MANIFEST_NAME, data: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }) },
      ...[...files.values()].map(({ asset, blob }) => ({ name: assetPath(asset), data: blob })),
    ]
    if (activeLut && lutBlob) entries.push({ name: lutPath(activeLut.id), data: lutBlob })
    const zip = await writeZip(entries, 'application/x-anime2rel-project')
    const stem = doc.background!.name.replace(/\.[^.]*$/, '') || 'anime2rel'
    downloadBlob(zip, stem + PROJECT_EXTENSION)
    notify(`已保存工程文件：${stem}${PROJECT_EXTENSION}`)
    return true
  } catch (e) {
    notify(`保存工程失败：${errText(e)}`, 'error')
    return false
  }
}

/** 打开 .a2r 工程文件 */
export async function openProjectFile(file: Blob): Promise<boolean> {
  const { notify } = useUI.getState()
  try {
    const zip = await readZip(file)
    const manifestEntry = zip.get(MANIFEST_NAME)
    if (!manifestEntry) throw new ProjectError('工程文件中缺少 project.json')
    const text = await (await manifestEntry()).text()
    const result = await restoreFromManifest(
      text,
      async (asset) => zip.get(assetPath(asset))?.(),
      async (id) => zip.get(lutPath(id))?.(),
    )
    const notice = formatRestoreNotification('工程已打开并恢复全部参数', result)
    notify(notice.message, notice.level)
    return result.entered
  } catch (e) {
    notify(`打开工程失败：${errText(e)}`, 'error')
    return false
  }
}

export function pickProjectFile(): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = PROJECT_EXTENSION
  input.onchange = () => {
    const file = input.files?.[0]
    if (file) void openProjectFile(file)
  }
  input.click()
}

// ── IndexedDB 自动保存 ──

export interface AutosaveInfo {
  name: string
  characterName: string | null
  savedAt: Date
  thumbnail: Blob | null
}

export async function lastAutosave(): Promise<AutosaveInfo | null> {
  try {
    const record = await readAutosave()
    if (!record || !isV2ManifestText(record.manifest)) return null
    const parsed = readManifest(record.manifest)
    const slots = manifestSlots(parsed)
    const assets = manifestAssets(parsed)
    const chMeta = slots.character ? assets.find((a) => a.key === slots.character) : null
    return {
      name: record.name,
      characterName: chMeta?.name ?? null,
      savedAt: new Date(record.savedAt),
      thumbnail: record.thumbnail,
    }
  } catch {
    return null
  }
}

export async function restoreAutosave(): Promise<boolean> {
  const { notify } = useUI.getState()
  try {
    const record = await readAutosave()
    if (!record) throw new ProjectError('没有自动保存的工程')
    const result = await restoreFromManifest(
      record.manifest,
      (asset) => readAsset(asset.key),
      (id) => readLutBlob(id),
    )
    const notice = formatRestoreNotification('已恢复上次自动保存的工程', result)
    notify(notice.message, notice.level)
    return result.entered
  } catch (e) {
    notify(`恢复自动保存失败：${errText(e)}`, 'error')
    return false
  }
}

let cachedThumb: { id: string; blob: Promise<Blob | null> } | null = null

function backgroundThumbnail(ref: AssetRef): Promise<Blob | null> {
  if (cachedThumb?.id !== ref.id) {
    const bitmap = getAsset(ref.id)?.bitmap
    const size = fitWithin(ref, THUMBNAIL_EDGE)
    let blob: Promise<Blob | null> = Promise.resolve(null)
    if (bitmap && typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(size.width, size.height)
      canvas.getContext('2d', { willReadFrequently: true })?.drawImage(bitmap, 0, 0, size.width, size.height)
      blob = canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 }).catch(() => null)
    }
    cachedThumb = { id: ref.id, blob }
  }
  return cachedThumb.blob
}

let timer: ReturnType<typeof setTimeout> | null = null
let writing = false
let pending = false
let failedOnce = false

async function runAutosave(): Promise<void> {
  if (writing) {
    pending = true
    return
  }
  const { doc, started, gestureBase } = useApp.getState()
  if (!started || !doc.background || !doc.character) return
  if (gestureBase) {
    scheduleAutosave()
    return
  }
  writing = true
  useUI.getState().setAutosaveStatus('saving')
  try {
    const { pane } = useUI.getState()
    const { manifest, files, activeLut, lutBlob } = await snapshot(doc, pane)
    const now = Date.now()
    const record: AutosaveRecord = {
      manifest: JSON.stringify(manifest),
      savedAt: now,
      name: doc.background.name,
      thumbnail: await backgroundThumbnail(doc.background),
    }
    await writeAutosave(record, new Map([...files].map(([key, f]) => [key, f.blob])))
    if (activeLut && lutBlob) await writeLutBlob(activeLut.id, lutBlob)
    failedOnce = false
    useUI.getState().setAutosaveStatus('saved', now)
  } catch (e) {
    useUI.getState().setAutosaveStatus('error')
    if (!failedOnce) useUI.getState().notify(`自动保存失败：${errText(e)}`, 'warn')
    failedOnce = true
  } finally {
    writing = false
    if (pending) {
      pending = false
      scheduleAutosave()
    }
  }
}

export function scheduleAutosave(delay = AUTOSAVE_DELAY): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void runAutosave()
  }, delay)
}

export async function flushAutosave(): Promise<void> {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  await runAutosave()
}

export function startAutosave(): () => void {
  scheduleAutosave(400)
  const offApp = useApp.subscribe((s, prev) => {
    if (!s.started) return
    if (s.doc !== prev.doc || (prev.gestureBase && !s.gestureBase) || (!prev.started && s.started)) {
      scheduleAutosave()
    }
  })
  const offUI = useUI.subscribe((s, prev) => {
    if (useApp.getState().started && s.pane !== prev.pane) scheduleAutosave()
  })
  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && timer) scheduleAutosave(0)
  }
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    offApp()
    offUI()
    document.removeEventListener('visibilitychange', onVisibility)
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
}
