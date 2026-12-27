import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Listbox as UiListbox, ListboxItem as UiListboxItem } from '@ui-sdk/solid/listbox'

export type ListboxProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'role' | 'aria-label' | 'onChange' | 'children'
> & {
  ariaLabel: string
  value: string | null
  onValueChange(value: string): void
  orientation?: 'horizontal' | 'vertical'
  /** Whether arrow keys wrap from the last option to the first. */
  loop?: boolean
  children?: JSX.Element
}

/**
 * One tab stop over single-choice options; arrow keys, Home, End and typing move and select.
 * The options are unstyled so each list keeps its own presentation, like a strip of thumbnails.
 */
export function Listbox(props: ListboxProps) {
  const rest = omit(
    props,
    'ariaLabel',
    'value',
    'onValueChange',
    'orientation',
    'loop',
    'children',
    'style'
  )
  return (
    <UiListbox
      {...rest}
      style={props.style || undefined}
      aria-label={props.ariaLabel}
      value={props.value}
      onValueChange={value => {
        if (value !== null && value !== props.value) props.onValueChange(value)
      }}
      orientation={props.orientation}
      loop={props.loop}
    >
      {props.children}
    </UiListbox>
  )
}

export type ListboxOptionProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'role' | 'onChange' | 'onSelect'
> & {
  value: string
  disabled?: boolean
  /** The text typing finds, when the content isn't plain text. */
  label?: string
}

/** An option of a `Listbox`; selected options get `data-selected` and `aria-selected`. */
export function ListboxOption(props: ListboxOptionProps) {
  const rest = omit(props, 'style')
  return <UiListboxItem {...rest} style={props.style || undefined} />
}
