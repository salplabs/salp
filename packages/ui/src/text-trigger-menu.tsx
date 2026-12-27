import { createMemo, For } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  createTriggerMenuController,
  textFieldAdapter,
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
  type TriggerMenuController,
  type TriggerMenuDataItem
} from '@ui-sdk/solid/trigger-menu'
import { usePopupContainer } from './overlays/placement'
import { controlStyles as c } from './controls.styles'

export type TextTriggerItem = { value: string; label: string }
export type TextTriggerMenuController = TriggerMenuController
/** Opens the suggestions at the caret, or reads the current match, from anywhere. */
export const createTextTriggerMenuController = createTriggerMenuController
export type TextTriggerMenuProps = {
  /** The textarea or input the suggestions belong to; keys stay in it while they show. */
  field: HTMLTextAreaElement | HTMLInputElement | undefined
  /** The text that opens the suggestions, like `@`. */
  char: string
  /** Names the list of suggestions. */
  label: string
  /** Suggestions for the text typed after `char`, already ranked. */
  load(
    query: string,
    signal: AbortSignal
  ): Promise<readonly TextTriggerItem[]> | readonly TextTriggerItem[]
  /** A suggestion was chosen; the trigger and its query are removed from the text. */
  onSelect(value: string): void
  onOpenChange?(open: boolean): void
  renderItem?: (item: TextTriggerItem) => JSX.Element
  /** Shown while the first suggestions load. */
  loadingLabel?: string
  /** Shown when nothing matches the query. */
  emptyLabel?: string
  /** Show nothing instead of `emptyLabel`, for a trigger that is also ordinary text. */
  hideEmpty?: boolean
  controller?: TextTriggerMenuController
}

/**
 * ui-sdk's trigger menu over a plain text field: typing `char` lists suggestions at the caret,
 * arrow keys move through them, and Enter or Tab chooses one while focus stays in the field.
 */
export function TextTriggerMenu(props: TextTriggerMenuProps) {
  const container = usePopupContainer()
  const editor = createMemo(() => (props.field ? textFieldAdapter(props.field) : undefined))
  return (
    <TriggerMenu
      controller={props.controller}
      editor={editor()}
      triggers={[
        {
          char: props.char,
          pattern: /[^\s@]/,
          // Results that are ready stay synchronous, so the list fills as it opens.
          items: (query, { signal }) => {
            const items = props.load(query, signal)
            return items instanceof Promise
              ? items.then(loaded => loaded.map(item => ({ ...item })))
              : items.map(item => ({ ...item }))
          },
          insert: () => ''
        }
      ]}
      onSelect={value => props.onSelect(value)}
      onOpenChange={open => props.onOpenChange?.(open)}
    >
      <TriggerMenuStatus class="sr-only" />
      <TriggerMenuContent
        // ui-sdk opens on the trigger a frame before the list knows it's loading; until there's an
        // item or a message, there's nothing to draw.
        class={`${c.popup} max-h-44 ${props.hideEmpty ? 'not-has-[[data-slot=trigger-menu-item]]:invisible' : 'not-has-[[data-slot=trigger-menu-item],[data-empty]]:invisible'}`}
        container={container()}
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={8}
      >
        {/* Before a load lands, or when nothing matches, the menu says so. */}
        <TriggerMenuEmpty class={`${c.status} [&:not([data-empty])]:hidden`}>
          {state =>
            !state.empty
              ? null
              : state.loading
                ? (props.loadingLabel ?? 'Loading…')
                : (props.emptyLabel ?? 'No matches')
          }
        </TriggerMenuEmpty>
        <TriggerMenuList class={`${c.viewport} empty:hidden`} aria-label={props.label}>
          {state => (
            <For each={state.items as TriggerMenuDataItem[]}>
              {item => (
                <TriggerMenuItem
                  value={item.value}
                  label={item.label}
                  class={`${c.option} font-mono text-xs`}
                >
                  {props.renderItem?.(item as TextTriggerItem) ?? item.label}
                </TriggerMenuItem>
              )}
            </For>
          )}
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  )
}
