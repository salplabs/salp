import { OutlineNav } from '@salplabs/ui'
import { featureKindPlural } from '~/project/featurePlanning'
import type { FeatureStudio } from '../createFeatureStudio'

const capitalized = (text: string) => text.replace(/^./, letter => letter.toUpperCase())

/** Every kind, always in view; icons only in a narrow pane, as the editor measures it. */
export function KindRail(props: {
  studio: FeatureStudio
  /** Icons only: each names itself in a tooltip. */
  compact: boolean
}) {
  const studio = props.studio
  return (
    <OutlineNav
      ariaLabel="Feature kinds"
      compact={props.compact}
      class={`shrink-0 overflow-y-auto border-e border-[var(--salp-divider-color)] ${props.compact ? 'w-12 p-1.5' : 'w-48 p-2'}`}
      value={studio.browse.searching() ? null : studio.view.kind}
      onValueChange={kind => studio.act.setKind(kind)}
      groups={[
        {
          id: 'kinds',
          label: 'Start from',
          items: studio.kinds().map(kind => ({
            id: kind.id,
            label: capitalized(featureKindPlural(kind)),
            icon: kind.icon,
            disabled: studio.busy()
          }))
        }
      ]}
    />
  )
}
