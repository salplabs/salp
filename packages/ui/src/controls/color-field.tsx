import { createEffect, createSignal, untrack } from 'solid-js'
import { Input } from './text-fields'
import type { ControlChrome } from './shared'
export type ColorFieldProps = ControlChrome & {
  value: string
  onValueChange(value: string): void
  alpha?: boolean
}
export function normalizeHexColor(value: string, alpha = false): string | null {
  const input = value.trim().replace(/^#/, '')
  if (/^[\da-f]{3}$/i.test(input))
    return `#${[...input]
      .map(character => character + character)
      .join('')
      .toLowerCase()}`
  if (/^[\da-f]{6}$/i.test(input) || (alpha && /^[\da-f]{8}$/i.test(input)))
    return `#${input.toLowerCase()}`
  return null
}
/** Native swatch with editable hex; incomplete drafts never overwrite a valid value. */
export function ColorField(props: ColorFieldProps) {
  const [draft, setDraft] = createSignal(untrack(() => props.value))
  createEffect(
    () => props.value,
    value => {
      setDraft(value)
    }
  )
  const color = () => normalizeHexColor(props.value, props.alpha) ?? '#000000'
  return (
    <Input
      {...props}
      value={draft()}
      onValueChange={value => {
        setDraft(value)
        const normalized = normalizeHexColor(value, props.alpha)
        if (normalized) props.onValueChange(normalized)
      }}
      invalid={props.invalid || !normalizeHexColor(draft(), props.alpha)}
      trailing={
        <input
          type="color"
          aria-label={`${props.label ?? props.ariaLabel ?? 'Color'} swatch`}
          value={color().slice(0, 7)}
          disabled={props.disabled || props.readOnly}
          class="pointer-events-auto size-5 cursor-pointer rounded border-0 bg-transparent p-0 disabled:cursor-default"
          onInput={event => {
            const value = event.currentTarget.value + color().slice(7)
            setDraft(value)
            props.onValueChange(value)
          }}
        />
      }
    />
  )
}
