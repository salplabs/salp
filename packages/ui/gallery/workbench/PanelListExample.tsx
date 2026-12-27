import { createSignal, Show } from 'solid-js'
import { Card, Icon, PanelList, PanelListRow, TreeActionButton } from '@salpland/ui'

type ExampleFile = { id: string; label: string; path: string; icon: string; member: boolean }

const FILES: ExampleFile[] = [
  {
    id: 'behavior',
    label: 'Firefly behavior',
    path: 'BP/entities/firefly.json',
    icon: 'braces',
    member: true
  },
  {
    id: 'client',
    label: 'Firefly client entity',
    path: 'RP/entity/firefly.entity.json',
    icon: 'box',
    member: true
  },
  ...Array.from({ length: 200 }, (_, index) => ({
    id: `texture-${index}`,
    label: `Texture ${index}`,
    path: `RP/textures/entity/firefly_${index}.png`,
    icon: 'image',
    member: false
  }))
]

/** A virtualized two-line list with group members above candidates, as in the tab group panel. */
export function PanelListExample() {
  const [focused, setFocused] = createSignal<string | null>('behavior')
  const [last, setLast] = createSignal('Choose a file.')
  const members = FILES.filter(file => file.member).length
  return (
    <Card
      title="Panel list"
      description="Fixed-height, virtualized rows that match command palette results."
    >
      <div class="flex flex-col gap-2 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] py-1">
        <PanelList
          items={FILES}
          itemKey={file => file.id}
          label="Files"
          focused={focused()}
          onFocusedChange={setFocused}
          selection={focused() ? [focused()!] : []}
          onOpen={file => setLast(`Opened ${file.label}`)}
          renderRow={context => (
            <PanelListRow
              label={context.item.label}
              selected={context.selected}
              focused={context.focused}
              aria-current={context.index === 0 ? 'true' : undefined}
              class={
                context.index === members
                  ? 'before:absolute before:inset-x-3 before:-top-px before:h-px before:bg-[var(--salp-divider-color)]'
                  : undefined
              }
              icon={<Icon name={context.item.icon} size={16} />}
              description={context.item.path}
              decorations={
                <Show when={context.index === 0}>
                  <Icon
                    name="check"
                    size={14}
                    label="Current file"
                    class="text-[var(--salp-accent)]"
                  />
                </Show>
              }
              actions={
                <Show
                  when={context.item.member}
                  fallback={
                    <TreeActionButton
                      icon="plus"
                      size="sm"
                      reveal="hover"
                      tooltip="Add to group"
                      label={`Add ${context.item.label} to group`}
                      onClick={event => {
                        event.stopPropagation()
                        setLast(`Added ${context.item.label}`)
                      }}
                    />
                  }
                >
                  <TreeActionButton
                    icon="x"
                    size="sm"
                    reveal="hover"
                    tooltip="Remove from group"
                    label={`Remove ${context.item.label} from group`}
                    onClick={event => {
                      event.stopPropagation()
                      setLast(`Removed ${context.item.label}`)
                    }}
                  />
                </Show>
              }
            />
          )}
        />
        <footer class="border-t border-[var(--salp-divider-color)] px-3 pt-2 pb-1">
          <p role="status" class="text-3xs text-[var(--salp-text-dimmed)]">
            {last()}
          </p>
        </footer>
      </div>
    </Card>
  )
}
