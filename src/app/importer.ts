/**
 * 素材导入与立绘透明像素预检查：
 * - 自动识别 .a2r 工程文件并转交工程加载器；
 * - 导入立绘时执行透明像素预检查：
 *   1. 未检测到透明背景（透明占比 ≤ 0.5%，如 JPG 或纯底色 PNG）时弹窗拦截并询问；
 *   2. 几乎完全透明（透明占比 ≥ 99.5% 的空图）时弹窗提醒。
 */
import { DecodeError, decodeImage, type DecodedImage } from '@/io/decode'
import { readExifCamera } from '@/io/exif'
import { registerAsset } from '@/state/assets'
import { textureLimit } from '@/state/engine'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { extractSeedFromBitmap } from '@/theme/scheme'
import { isProjectFile, openProjectFile } from './project'

export type ImportRole = 'background' | 'character' | 'auto'

const NEAR_EMPTY_TRANSPARENCY = 0.995

async function precheckCharacterAlpha(img: DecodedImage): Promise<boolean> {
  const pct = (img.transparentRatio * 100).toFixed(1)
  if (!img.hasTransparency) {
    return useUI.getState().askConfirm({
      title: '未检测到透明背景',
      body: `「${img.name}」的透明像素占比为 ${pct}%，可能不是已抠图的透明背景立绘。直接导入会将纯色底图矩形一同盖在背景照片上，建议使用透明背景 PNG / WebP。是否仍要继续导入？`,
      confirmLabel: '仍然使用',
      cancelLabel: '取消导入',
    })
  }
  if (img.transparentRatio >= NEAR_EMPTY_TRANSPARENCY) {
    return useUI.getState().askConfirm({
      title: '立绘几乎完全透明',
      body: `「${img.name}」的透明像素高达 ${pct}%，画面中几乎没有可见的不透明角色像素。是否仍要继续导入？`,
      confirmLabel: '仍然使用',
      cancelLabel: '取消导入',
    })
  }
  return true
}

export async function importFiles(files: Iterable<File>, role: ImportRole): Promise<void> {
  const all = Array.from(files)
  const project = all.find(isProjectFile)
  if (project) {
    await openProjectFile(project)
    return
  }

  const list = all.filter((f) => !f.type || f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name))
  if (list.length === 0) {
    useUI.getState().notify('请选择有效的图片文件（PNG / JPEG / WebP）或 .a2r 工程文件', 'warn')
    return
  }

  const used = new Set<'background' | 'character'>()
  for (const file of list) {
    let img: DecodedImage
    try {
      img = await decodeImage(file, textureLimit())
    } catch (e) {
      if (e instanceof DecodeError) {
        if (e.kind === 'heic') useUI.getState().notify(`当前浏览器无法直接解码 HEIC：${e.fileName}`, 'error')
        else useUI.getState().notify(`无法解码图片：${e.fileName}`, 'error')
      } else {
        useUI.getState().notify(e instanceof Error ? e.message : String(e), 'error')
      }
      continue
    }

    const target: 'background' | 'character' = role === 'auto' ? (img.hasTransparency ? 'character' : 'background') : role
    if (used.has(target)) {
      img.bitmap.close()
      continue
    }

    // 立绘透明像素预检查
    if (target === 'character') {
      const ok = await precheckCharacterAlpha(img)
      if (!ok) {
        img.bitmap.close()
        continue
      }
    }

    used.add(target)
    if (img.downscaled) {
      useUI
        .getState()
        .notify(
          `图片 ${img.sourceWidth}×${img.sourceHeight} 超出显存纹理上限，预览已等比缩放（导出仍按原分辨率）`,
          'info',
        )
    }

    const exif = target === 'background' ? await readExifCamera(file) : null

    const ref = registerAsset(img.bitmap, file, {
      name: img.name,
      sourceWidth: img.sourceWidth,
      sourceHeight: img.sourceHeight,
      hasTransparency: img.hasTransparency,
      exifFocal35mm: exif?.focalLength35mm ?? null,
      exifFovDeg: exif?.fovDeg ?? null,
    })

    if (target === 'background') {
      useApp.getState().setBackground(ref)
      if (exif) {
        useApp.getState().patchScene({ fovDeg: exif.fovDeg, fovAuto: true, fovSource: 'exif' }, false)
      }
      const seed = extractSeedFromBitmap(img.bitmap)
      useUI.getState().setDynamicSeed(seed)
      const exifHint = exif ? ` · EXIF ${exif.focalLength35mm}mm (${exif.fovDeg.toFixed(1)}°)` : ''
      useUI
        .getState()
        .notify(
          useApp.getState().started
            ? `已导入背景：${ref.name}${exifHint}（正在运行 MoGe-2 深度推理…）`
            : `已载入背景：${ref.name}${exifHint}`,
        )
    } else {
      useApp.getState().setCharacter(ref)
      const ratioPct = Math.round(img.transparentRatio * 100)
      useUI
        .getState()
        .notify(
          img.hasTransparency
            ? `已载入立绘：${ref.name}（透明背景 ${ratioPct}%）`
            : `已载入立绘：${ref.name}（无透明背景）`,
          img.hasTransparency ? 'info' : 'warn',
        )
    }

    if (role !== 'auto') break
  }
}

export function pickFiles(role: ImportRole): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = role === 'character' ? 'image/png,image/webp,image/*' : 'image/*,.heic,.heif'
  input.multiple = role === 'auto'
  input.onchange = () => {
    if (input.files?.length) void importFiles(input.files, role)
  }
  input.click()
}
