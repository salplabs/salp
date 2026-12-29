import { createEffect, createUniqueId, merge, Show, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { classes } from '../classes'
import { applyRest, ownProps } from '../rest'
import { Icon, Spinner } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import {
  ControlMessages,
  describedBy,
  FieldContext,
  resolveControlSlots,
  type ControlChrome
} from './shared'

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

type ShellProps = {
  control: ControlChrome & { loading?: boolean }
  controlId: string
  invalid: boolean
  disabled?: boolean
  readOnly?: boolean
  children: JSX.Element
}

/** Labels and describes the control synchronously, so any control inside is named at once. */
function TextFieldShell(props: ShellProps) {
  const control = untrack(() => props.control)
  return (
    <div
      class={classes(c.textField, control.class)}
      data-size={control.size ?? 'md'}
      data-invalid={props.invalid ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      data-readonly={props.readOnly ? '' : undefined}
      data-loading={control.loading ? '' : undefined}
    >
      <Show when={control.label}>
        <label class={c.label} for={props.controlId}>
          {control.label}
        </label>
      </Show>
      {props.children}
      <ControlMessages id={props.controlId} control={control} />
    </div>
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

const OWN_INPUT = ownProps('class', 'aria-label', 'aria-describedby')

/** Reports typing, and puts the value back when the owner didn't take what was typed. */
function followTyping(
  input: HTMLInputElement | HTMLTextAreaElement,
  props: { readonly value: string; onValueChange: (value: string) => void },
  locked: () => boolean | undefined
) {
  input.addEventListener('input', event => {
    // Synthetic input events reach read-only and disabled fields too.
    if (!untrack(locked)) untrack(() => props.onValueChange(input.value))
    // Text that an input method composes isn't final yet.
    if ((event as InputEvent).isComposing) return
    // After Solid has applied what the owner made of it.
    queueMicrotask(() => {
      const value = untrack(() => props.value)
      if (input.value !== value) input.value = value
    })
  })
}

export function Input(source: InputProps) {
  const props = resolveControlSlots(source)
  const field = useContext(FieldContext)
  const generatedId = createUniqueId()
  const id = () => props.id ?? field?.id ?? `salp-input-${generatedId}`
  const disabled = () => props.disabled ?? field?.disabled
  const readOnly = () => props.readOnly ?? field?.readonly
  const invalid = () => !!(props.invalid || props.error || field?.['aria-invalid'])
  const canClear = () => !!(props.clearable && props.value && !disabled() && !readOnly())
  const hasTrailing = () => !!(props.trailing || props.loading || canClear())
  const own = () => props.inputProps
  const input = (
    <input
      ref={element => props.inputRef?.(element)}
      id={id()}
      class={classes(c.input, own()?.class)}
      type={props.type ?? 'text'}
      name={props.name}
      value={props.value}
      placeholder={props.placeholder}
      disabled={disabled()}
      readonly={readOnly()}
      required={props.required ?? field?.required}
      aria-label={props.ariaLabel ?? own()?.['aria-label']}
      aria-describedby={describedBy(
        id(),
        props,
        field?.['aria-describedby'],
        own()?.['aria-describedby']
      )}
      aria-invalid={invalid() ? 'true' : undefined}
      aria-busy={props.loading ? 'true' : undefined}
    />
  ) as HTMLInputElement
  followTyping(input, props, () => disabled() || readOnly())
  if ('inputProps' in props) applyRest(input, merge(own), OWN_INPUT)
  return (
    <TextFieldShell
      control={props}
      controlId={id()}
      disabled={disabled()}
      readOnly={readOnly()}
      invalid={invalid()}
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
        {input}
        <Show when={hasTrailing()}>
          <span class={c.trailing}>
            <Show when={props.loading}>
              <Loading size={props.size} label={props.loadingLabel} />
            </Show>
            <Show when={canClear()}>
              <button
                type="button"
                class={c.clear}
                aria-label={props.clearLabel ?? 'Clear input'}
                onPointerDown={event => event.preventDefault()}
                onClick={() => {
                  props.onValueChange('')
                  props.onClear?.()
                  input.focus({ preventScroll: true })
                }}
              >
                <Icon name="x" />
              </button>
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
  const own = () => props.inputProps
  const input = (
    <textarea
      ref={element => props.inputRef?.(element)}
      id={id()}
      class={classes(props.appearance === 'plain' ? c.textareaPlain : c.textarea, own()?.class)}
      name={props.name}
      value={props.value}
      placeholder={props.placeholder}
      rows={props.rows ?? 3}
      disabled={disabled()}
      readonly={readOnly()}
      required={props.required ?? field?.required}
      aria-label={props.ariaLabel ?? own()?.['aria-label']}
      aria-describedby={describedBy(
        id(),
        props,
        field?.['aria-describedby'],
        own()?.['aria-describedby']
      )}
      aria-invalid={invalid() ? 'true' : undefined}
      aria-busy={props.loading ? 'true' : undefined}
    />
  ) as HTMLTextAreaElement
  followTyping(input, props, () => disabled() || readOnly())
  if ('inputProps' in props) applyRest(input, merge(own), OWN_INPUT)
  // Captured before the first resize, once the caller's style is applied.
  let original: { height: string; overflow: string } | undefined
  createEffect(
    () => ({
      value: props.value,
      resize: props.autoResize,
      rows: props.rows,
      maxRows: props.maxRows
    }),
    ({ resize, rows, maxRows }) => {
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
      control={props}
      controlId={id()}
      disabled={disabled()}
      readOnly={readOnly()}
      invalid={invalid()}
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
        {input}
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
