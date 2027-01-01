import { createMemo, For, Show } from 'solid-js'
import { Badge, Icon, ListGroup, ListItem } from '@salplabs/ui'
import type { FeaturePlan } from '~/project/featurePlanning'

/** The files a create writes, from its plan; files it would replace stand out. */
export function WriteSummary(props: { plan: FeaturePlan; onOpen(path: string): void }) {
  const conflicts = createMemo(() => new Set(props.plan.conflicts))
  const created = () =>
    props.plan.operations.filter(
      operation => operation.policy === 'create' && !conflicts().has(operation.path)
    ).length
  const merged = () =>
    props.plan.operations.filter(operation => operation.policy === 'merge').length
  const summary = () =>
    [
      created() && `${created()} new file${created() === 1 ? '' : 's'}`,
      merged() && `${merged()} updated`,
      conflicts().size && `${conflicts().size} replaced`
    ]
      .filter(Boolean)
      .join(' · ')
  return (
    <div class="flex flex-col gap-2">
      <p class="text-xs text-[var(--salp-text-muted)]">{summary()}</p>
      <ListGroup>
        <For each={props.plan.operations} keyed={operation => operation.path}>
          {operation => {
            const replaces = () => conflicts().has(operation().path)
            const exists = () => replaces() || operation().policy === 'merge'
            return (
              <ListItem
                density="compact"
                class={
                  replaces()
                    ? 'bg-[color-mix(in_srgb,var(--salp-warning)_10%,transparent)]'
                    : undefined
                }
                leading={
                  <Icon
                    name={
                      replaces()
                        ? 'triangle-alert'
                        : operation().policy === 'merge'
                          ? 'file-pen'
                          : 'file-plus'
                    }
                    size={14}
                    class={
                      replaces() ? 'text-[var(--salp-warning)]' : 'text-[var(--salp-text-muted)]'
                    }
                  />
                }
                title={<span class="font-mono font-normal">{operation().path}</span>}
                onActivate={exists() ? () => props.onOpen(operation().path) : undefined}
                activateLabel={`Open ${operation().path}`}
                actions={
                  <Show
                    when={replaces()}
                    fallback={
                      <span class="hidden text-xs text-[var(--salp-text-muted)] @md/main:inline">
                        {operation().policy === 'merge' ? operation().label : 'New'}
                      </span>
                    }
                  >
                    <Badge size="xs" tone="warning" variant="soft">
                      Replaces
                    </Badge>
                  </Show>
                }
              />
            )
          }}
        </For>
      </ListGroup>
    </div>
  )
}
