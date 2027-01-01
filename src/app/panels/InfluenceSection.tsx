import { DEFAULT_FUSION } from '@/fusion/model'
import { useApp } from '@/state/store'
import { SectionCard } from '@/ui/SectionCard'
import { SliderField } from '@/ui/SliderField'
import { SwitchRow } from '@/ui/SwitchRow'

const fields = [
  ['occlusion', '环境遮蔽'],
  ['bounce', '衣物与肤色反光'],
  ['reflection', '地面倒影'],
  ['roughness', '地面粗糙度'],
] as const

export function InfluenceSection({ warning, metric }: { warning: string | null; metric: boolean }) {
  const influence = useApp((s) => s.doc.fusion.influence)
  const patch = useApp((s) => s.patchFusionSection)
  return (
    <SectionCard title="角色对环境的影响">
      <SwitchRow
        label="仅显示环境影响"
        description="隐藏立绘，保留投影、遮蔽、反光和倒影。导出时同样生效。"
        checked={influence.hideCharacter}
        onChange={(hideCharacter) => patch('influence', { hideCharacter })}
      />
      <p className="text-[12px] m-0 leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
        {warning ?? (!metric
          ? '以下效果需要米制背景深度。'
          : '角色会遮挡附近地面和墙面的环境光，并把自身颜色反射到表面。瓷砖等光滑地面可增加倒影，粗糙度越高，倒影越模糊。')}
      </p>
      {fields.map(([key, label]) => (
        <SliderField
          key={key}
          label={label}
          value={influence[key]}
          disabled={!!warning || !metric || (key === 'roughness' && !influence.reflection)}
          min={0}
          max={1}
          step={0.01}
          defaultValue={DEFAULT_FUSION.influence[key]}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(value) => patch('influence', { [key]: value })}
        />
      ))}
    </SectionCard>
  )
}
