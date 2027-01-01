import { createEffect, createMemo, createSignal, Show, untrack } from 'solid-js'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/solid/field'
import {
  Combobox as UiCombobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxInput,
  ComboboxTrigger,
  createComboboxController,
  type ListFilter
} from '@ui-sdk/solid/combobox'
import { Icon } from '../icon'
import { Spinner } from '../spinner'
import { OverlayMountContext } from '../overlay-mount'
import { placementSide, usePopupContainer } from '../overlays/placement'
import { controlStyles as c } from '../controls.styles'
import { resolveControlSlots } from './shared'
import { pickerToggleLabel } from './picker-shared'
import { ComboboxViewport } from './combobox-viewport'
import type { ComboboxProps, SelectOption } from './picker-types'
import { onViewHidden } from '../view-shown'

export type ComboboxEntry = SelectOption & { keywords: string[] }

/** With `keepTyped`, only these replace the query. Every other reason is the list closing. */
const QUERY_REASONS = new Set(['input-change', 'item-press', 'clear-press', 'escape-key', 'reset'])

/**
 * ui-sdk's list-autocomplete combobox. The value is an option. The query is only a search, unless
 * `keepTyped` is set.
 */
export function Combobox(source: ComboboxProps) {
  const props = resolveControlSlots(source)
  const controller = createComboboxController<string>()
  const container = usePopupContainer()
  const [control, setControl] = createSignal<HTMLDivElement>()
  const [content, setContent] = createSignal<HTMLElement>()
  // The controller's state isn't reactive; the chevron follows the changes the combobox accepts.
  const [openState, setOpenState] = createSignal(false)
  const open = () => props.open ?? openState()
  const entries = createMemo<ComboboxEntry[]>(() =>
    props.options.map(option => ({
      ...option,
      keywords: option.searchText ? [option.value, option.searchText] : [option.value]
    }))
  )
  const placement = () => placementSide(props.placement ?? 'bottom-start')
  // The input shows the selected option's label, and reports it as the query, until someone
  // types. A refreshed label replaces the old one only while the text still matches it.
  const selectedLabel = createMemo(
    () => props.options.find(option => option.value === props.value)?.label
  )
  // Opening shows every option; typing filters by label, value and search text.
  const filter = (): ListFilter<string> =>
    props.filter === 'none' ? false : (props.filter ?? 'contains')
  let shownLabel: string | undefined
  createEffect(selectedLabel, label => {
    const previous = shownLabel
    shownLabel = label
    const query = untrack(() => props.query)
    if (label === undefined || query === label) return
    if (query === '' || query === previous) props.onQueryChange(label)
  })
  let reveal: ((index: number) => void) | undefined
  let input: HTMLInputElement | undefined
  // ui-sdk opens on an input click; focus opens too unless the caller wants type-to-open.
  // Closing, choosing and clearing hand focus back to the input, which isn't a new intent.
  let holdFocusOpen = false
  let openChanges = 0
  const handBackFocus = () => {
    holdFocusOpen = true
    queueMicrotask(() => {
      holdFocusOpen = false
    })
  }
  onViewHidden(() => {
    if (open()) controller.close()
  })
  const openOnFocus = () => {
    if (props.openOnFocus === false || props.disabled || props.readOnly || holdFocusOpen) return
    // The trigger focuses the input before it toggles, and keys may open and close the list
    // before this runs; any of those decides instead.
    const seen = openChanges
    queueMicrotask(() => {
      if (openChanges === seen && !open()) controller.open()
    })
  }
  return (
    <Field
      class={`${c.combobox} ${props.class ?? ''}`}
      data-size={props.size ?? 'md'}
      data-loading={props.loading ? '' : undefined}
      disabled={props.disabled}
      invalid={props.invalid || props.error ? true : undefined}
    >
      <Show when={props.label}>
        <FieldLabel class={c.label}>{props.label}</FieldLabel>
      </Show>
      <UiCombobox
        controller={controller}
        items={entries()}
        filter={filter()}
        value={props.value}
        onValueChange={(value, details) => {
          if (props.disabled || props.readOnly) return details.cancel()
          if (value !== props.value) props.onValueChange(value)
          if (details.reason === 'clear-press') {
            handBackFocus()
            props.onClear?.()
          }
        }}
        query={props.query}
        onQueryChange={(query, details) => {
          if (props.disabled || props.readOnly) return details.cancel()
          if (props.keepTyped && !QUERY_REASONS.has(details.reason)) return details.cancel()
          if (query !== props.query) props.onQueryChange(query)
        }}
        open={props.open}
        onOpenChange={(next, details) => {
          if (next && props.readOnly) return details.cancel()
          if (
            next &&
            props.openOnFocus === false &&
            details.reason === 'trigger-press' &&
            details.event?.target === input
          )
            return details.cancel()
          if (!next) handBackFocus()
          openChanges++
          setOpenState(next)
          props.onOpenChange?.(next)
        }}
        status={props.loading ? 'loading' : 'idle'}
        onHighlight={(_, details) => reveal?.(details.index)}
        name={props.name}
        disabled={props.disabled}
        readOnly={props.readOnly}
        required={props.required}
      >
        <div
          ref={setControl}
          class={c.comboboxControl}
          data-leading={props.leading ? '' : undefined}
          data-trailing=""
        >
          <Show when={props.leading}>
            <span class={c.leading} aria-hidden="true">
              {props.leading}
            </span>
          </Show>
          <ComboboxInput
            id={props.id}
            ref={(element: HTMLInputElement) => {
              input = element
              props.inputRef?.(element)
            }}
            class={c.input}
            aria-label={props.ariaLabel}
            placeholder={props.placeholder ?? 'Search…'}
            onFocus={openOnFocus}
          />
          <span class={c.trailing}>
            <Show when={props.loading}>
              <Spinner class={c.spinner} size={props.size ?? 'md'} />
            </Show>
            <Show when={props.clearable && !props.disabled && !props.readOnly}>
              <ComboboxClear class={c.clear} aria-label={props.clearLabel ?? 'Clear selection'}>
                <Icon name="x" />
              </ComboboxClear>
            </Show>
            {props.trailing}
            <ComboboxTrigger
              class={c.comboboxTrigger}
              aria-label={pickerToggleLabel(props)}
              disabled={props.disabled || props.readOnly}
            >
              <span
                class={c.pickerChevron}
                data-expanded={open() ? '' : undefined}
                aria-hidden="true"
              >
                <Icon name="chevron-down" />
              </span>
            </ComboboxTrigger>
          </span>
        </div>
        <ComboboxContent
          ref={setContent}
          class={c.popup}
          data-size={props.size ?? 'md'}
          container={container()}
          anchor={control() ?? null}
          side={placement().side}
          align={placement().align}
          sideOffset={4}
          collisionPadding={8}
        >
          <OverlayMountContext value={content}>
            <ComboboxViewport
              {...props}
              revealWith={next => {
                reveal = next
              }}
            />
          </OverlayMountContext>
        </ComboboxContent>
      </UiCombobox>
      <Show when={props.description}>
        <FieldDescription class={c.description}>{props.description}</FieldDescription>
      </Show>
      <Show when={props.error}>
        <FieldError match class={c.error}>
          {props.error}
        </FieldError>
      </Show>
    </Field>
  )
}
