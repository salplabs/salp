import { createMemo, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList
} from '@ui-sdk/solid/command'
import { Icon } from './primitives'
import { controlStyles as c } from './controls.styles'
import { classes } from './classes'

export type QuickPickItem = {
  id: string
  label: string
  icon?: string
  /** A short trailing note, like where the item comes from. */
  detail?: string
  disabled?: boolean
}
export type QuickPickSection<TItem extends QuickPickItem = QuickPickItem> = {
  id: string
  label: string
  items: readonly TItem[]
}
export type QuickPickProps<TItem extends QuickPickItem = QuickPickItem> = {
  /** Names the search field. */
  label: string
  /** Names the list of results. */
  listLabel: string
  placeholder?: string
  query: string
  onQueryChange(query: string): void
  /** Ranked by the host; the list keeps their order. */
  sections: readonly QuickPickSection<TItem>[]
  onSelect(item: TItem): void
  /** Escape closes the picker instead of first clearing the search. */
  onEscape?: () => void
  onInputBlur?: (event: FocusEvent) => void
  inputRef?: (input: HTMLInputElement) => void
  emptyText?: string
  /** Shown beside the search field, like the key that closes the picker. */
  trailing?: JSX.Element
  class?: JSX.ClassValue
}

/** A search field over grouped, host-ranked results; ui-sdk's Command keeps focus in the field. */
export function QuickPick<TItem extends QuickPickItem>(props: QuickPickProps<TItem>) {
  const items = createMemo(() => props.sections.flatMap(section => section.items))
  return (
    <Command
      class={classes('salp-quick-pick flex min-h-0 flex-col', props.class)}
      filter={false}
      query={props.query}
      onQueryChange={query => props.onQueryChange(query)}
      onAction={id => {
        const item = items().find(candidate => candidate.id === id)
        if (item) props.onSelect(item)
      }}
    >
      <div class="flex items-center gap-2 border-b border-[var(--salp-border)] p-2">
        <div class={classes(c.field, 'flex-1')} data-size="sm">
          <div class={c.frame}>
            <CommandInput
              ref={(element: HTMLInputElement) => props.inputRef?.(element)}
              class={c.input}
              aria-label={props.label}
              placeholder={props.placeholder}
              onKeyDown={(event: KeyboardEvent) => {
                if (event.key !== 'Escape' || !props.onEscape) return
                event.preventDefault()
                props.onEscape()
              }}
              onBlur={(event: FocusEvent) => props.onInputBlur?.(event)}
            />
          </div>
        </div>
        {props.trailing}
      </div>
      <CommandEmpty class="p-3 text-xs empty:p-0 text-[var(--salp-text-muted)]">
        {props.emptyText ?? 'No results'}
      </CommandEmpty>
      <CommandList
        class="min-h-0 flex-1 overflow-y-auto p-1 empty:hidden"
        aria-label={props.listLabel}
      >
        <For each={props.sections}>
          {section => (
            <CommandGroup class="py-0.5">
              <CommandGroupLabel class="px-2 pb-0.5 pt-1.5 text-2xs font-medium text-[var(--salp-text-muted)]">
                {section.label}
              </CommandGroupLabel>
              <For each={section.items}>
                {item => (
                  <CommandItem
                    value={item.id}
                    label={item.label}
                    disabled={item.disabled}
                    aria-label={item.label}
                    aria-description={item.detail}
                    class="salp-quick-pick-item flex h-[30px] cursor-default select-none items-center gap-2 rounded-md px-2 text-ui text-[var(--salp-text)] data-[highlighted]:bg-[var(--salp-state-focus)] data-[highlighted]:text-[var(--salp-text-highlighted)] data-[disabled]:opacity-45"
                  >
                    <Show when={item.icon}>
                      {icon => (
                        <Icon
                          name={icon()}
                          size={16}
                          class="shrink-0 text-[var(--salp-text-muted)]"
                        />
                      )}
                    </Show>
                    <span class="min-w-0 flex-1 truncate">{item.label}</span>
                    <Show when={item.detail}>
                      <span
                        class="shrink-0 truncate text-2xs text-[var(--salp-text-dimmed)]"
                        aria-hidden="true"
                      >
                        {item.detail}
                      </span>
                    </Show>
                  </CommandItem>
                )}
              </For>
            </CommandGroup>
          )}
        </For>
      </CommandList>
    </Command>
  )
}
