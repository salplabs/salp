import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Checkbox as UiCheckbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/solid/field'
import { Radio, RadioGroup as UiRadioGroup, RadioIndicator } from '@ui-sdk/solid/radio'
import { Switch as UiSwitch, SwitchThumb } from '@ui-sdk/solid/switch'
import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { resolveControlSlots, type ControlChrome } from './shared'

export type CheckboxProps = ControlChrome & {
  checked: boolean
  indeterminate?: boolean
  value?: string
  onCheckedChange: (checked: boolean) => void
}

type ChoiceFrameProps = ControlChrome & { root: string; children: JSX.Element }

/** A labelled choice is a ui-sdk Field, which names and describes the control; a bare one takes `ariaLabel`. */
function ChoiceFrame(props: ChoiceFrameProps) {
  return (
    <Show
      when={props.label || props.description || props.error}
      fallback={
        <span
          class={`${props.root} ${props.class ?? ''}`}
          data-size={props.size ?? 'md'}
          data-disabled={props.disabled ? '' : undefined}
        >
          {props.children}
        </span>
      }
    >
      <Field
        class={`${props.root} ${props.class ?? ''}`}
        data-size={props.size ?? 'md'}
        disabled={props.disabled}
        invalid={props.invalid || props.error ? true : undefined}
      >
        {props.children}
        <div class={c.choiceWrapper}>
          <Show when={props.label}>
            <FieldLabel class={`${c.label} select-none`}>{props.label}</FieldLabel>
          </Show>
          <Show when={props.description}>
            <FieldDescription class={c.description}>{props.description}</FieldDescription>
          </Show>
          <Show when={props.error}>
            <FieldError match class={c.error}>
              {props.error}
            </FieldError>
          </Show>
        </div>
      </Field>
    </Show>
  )
}

export function Checkbox(source: CheckboxProps) {
  const props = resolveControlSlots(source)
  return (
    <ChoiceFrame {...props} root={c.checkbox}>
      <UiCheckbox
        id={props.id}
        aria-label={props.ariaLabel}
        class={c.checkboxControl}
        checked={props.indeterminate ? 'indeterminate' : props.checked}
        onCheckedChange={checked => props.onCheckedChange(checked === true)}
        name={props.name}
        value={props.value}
        disabled={props.disabled}
        readOnly={props.readOnly}
        required={props.required}
      >
        <CheckboxIndicator class={c.checkboxIndicator}>
          <Icon name={props.indeterminate ? 'minus' : 'check'} />
        </CheckboxIndicator>
      </UiCheckbox>
    </ChoiceFrame>
  )
}

export type RadioOption = {
  value: string
  label: JSX.Element
  /** Shown after the label, like an identifier or a badge. */
  detail?: JSX.Element
  disabled?: boolean
}

export type RadioGroupProps = {
  label: JSX.Element
  options: readonly RadioOption[]
  value: string | null
  onValueChange: (value: string) => void
  disabled?: boolean
  class?: string
}

/** A short list of exclusive options, each with a visible radio and label. */
export function RadioGroup(props: RadioGroupProps) {
  return (
    <Field class={`${c.radioGroup} ${props.class ?? ''}`} disabled={props.disabled}>
      <FieldLabel class={c.description}>{props.label}</FieldLabel>
      <UiRadioGroup
        class={c.radioGroup}
        value={props.value}
        onValueChange={value => {
          if (value !== null) props.onValueChange(value)
        }}
        disabled={props.disabled}
      >
        <For each={props.options} keyed={option => option.value}>
          {option => (
            <label class={c.radioOption}>
              <Radio value={option().value} disabled={option().disabled} class={c.radio}>
                <RadioIndicator class={c.radioIndicator} />
              </Radio>
              {option().label}
              {option().detail}
            </label>
          )}
        </For>
      </UiRadioGroup>
    </Field>
  )
}

export type SwitchProps = Omit<CheckboxProps, 'indeterminate'>

export function Switch(source: SwitchProps) {
  const props = resolveControlSlots(source)
  return (
    <ChoiceFrame {...props} root={c.switch}>
      <UiSwitch
        id={props.id}
        aria-label={props.ariaLabel}
        class={c.switchControl}
        checked={props.checked}
        onCheckedChange={checked => props.onCheckedChange(checked)}
        name={props.name}
        value={props.value}
        disabled={props.disabled}
        readOnly={props.readOnly}
        required={props.required}
      >
        <SwitchThumb class={c.switchThumb} />
      </UiSwitch>
    </ChoiceFrame>
  )
}
