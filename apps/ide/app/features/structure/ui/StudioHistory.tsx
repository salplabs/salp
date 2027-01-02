import { For } from 'solid-js'
import { whileShown } from '@salplabs/ui/view-shown'
import { Button, InspectorSection } from '@salplabs/ui'
import type { SpatialRuntime } from './useSpatialRuntime'

export function StudioHistory(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  const history = whileShown(props.runtime.source.history)
  return (
    <InspectorSection
      label="History"
      icon="history"
      density="dense"
      collapsible
      meta={
        history().entries.length
          ? `${history().entries.length} edit${history().entries.length === 1 ? '' : 's'}`
          : 'No edits yet'
      }
    >
      <Button
        size="xs"
        variant="ghost"
        icon="file"
        active={history().index === 0}
        class="w-full justify-start"
        onClick={() => void s.jumpHistory(0)}
      >
        Opened
      </Button>
      <For each={history().entries}>
        {(entry, index) => (
          <Button
            size="xs"
            variant="ghost"
            icon="history"
            active={history().index === index() + 1}
            class="w-full justify-start"
            onClick={() => void s.jumpHistory(index() + 1)}
          >
            <span class="min-w-0 flex-1 truncate text-left">{entry.label}</span>
            <span class="pl-2 tabular-nums text-[var(--salp-text-muted)]">
              {entry.count?.toLocaleString()}
            </span>
          </Button>
        )}
      </For>
    </InspectorSection>
  )
}
