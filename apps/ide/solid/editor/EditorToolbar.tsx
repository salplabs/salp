import { createMemo, For, Show } from 'solid-js'
import { Divider, Select, ToggleGroup, ToolbarRow, classes } from '@salplabs/ui'
import { resolveEditorActionEntries } from '~/workbench/editor/editorActions'
import type { EditorGroup } from '../runtime/editor/group'
import { EditorToolbarAction } from './EditorToolbarAction'

/** Definition-owned actions and selectors share the active tab's continuous surface. */
export function EditorToolbar(props: {
  group: Pick<EditorGroup, 'toolbar' | 'controls' | 'actionContext'>
}) {
  const rows = createMemo(() =>
    props.group
      .toolbar()
      .map(group => ({
        ...group,
        entries: resolveEditorActionEntries(group).map((entry, index) => ({
          id: 'id' in entry ? entry.id : `${group.id}:${index}`,
          action: 'type' in entry ? undefined : entry
        }))
      }))
      .filter(({ entries }) => entries.length)
  )
  // Only the first trailing group pushes; auto margins on each would spread them across the bar.
  const firstEnd = createMemo(() => rows().find(group => group.placement === 'end')?.id)
  return (
    // Tabs without actions (code, audio…) get no bar at all rather than a strip repeating the path.
    <Show when={props.group.controls().length > 0 || rows().length > 0}>
      <ToolbarRow
        aria-label="Editor actions"
        class="salp-native-editor-toolbar min-h-9 shrink-0 gap-1 !rounded-none !border-0 !bg-[var(--salp-surface)] px-2 py-1"
        data-salp-editor-action-bar
      >
        <For each={props.group.controls()} keyed={control => control.id}>
          {control => (
            <div class="flex shrink-0 items-center gap-1.5" data-editor-control={control().id}>
              <span class="shrink-0 text-2xs text-[var(--salp-text-muted)]">{control().label}</span>
              <Select
                ariaLabel={control().label}
                size="xs"
                class="w-44"
                value={control().value}
                options={control().items}
                onValueChange={value => {
                  if (value) void control().select(value)
                }}
              />
            </div>
          )}
        </For>
        <For each={rows()} keyed={group => group.id}>
          {group => (
            <ToggleGroup
              ariaLabel={group().label ?? 'Editor actions'}
              density="compact"
              class={classes(
                'min-w-0',
                group().placement === 'end'
                  ? group().id === firstEnd()
                    ? 'ms-auto shrink-0'
                    : 'shrink-0'
                  : 'overflow-x-auto [scrollbar-width:none]'
              )}
            >
              <For each={group().entries} keyed={entry => entry.id}>
                {entry => (
                  <Show
                    when={entry().action}
                    fallback={<Divider orientation="vertical" spacing="xs" class="h-4" />}
                  >
                    <EditorToolbarAction
                      // Every new entry is read again, although its action may be the same object.
                      action={entry().action!}
                      expanded={group().displayMode === 'expanded'}
                      context={props.group.actionContext()}
                    />
                  </Show>
                )}
              </For>
            </ToggleGroup>
          )}
        </For>
      </ToolbarRow>
    </Show>
  )
}
