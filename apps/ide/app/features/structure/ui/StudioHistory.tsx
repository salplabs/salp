import { For } from 'solid-js'
import { Button, InspectorSection } from '@salplabs/ui'
import type { SpatialRuntime } from './useSpatialRuntime'

export function StudioHistory(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  return (
    <InspectorSection
      label="History"
      icon="history"
      density="dense"
      collapsible
      meta={
        s.persisted.history.entries.length
          ? `${s.persisted.history.entries.length} edit${s.persisted.history.entries.length === 1 ? '' : 's'}`
          : 'No edits yet'
      }
    >
      <Button
        size="xs"
        variant="ghost"
        icon="file"
        active={s.persisted.history.index === 0}
        class="w-full justify-start"
        onClick={() => void s.jumpHistory(0)}
      >
        Opened
      </Button>
      <For each={s.persisted.history.entries}>
        {(entry, index) => (
          <Button
            size="xs"
            variant="ghost"
            icon="history"
            active={s.persisted.history.index === index() + 1}
            class="w-full justify-start"
            onClick={() => void s.jumpHistory(index() + 1)}
          >
            <span class="min-w-0 flex-1 truncate text-left">{entry.label}</span>
            <span class="pl-2 tabular-nums text-[var(--salp-text-muted)]">
              {entry.count.toLocaleString()}
            </span>
          </Button>
        )}
      </For>
    </InspectorSection>
  )
}
