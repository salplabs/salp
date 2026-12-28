import { useEditorServices } from './useEditorServices'
import { createMemo, For, Show } from 'solid-js'
import { Divider, Icon, Input, Select, ToggleGroup, ToolbarRow, classes } from '@salpland/ui'
import type { EditorGroupServices, EditorGroupSnapshot } from './contracts'
import { EditorToolbarAction } from './EditorToolbarAction'

/** Definition-owned actions and selectors share the active tab's continuous surface. */
export function EditorToolbar(props: {
  group: EditorGroupSnapshot
  services: EditorGroupServices | undefined
}) {
  const { value: services, current: commands } = useEditorServices(() => props.services)
  // Tabs without actions (code, audio…) get no bar at all rather than a strip repeating the path.
  const visible = createMemo(
    () =>
      props.group.controls.length > 0 ||
      props.group.toolbar.some(group =>
        group.entries.some(entry => entry.type === 'action' || entry.type === 'search')
      )
  )
  // Only the first trailing group pushes; auto margins on each would spread them across the bar.
  const firstEnd = createMemo(
    () => props.group.toolbar.find(group => group.placement === 'end')?.id
  )
  return (
    <Show when={visible()}>
      <ToolbarRow
        aria-label="Editor actions"
        class="salp-native-editor-toolbar min-h-9 shrink-0 gap-1 !rounded-none !border-0 !bg-[var(--salp-surface)] px-2 py-1"
        data-salp-editor-action-bar
      >
        <For each={props.group.controls} keyed={control => control.id}>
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
                  if (value) commands()?.selectControl(control().id, value)
                }}
              />
            </div>
          )}
        </For>
        <For each={props.group.toolbar} keyed={group => group.id}>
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
                    when={entry().type === 'action'}
                    fallback={
                      <Show
                        when={entry().type === 'search'}
                        fallback={
                          <Show
                            when={entry().type === 'divider'}
                            fallback={<span class="min-w-4 flex-1" />}
                          >
                            <Divider orientation="vertical" spacing="xs" class="h-4" />
                          </Show>
                        }
                      >
                        <Input
                          ariaLabel={entry().title}
                          placeholder={entry().placeholder}
                          value={entry().value ?? ''}
                          leading={<Icon name="search" />}
                          size="xs"
                          class="w-48 min-w-24"
                          onValueChange={value => commands()?.search(entry().id, value)}
                          inputProps={{
                            onKeyDown: event => commands()?.searchKey(entry().id, event)
                          }}
                        />
                      </Show>
                    }
                  >
                    <EditorToolbarAction entry={entry()} services={services()} />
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
