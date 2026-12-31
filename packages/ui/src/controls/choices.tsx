import { createUniqueId, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { classes } from '../classes'
import { radioTabStop, stepRadio } from './radio'
import { ControlMessages, describedBy, resolveControlSlots, type ControlChrome } from './shared'

export type CheckboxProps = Omit<ControlChrome, 'name'> & {
  checked: boolean
  indeterminate?: boolean
  onCheckedChange: (checked: boolean) => void
}

/** A button that is on or off, beside its label and messages. */
function Choice(props: {
  control: CheckboxProps
  role: 'checkbox' | 'switch'
  root: string
  class: string
  children: JSX.Element
}) {
  const control = untrack(() => props.control)
  const generatedId = createUniqueId()
  const id = () => control.id ?? `salp-choice-${generatedId}`
  const mixed = () => !!control.indeterminate
  return (
    <div
      class={classes(props.root, control.class)}
      data-size={control.size ?? 'md'}
      data-disabled={control.disabled ? '' : undefined}
    >
      <button
        type="button"
        role={props.role}
        id={id()}
        class={props.class}
        disabled={control.disabled}
        data-disabled={control.disabled ? '' : undefined}
        data-checked={control.checked && !mixed() ? '' : undefined}
        data-indeterminate={mixed() ? '' : undefined}
        aria-checked={mixed() ? 'mixed' : control.checked ? 'true' : 'false'}
        aria-label={control.ariaLabel}
        aria-describedby={describedBy(id(), control)}
        aria-invalid={control.invalid || control.error ? 'true' : undefined}
        aria-readonly={control.readOnly ? 'true' : undefined}
        aria-required={control.required ? 'true' : undefined}
        onClick={() =>
          untrack(() => {
            if (!control.disabled && !control.readOnly)
              control.onCheckedChange(mixed() || !control.checked)
          })
        }
      >
        {props.children}
      </button>
      <Show when={control.label || control.description || control.error}>
        <div class={c.choiceWrapper}>
          <Show when={control.label}>
            <label class={`${c.label} select-none`} for={id()}>
              {control.label}
            </label>
          </Show>
          <ControlMessages id={id()} control={control} />
        </div>
      </Show>
    </div>
  )
}

export function Checkbox(source: CheckboxProps) {
  const props = resolveControlSlots(source)
  return (
    <Choice control={props} role="checkbox" root={c.checkbox} class={c.checkboxControl}>
      <Show when={props.indeterminate || props.checked}>
        <span class={c.checkboxIndicator}>
          <Icon name={props.indeterminate ? 'minus' : 'check'} />
        </span>
      </Show>
    </Choice>
  )
}

export type SwitchProps = Omit<CheckboxProps, 'indeterminate'>

export function Switch(source: SwitchProps) {
  const props = resolveControlSlots(source)
  return (
    <Choice control={props} role="switch" root={c.switch} class={c.switchControl}>
      <span class={c.switchThumb} data-checked={props.checked ? '' : undefined} />
    </Choice>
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
  const id = createUniqueId()
  const stop = radioTabStop(props)
  return (
    <div class={classes(c.radioGroup, props.class)}>
      <span class={c.description} id={`${id}-label`}>
        {props.label}
      </span>
      <div
        role="radiogroup"
        class={c.radioGroup}
        aria-labelledby={`${id}-label`}
        aria-disabled={props.disabled ? 'true' : undefined}
        onKeyDown={stepRadio}
      >
        <For each={props.options} keyed={option => option.value}>
          {option => {
            const checked = () => props.value === option().value
            const disabled = () => !!(props.disabled || option().disabled)
            return (
              <label class={c.radioOption}>
                <button
                  type="button"
                  role="radio"
                  class={c.radio}
                  tabindex={stop() === option().value ? 0 : -1}
                  disabled={disabled()}
                  data-disabled={disabled() ? '' : undefined}
                  data-checked={checked() ? '' : undefined}
                  aria-checked={checked() ? 'true' : 'false'}
                  onClick={() =>
                    untrack(() => {
                      if (!checked()) props.onValueChange(option().value)
                    })
                  }
                >
                  <Show when={checked()}>
                    <span class={c.radioIndicator} />
                  </Show>
                </button>
                {option().label}
                {option().detail}
              </label>
            )
          }}
        </For>
      </div>
    </div>
  )
}
