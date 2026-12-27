import { Show } from 'solid-js'
import { Icon, Kbd } from './primitives'
import { Tooltip } from './overlays/tooltip'
import { mergeOverlayTriggerProps } from './toolbar'
import { shortcutChipStyles as s } from './shortcut-chip.styles'

/** Keys pressed so far while a shortcut is being recorded. */
export type ShortcutCapture = {
  /** The strokes so far and any held modifiers, then the full shortcut. */
  keys: readonly string[]
  complete: boolean
}

export type ShortcutChipProps = {
  keys: readonly string[]
  /** Accessible name of the button that re-records this shortcut. */
  label: string
  /** Replaces the keys with the live capture while this shortcut is re-recorded. */
  capture?: ShortcutCapture
  onEdit: () => void
  /** Accessible name of the remove button; required with `onRemove`. */
  removeLabel?: string
  onRemove?: () => void
}

export type ShortcutAddButtonProps = {
  /** Accessible name, e.g. "Add shortcut for Save". */
  label: string
  /** Visible text when nothing is bound yet; omitted shows only the plus. */
  text?: string
  /** Turns the button into the slot recording the new shortcut. */
  capture?: ShortcutCapture
  onClick: () => void
}

function Keys(props: { keys: readonly string[] }) {
  return <Kbd keys={props.keys} />
}

/** A pulsing dot, then the held keys or a prompt to press some. */
function Capture(props: { capture: ShortcutCapture }) {
  return (
    <>
      <span aria-hidden="true" class={s.dot} />
      <Show
        when={props.capture.keys.length}
        fallback={<span class={s.placeholder}>Press shortcut…</span>}
      >
        <Keys keys={props.capture.keys} />
        <Show when={!props.capture.complete}>
          <span class={s.pending}>…</span>
        </Show>
      </Show>
    </>
  )
}

/**
 * One bound shortcut: clicking the keys re-records it, the attached × removes it.
 * The remove button hides while recording so it cannot be confused with cancel.
 */
export function ShortcutChip(props: ShortcutChipProps) {
  const removable = () => Boolean(props.onRemove) && !props.capture
  return (
    <span
      class={s.chip}
      data-recording={props.capture ? '' : undefined}
      data-removable={removable() ? '' : undefined}
    >
      <button
        type="button"
        class={s.chipKeys}
        aria-label={props.label}
        aria-pressed={props.capture ? 'true' : 'false'}
        onClick={() => props.onEdit()}
      >
        <Show when={props.capture} fallback={<Keys keys={props.keys} />}>
          {capture => <Capture capture={capture()} />}
        </Show>
      </button>
      <Show when={removable()}>
        <Tooltip
          content="Remove"
          trigger={attributes => (
            <button
              {...mergeOverlayTriggerProps(attributes, {})}
              type="button"
              class={s.chipRemove}
              aria-label={props.removeLabel}
              onClick={() => props.onRemove?.()}
            >
              <Icon name="x" />
            </button>
          )}
        />
      </Show>
    </span>
  )
}

/** A dashed slot that adds a shortcut and shows the capture in place while recording. */
export function ShortcutAddButton(props: ShortcutAddButtonProps) {
  return (
    <Tooltip
      content="Add shortcut"
      disabled={Boolean(props.text || props.capture)}
      trigger={attributes => (
        <button
          {...mergeOverlayTriggerProps(attributes, {})}
          type="button"
          class={s.add}
          data-recording={props.capture ? '' : undefined}
          data-text={props.text && !props.capture ? '' : undefined}
          aria-label={props.label}
          aria-pressed={props.capture ? 'true' : 'false'}
          onClick={() => props.onClick()}
        >
          <Show
            when={props.capture}
            fallback={
              <>
                <Icon name="plus" />
                <Show when={props.text}>
                  <span>{props.text}</span>
                </Show>
              </>
            }
          >
            {capture => <Capture capture={capture()} />}
          </Show>
        </button>
      )}
    />
  )
}
