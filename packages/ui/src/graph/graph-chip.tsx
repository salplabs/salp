import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { Menu } from '../overlays'
import { mergeOverlayTriggerProps } from '../toolbar'
import type { MenuItem } from '../overlays'
import { graphStyles as s } from './graph.styles'

export type GraphChipOperation = 'add' | 'remove'

export type GraphChipProps = {
  label: string
  /** Full name for assistive technology when the visible label is shortened. */
  accessibleLabel?: string
  /** Muted text before the label, such as a namespace. */
  prefix?: string
  /** Color of the referenced item. */
  color: string
  /** Shown as a + or − sign that toggles between the two when clickable. */
  operation?: GraphChipOperation
  /** Emphasized, for example while the referenced item is hovered. */
  active?: boolean
  readonly?: boolean
  onActivate?: () => void
  onToggleOperation?: () => void
  onRemove?: () => void
  onHoverChange?: (hovering: boolean) => void
}

const OPERATION_COLOR: Record<GraphChipOperation, string> = {
  add: 'var(--salp-success)',
  remove: 'var(--salp-danger)'
}

/**
 * A reference to something elsewhere on the canvas, used instead of a long
 * wire. Activating it reveals the target; the sign flips add and remove.
 */
export function GraphChip(props: GraphChipProps) {
  const name = () => props.accessibleLabel ?? props.label
  const stop = (event: Event) => event.stopPropagation()
  return (
    <span
      class={s.chip}
      style={{
        '--graph-chip': props.color,
        '--graph-op': props.operation ? OPERATION_COLOR[props.operation] : props.color
      }}
      data-active={props.active ? '' : undefined}
      onPointerDown={stop}
      onDblClick={stop}
      onPointerEnter={() => props.onHoverChange?.(true)}
      onPointerLeave={() => props.onHoverChange?.(false)}
    >
      <Show when={props.operation}>
        <button
          type="button"
          class={s.chipSign}
          disabled={props.readonly || !props.onToggleOperation}
          aria-label={
            props.operation === 'add' ? `Change ${name()} to remove` : `Change ${name()} to add`
          }
          onClick={() => props.onToggleOperation?.()}
        >
          {props.operation === 'add' ? '+' : '−'}
        </button>
      </Show>
      <button
        type="button"
        class={s.chipLabel}
        aria-label={`Show ${name()}`}
        onClick={() => props.onActivate?.()}
        onFocus={() => props.onHoverChange?.(true)}
        onBlur={() => props.onHoverChange?.(false)}
      >
        <Show when={props.prefix}>
          <span class="text-[var(--salp-text-muted)]">{props.prefix}</span>
        </Show>
        {props.label}
      </button>
      <Show when={!props.readonly && props.onRemove}>
        <button
          type="button"
          class={s.chipRemove}
          aria-label={`Remove ${name()}`}
          onClick={() => props.onRemove?.()}
        >
          <Icon name="x" />
        </button>
      </Show>
    </span>
  )
}

export type GraphChipAddProps = {
  ariaLabel: string
  groups: readonly (readonly MenuItem[])[]
  disabled?: boolean
  label?: JSX.Element
}

/** Opens a menu of things a chip row can reference. */
export function GraphChipAdd(props: GraphChipAddProps) {
  return (
    <Menu
      ariaLabel={props.ariaLabel}
      groups={props.groups}
      placement="bottom-start"
      renderTrigger={attributes => (
        <button
          {...mergeOverlayTriggerProps(attributes, {
            onPointerDown: (event: PointerEvent) => event.stopPropagation()
          })}
          type="button"
          class={s.chipAdd}
          disabled={props.disabled}
          aria-label={props.ariaLabel}
        >
          <Icon name="plus" />
          <Show when={props.label}>
            <span class="ms-0.5 text-2xs">{props.label}</span>
          </Show>
        </button>
      )}
    />
  )
}
