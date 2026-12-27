import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button as Trigger, ColorArea, ColorSlider, ColorThumb, Dialog, DialogTrigger, Popover, SliderTrack,
  parseColor, type Color,
} from 'react-aria-components'
import { parseHex } from '@/algo/color'
import { useApp } from '@/state/store'
import { Button } from './Button'

interface ColorFieldProps {
  label: string
  value: string
  disabled?: boolean
  layout?: 'row' | 'inline' | 'swatch'
  onChange: (hex: string) => void
}

/** 所有颜色入口使用 sRGB #rrggbb，光源的线性空间转换留在面板中。 */
export function ColorField({ label, value, disabled, layout = 'row', onChange }: ColorFieldProps) {
  const hex = parseHex(value) ?? '#000000'
  return (
    <DialogTrigger>
      <Trigger className={`md-color-trigger ${layout}`} aria-label={label} isDisabled={disabled}>
        {layout !== 'swatch' && <span>{label}</span>}
        <span className="md-color-swatch" style={{ backgroundColor: hex }} />
      </Trigger>
      <Popover placement={layout === 'inline' ? 'bottom start' : 'bottom end'} className="md-color-popover">
        <Dialog aria-label={label + '取色器'} className="outline-none">
          {({ close }) => <Picker label={label} value={hex} onChange={onChange} close={close} />}
        </Dialog>
      </Popover>
    </DialogTrigger>
  )
}

function Picker({ label, value, onChange, close }: ColorFieldProps & { close: () => void }) {
  // 灰色和黑色无法从 HEX 还原色相。保留拖动中的 HSB，避免调整色相后色板跳回红色。
  const [selection, setSelection] = useState(() => parseColor(value).toFormat('hsb'))
  const color = selection.toString('hex').toLowerCase() === value ? selection : parseColor(value).toFormat('hsb')
  const editing = useRef(false)
  const finish = useCallback(() => {
    if (!editing.current) return
    editing.current = false
    useApp.getState().endGesture()
  }, [])
  useEffect(() => finish, [finish])

  const change = (next: Color) => {
    setSelection(next)
    const hex = next.toString('hex').toLowerCase()
    if (hex === value) return
    if (!editing.current && !useApp.getState().gestureBase) {
      editing.current = true
      useApp.getState().beginGesture()
    }
    onChange(hex)
  }
  const controls = { value: color, onChange: change, onChangeEnd: finish }
  const commit = (hex: string) => {
    if (hex !== value) {
      setSelection(parseColor(hex).toFormat('hsb'))
      onChange(hex)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2.5">
        <span className="md-color-swatch" style={{ backgroundColor: value }} />
        <span className="flex-1 font-semibold">{label}</span>
        <Button size="sm" variant="tonal" onPress={close}>完成</Button>
      </div>
      <ColorArea {...controls} aria-label="饱和度和明度" colorSpace="hsb" xChannel="saturation" yChannel="brightness" className="md-color-area">
        <ColorThumb className="md-color-thumb" />
      </ColorArea>
      <ColorSlider {...controls} aria-label="色相" colorSpace="hsb" channel="hue">
        <SliderTrack className="md-hue-track">
          <ColorThumb className="md-color-thumb" />
        </SliderTrack>
      </ColorSlider>
      <div className="grid grid-cols-[2fr_1fr_1fr_1fr] gap-2">
        <Channel label="HEX" value={value.toUpperCase()} onCommit={(text) => {
          const hex = parseHex(text)
          if (hex) commit(hex)
        }} />
        {['R', 'G', 'B'].map((channel, i) => {
          const offset = 1 + 2 * i
          return (
            <Channel key={channel} label={channel} value={String(parseInt(value.slice(offset, offset + 2), 16))}
              onCommit={(text) => {
                if (!/^\d{1,3}$/.test(text) || Number(text) > 255) return
                commit(value.slice(0, offset) + Number(text).toString(16).padStart(2, '0') + value.slice(offset + 2))
              }} />
          )
        })}
      </div>
    </div>
  )
}

/** 输入过程中允许不完整的数值，回车或移开焦点时提交，非法输入回显原值。 */
function Channel({ label, value, onCommit }: { label: string; value: string; onCommit: (text: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <label className="md-color-channel">
      {label}
      <input
        type="text"
        inputMode={label === 'HEX' ? 'text' : 'numeric'}
        autoComplete="off"
        spellCheck={false}
        value={draft ?? value}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => {
          if (draft !== null) onCommit(draft.trim())
          setDraft(null)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            e.currentTarget.blur()
          } else if (e.key === 'Escape' && draft !== null) {
            e.stopPropagation()
            setDraft(null)
          }
        }}
      />
    </label>
  )
}
