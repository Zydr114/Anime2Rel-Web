import { useEffect } from 'react'
import { getDepthResult, useDepth } from '@/state/depth'
import { characterInfo, useFusion } from '@/state/fusion'
import { applyPlacement, clearCandidates, placementIssue, previewCandidates, usePlacement, watchPlacement } from '@/state/placement'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { SectionCard } from '@/ui/SectionCard'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

export function AutoPlacement() {
  const doc = useApp((s) => s.doc)
  const patch = useApp((s) => s.patchAutomation)
  const { placement, heightMeters } = doc.automation
  const { candidates, showSupport } = usePlacement()
  const tool = useUI((s) => s.placeTool)
  const view = useUI((s) => s.viewMode)
  useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)
  useFusion((s) => s.warped)
  const depth = getDepthResult(doc.background?.id)
  const issue = placementIssue(doc)
  const feet = characterInfo(doc)?.contacts?.length
  const anchor = doc.fusion.ground ? '手动锚点' : feet ? feet === 2 ? '双脚接地' : '单点接地' : '轮廓底部'
  useEffect(watchPlacement, [])
  useEffect(() => {
    if (tool !== 'transform' || view !== 'composite') clearCandidates()
  }, [tool, view])

  const activate = () => {
    const ui = useUI.getState()
    ui.setPlaceTool('transform')
    if (ui.viewMode !== 'composite') ui.setViewMode('composite')
  }
  return (
    <SectionCard title="智能摆放" trailing={placement && !issue && <span className="md-chip">{anchor}</span>}>
      <SwitchRow
        label="点击地面自动摆放"
        description="在变换工具下点击落脚处，拖动时沿地面吸附"
        checked={placement}
        onChange={(on) => {
          if (on) activate()
          patch({ placement: on })
        }}
      />
      {placement && (
        <>
          {!!depth?.metricScale && (
            <>
              <SwitchRow label="指定目标身高" description="关闭时保持当前身高" checked={heightMeters !== null}
                onChange={(fixed) => patch({ heightMeters: fixed ? 1.65 : null })} />
              {heightMeters !== null && (
                <SliderField label="下次摆放身高" value={heightMeters} min={0.2} max={5} defaultValue={1.65}
                  format={(h) => h.toFixed(2) + ' m'} onChange={(h) => patch({ heightMeters: h })} />
              )}
            </>
          )}
          <SwitchRow label="显示可站立区域" description="颜色越实，支撑面越可靠" checked={showSupport}
            onChange={(on) => {
              if (on) activate()
              usePlacement.setState({ showSupport: on })
            }} />
          {(issue || !depth?.metricScale) && (
            <p role="status" className="text-[12px] m-0" style={{ color: 'var(--tertiary)' }}>
              {issue ?? '当前为相对深度，摆放时保留立绘大小'}
            </p>
          )}
          {candidates.length ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[12px]">
                <span>选择编号确认摆放</span>
                <Button variant="text" size="sm" onPress={clearCandidates}>取消预览</Button>
              </div>
              <div className="flex gap-1.5">
                {candidates.map((c, i) => (
                  <Button key={i} className="flex-1" size="sm" variant="tonal" onPress={() => applyPlacement(c)}>
                    {i + 1}{c.depthMeters !== null && ' · ' + c.depthMeters.toFixed(1) + ' m'}
                  </Button>
                ))}
              </div>
            </div>
          ) : (
            <Button variant="tonal" size="sm" className="w-full" isDisabled={!!issue} onPress={previewCandidates}>预览全图候选</Button>
          )}
        </>
      )}
    </SectionCard>
  )
}
