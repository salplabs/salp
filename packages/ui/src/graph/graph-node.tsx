import { Show, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { graphStyles as s } from './graph.styles'
import { classes } from '../classes'

export type GraphPinShape = 'circle' | 'diamond' | 'arrow'
export type GraphPinState = 'connecting' | 'compatible' | 'incompatible' | null

export type GraphPinProps = Omit<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'class' | 'style' | 'type'
> & {
  side: 'left' | 'right'
  /** CSS color of the dot. */
  color: string
  shape?: GraphPinShape
  connected?: boolean
  state?: GraphPinState
  ariaLabel: string
}

/** A connection point centered on its row's edge. Filled when wired, hollow when open. */
export function GraphPin(props: GraphPinProps) {
  const rest = omit(props, 'side', 'color', 'shape', 'connected', 'state', 'ariaLabel')
  return (
    <button
      {...rest}
      type="button"
      class={classes(s.pin, 'group/pin')}
      style={{ '--graph-pin': props.color }}
      data-side={props.side}
      data-state={props.state ?? undefined}
      aria-label={props.ariaLabel}
    >
      <span
        class={s.pinDot}
        data-shape={props.shape ?? 'circle'}
        data-connected={props.connected ? '' : undefined}
        data-state={props.state ?? undefined}
      />
    </button>
  )
}

export type GraphRowProps = {
  /** Pin entering from the left edge. */
  input?: JSX.Element
  /** Pin leaving from the right edge. */
  output?: JSX.Element
  /** Label beside the input pin. */
  label?: JSX.Element
  /** Label beside the output pin, right aligned. */
  outputLabel?: JSX.Element
  /** Inline content such as a field or chips; fills the space between labels. */
  children?: JSX.Element
  class?: string
}

/** One fixed-height row of a card. */
export function GraphRow(props: GraphRowProps) {
  return (
    <div class={classes(s.row, props.class)}>
      {props.input}
      <Show when={props.label}>
        <span class={s.rowLabel}>{props.label}</span>
      </Show>
      {props.children}
      <Show when={props.outputLabel}>
        <span class={s.rowLabelEnd}>{props.outputLabel}</span>
      </Show>
      {props.output}
    </div>
  )
}

export type GraphNodeProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'children' | 'class' | 'style' | 'title'
> & {
  x: number
  y: number
  width: number
  height: number
  /** Kind color for the header, ring and icon. */
  accent: string
  icon?: string
  title: JSX.Element
  /** Muted text before the title, such as a namespace. */
  prefix?: string
  /** Short kind name at the end of the header. */
  kind?: string
  badge?: JSX.Element
  /** Header actions, shown on hover, focus and selection. */
  actions?: JSX.Element
  selected?: boolean
  primary?: boolean
  related?: boolean
  dimmed?: boolean
  /** Unsaved or detached work. */
  dashed?: boolean
  ariaLabel: string
  /** Fixed-height rows. */
  children?: JSX.Element
  class?: string
}

/** A node card: a colored header followed by pin, field and chip rows. */
export function GraphNode(props: GraphNodeProps) {
  const rest = omit(
    props,
    'x',
    'y',
    'width',
    'height',
    'accent',
    'icon',
    'title',
    'prefix',
    'kind',
    'badge',
    'actions',
    'selected',
    'primary',
    'related',
    'dimmed',
    'dashed',
    'ariaLabel',
    'tabindex',
    'children',
    'class'
  )
  return (
    <div
      {...rest}
      role="group"
      tabindex={props.tabindex ?? 0}
      aria-label={props.ariaLabel}
      class={classes(s.node, props.class)}
      style={{
        left: `${props.x}px`,
        top: `${props.y}px`,
        width: `${props.width}px`,
        height: `${props.height}px`,
        '--graph-accent': props.accent
      }}
      data-selected={props.selected ? '' : undefined}
      data-primary={props.primary ? '' : undefined}
      data-related={props.related ? '' : undefined}
      data-dimmed={props.dimmed ? '' : undefined}
      data-dashed={props.dashed ? '' : undefined}
    >
      <Show when={props.dashed}>
        <span class={s.nodeDash} aria-hidden="true" />
      </Show>
      <div class={s.header}>
        <Show when={props.icon}>
          <span class={s.headerIcon}>
            <Icon name={props.icon!} />
          </span>
        </Show>
        <span class={s.title}>
          <Show when={props.prefix}>
            <span class={s.prefix}>{props.prefix}</span>
          </Show>
          <span class="truncate">{props.title}</span>
        </span>
        {props.badge}
        <Show when={props.kind}>
          <span class={s.kind}>{props.kind}</span>
        </Show>
        <Show when={props.actions}>
          <span class={s.actions}>{props.actions}</span>
        </Show>
      </div>
      <div class={s.body}>{props.children}</div>
    </div>
  )
}
