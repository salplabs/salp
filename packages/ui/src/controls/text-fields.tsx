import { createEffect, createSignal, createUniqueId, Show, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button as UiButton } from '@ui-sdk/solid/button'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { Textarea as UiTextarea } from '@ui-sdk/solid/textarea'
import { Icon, Spinner } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { FieldContext, resolveControlSlots, type ControlChrome } from './shared'

export type InputProps = ControlChrome & {
  value: string
  onValueChange: (value: string) => void
  type?: 'text' | 'search' | 'email' | 'password' | 'url' | 'tel'
  placeholder?: string
  /** Decorative content before the input. Use trailing for interactive actions. */
  leading?: JSX.Element
  trailing?: JSX.Element
  loading?: boolean
  loadingLabel?: string
  clearable?: boolean
  clearLabel?: string
  onClear?: () => void
  inputRef?: (element: HTMLInputElement) => void
  inputProps?: Omit<
    JSX.InputHTMLAttributes<HTMLInputElement>,
    | 'value'
    | 'onInput'
    | 'onChange'
    | 'id'
    | 'name'
    | 'type'
    | 'disabled'
    | 'readonly'
    | 'required'
    | 'ref'
  >
}

type ShellProps = ControlChrome & {
  controlId: string
  invalid: boolean
  loading?: boolean
  children: JSX.Element
}

/** Labels and describes the control synchronously, so any control inside is named at once. */
function TextFieldShell(props: ShellProps) {
  return (
    <div
      class={`${c.textField} ${props.class ?? ''}`}
      data-size={props.size ?? 'md'}
      data-invalid={props.invalid ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      data-readonly={props.readOnly ? '' : undefined}
      data-loading={props.loading ? '' : undefined}
    >
      <Show when={props.label}>
        <label class={c.label} for={props.controlId}>
          {props.label}
        </label>
      </Show>
      {props.children}
      <Show when={props.description}>
        <p class={c.description} id={`${props.controlId}-description`}>
          {props.description}
        </p>
      </Show>
      <Show when={props.error}>
        <p class={c.error} id={`${props.controlId}-error`}>
          {props.error}
        </p>
      </Show>
    </div>
  )
}

function describedBy(
  id: string,
  props: { description?: JSX.Element; error?: JSX.Element },
  ...more: unknown[]
) {
  return (
    [
      ...more.filter(value => typeof value === 'string'),
      props.description ? `${id}-description` : '',
      props.error ? `${id}-error` : ''
    ]
      .filter(Boolean)
      .join(' ') || undefined
  )
}

function Loading(props: { size?: ControlChrome['size']; label?: string }) {
  return (
    <>
      <Spinner class={c.spinner} size={props.size ?? 'md'} />
      <span class={c.srOnly} role="status">
        {props.label ?? 'Loading…'}
      </span>
    </>
  )
}

export function Input(source: InputProps) {
  const props = resolveControlSlots(source)
  const field = useContext(FieldContext)
  const generatedId = createUniqueId()
  const id = () => props.id ?? field?.id ?? `salp-input-${generatedId}`
  const disabled = () => props.disabled ?? field?.disabled
  const readOnly = () => props.readOnly ?? field?.readonly
  const invalid = () => !!(props.invalid || props.error || field?.['aria-invalid'])
  let input: HTMLInputElement | undefined
  const canClear = () => !!(props.clearable && props.value && !disabled() && !readOnly())
  const hasTrailing = () => !!(props.trailing || props.loading || canClear())
  return (
    <TextFieldShell
      {...props}
      controlId={id()}
      disabled={disabled()}
      readOnly={readOnly()}
      invalid={invalid()}
      loading={props.loading}
    >
      <div
        class={c.frame}
        data-leading={props.leading ? '' : undefined}
        data-trailing={hasTrailing() ? '' : undefined}
      >
        <Show when={props.leading}>
          <span class={c.leading} aria-hidden="true">
            {props.leading}
          </span>
        </Show>
        <UiInput
          {...(props.inputProps as Omit<
            NonNullable<InputProps['inputProps']>,
            'style' | 'defaultValue'
          >)}
          style={props.inputProps?.style || undefined}
          id={id()}
          aria-describedby={describedBy(
            id(),
            props,
            field?.['aria-describedby'],
            props.inputProps?.['aria-describedby']
          )}
          ref={(element: HTMLInputElement) => {
            input = element
            props.inputRef?.(element)
          }}
          class={`${c.input} ${props.inputProps?.class ?? ''}`}
          type={props.type ?? 'text'}
          placeholder={props.placeholder}
          aria-label={props.ariaLabel ?? props.inputProps?.['aria-label']}
          value={props.value}
          onValueChange={(value, details) => {
            // Synthetic input events reach read-only and disabled fields too.
            if (disabled() || readOnly()) return details.cancel()
            props.onValueChange(value)
          }}
          name={props.name}
          disabled={disabled()}
          readonly={readOnly()}
          required={props.required ?? field?.required}
          aria-invalid={invalid() ? 'true' : undefined}
          aria-busy={props.loading ? 'true' : undefined}
        />
        <Show when={hasTrailing()}>
          <span class={c.trailing}>
            <Show when={props.loading}>
              <Loading size={props.size} label={props.loadingLabel} />
            </Show>
            <Show when={canClear()}>
              <UiButton
                class={c.clear}
                aria-label={props.clearLabel ?? 'Clear input'}
                onPointerDown={event => event.preventDefault()}
                onClick={() => {
                  props.onValueChange('')
                  props.onClear?.()
                  input?.focus({ preventScroll: true })
                }}
              >
                <Icon name="x" />
              </UiButton>
            </Show>
            {props.trailing}
          </span>
        </Show>
      </div>
    </TextFieldShell>
  )
}

export const TextField = Input
export type TextFieldProps = InputProps

export type TextareaProps = ControlChrome & {
  /** Plain composes into an existing surface without adding a nested field frame. */
  appearance?: 'default' | 'plain'
  value: string
  onValueChange: (value: string) => void
  placeholder?: string
  rows?: number
  autoResize?: boolean
  maxRows?: number
  leading?: JSX.Element
  trailing?: JSX.Element
  loading?: boolean
  loadingLabel?: string
  inputRef?: (element: HTMLTextAreaElement) => void
  inputProps?: Omit<
    JSX.TextareaHTMLAttributes<HTMLTextAreaElement>,
    'value' | 'onInput' | 'onChange' | 'id' | 'name' | 'disabled' | 'readonly' | 'required' | 'ref'
  >
}

export function Textarea(source: TextareaProps) {
  const props = resolveControlSlots(source)
  const field = useContext(FieldContext)
  const generatedId = createUniqueId()
  const id = () => props.id ?? field?.id ?? `salp-textarea-${generatedId}`
  const disabled = () => props.disabled ?? field?.disabled
  const readOnly = () => props.readOnly ?? field?.readonly
  const invalid = () => !!(props.invalid || props.error || field?.['aria-invalid'])
  const [element, setElement] = createSignal<HTMLTextAreaElement | undefined>(undefined, {
    ownedWrite: true
  })
  // Captured before the first resize, once ui-sdk has applied the caller's style.
  let original: { height: string; overflow: string } | undefined
  createEffect(
    () => ({
      value: props.value,
      resize: props.autoResize,
      rows: props.rows,
      maxRows: props.maxRows,
      input: element()
    }),
    ({ resize, rows, maxRows, input }) => {
      if (!input) return
      original ??= { height: input.style.height, overflow: input.style.overflowY }
      if (!resize) {
        input.style.height = original.height
        input.style.overflowY = original.overflow
        return
      }
      input.style.height = 'auto'
      const computed = getComputedStyle(input)
      const lineHeight =
        Number.parseFloat(computed.lineHeight) || Number.parseFloat(computed.fontSize) * 1.2 || 20
      const padding =
        (Number.parseFloat(computed.paddingTop) || 0) +
        (Number.parseFloat(computed.paddingBottom) || 0)
      const border =
        (Number.parseFloat(computed.borderTopWidth) || 0) +
        (Number.parseFloat(computed.borderBottomWidth) || 0)
      const contentHeight =
        input.scrollHeight + (computed.boxSizing === 'border-box' ? border : -padding)
      const limit = maxRows
        ? Math.max(rows ?? 3, maxRows) * lineHeight +
          (computed.boxSizing === 'border-box' ? padding + border : 0)
        : Infinity
      input.style.height = `${Math.min(contentHeight, limit)}px`
      input.style.overflowY = contentHeight > limit ? 'auto' : 'hidden'
    }
  )
  return (
    <TextFieldShell
      {...props}
      controlId={id()}
      disabled={disabled()}
      readOnly={readOnly()}
      invalid={invalid()}
      loading={props.loading}
    >
      <div
        class={props.appearance === 'plain' ? c.textareaPlainFrame : c.textareaFrame}
        data-appearance={props.appearance ?? 'default'}
        data-leading={props.leading ? '' : undefined}
        data-trailing={props.trailing || props.loading ? '' : undefined}
      >
        <Show when={props.leading}>
          <span class={c.leading} aria-hidden="true">
            {props.leading}
          </span>
        </Show>
        <UiTextarea
          {...(props.inputProps as Omit<
            NonNullable<TextareaProps['inputProps']>,
            'style' | 'defaultValue' | 'onSubmit'
          >)}
          style={props.inputProps?.style || undefined}
          id={id()}
          aria-describedby={describedBy(
            id(),
            props,
            field?.['aria-describedby'],
            props.inputProps?.['aria-describedby']
          )}
          ref={(input: HTMLTextAreaElement) => {
            setElement(input)
            props.inputRef?.(input)
          }}
          class={`${props.appearance === 'plain' ? c.textareaPlain : c.textarea} ${props.inputProps?.class ?? ''}`}
          placeholder={props.placeholder}
          rows={props.rows ?? 3}
          aria-label={props.ariaLabel ?? props.inputProps?.['aria-label']}
          value={props.value}
          onValueChange={(value, details) => {
            if (disabled() || readOnly()) return details.cancel()
            props.onValueChange(value)
          }}
          name={props.name}
          disabled={disabled()}
          readonly={readOnly()}
          required={props.required ?? field?.required}
          aria-invalid={invalid() ? 'true' : undefined}
          aria-busy={props.loading ? 'true' : undefined}
        />
        <Show when={props.trailing || props.loading}>
          <span class={c.trailing}>
            <Show when={props.loading}>
              <Loading size={props.size} label={props.loadingLabel} />
            </Show>
            {props.trailing}
          </span>
        </Show>
      </div>
    </TextFieldShell>
  )
}
