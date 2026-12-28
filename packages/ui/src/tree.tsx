import {
  children as resolveChildren,
  createContext,
  createMemo,
  For,
  omit,
  onSettled,
  Show,
  untrack,
  useContext
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Mark, Spinner, type IconProps } from './primitives'
import { ToolbarButton, type ToolbarButtonProps } from './toolbar'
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

type RowState = {
  readonly selected: boolean
  readonly focused: boolean
  readonly active: boolean
  readonly disabled: boolean
}
const RowContext = createContext<RowState | null>(null)

export type TreeRowProps = JSX.HTMLAttributes<HTMLDivElement> & {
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
  twistie?: 'open' | 'closed' | 'loading' | 'none' | 'hidden'
  dimmed?: boolean
  strikethrough?: boolean
  highlights?: readonly (readonly [number, number])[]
  /** Replaces the default indent, indicator and icon. */
  leading?: JSX.Element
  /** Replaces the label, allowing inline controls to retain their owner. */
  children?: JSX.Element
  actions?: JSX.Element
  decorations?: JSX.Element
}

/** Pure row chrome. Tree owns treeitem semantics, expansion and keyboard behavior. */
export function TreeRow(props: TreeRowProps) {
  const state: RowState = {
    get selected() {
      return props.selected ?? false
    },
    get focused() {
      return props.focused ?? false
    },
    get active() {
      return props.active ?? false
    },
    get disabled() {
      return props.disabled ?? false
    }
  }
  return (
    <RowContext value={state}>
      <TreeRowContent {...props} />
    </RowContext>
  )
}

/** Slots must resolve under RowContext so custom composition inherits row state. */
function TreeRowContent(props: TreeRowProps) {
  const content = resolveChildren(() => props.children)
  const leading = resolveChildren(() => props.leading)
  const actions = resolveChildren(() => props.actions)
  const decorations = resolveChildren(() => props.decorations)
  const rest = omit(
    props,
    'label',
    'description',
    'depth',
    'icon',
    'iconColor',
    'loading',
    'expanded',
    'directory',
    'flat',
    'variant',
    'selected',
    'focused',
    'disabled',
    'cut',
    'preview',
    'active',
    'deleted',
    'dropTarget',
    'labelTone',
    'labelClass',
    'iconClass',
    'twistie',
    'dimmed',
    'strikethrough',
    'highlights',
    'leading',
    'children',
    'actions',
    'decorations',
    'class'
  )
  return (
    <div
      {...rest}
      class={classes(
        props.variant === 'panel' ? t.panelRow : t.row,
        HOVER_SCOPE_CLASS,
        props.class
      )}
      data-slot="row"
      data-selected={props.selected ? '' : undefined}
      data-focused={props.focused ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      data-dimmed={props.cut || props.dimmed ? '' : undefined}
      data-drop-target={props.dropTarget ? '' : undefined}
    >
      {leading() ?? (
        <>
          <TreeIndent depth={props.depth ?? 0} />
          <TreeIndicator
            state={props.flat ? 'hidden' : props.twistie}
            directory={props.directory}
            expanded={props.expanded}
            loading={props.loading}
          />
          <Show when={props.icon}>
            <TreeIcon name={props.icon!} color={props.iconColor} class={props.iconClass} />
          </Show>
        </>
      )}
      <Show
        when={props.variant === 'panel'}
        fallback={
          <TreeContent>
            {content() ?? (
              <TreeLabel
                label={props.label}
                highlights={props.highlights}
                preview={props.preview}
                deleted={props.deleted || props.strikethrough}
                tone={props.labelTone}
                class={props.labelClass}
              />
            )}
            <Show when={props.description}>
              <TreeDescription>{props.description}</TreeDescription>
            </Show>
          </TreeContent>
        }
      >
        <span data-slot="content" class={t.panelContent}>
          {content()}
        </span>
      </Show>
      <Show when={actions()}>
        <TreeActions>{actions()}</TreeActions>
      </Show>
      <Show when={decorations()}>
        <TreeDecorations>{decorations()}</TreeDecorations>
      </Show>
    </div>
  )
}

export function TreeIndent(props: { depth: number; step?: number; class?: JSX.ClassValue }) {
  const depth = () => (Number.isFinite(props.depth) ? Math.max(0, Math.floor(props.depth)) : 0)
  const step = () => (Number.isFinite(props.step) ? Math.max(1, props.step!) : 12)
  return (
    <Show when={depth() > 0}>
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
    </Show>
  )
}

export function TreeIndicator(props: {
  state?: 'open' | 'closed' | 'loading' | 'none' | 'hidden'
  directory?: boolean
  expanded?: boolean
  loading?: boolean
  class?: JSX.ClassValue
}) {
  const state = () =>
    props.loading
      ? 'loading'
      : (props.state ?? (props.directory ? (props.expanded ? 'open' : 'closed') : 'none'))
  return (
    <Show when={state() !== 'hidden'}>
      <span
        aria-hidden="true"
        data-slot="indicator"
        data-sidebar-twistie=""
        class={classes(t.indicator, props.class)}
      >
        <Show
          when={state() === 'loading'}
          fallback={
            <Show when={state() === 'open' || state() === 'closed'}>
              <Icon
                name="chevron-right"
                size={14}
                class={classes(
                  'transition-transform duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none',
                  { 'rotate-90': state() === 'open' }
                )}
              />
            </Show>
          }
        >
          <Spinner />
        </Show>
      </span>
    </Show>
  )
}

export type TreeIconProps = IconProps & {
  color?: string | null
  selected?: boolean
  focused?: boolean
}
export function TreeIcon(props: TreeIconProps) {
  const row = useContext(RowContext)
  const selected = () => props.selected ?? row?.selected ?? false
  const focused = () => props.focused ?? row?.focused ?? false
  const customColor = () => props.color != null || props.class != null
  const rest = omit(props, 'color', 'selected', 'focused', 'class', 'style', 'size')
  const style = (): IconProps['style'] => {
    const color =
      props.color ?? (!customColor() && selected() ? 'var(--salp-text-highlighted)' : undefined)
    if (typeof props.style === 'string') return `${color ? `color:${color};` : ''}${props.style}`
    return { color, ...(typeof props.style === 'object' ? props.style : {}) }
  }
  return (
    <Icon
      {...rest}
      size={props.size ?? 16}
      class={classes(t.icon, { [t.iconTone]: !customColor() }, props.class)}
      style={style()}
      data-selected={selected() ? '' : undefined}
      data-focused={focused() ? '' : undefined}
    />
  )
}

export type TreeLabelProps = JSX.HTMLAttributes<HTMLSpanElement> & {
  label: string
  highlights?: readonly (readonly [number, number])[]
  selected?: boolean
  focused?: boolean
  active?: boolean
  preview?: boolean
  deleted?: boolean
  tone?: string
}
export function TreeLabel(props: TreeLabelProps) {
  const row = useContext(RowContext)
  const content = resolveChildren(() => props.children)
  const rest = omit(
    props,
    'label',
    'highlights',
    'selected',
    'focused',
    'active',
    'preview',
    'deleted',
    'tone',
    'class',
    'children',
    'style'
  )
  const segments = createMemo(() => {
    const out: { text: string; match: boolean }[] = []
    let cursor = 0
    for (const [rawStart, rawEnd] of props.highlights ?? []) {
      const start = Math.max(cursor, Math.min(props.label.length, rawStart))
      const end = Math.max(start, Math.min(props.label.length, rawEnd))
      if (start > cursor) out.push({ text: props.label.slice(cursor, start), match: false })
      if (end > start) out.push({ text: props.label.slice(start, end), match: true })
      cursor = end
    }
    if (cursor < props.label.length) out.push({ text: props.label.slice(cursor), match: false })
    return out
  })
  const style = (): TreeLabelProps['style'] => {
    const tone = (props.selected ?? row?.selected) ? undefined : props.tone
    return typeof props.style === 'string'
      ? `${tone ? `color:${tone};` : ''}${props.style}`
      : { color: tone, ...(typeof props.style === 'object' ? props.style : {}) }
  }
  return (
    <span
      {...rest}
      data-slot="label"
      class={classes(t.label, props.class)}
      style={style()}
      data-selected={(props.selected ?? row?.selected) ? '' : undefined}
      data-focused={(props.focused ?? row?.focused) ? '' : undefined}
      data-active={(props.active ?? row?.active) ? '' : undefined}
      data-preview={props.preview ? '' : undefined}
      data-deleted={props.deleted ? '' : undefined}
    >
      {content() ?? (
        <For each={segments()}>
          {segment => (segment.match ? <Mark class={t.match}>{segment.text}</Mark> : segment.text)}
        </For>
      )}
    </span>
  )
}

type PartProps = JSX.HTMLAttributes<HTMLSpanElement>
export function TreeContent(props: PartProps) {
  const rest = omit(props, 'class', 'children')
  const content = resolveChildren(() => props.children)
  return (
    <span {...rest} data-slot="content" class={classes(t.content, props.class)}>
      {content()}
    </span>
  )
}
export function TreeDescription(props: PartProps) {
  const rest = omit(props, 'class', 'children')
  const content = resolveChildren(() => props.children)
  return (
    <span {...rest} data-slot="description" class={classes(t.description, props.class)}>
      {content()}
    </span>
  )
}
export function TreeDecorations(props: PartProps) {
  const rest = omit(props, 'class', 'children')
  const content = resolveChildren(() => props.children)
  return (
    <span {...rest} data-slot="decorations" class={classes(t.decorations, props.class)}>
      {content()}
    </span>
  )
}
export function TreeActions(
  props: PartProps & { disabled?: boolean; reveal?: 'always' | 'hover' }
) {
  const row = useContext(RowContext)
  const disabled = createMemo(() => props.disabled ?? row?.disabled ?? false)
  const rest = omit(props, 'class', 'children', 'disabled', 'reveal')
  const content = resolveChildren(() => props.children)
  let element: HTMLSpanElement | undefined
  onSettled(() => {
    const target = element
    if (!target) return
    const block = (event: Event) => {
      if (untrack(disabled)) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    for (const name of ['click', 'pointerdown', 'keydown'])
      target.addEventListener(name, block, true)
    return () => {
      for (const name of ['click', 'pointerdown', 'keydown'])
        target.removeEventListener(name, block, true)
    }
  })
  return (
    <span
      {...rest}
      ref={node => {
        element = node
      }}
      data-slot="actions"
      data-tree-action=""
      inert={disabled()}
      class={classes(t.actions, props.reveal === 'hover' && HOVER_ACTIONS_CLASS, props.class)}
    >
      {content()}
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

/** The shared compact action slot keeps hover/focus revelation and dirty-status replacement aligned. */
export function TreeActionButton(props: TreeActionButtonProps) {
  const row = useContext(RowContext)
  const placeholder = resolveChildren(() => props.placeholder)
  const rest = omit(props, 'class', 'reveal', 'placeholder', 'disabled')
  return (
    <span class={classes(t.actionSlot, t.actionSize[props.size ?? 'xs'])} data-tree-action="">
      <Show when={placeholder()}>
        <span class={t.actionPlaceholder} aria-hidden="true">
          {placeholder()}
        </span>
      </Show>
      <ToolbarButton
        {...rest}
        disabled={props.disabled || row?.disabled}
        size={props.size ?? 'xs'}
        variant={props.variant ?? 'ghost'}
        // The shared rule outranks the button's disabled opacity, so disabled actions hide too.
        class={classes(
          t.actionButton,
          props.reveal !== 'always' && HOVER_ACTIONS_CLASS,
          props.class
        )}
      />
    </span>
  )
}
