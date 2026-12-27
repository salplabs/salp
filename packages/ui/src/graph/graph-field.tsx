import { Show, createSignal } from 'solid-js'
import { Switch } from '@ui-sdk/solid/switch'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { Icon } from '../primitives'
import { Menu } from '../overlays'
import { mergeOverlayTriggerProps } from '../toolbar'
import { NumberScrubField } from '../controls/number-scrub-field'
import { graphStyles as s } from './graph.styles'

export type GraphFieldType = 'number' | 'string' | 'boolean' | 'enum'

export type GraphFieldProps = {
  label: string
  type: GraphFieldType
  value: unknown
  options?: readonly string[]
  readonly?: boolean
  placeholder?: string
  /** Shrinks the label to its text, for fields beside an item name. */
  compact?: boolean
  /** Called once per finished edit, so every edit is one undo step. */
  onCommit: (value: string | number | boolean) => void
}

const stop = (event: Event) => event.stopPropagation()

function display(value: unknown): string {
  return value === undefined || value === null
    ? ''
    : typeof value === 'string'
      ? value
      : JSON.stringify(value)
}

function TextValue(props: GraphFieldProps) {
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const commit = () => {
    if (!editing()) return
    setEditing(false)
    if (draft() === display(props.value)) return
    props.onCommit(draft())
  }
  return (
    <UiInput
      class={s.fieldControl}
      aria-label={props.label}
      value={editing() ? draft() : display(props.value)}
      placeholder={props.placeholder}
      disabled={props.readonly}
      spellcheck={false}
      onPointerDown={stop}
      onDblClick={stop}
      onFocus={() => {
        setDraft(display(props.value))
        setEditing(true)
      }}
      onValueChange={value => {
        setDraft(value)
        setEditing(true)
      }}
      onBlur={commit}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Enter') {
          commit()
          event.currentTarget.blur()
        } else if (event.key === 'Escape') {
          setEditing(false)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function EnumValue(props: GraphFieldProps) {
  return (
    <Menu
      ariaLabel={props.label}
      placement="bottom-start"
      groups={[
        (props.options ?? []).map(option => ({
          id: option,
          label: option,
          checked: option === props.value,
          onSelect: () => {
            if (option !== props.value) props.onCommit(option)
          }
        }))
      ]}
      renderTrigger={attributes => (
        <button
          {...mergeOverlayTriggerProps(attributes, {
            onPointerDown: (event: PointerEvent) => event.stopPropagation()
          })}
          type="button"
          class={s.fieldButton}
          disabled={props.readonly}
          aria-label={`${props.label}: ${display(props.value)}`}
        >
          <span class="truncate">{display(props.value)}</span>
          <Icon name="chevron-down" />
        </button>
      )}
    />
  )
}

function BooleanValue(props: GraphFieldProps) {
  return (
    <span class="flex min-w-0 flex-1 items-center gap-1.5">
      <Switch
        class={s.fieldSwitch}
        checked={props.value === true}
        onCheckedChange={checked => props.onCommit(checked)}
        aria-label={props.label}
        disabled={props.readonly}
        onPointerDown={stop}
        onDblClick={stop}
      />
      <span class="text-xs text-[var(--salp-text-toned)]">
        {props.value === true ? 'true' : 'false'}
      </span>
    </span>
  )
}

/** Numbers use the studio number field; a scrub previews locally and commits once when it ends. */
function NumberValue(props: GraphFieldProps) {
  const [scrubbed, setScrubbed] = createSignal<number | null>(null)
  let scrubbing = false
  const value = () => (typeof props.value === 'number' ? props.value : null)
  return (
    <span class="flex min-w-0 flex-1" onPointerDown={stop} onDblClick={stop} onKeyDown={stop}>
      <NumberScrubField
        ariaLabel={props.label}
        value={scrubbed() ?? value()}
        step={Number.isInteger(value() ?? 0) ? 1 : 0.05}
        placeholder={props.placeholder}
        readOnly={props.readonly}
        class="flex-1"
        onScrubStart={() => {
          scrubbing = true
        }}
        onScrubEnd={(next, cancelled) => {
          scrubbing = false
          setScrubbed(null)
          if (!cancelled && next !== props.value) props.onCommit(next)
        }}
        onValueChange={next => {
          if (scrubbing) setScrubbed(next)
          else props.onCommit(next)
        }}
      />
    </span>
  )
}

/** A label and compact editor on one card row. */
export function GraphField(props: GraphFieldProps) {
  const numeric = () => typeof props.value === 'number' || props.value == null
  return (
    <span class={s.field}>
      <span class={s.fieldLabel} data-compact={props.compact ? '' : undefined}>
        {props.label}
      </span>
      <Show when={props.type === 'enum'}>
        <EnumValue {...props} />
      </Show>
      <Show when={props.type === 'boolean'}>
        <BooleanValue {...props} />
      </Show>
      <Show when={props.type === 'number' && numeric()}>
        <NumberValue {...props} />
      </Show>
      {/* A number slot holding something else, such as an expression, stays editable as text. */}
      <Show when={props.type === 'string' || (props.type === 'number' && !numeric())}>
        <TextValue {...props} />
      </Show>
    </span>
  )
}
