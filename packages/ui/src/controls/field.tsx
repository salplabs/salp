import { createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { Size } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { FieldContext, resolveControlSlots, type FieldControlAttributes } from './shared'

export type FieldProps = {
  controlId?: string
  label: JSX.Element
  description?: JSX.Element
  error?: JSX.Element
  required?: boolean
  invalid?: boolean
  disabled?: boolean
  readOnly?: boolean
  size?: Size
  class?: string
  children: JSX.Element | ((attributes: FieldControlAttributes) => JSX.Element)
}

/** Labels arbitrary controls; Input and Textarea also consume this context automatically. */
export function Field(source: FieldProps) {
  const props = resolveControlSlots(source)
  const generatedId = createUniqueId()
  const id = () => props.controlId ?? `salp-field-${generatedId}`
  const attributes: FieldControlAttributes = {
    get id() {
      return id()
    },
    get 'aria-describedby'() {
      return (
        [props.description ? `${id()}-description` : '', props.error ? `${id()}-error` : '']
          .filter(Boolean)
          .join(' ') || undefined
      )
    },
    get 'aria-invalid'() {
      return props.invalid || props.error ? 'true' : undefined
    },
    get required() {
      return props.required
    },
    get disabled() {
      return props.disabled
    },
    get readonly() {
      return props.readOnly
    }
  }
  return (
    <FieldContext value={attributes}>
      <div
        class={`${c.field} ${props.class ?? ''}`}
        data-size={props.size ?? 'md'}
        data-invalid={props.invalid || props.error ? '' : undefined}
        data-disabled={props.disabled ? '' : undefined}
        data-readonly={props.readOnly ? '' : undefined}
      >
        <label class={c.label} for={id()}>
          {props.label}
          <Show when={props.required}>
            <span aria-hidden="true"> *</span>
          </Show>
        </label>
        <Show when={props.children}>
          {content => (
            <>
              {typeof content() === 'function'
                ? (content() as (attributes: FieldControlAttributes) => JSX.Element)(attributes)
                : (content() as JSX.Element)}
            </>
          )}
        </Show>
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
      </div>
    </FieldContext>
  )
}
