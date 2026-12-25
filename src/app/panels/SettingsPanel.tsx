/** 「设置」面板：主题配色与明暗模式 + 深度模型/来源/推理后端/精度/缓存完整管理。 */
import { useEffect, useState } from 'react'
import { hasModelSource, MODEL_IDS, MODEL_SOURCES, modelPrecisions, type ModelId, type ModelSource } from '@/depth/models'
import { clearModelCache, modelCacheSize, reloadDepth } from '@/depth/service'
import { colormapCssGradient, DEPTH_COLORMAPS } from '@/spatial/depthColormap'
import { useDepth, type DepthSettings } from '@/state/depth'
import { useEngine } from '@/state/engine'
import { useUI, type ColorMode, type ThemePreset } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { Segmented } from '@/ui/Segmented'
import { SelectField } from '@/ui/SelectField'

const MODEL_LABELS: Record<ModelId, string> = {
  'moge-2-vits-normal': 'MoGe-2 ViT-S Normal（深度 / 法线 / FOV）',
  'depth-anything-v2-metric-indoor-small': 'Depth Anything V2 Metric · 室内',
  'depth-anything-v2-metric-outdoor-small': 'Depth Anything V2 Metric · 室外',
  'depth-anything-v2-small': 'Depth Anything V2 Small（相对深度）',
}

const SOURCE_LABELS: Record<ModelSource, string> = {
  modelscope: 'ModelScope 魔搭',
  hf: 'Hugging Face',
  self: '本站自托管',
}

const MODE_OPTIONS: readonly { value: ColorMode; label: string }[] = [
  { value: 'dark', label: '深色' },
  { value: 'light', label: '浅色' },
]

const THEME_OPTIONS: readonly { value: ThemePreset; label: string }[] = [
  { value: 'champagne-film', label: '暖灰 · 香槟金' },
  { value: 'studio-neutral', label: '中性暗灰' },
  { value: 'photo-dynamic', label: '从当前背景动态取色' },
  { value: 'sky-teal', label: '晴空青蓝' },
]

const formatBytes = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`

export function SettingsPanel() {
  const themePreset = useUI((s) => s.themePreset)
  const setThemePreset = useUI((s) => s.setThemePreset)
  const colorMode = useUI((s) => s.colorMode)
  const setColorMode = useUI((s) => s.setColorMode)
  const depthColormap = useUI((s) => s.depthColormap)
  const setDepthColormap = useUI((s) => s.setDepthColormap)
  const openTour = useUI((s) => s.openTour)
  const notify = useUI((s) => s.notify)

  const settings = useDepth((s) => s.settings)
  const model = useDepth((s) => s.model)
  const capabilities = useEngine((s) => s.capabilities)
  const [cacheBytes, setCacheBytes] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    modelCacheSize().then(
      (n) => alive && setCacheBytes(n),
      () => alive && setCacheBytes(null),
    )
    return () => {
      alive = false
    }
  }, [model.state])

  const updateModelSettings = (patch: Partial<DepthSettings>) => {
    const prev = useDepth.getState().settings
    if ((Object.keys(patch) as (keyof DepthSettings)[]).every((k) => prev[k] === patch[k])) return
    useDepth.getState().setSettings(patch)
    reloadDepth()
    notify('已切换深度模型配置，正在重新加载…')
  }

  const precisions = modelPrecisions(settings.modelId)
  const selfOnly = !hasModelSource(settings.modelId, 'hf') && !hasModelSource(settings.modelId, 'modelscope')

  return (
    <div className="space-y-3">
      <SectionCard title="外观与配色">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13.5px]" style={{ color: 'var(--on-surface-variant)' }}>
            明暗模式
          </span>
          <Segmented value={colorMode} options={MODE_OPTIONS} onChange={setColorMode} />
        </div>

        <SelectField
          label="界面色板"
          value={themePreset}
          options={THEME_OPTIONS}
          onChange={setThemePreset}
        />

        <div className="space-y-1.5">
          <SelectField
            label="深度图配色"
            value={depthColormap}
            options={DEPTH_COLORMAPS.map((c) => ({ value: c.id, label: c.label }))}
            onChange={setDepthColormap}
          />
          <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>远</span>
            <div className="h-2 flex-1 rounded-full" style={{ background: colormapCssGradient(depthColormap) }} />
            <span>近</span>
          </div>
        </div>
      </SectionCard>

      <SectionCard title="深度模型与推理引擎">
        <SelectField
          label="深度估计模型"
          value={settings.modelId}
          options={MODEL_IDS.map((id) => ({ value: id, label: MODEL_LABELS[id] }))}
          onChange={(modelId) => updateModelSettings({ modelId, precision: 'auto' })}
        />

        <SelectField
          label="权重来源"
          value={settings.source}
          options={MODEL_SOURCES.map((s) => ({ value: s, label: SOURCE_LABELS[s] }))}
          onChange={(source) => updateModelSettings({ source })}
        />

        {selfOnly && settings.source !== 'self' && (
          <p className="text-[12px] m-0" style={{ color: 'var(--tertiary)' }}>
            该模型仅提供本地自托管权重，将自动使用本地权重。
          </p>
        )}

        <div className="grid grid-cols-2 gap-2.5">
          <SelectField
            label="推理设备"
            value={settings.device}
            options={[
              { value: 'auto', label: '自动' },
              { value: 'webgpu', label: 'WebGPU' },
              { value: 'wasm', label: 'WASM (CPU)' },
            ]}
            onChange={(device) => updateModelSettings({ device })}
          />
          <SelectField
            label="模型精度"
            value={settings.precision}
            options={[{ value: 'auto', label: '自动' }, ...precisions.map((p) => ({ value: p, label: p.toUpperCase() }))]}
            onChange={(precision) => updateModelSettings({ precision })}
          />
        </div>

        <div
          className="rounded-xl p-3 text-[12.5px] space-y-1"
          style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
        >
          <div className="flex justify-between">
            <span>渲染引擎</span>
            <span className="mono">{capabilities?.backend?.toUpperCase() ?? '初始化中'}</span>
          </div>
          {model.state === 'ready' && (
            <div className="flex justify-between">
              <span>当前模型会话</span>
              <span className="mono">
                {model.info.device.toUpperCase()} · {model.info.precision.toUpperCase()} · {Math.round(model.info.initMs)} ms
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span>浏览器模型缓存</span>
            <span className="mono">{cacheBytes === null ? '—' : formatBytes(cacheBytes)}</span>
          </div>
        </div>

        <div className="flex gap-2 pt-0.5">
          <Button variant="outlined" size="sm" className="flex-1" onPress={() => reloadDepth()}>
            重新加载模型
          </Button>
          <Button
            variant="outlined"
            size="sm"
            className="flex-1"
            onPress={() => {
              void clearModelCache().then((ok) => {
                if (ok) notify('已清空模型缓存并重新加载')
                setCacheBytes(0)
              })
            }}
          >
            清理缓存
          </Button>
        </div>
      </SectionCard>

      <SectionCard title="关于与许可">
        <div className="flex items-center justify-between text-[13px]">
          <span style={{ color: 'var(--on-surface)' }}>Anime2Rel</span>
          <span className="mono text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            v{__APP_VERSION__} · {__APP_COMMIT__}
          </span>
        </div>

        <p className="m-0 text-[12.5px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
          本软件依据 GNU General Public License v3.0（GPL-3.0-or-later）开源发布。所有图像处理与深度推理均在浏览器本地执行。
        </p>

        {capabilities && (
          <div
            className="rounded-xl p-2.5 text-[12px] space-y-1"
            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
          >
            <div className="flex justify-between gap-2">
              <span>最大纹理尺寸</span>
              <span className="mono">{capabilities.maxTextureSize} px</span>
            </div>
            <div className="flex justify-between gap-2">
              <span>Shader F16</span>
              <span className="mono">{capabilities.shaderF16 ? '支持' : '不支持'}</span>
            </div>
            {capabilities.adapter && (
              <div className="flex justify-between gap-3">
                <span className="shrink-0">图形适配器</span>
                <span className="mono truncate text-right" title={capabilities.adapter}>
                  {capabilities.adapter}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px]">
          <a
            href="./LICENSE.txt"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4 hover:brightness-110"
            style={{ color: 'var(--primary)' }}
          >
            GPL-3.0 许可证全文
          </a>
          <a
            href="./THIRD_PARTY_NOTICES.txt"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4 hover:brightness-110"
            style={{ color: 'var(--primary)' }}
          >
            第三方依赖与模型声明
          </a>
        </div>

        <Button variant="tonal" size="sm" className="w-full" onPress={() => openTour()}>
          重新查看新手引导
        </Button>
      </SectionCard>
    </div>
  )
}
