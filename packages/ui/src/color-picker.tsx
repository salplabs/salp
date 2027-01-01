import { createEffect } from 'solid-js'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { classes } from './classes'

type ColorPickerProps = {
  value: string
  onValueChange(value: string): void
  /** A completed text or native swatch edit, suitable for committing a document transaction. */
  onValueCommit?(value: string): void
  label: string
  disabled?: boolean
  class?: string
}

function swatchHex(value: string) {
  const hex = value.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i)?.[1]
  if (!hex) return '#000000'
  return `#${hex.length < 5 ? [...hex.slice(0, 3)].map(part => part + part).join('') : hex.slice(0, 6)}`
}
function swatchValue(value: string, previous: string) {
  const hex = previous.match(/^#([\da-f]{4}|[\da-f]{8})$/i)?.[1]
  if (hex) return value + (hex.length === 4 ? hex[3]! + hex[3]! : hex.slice(6))
  const rgba = previous.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)(%)?\s*\)$/i)
  return rgba
    ? value +
        Math.round(Math.max(0, Math.min(1, Number(rgba[1]) / (rgba[2] ? 100 : 1))) * 255)
          .toString(16)
          .padStart(2, '0')
    : value
}

/** Host-defined CSS text and alpha are retained alongside the opaque native swatch. */
export function ColorPicker(props: ColorPickerProps) {
  let committed: string | undefined
  createEffect(
    () => props.value,
    () => {
      committed = undefined
    }
  )
  const commit = (value: string) => {
    if (!props.disabled && committed !== value) {
      committed = value
      props.onValueCommit?.(value)
    }
  }
  return (
    <div
      class={classes(
        'salp-color-picker flex flex-col gap-1.5 text-ui data-disabled:opacity-55 [&>span:first-child]:font-medium [&>span:first-child]:text-[var(--salp-text-highlighted)]',
        props.class
      )}
      role="group"
      aria-label={props.label}
      data-disabled={props.disabled ? '' : undefined}
    >
      <span>{props.label}</span>
      <span class="salp-color-picker-controls relative flex items-center gap-2">
        <span class="salp-color-swatch relative block size-8 shrink-0 overflow-hidden rounded-md border border-[var(--salp-border-accented)] bg-[repeating-conic-gradient(var(--salp-surface-muted)_0%_25%,var(--salp-surface)_0%_50%)] bg-size-[8px_8px] bg-center shadow-[var(--salp-shadow-sm)] has-focus-visible:bg-[var(--salp-state-focus)] has-focus-visible:shadow-[var(--salp-shadow-raised)] [&>input]:absolute [&>input]:inset-0 [&>input]:size-full [&>input]:cursor-pointer [&>input]:select-none [&>input]:opacity-0">
          <span
            class="salp-color-swatch-preview absolute inset-1 rounded-sm"
            style={{ background: props.value }}
          />
          <input
            type="color"
            aria-label={`${props.label} swatch`}
            value={swatchHex(props.value)}
            disabled={props.disabled}
            onInput={event => {
              if (!props.disabled)
                props.onValueChange(swatchValue(event.currentTarget.value, props.value))
            }}
            onChange={event => {
              if (!props.disabled) {
                const value = swatchValue(event.currentTarget.value, props.value)
                if (value !== props.value) props.onValueChange(value)
                commit(value)
              }
            }}
          />
        </span>
        <UiInput
          type="text"
          class="salp-input min-h-8 w-full min-w-0 select-text rounded-md border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] px-2.5 py-1 font-mono text-ui leading-5 text-[var(--salp-text)] shadow-[var(--salp-shadow-sm)] outline-none focus:bg-[var(--salp-input-focus-surface)] focus:border-[var(--salp-input-focus-border)] focus:shadow-[var(--salp-shadow-raised)] disabled:opacity-55"
          aria-label={`${props.label} value`}
          value={props.value}
          disabled={props.disabled}
          spellcheck={false}
          onValueChange={value => {
            if (!props.disabled) {
              committed = undefined
              props.onValueChange(value)
            }
          }}
          onChange={event => {
            if (!props.disabled && event.currentTarget.value !== props.value)
              props.onValueChange(event.currentTarget.value)
          }}
          onBlur={event => commit(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit(event.currentTarget.value)
            }
          }}
        />
      </span>
    </div>
  )
}
