import { children, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { SelectOption } from './picker-types'

/** An option is named by its label and quiet metadata; its description describes it. */
export function pickerOptionName(option: SelectOption) {
  return option.meta ? `${option.label} ${option.meta}` : option.label
}

/** Consistent quiet metadata for indexed resources, destinations and other rich choices. */
export function PickerOptionLabel(props: {
  option: SelectOption
  render?: (option: SelectOption) => JSX.Element
}) {
  const custom = children(() => props.render?.(props.option))
  return (
    <span class="flex min-w-0 items-center justify-between gap-3">
      <span class="min-w-0 truncate">{custom() ?? props.option.label}</span>{' '}
      <Show when={props.option.meta}>
        <span class="shrink-0 text-2xs text-[var(--salp-text-muted)]">{props.option.meta}</span>
      </Show>
    </span>
  )
}
