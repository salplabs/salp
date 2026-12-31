import { createSignal, For, Show } from 'solid-js'
import { Button, TabList, TabsRoot, TabTrigger } from '@salplabs/ui'
import type { GitConflictResolution, GitDiff } from '@salplabs/ide-runtime/protocol'

type Side = 'base' | 'ours' | 'theirs'
export function ConflictResolution(props: {
  conflict: NonNullable<GitDiff['conflict']>
  disabled: boolean
  busy: boolean
  onResolve(side: GitConflictResolution): void
  onEdit(): void
}) {
  const [side, setSide] = createSignal<Side>('ours')
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
      <p class="text-xs text-[var(--salp-text-muted)]">
        Compare the common base, ours and theirs. Accepting a side stages the resolution.
      </p>
      <div class="flex flex-wrap gap-2">
        <Button
          size="xs"
          disabled={props.disabled}
          loading={props.busy}
          onClick={() => props.onResolve('ours')}
        >
          Accept ours
        </Button>
        <Button size="xs" disabled={props.disabled} onClick={() => props.onResolve('theirs')}>
          Accept theirs
        </Button>
        <Button size="xs" variant="soft" disabled={props.disabled} onClick={props.onEdit}>
          Edit result
        </Button>
        <Button
          size="xs"
          variant="soft"
          disabled={props.disabled}
          onClick={() => props.onResolve('workingTree')}
        >
          Mark result resolved
        </Button>
      </div>
      <TabsRoot value={side()} onValueChange={value => setSide(value as Side)}>
        <TabList ariaLabel="Conflict comparison" variant="panel">
          <For each={['base', 'ours', 'theirs'] as const}>
            {value => (
              <TabTrigger value={value}>
                {value.charAt(0).toUpperCase() + value.slice(1)}
              </TabTrigger>
            )}
          </For>
        </TabList>
      </TabsRoot>
      <Show
        when={!props.conflict.binary}
        fallback={
          <p class="text-sm text-[var(--salp-text-muted)]">
            This conflict contains binary data. Accept a side or edit it with its asset editor.
          </p>
        }
      >
        <pre class="min-h-32 flex-1 overflow-auto whitespace-pre rounded-md bg-[var(--salp-surface-muted)] p-3 font-mono text-xs">
          {props.conflict[side()] ?? '(file absent in this version)'}
        </pre>
      </Show>
    </div>
  )
}
