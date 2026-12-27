import { createUniqueId, Show, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement
} from '@ui-sdk/solid/number-input'
import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { FieldContext, resolveControlSlots, type ControlChrome } from './shared'

export type NumberFieldProps = ControlChrome & {
  /** An empty field is represented by null, never NaN. */
  value: number | null
  onValueChange: (value: number | null) => void
  min?: number
  max?: number
  step?: number
  largeStep?: number
  placeholder?: string
  hideSteppers?: boolean
  incrementLabel?: string
  decrementLabel?: string
  leading?: JSX.Element
  trailing?: JSX.Element
  inputRef?: (element: HTMLInputElement) => void
}

export function NumberField(source: NumberFieldProps) {
  const props = resolveControlSlots(source)
  const field = useContext(FieldContext)
  const generatedId = createUniqueId()
  const id = () => props.id ?? field?.id ?? `salp-number-${generatedId}`
  const disabled = () => props.disabled ?? field?.disabled
  const readOnly = () => props.readOnly ?? field?.readonly
  const invalid = () => !!(props.invalid || props.error || field?.['aria-invalid'])
  const describedBy = () =>
    [
      field?.['aria-describedby'],
      props.description ? `${id()}-description` : '',
      props.error ? `${id()}-error` : ''
    ]
      .filter(Boolean)
      .join(' ') || undefined
  return (
    <NumberInput
      class={`${c.number} ${props.class ?? ''}`}
      data-size={props.size ?? 'md'}
      data-invalid={invalid() ? '' : undefined}
      value={props.value}
      onValueChange={(value, details) => {
        if (disabled() || readOnly()) return details.cancel()
        if (value !== props.value) props.onValueChange(value)
      }}
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      largeStep={props.largeStep ?? (props.step ?? 1) * 10}
      format={{ useGrouping: false, maximumFractionDigits: 20 }}
      name={props.name}
      disabled={disabled()}
      readOnly={readOnly()}
      required={props.required ?? field?.required}
    >
      <Show when={props.label}>
        <label class={c.label} for={id()}>
          {props.label}
        </label>
      </Show>
      <NumberInputGroup
        class={c.numberControl}
        data-leading={props.leading ? '' : undefined}
        data-trailing={props.trailing || !props.hideSteppers ? '' : undefined}
      >
        <Show when={props.leading}>
          <span class={c.leading} aria-hidden="true">
            {props.leading}
          </span>
        </Show>
        <NumberInputControl
          id={id()}
          ref={(element: HTMLInputElement) => props.inputRef?.(element)}
          class={c.input}
          placeholder={props.placeholder}
          aria-label={props.ariaLabel}
          aria-describedby={describedBy()}
          aria-invalid={invalid() ? 'true' : undefined}
        />
        <Show when={props.trailing}>
          <span class={c.trailing}>{props.trailing}</span>
        </Show>
        <Show when={!props.hideSteppers}>
          <div class={c.numberSteppers}>
            <NumberInputIncrement
              class={c.numberStep}
              aria-label={props.incrementLabel ?? 'Increase value'}
            >
              <Icon name="chevron-up" />
            </NumberInputIncrement>
            <NumberInputDecrement
              class={c.numberStep}
              aria-label={props.decrementLabel ?? 'Decrease value'}
            >
              <Icon name="chevron-down" />
            </NumberInputDecrement>
          </div>
        </Show>
      </NumberInputGroup>
      <Show when={props.description}>
        <p class={c.description} id={`${id()}-description`}>
          {props.description}
        </p>
      </Show>
      <Show when={props.error}>
        <p class={c.error} id={`${id()}-error`}>
          {props.error}
        </p>
      </Show>
    </NumberInput>
  )
}
