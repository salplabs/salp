import { createSignal } from 'solid-js'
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
  // What was typed stays until the field is left, whatever the owner makes of it.
  const [draft, setDraft] = createSignal<string | null>(null)
  const text = () => draft() ?? props.value
  const color = () => normalizeHexColor(props.value, props.alpha) ?? '#000000'
  return (
    <Input
      {...props}
      value={text()}
      onValueChange={value => {
        setDraft(value)
        const normalized = normalizeHexColor(value, props.alpha)
        if (normalized) props.onValueChange(normalized)
      }}
      invalid={props.invalid || !normalizeHexColor(text(), props.alpha)}
      inputProps={{ onBlur: () => setDraft(null) }}
      trailing={
        <input
          type="color"
          aria-label={`${props.label ?? props.ariaLabel ?? 'Color'} swatch`}
          value={color().slice(0, 7)}
          disabled={props.disabled || props.readOnly}
          class="pointer-events-auto size-5 cursor-pointer rounded border-0 bg-transparent p-0 disabled:cursor-default"
          onInput={event => {
            setDraft(null)
            props.onValueChange(event.currentTarget.value + color().slice(7))
          }}
        />
      }
    />
  )
}
