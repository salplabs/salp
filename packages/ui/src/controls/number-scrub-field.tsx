import { children, createSignal, onSettled, Show, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { Field } from './field'
import { FieldContext } from './shared'
import { scrubPrecision, startNumberScrub } from './number-scrub'
import { evaluateNumberExpression, formatStudioNumber } from './number-expression'
import { classes } from '../classes'

export type NumberScrubFieldProps = {
  /** Accessible name, for example `Origin X`; a visible `label` names the field instead. */
  ariaLabel?: string
  /** Visible label above the field. */
  label?: JSX.Element
  description?: JSX.Element
  /** `null` shows the empty field with its placeholder. */
  value: number | null
  onValueChange(value: number): void
  /** Lets an emptied field commit as cleared; without it, empty input is invalid. */
  onClear?(): void
  placeholder?: string
  /** Short drag handle text such as `X`; without it the handle shows a drag glyph. */
  axis?: string
  /** CSS color of the axis handle. */
  color?: string
  /** Arrow-key and scrub increment; defaults to 1. */
  step?: number
  min?: number
  max?: number
  digits?: number
  disabled?: boolean
  readOnly?: boolean
  /** Unit rendered after the value, for example `°` or `s`. */
  unit?: string
  /** `xs` (default) suits dense inspectors, `sm` and `md` match form controls. */
  size?: 'xs' | 'sm' | 'md'
  /** Keep intermediate values local until pointer release, Enter or blur. */
  commitOnEnd?: boolean
  onScrubStart?(): void
  /** Cancellation restores the initial value before this runs. */
  onScrubEnd?(value: number, cancelled: boolean): void
  class?: string
}

const HEIGHT = { xs: 'h-6 text-xs', sm: 'h-7 text-xs', md: 'h-8 text-sm' } as const
const HANDLE = { xs: 'min-w-4 px-0.5', sm: 'min-w-5 px-0.5', md: 'min-w-6 px-0.5' } as const

/**
 * A number field with a drag handle: drag it to scrub (Shift ×10, Alt ×0.1, Ctrl/Cmd free), use ↑/↓ to step,
 * or type arithmetic such as `16/2+1`. Enter or blur commits, Escape reverts. A `label` wraps it in a Field.
 */
export function NumberScrubField(props: NumberScrubFieldProps) {
  const label = children(() => props.label)
  return (
    <Show when={label()} fallback={<AxisNumberControl {...props} />}>
      <Field
        label={label()}
        description={props.description}
        disabled={props.disabled}
        readOnly={props.readOnly}
        size={props.size === 'md' ? 'md' : 'sm'}
        class={props.class}
      >
        <AxisNumberControl {...props} class={undefined} />
      </Field>
    </Show>
  )
}

function AxisNumberControl(props: NumberScrubFieldProps) {
  const field = useContext(FieldContext)
  // Solid publishes writes at flush; typing and Enter can land in one batch, so the text lives in `text`.
  let text: string | null = null
  const [draftView, setDraftView] = createSignal<string | null>(null)
  const draft = () => text
  const setDraft = (value: string | null) => {
    text = value
    setDraftView(value)
  }
  const [invalid, setInvalid] = createSignal(false)
  const [scrubbing, setScrubbing] = createSignal(false)
  let input: HTMLInputElement | undefined
  let stop: ((cancelled: boolean, restore?: boolean) => void) | undefined
  const blocked = () => props.disabled || props.readOnly
  const size = () => props.size ?? 'xs'
  const step = () => (Number.isFinite(props.step) && props.step! > 0 ? props.step! : 1)
  const clamp = (value: number) =>
    Math.max(props.min ?? -Infinity, Math.min(props.max ?? Infinity, Number(value.toPrecision(12))))
  const format = (value: number | null) =>
    value === null ? '' : formatStudioNumber(value, props.digits)
  const display = () =>
    scrubbing() && !props.commitOnEnd ? format(props.value) : (draftView() ?? format(props.value))
  const announcedValue = () => {
    const current = draftView()
    if (props.commitOnEnd && current?.trim() && Number.isFinite(Number(current)))
      return Number(current)
    return props.value ?? undefined
  }
  const commit = () => {
    if (scrubbing()) return false
    const current = draft()
    if (current === null) return true
    if (blocked()) {
      revert()
      return true
    }
    if (current.trim() === '' && props.onClear) {
      setInvalid(false)
      setDraft(null)
      if (props.value !== null) props.onClear()
      return true
    }
    const value = evaluateNumberExpression(current)
    if (value === null) {
      setInvalid(true)
      return false
    }
    setInvalid(false)
    setDraft(null)
    const next = clamp(value)
    if (next !== props.value) props.onValueChange(next)
    return true
  }
  const revert = () => {
    setDraft(null)
    setInvalid(false)
  }
  const begin: JSX.EventHandler<HTMLSpanElement, PointerEvent> = event =>
    untrack(() => {
      if (event.button !== 0 || blocked()) return
      event.preventDefault()
      stop?.(true)
      const end = props.onScrubEnd
      const deferred = props.commitOnEnd
      const initialDraft = draft()
      const initial =
        deferred && initialDraft !== null ? evaluateNumberExpression(initialDraft) : null
      const start = initial ?? props.value
      let changed = false
      stop = startNumberScrub(event, {
        value: start ?? 0,
        step: step(),
        clamp,
        blocked,
        onStart: () => {
          setScrubbing(true)
          props.onScrubStart?.()
        },
        onChange: value => {
          changed = true
          if (deferred) setDraft(format(value))
          else props.onValueChange(value)
        },
        onRestore: !deferred && props.value === null ? props.onClear : undefined,
        onEnd: (value, cancelled) => {
          setScrubbing(false)
          const focused = input?.ownerDocument.activeElement === input
          if (deferred) {
            setDraft(cancelled && focused ? initialDraft : null)
            if (!cancelled && value !== props.value) props.onValueChange(value)
          } else if (changed && !cancelled && value !== start) revert()
          end?.(value, cancelled)
        },
        // A click on the handle edits the value instead of scrubbing it.
        onPress: () => input?.focus()
      })
    })
  onSettled(() => () => stop?.(true, false))
  return (
    <div
      data-slot="number-scrub-field"
      data-size={size()}
      data-invalid={invalid() || undefined}
      data-scrubbing={scrubbing() || undefined}
      class={classes(
        'group/scrub flex min-w-0 items-center overflow-hidden rounded-md border bg-[var(--salp-surface)] transition-colors',
        HEIGHT[size()],
        invalid() || field?.['aria-invalid']
          ? 'border-[var(--salp-danger)]'
          : draftView() !== null || scrubbing()
            ? 'border-[var(--salp-accent)]'
            : 'border-[var(--salp-border)] hover:border-[var(--salp-border-accented)] focus-within:border-[var(--salp-accent)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
        props.disabled && 'opacity-50',
        props.class
      )}
    >
      <span
        aria-hidden="true"
        data-slot="scrub-handle"
        class={classes(
          'flex h-full shrink-0 select-none items-center justify-center text-3xs font-semibold touch-none',
          HANDLE[size()],
          blocked()
            ? 'cursor-default'
            : 'cursor-ew-resize hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none'
        )}
        style={{ color: props.color ?? 'var(--salp-text-muted)' }}
        onPointerDown={begin}
      >
        <Show when={props.axis} fallback={<Icon name="move-horizontal" class="size-3" />}>
          {props.axis}
        </Show>
      </span>
      <input
        ref={element => {
          input = element
        }}
        id={field?.id}
        type="text"
        inputmode="decimal"
        spellcheck={false}
        autocomplete="off"
        role="spinbutton"
        aria-label={props.ariaLabel}
        aria-describedby={field?.['aria-describedby']}
        aria-valuenow={announcedValue()}
        aria-valuemin={props.min}
        aria-valuemax={props.max}
        aria-invalid={invalid() ? 'true' : field?.['aria-invalid']}
        disabled={props.disabled}
        readonly={props.readOnly}
        placeholder={props.placeholder}
        class="h-full w-full min-w-0 select-text bg-transparent pe-1 ps-1 text-right font-mono tabular-nums text-[var(--salp-text-highlighted)] outline-none placeholder:font-sans placeholder:text-[var(--salp-text-dimmed)] disabled:cursor-not-allowed"
        value={display()}
        onFocus={event => {
          const element = event.currentTarget
          requestAnimationFrame(() => {
            if (element.ownerDocument.activeElement === element) element.select()
          })
        }}
        onBlur={() => {
          if (scrubbing()) {
            // End the gesture before another selection can take over this input.
            stop?.(true)
            revert()
          } else commit()
        }}
        onInput={event => {
          setDraft(event.currentTarget.value)
          setInvalid(false)
        }}
        onKeyDown={event => {
          if (scrubbing()) return
          if (event.key === 'Enter') {
            event.preventDefault()
            if (commit()) event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            revert()
            event.currentTarget.blur()
          } else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !blocked()) {
            event.preventDefault()
            const base = evaluateNumberExpression(draft() ?? '') ?? props.value ?? 0
            const next = clamp(
              base + step() * scrubPrecision(event) * (event.key === 'ArrowUp' ? 1 : -1)
            )
            setDraft(format(next))
            setInvalid(false)
            if (!props.commitOnEnd && next !== props.value) props.onValueChange(next)
            const element = event.currentTarget
            requestAnimationFrame(() => element.select())
          }
        }}
      />
      <Show when={props.unit}>
        <span aria-hidden="true" class="shrink-0 pe-1.5 text-3xs text-[var(--salp-text-dimmed)]">
          {props.unit}
        </span>
      </Show>
    </div>
  )
}
