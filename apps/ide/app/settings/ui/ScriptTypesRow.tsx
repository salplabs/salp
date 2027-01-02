import { createEffect, For, Show } from 'solid-js'
import { Button, SettingRow } from '@salplabs/ui'
import type { ScriptTypes } from '../scriptTypes'

/** The Minecraft modules of the project's scripts, and the only way to update their types. */
export function ScriptTypesRow(props: {
  types: ScriptTypes
  highlighted?: string | null
  query?: string
}) {
  createEffect(
    () => ({ types: props.types, connected: props.types.connected() }),
    ({ types }) => void types.load()
  )
  const modules = () => props.types.state().modules
  return (
    <SettingRow
      data-setting="script-types"
      label="Modules"
      description="Your manifests and target version select the versions. Update looks for newer types of the same versions; Salp never does on its own."
      query={props.query}
      highlighted={props.highlighted === 'script-types'}
    >
      <div class="w-full max-w-md space-y-2">
        <Show
          when={modules()?.length}
          fallback={
            <p class="text-xs text-[var(--salp-text-muted)]">
              {!props.types.connected()
                ? 'Open a project to see its modules.'
                : modules()
                  ? 'Salp has downloaded no types for this project.'
                  : 'Reading the modules…'}
            </p>
          }
        >
          <ul class="space-y-1 rounded-lg border border-[var(--salp-divider-color)] bg-[var(--salp-surface)] px-3 py-2">
            <For each={modules() ?? []} keyed={module => `${module.pack ?? ''}/${module.name}`}>
              {module => (
                <li class="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <span class="text-[var(--salp-text-highlighted)]">{module().name}</span>
                  <span class="text-xs text-[var(--salp-text-muted)]">
                    {module().pack ? `${module().version} · ${module().pack}` : module().version}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={props.types.connected()}>
          <Button
            size="sm"
            variant="outline"
            icon="refresh-cw"
            aria-label="Update Script API types"
            loading={props.types.state().updating}
            disabled={props.types.state().updating}
            onClick={() => void props.types.update()}
          >
            Update
          </Button>
        </Show>
        <Show when={props.types.state().error}>
          {error => <p class="text-xs text-[var(--salp-text-muted)]">{error()}</p>}
        </Show>
      </div>
    </SettingRow>
  )
}
