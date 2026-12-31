import { createSignal, createUniqueId, onCleanup, Show, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { classes } from '../classes'
import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import {
  ControlMessages,
  describedBy,
  FieldContext,
  resolveControlSlots,
  type ControlChrome
} from './shared'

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

/** How long a stepper is held before it repeats, and the time between two steps, in milliseconds. */
const HOLD_DELAY = 400
const HOLD_REPEAT = 60

type DecimalMark = '.' | ','
let decimalMark: { language: string; mark: DecimalMark } | undefined
/** The decimal mark of the browser's language. Kept, as asking for it takes longer than a key. */
function readDecimalMark(): DecimalMark {
  const { language } = navigator
  if (decimalMark?.language !== language) {
    const parts = new Intl.NumberFormat(language, { numberingSystem: 'latn' }).formatToParts(0.5)
    const isComma = parts.some(part => part.type === 'decimal' && part.value === ',')
    decimalMark = { language, mark: isComma ? ',' : '.' }
  }
  return decimalMark!.mark
}
/**
 * Numbers in groups, by the decimal mark of their language: 1,000,000.5 or 1.000.000,5, and with
 * spaces or apostrophes in both, but one of them per number. India also has groups of two. No number
 * in groups starts with a zero, so 0,125 is a fraction everywhere.
 */
const GROUPED: Record<DecimalMark, RegExp> = {
  '.': /^[+-]?[1-9]\d{0,2}([,\s'’])(\d{2,3}\1)*\d{3}(\.\d*)?(e[+-]?\d+)?$/i,
  ',': /^[+-]?[1-9]\d{0,2}([.\s'’])(\d{2,3}\1)*\d{3}(,\d*)?(e[+-]?\d+)?$/i
}
/** A thousand and more in one language and a fraction in another, like 1.125. */
const AMBIGUOUS = /^[+-]?[1-9]\d{0,2}\.\d{3}(e[+-]?\d+)?$/i

/** Rounds away what binary fractions add, like 0.30000000000000004. */
const exact = (value: number) => (Number.isInteger(value) ? value : Number(value.toPrecision(12)))
/** With the decimal mark of the browser's language, so that an edited 1.125 is read as it was meant. */
const format = (value: number | null) => {
  if (value === null) return ''
  const plain = String(value)
  const text = plain.includes('e')
    ? value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 })
    : plain
  return text.includes('.') ? text.replace('.', readDecimalMark()) : text
}
/**
 * Undefined while the text isn't a number yet, like a lone minus sign. A comma and a point both
 * start a fraction, except where the browser's language would write the text with groups. There a
 * lone point is refused if it could be either, as a wrong guess would be a thousand times off.
 */
const parse = (text: string): number | null | undefined => {
  const typed = text.normalize('NFKC').trim()
  if (!typed) return null
  const mark = readDecimalMark()
  if (mark === ',' && AMBIGUOUS.test(typed)) return undefined
  const ungrouped = GROUPED[mark].test(typed)
    ? typed.replace(mark === '.' ? /[,\s'’]/g : /[.\s'’]/g, '')
    : typed
  const value = Number(ungrouped.replace(',', '.'))
  return Number.isFinite(value) ? value : undefined
}

/**
 * A number with steppers. Typing reports each number within the bounds; leaving the field or Enter
 * brings the rest into them. Arrow and Page keys step, with Shift ten times and with Alt a tenth.
 */
export function NumberField(source: NumberFieldProps) {
  const props = resolveControlSlots(source)
  const field = useContext(FieldContext)
  const generatedId = createUniqueId()
  const id = () => props.id ?? field?.id ?? `salp-number-${generatedId}`
  const disabled = () => props.disabled ?? field?.disabled
  const readOnly = () => props.readOnly ?? field?.readonly
  const locked = () => !!(disabled() || readOnly())
  const invalid = () => !!(props.invalid || props.error || field?.['aria-invalid'])
  // Typing and Enter can land in one batch, before a signal shows its new value.
  let text: string | null = null
  // A text that ends up as no number can have begun with one, which is reported by then. The value
  // from before the edit comes back, unless somebody else has set another one since the last key.
  let before: number | null = null
  let lastSeen: number | null = null
  const valueWithoutEdit = () => (props.value === lastSeen ? before : props.value)
  const [draft, showDraft] = createSignal<string | null>(null)
  const setDraft = (next: string | null) => {
    text = next
    showDraft(next)
  }
  const step = () => props.step ?? 1
  const clamp = (value: number) =>
    Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, exact(value)))
  const report = (value: number | null) => {
    if (value !== props.value) props.onValueChange(value)
  }
  const type = (input: HTMLInputElement) =>
    untrack(() => {
      if (locked()) return void (input.value = format(props.value))
      if (text === null) before = props.value
      lastSeen = props.value
      setDraft(input.value)
      const value = parse(input.value)
      if (value === null || (value !== undefined && clamp(value) === exact(value))) report(value)
    })
  const commit = () =>
    untrack(() => {
      if (text === null) return
      const value = parse(text)
      setDraft(null)
      if (locked()) return
      if (value === undefined) report(valueWithoutEdit())
      else report(value === null ? null : clamp(value))
    })
  const stepBy = (amount: number) =>
    untrack(() => {
      if (locked()) return
      const typed = text === null ? props.value : parse(text)
      // Some owners ignore that the field was emptied, and keep their value.
      const from = typed === undefined ? valueWithoutEdit() : (typed ?? props.value)
      setDraft(null)
      report(clamp((from ?? 0) + amount))
    })
  const large = () => props.largeStep ?? step() * 10
  const keydown = (event: KeyboardEvent) =>
    untrack(() => {
      const { key } = event
      if (key === 'Enter') return commit()
      if (locked() || event.ctrlKey || event.metaKey) return
      const direction =
        key === 'ArrowUp' || key === 'PageUp'
          ? 1
          : key === 'ArrowDown' || key === 'PageDown'
            ? -1
            : 0
      if (direction)
        stepBy(
          direction *
            (event.shiftKey || key.startsWith('Page')
              ? large()
              : event.altKey
                ? step() / 10
                : step())
        )
      else return
      event.preventDefault()
    })

  let holding: ReturnType<typeof setTimeout> | undefined
  const release = () => {
    clearTimeout(holding)
    window.removeEventListener('pointerup', release)
    window.removeEventListener('pointercancel', release)
  }
  onCleanup(release)
  const Stepper = (own: { direction: 1 | -1; label: string }) => {
    const spent = () =>
      locked() ||
      (props.value !== null &&
        (own.direction > 0
          ? props.value >= (props.max ?? Infinity)
          : props.value <= (props.min ?? -Infinity)))
    const press = (event: MouseEvent) => stepBy(own.direction * (event.shiftKey ? large() : step()))
    return (
      <button
        type="button"
        tabindex="-1"
        class={c.numberStep}
        aria-label={own.label}
        aria-controls={id()}
        disabled={spent()}
        data-disabled={spent() ? '' : undefined}
        onPointerDown={event => {
          if (event.button !== 0) return
          event.preventDefault()
          release()
          window.addEventListener('pointerup', release)
          window.addEventListener('pointercancel', release)
          press(event)
          const again = () => {
            if (untrack(spent)) return release()
            press(event)
            holding = setTimeout(again, HOLD_REPEAT)
          }
          holding = setTimeout(again, HOLD_DELAY)
        }}
        onClick={event => {
          // A pointer stepped when it went down; assistive technology only clicks.
          if (!event.detail) press(event)
        }}
      >
        <Icon name={own.direction > 0 ? 'chevron-up' : 'chevron-down'} />
      </button>
    )
  }
  return (
    <div
      class={classes(c.number, props.class)}
      data-size={props.size ?? 'md'}
      data-invalid={invalid() ? '' : undefined}
      data-disabled={disabled() ? '' : undefined}
      data-readonly={readOnly() ? '' : undefined}
    >
      <Show when={props.label}>
        <label class={c.label} for={id()}>
          {props.label}
        </label>
      </Show>
      <div
        class={c.numberControl}
        data-leading={props.leading ? '' : undefined}
        data-trailing={props.trailing || !props.hideSteppers ? '' : undefined}
      >
        <Show when={props.leading}>
          <span class={c.leading} aria-hidden="true">
            {props.leading}
          </span>
        </Show>
        <input
          ref={element => props.inputRef?.(element)}
          id={id()}
          class={c.input}
          type="text"
          inputmode="decimal"
          autocomplete="off"
          spellcheck={false}
          name={props.name}
          value={draft() ?? format(props.value)}
          placeholder={props.placeholder}
          disabled={disabled()}
          readonly={readOnly()}
          required={props.required ?? field?.required}
          aria-label={props.ariaLabel}
          aria-describedby={describedBy(id(), props, field?.['aria-describedby'])}
          aria-invalid={invalid() ? 'true' : undefined}
          onBeforeInput={event => {
            if (event.data && /[^\d\s.,’'e+-]/i.test(event.data.normalize('NFKC')))
              event.preventDefault()
          }}
          onInput={event => type(event.currentTarget)}
          onBlur={commit}
          onKeyDown={keydown}
        />
        <Show when={props.trailing}>
          <span class={c.trailing}>{props.trailing}</span>
        </Show>
        <Show when={!props.hideSteppers}>
          <div class={c.numberSteppers}>
            <Stepper direction={1} label={props.incrementLabel ?? 'Increase value'} />
            <Stepper direction={-1} label={props.decrementLabel ?? 'Decrease value'} />
          </div>
        </Show>
      </div>
      <ControlMessages id={id()} control={props} />
    </div>
  )
}
