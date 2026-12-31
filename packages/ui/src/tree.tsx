import { createContext, createMemo, For, omit, Show, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Mark, Spinner, type IconProps } from './primitives'
import { TOOLBAR_BUTTON_PROPS, toolbarButton, type ToolbarButtonProps } from './toolbar'
import {
  VirtualTree,
  type VirtualTreeHandle,
  type VirtualTreeProps,
  type VirtualTreeRow
} from './virtual-tree'
import { treeStyles as t } from './tree.styles'
import { HOVER_ACTIONS_CLASS, HOVER_SCOPE_CLASS } from './hover-actions'
import { classes } from './classes'

export type TreeProps<T> = VirtualTreeProps<T>
export type TreeHandle<T> = VirtualTreeHandle<T>
export type TreeRenderContext<T> = VirtualTreeRow<T>

/** Shared visual tree over the windowed keyboard and selection engine. */
export function Tree<T>(props: TreeProps<T>) {
  const rest = omit(props, 'class')
  return <VirtualTree {...rest} class={classes(t.root, props.class)} />
}

/** Whether the row around an action is disabled. */
const RowDisabledContext = createContext<() => boolean>(() => false)

type Highlights = readonly (readonly [number, number])[]
export type TreeTwistie = 'open' | 'closed' | 'loading' | 'none' | 'hidden'
/**
 * One row of a tree. It is a single flat template, because a list creates and updates many: name
 * further attributes here instead of passing the rest on.
 */
export type TreeRowProps = {
  label: string
  description?: string
  depth?: number
  icon?: string
  iconColor?: string | null
  loading?: boolean
  expanded?: boolean
  directory?: boolean
  flat?: boolean
  /** `panel` is the taller two-line row used by PanelList. */
  variant?: 'tree' | 'panel'
  selected?: boolean
  focused?: boolean
  disabled?: boolean
  cut?: boolean
  preview?: boolean
  active?: boolean
  deleted?: boolean
  dropTarget?: boolean
  labelTone?: string
  labelClass?: JSX.ClassValue
  iconClass?: JSX.ClassValue
  twistie?: TreeTwistie
  dimmed?: boolean
  strikethrough?: boolean
  highlights?: Highlights
  /** Replaces the default indent, indicator and icon. */
  leading?: JSX.Element
  /** Replaces the label, allowing inline controls to retain their owner. */
  children?: JSX.Element
  actions?: JSX.Element
  decorations?: JSX.Element
  class?: JSX.ClassValue
  'aria-current'?: 'true'
  'aria-description'?: string
  'data-outliner-key'?: string
  onClick?: JSX.EventHandlerUnion<HTMLDivElement, MouseEvent>
  onPointerDown?: JSX.EventHandlerUnion<HTMLDivElement, PointerEvent>
  onPointerEnter?: JSX.EventHandlerUnion<HTMLDivElement, PointerEvent>
  onPointerLeave?: JSX.EventHandlerUnion<HTMLDivElement, PointerEvent>
}

const ROW = classes(t.row, HOVER_SCOPE_CLASS)
const PANEL_ROW = classes(t.panelRow, HOVER_SCOPE_CLASS)

/** Pure row chrome. Tree owns treeitem semantics, expansion and keyboard behavior. */
export function TreeRow(props: TreeRowProps) {
  return (
    <RowDisabledContext value={() => props.disabled ?? false}>
      <TreeRowContent {...props} />
    </RowDisabledContext>
  )
}

type RowShape = {
  depth: number
  twistie: TreeTwistie
  tone: string | undefined
  preview: boolean
  deleted: boolean
}
const sameShape = (a: RowShape, b: RowShape) =>
  a.depth === b.depth &&
  a.twistie === b.twistie &&
  a.tone === b.tone &&
  a.preview === b.preview &&
  a.deleted === b.deleted

const twistieOf = (row: { directory?: boolean; expanded?: boolean }): TreeTwistie =>
  row.directory ? (row.expanded ? 'open' : 'closed') : 'none'

/** Slots must resolve under the context so that actions inherit the row's state. */
function TreeRowContent(props: TreeRowProps) {
  // Scrolling gives the element to another row, which seldom differs in these. As one value that
  // is compared, they cost one look at the row instead of one for each part that shows them.
  const shape = createMemo<RowShape>(
    () => ({
      depth: props.depth ?? 0,
      twistie: props.loading
        ? 'loading'
        : props.flat
          ? 'hidden'
          : (props.twistie ?? twistieOf(props)),
      tone: props.labelTone,
      preview: !!props.preview,
      deleted: !!(props.deleted || props.strikethrough)
    }),
    { equals: sameShape }
  )
  return (
    <div
      aria-current={props['aria-current']}
      aria-description={props['aria-description']}
      data-outliner-key={props['data-outliner-key']}
      onClick={props.onClick}
      onPointerDown={props.onPointerDown}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
      class={classes(props.variant === 'panel' ? PANEL_ROW : ROW, props.class)}
      data-slot="row"
      data-selected={props.selected ? '' : undefined}
      data-focused={props.focused ? '' : undefined}
      data-active={props.active ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      data-dimmed={props.cut || props.dimmed ? '' : undefined}
      data-drop-target={props.dropTarget ? '' : undefined}
    >
      {props.leading ?? (
        <>
          <TreeIndent depth={shape().depth} />
          <TreeIndicator state={shape().twistie} />
          <Show when={props.icon}>
            <TreeIcon name={props.icon!} color={props.iconColor} class={props.iconClass} />
          </Show>
        </>
      )}
      <span data-slot="content" class={props.variant === 'panel' ? t.panelContent : t.content}>
        {props.children ?? (
          <TreeLabel
            label={props.label}
            highlights={props.highlights}
            preview={shape().preview}
            deleted={shape().deleted}
            tone={shape().tone}
            class={props.labelClass}
          />
        )}
        <Show when={props.variant !== 'panel' && props.description}>
          <TreeDescription>{props.description}</TreeDescription>
        </Show>
      </span>
      {withSlot(
        () => props.actions,
        actions => (
          <span
            data-slot="actions"
            data-tree-action=""
            inert={props.disabled ?? false}
            class={/*@static*/ t.actions}
          >
            {actions}
          </span>
        )
      )}
      {withSlot(
        () => props.decorations,
        decorations => (
          <span data-slot="decorations" class={/*@static*/ t.decorations}>
            {decorations}
          </span>
        )
      )}
    </div>
  )
}

/** Reads a slot once, for the check and the insertion, because each read creates its components. */
function withSlot(read: () => JSX.Element, wrap: (content: JSX.Element) => JSX.Element) {
  const content = read()
  return content ? wrap(content) : undefined
}

export function TreeIndent(props: { depth: number; step?: number; class?: JSX.ClassValue }) {
  const depth = () => (Number.isFinite(props.depth) ? Math.max(0, Math.floor(props.depth)) : 0)
  const step = () => (Number.isFinite(props.step) ? Math.max(1, props.step!) : 12)
  return (
    <span
      aria-hidden="true"
      data-slot="indent"
      class={classes(t.indent, props.class)}
      style={{
        width: `${depth() * step()}px`,
        'background-position-x': `${step() / 2 + 2}px`,
        'background-size': `${step()}px 100%`
      }}
    />
  )
}

export function TreeIndicator(props: {
  state?: TreeTwistie
  directory?: boolean
  expanded?: boolean
  loading?: boolean
  class?: JSX.ClassValue
}) {
  const state = () => (props.loading ? 'loading' : (props.state ?? twistieOf(props)))
  return (
    <span
      aria-hidden="true"
      data-slot="indicator"
      data-sidebar-twistie=""
      data-state={state()}
      class={classes(t.indicator, props.class)}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        class={/*@static*/ t.twistie}
      >
        <path d="m9 18 6-6-6-6" />
      </svg>
      <Show when={state() === 'loading'}>
        <Spinner />
      </Show>
    </span>
  )
}

export type TreeIconProps = Pick<IconProps, 'name' | 'size' | 'label' | 'title'> & {
  color?: string | null
  class?: JSX.ClassValue
}
export function TreeIcon(props: TreeIconProps) {
  return (
    <Icon
      name={props.name}
      label={props.label}
      title={props.title}
      size={props.size ?? 16}
      class={classes(
        t.icon,
        { [t.iconTone]: props.color == null && props.class == null },
        props.class
      )}
      style={{ color: props.color ?? undefined }}
    />
  )
}

export type TreeLabelProps = {
  label: string
  highlights?: Highlights
  preview?: boolean
  deleted?: boolean
  tone?: string
  class?: JSX.ClassValue
}
export function TreeLabel(props: TreeLabelProps) {
  return (
    <span
      data-slot="label"
      class={classes(t.label, props.class)}
      style={{ '--tree-label-tone': props.tone }}
      data-preview={props.preview ? '' : undefined}
      data-deleted={props.deleted ? '' : undefined}
    >
      <Show when={props.highlights?.length} fallback={props.label}>
        <HighlightedText text={props.label} highlights={props.highlights!} />
      </Show>
    </span>
  )
}

function HighlightedText(props: { text: string; highlights: Highlights }) {
  const segments = createMemo(() => {
    const out: { text: string; match: boolean }[] = []
    let cursor = 0
    for (const [rawStart, rawEnd] of props.highlights) {
      const start = Math.max(cursor, Math.min(props.text.length, rawStart))
      const end = Math.max(start, Math.min(props.text.length, rawEnd))
      if (start > cursor) out.push({ text: props.text.slice(cursor, start), match: false })
      if (end > start) out.push({ text: props.text.slice(start, end), match: true })
      cursor = end
    }
    if (cursor < props.text.length) out.push({ text: props.text.slice(cursor), match: false })
    return out
  })
  return (
    <For each={segments()}>
      {segment => (segment.match ? <Mark class={t.match}>{segment.text}</Mark> : segment.text)}
    </For>
  )
}

export function TreeDescription(props: { class?: JSX.ClassValue; children?: JSX.Element }) {
  return (
    <span data-slot="description" class={classes(t.description, props.class)}>
      {props.children}
    </span>
  )
}

export type TreeActionButtonProps = ToolbarButtonProps & {
  reveal?: 'always' | 'hover'
  placeholder?: JSX.Element
}
/** Holds the place of one row action that mounts later, so the row's label keeps its width. */
export function TreeActionSpacer() {
  return <span class={classes(t.actionSlot, t.actionSize.xs)} aria-hidden="true" />
}

const ACTION = classes('salp-icon-button', t.actionButton)
const HIDDEN_ACTION = classes(ACTION, HOVER_ACTIONS_CLASS)
const ACTION_PROPS = { ...TOOLBAR_BUTTON_PROPS, reveal: true, placeholder: true } as const

/** The shared compact action slot keeps hover/focus revelation and dirty-status replacement aligned. */
export function TreeActionButton(props: TreeActionButtonProps) {
  const rowDisabled = useContext(RowDisabledContext)
  const size = () => props.size ?? 'xs'
  return (
    <span class={classes(t.actionSlot, t.actionSize[size()])} data-tree-action="">
      {withSlot(
        () => props.placeholder,
        placeholder => (
          <span class={/*@static*/ t.actionPlaceholder} aria-hidden="true">
            {placeholder}
          </span>
        )
      )}
      {toolbarButton(props, {
        size: 'xs',
        disabled: rowDisabled,
        // The shared rule outranks the button's disabled opacity, so disabled actions hide too.
        class: untrack(() => props.reveal) === 'always' ? ACTION : HIDDEN_ACTION,
        own: ACTION_PROPS
      })}
    </span>
  )
}
