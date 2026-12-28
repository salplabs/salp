import { For, Show, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { graphStyles as s } from './graph.styles'
import { classes } from '../classes'

export type GraphFrameProps = Omit<
  JSX.HTMLAttributes<HTMLElement>,
  'children' | 'class' | 'style' | 'title'
> & {
  x: number
  y: number
  width: number
  height: number
  accent: string
  icon?: string
  title: JSX.Element
  prefix?: string
  /** Number of items, shown after the title. */
  count?: number
  actions?: JSX.Element
  collapsed?: boolean
  selected?: boolean
  /** Emphasized because something on the canvas refers to it. */
  highlighted?: boolean
  dimmed?: boolean
  /** A dragged item can be dropped here. */
  dropTarget?: boolean
  ariaLabel: string
  /** Attributes for the header, which owns selection and dragging. */
  headerProps?: JSX.HTMLAttributes<HTMLDivElement>
  /** Shown when the frame has no items. */
  empty?: JSX.Element
  /** One fixed-height row below the items, such as links to what uses this frame. */
  footer?: JSX.Element
  children?: JSX.Element
  class?: string
}

/** A titled container of items, such as a component group with its components. */
export function GraphFrame(props: GraphFrameProps) {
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
    'count',
    'actions',
    'collapsed',
    'selected',
    'highlighted',
    'dimmed',
    'dropTarget',
    'ariaLabel',
    'headerProps',
    'empty',
    'footer',
    'children',
    'class'
  )
  return (
    <section
      {...rest}
      aria-label={props.ariaLabel}
      class={classes(s.frame, props.class)}
      style={{
        left: `${props.x}px`,
        top: `${props.y}px`,
        width: `${props.width}px`,
        height: `${props.height}px`,
        '--graph-accent': props.accent
      }}
      data-collapsed={props.collapsed ? '' : undefined}
      data-selected={props.selected ? '' : undefined}
      data-highlighted={props.highlighted ? '' : undefined}
      data-dimmed={props.dimmed ? '' : undefined}
      data-drop={props.dropTarget ? '' : undefined}
    >
      <div {...props.headerProps} class={s.frameHeader}>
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
        <Show when={props.count !== undefined}>
          <span class="flex-none rounded-full bg-[color-mix(in_srgb,var(--graph-accent)_18%,transparent)] px-1.5 text-2xs leading-4 font-semibold text-[var(--salp-text-toned)] tabular-nums">
            {props.count}
          </span>
        </Show>
        <Show when={props.actions}>
          <span class="flex flex-none items-center">{props.actions}</span>
        </Show>
      </div>
      <Show when={!props.collapsed}>
        <div class={s.frameBody}>
          {props.children}
          <Show when={props.empty}>
            <div class={s.frameEmpty}>{props.empty}</div>
          </Show>
        </div>
        <Show when={props.footer}>
          <div class={s.frameFooter}>{props.footer}</div>
        </Show>
      </Show>
    </section>
  )
}

/** Label above a run of items inside a frame. */
export function GraphFrameSection(props: { label: JSX.Element }) {
  return <div class={s.frameSection}>{props.label}</div>
}

export type GraphFrameItemPin = {
  key: string
  label: JSX.Element
  pin: JSX.Element
}

export type GraphFrameItemProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'children' | 'class' | 'title'
> & {
  icon?: string
  title: JSX.Element
  /** Inline fields on the item's main line. */
  fields?: JSX.Element
  /** Output pins listed below the main line, each on its own sub-row. */
  pins?: readonly GraphFrameItemPin[]
  selected?: boolean
  dragging?: boolean
  ariaLabel: string
  class?: string
}

/** One item in a frame with optional inline fields and output pins. */
export function GraphFrameItem(props: GraphFrameItemProps) {
  const rest = omit(
    props,
    'icon',
    'title',
    'fields',
    'pins',
    'selected',
    'dragging',
    'ariaLabel',
    'class'
  )
  return (
    <div
      {...rest}
      role="group"
      tabindex="0"
      aria-label={props.ariaLabel}
      class={classes(s.item, props.class)}
      data-selected={props.selected ? '' : undefined}
      data-dragging={props.dragging ? '' : undefined}
    >
      <div class={s.itemMain}>
        <Show when={props.icon}>
          <Icon name={props.icon!} class="flex-none text-[var(--graph-accent)]" size="xs" />
        </Show>
        <span class="min-w-0 flex-1 truncate font-medium text-[var(--salp-text-highlighted)]">
          {props.title}
        </span>
        {props.fields}
      </div>
      <For each={props.pins ?? []} keyed={pin => pin.key}>
        {pin => (
          <div class={s.itemPin}>
            <span class="truncate">{pin().label}</span>
            {pin().pin}
          </div>
        )}
      </For>
    </div>
  )
}
