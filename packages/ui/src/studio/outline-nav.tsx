import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../icon'
import { type Tone } from '../appearance'
import { createParts } from '@ui-sdk/solid/primitive'
import { Menu, Tooltip } from '../overlays'
import { ContextMenu } from '../overlays/context-menu'
import type { MenuItem } from '../overlays/menu-types'
import { mergeOverlayTriggerProps, ToolbarButton } from '../toolbar'
import { SortableItem, SortableList } from '../sortable-list'
import { outlineNav } from './outline-nav.primitive'
import { classes } from '../classes'

const { Root: NavRoot, Item: NavItem } = createParts(outlineNav, { root: 'nav', item: 'button' })

type OutlineNavItem = {
  id: string
  label: string
  icon?: string
  /** Accent marks an item the author changed; muted is the resting tone. */
  iconTone?: Tone | 'muted'
  /** Short count or tag shown at the end of the row. */
  count?: string | number
  countTone?: Tone
  /** Adds an error marker before the count. */
  invalid?: boolean
  /** Accessible description, for example what the section edits. */
  description?: string
  /** Optional leading content such as a drag handle; rendered before the icon. */
  leading?: JSX.Element
  /** Optional trailing content after the count. */
  trailing?: JSX.Element
  disabled?: boolean
}
/**
 * What a group header offers, such as adding a part of the group's kind: an
 * icon button shown while the header or one of its rows is hovered or focused.
 */
export type OutlineNavAction = {
  /** Names the action for assistive tech, such as `Add sound effect`. */
  label: string
  /** One to three words naming the action, such as `Add`. */
  tooltip: string
  /** Defaults to `plus`. */
  icon?: string
  disabled?: boolean
  onSelect?: () => void
  /** Opens a menu instead of running `onSelect`. */
  menu?: readonly (readonly MenuItem[])[]
}
export type OutlineNavGroup = {
  id: string
  label?: string
  /** Shown in the group's header, so only on a group with a label. */
  action?: OutlineNavAction
  items: readonly OutlineNavItem[]
}
type OutlineNavProps = {
  groups: readonly OutlineNavGroup[]
  value: string | null
  onValueChange(id: string): void
  ariaLabel: string
  /**
   * Makes the first group's rows a sortable list: drag a row, or press Space on it and move it
   * with the arrows. `from` and `to` are positions among the rows shown.
   */
  onReorder?: (moved: { key: string; from: number; to: number }) => boolean | void
  /** Keeps a sortable outline's rows in place, like in a read-only document. */
  reorderLocked?: boolean
  /** Icons only, for a narrow rail: each row names itself in a tooltip. */
  compact?: boolean
  /**
   * A row's context menu: right-click, long press, Shift+F10 or the Context
   * Menu key on a row. A row whose groups are empty keeps the browser's menu.
   */
  itemMenu?(item: OutlineNavItem): readonly (readonly MenuItem[])[]
  class?: string
}

const TONE: Record<string, string> = {
  primary: 'text-[var(--salp-accent)]',
  success: 'text-[var(--salp-success)]',
  warning: 'text-[var(--salp-warning)]',
  danger: 'text-[var(--salp-danger)]',
  info: 'text-[var(--salp-info)]',
  muted: 'text-[var(--salp-text-dimmed)]',
  default: 'text-[var(--salp-text-muted)]'
}
const CHIP: Record<string, string> = {
  primary: 'bg-[var(--salp-accent)]/12 text-[var(--salp-accent)]',
  success: 'bg-[var(--salp-success)]/12 text-[var(--salp-success)]',
  warning: 'bg-[var(--salp-warning)]/12 text-[var(--salp-warning)]',
  danger: 'bg-[var(--salp-danger)]/12 text-[var(--salp-danger)]',
  info: 'bg-[var(--salp-info)]/12 text-[var(--salp-info)]',
  default: 'bg-[var(--salp-surface-muted)] text-[var(--salp-text-muted)]'
}

const ROW =
  'group/outline flex h-7 w-full min-w-0 select-none items-center gap-2 rounded-md px-2 text-start text-xs outline-none transition-colors duration-[var(--salp-motion-fast)] focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)]/40 disabled:opacity-50'
const CURRENT = 'bg-[var(--salp-state-selected)] font-medium text-[var(--salp-text-highlighted)]'
const RESTING =
  'text-[var(--salp-text)] hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none'

function OutlineRow(props: { item: OutlineNavItem; current: boolean; compact?: boolean }) {
  return (
    <>
      {props.item.leading}
      <Show when={props.item.icon}>
        <Icon
          name={props.item.icon!}
          size="sm"
          class={classes(
            'shrink-0',
            props.current && !props.item.iconTone
              ? 'text-[var(--salp-accent)]'
              : TONE[props.item.iconTone ?? 'default']
          )}
        />
      </Show>
      <span class={props.compact ? 'sr-only' : 'min-w-0 flex-1 truncate'}>
        {props.item.label}
        <Show when={props.item.description}>
          <span class="sr-only">{`, ${props.item.description}`}</span>
        </Show>
      </span>
      <Show when={props.item.invalid}>
        <Icon
          name="circle-alert"
          size="xs"
          class="shrink-0 text-[var(--salp-danger)]"
          aria-label="Has problems"
        />
      </Show>
      <Show when={props.item.count !== undefined && props.item.count !== ''}>
        <span
          class={classes(
            'shrink-0 rounded px-1 font-mono text-3xs leading-4 tabular-nums',
            CHIP[props.item.countTone ?? 'default']
          )}
        >
          {props.item.count}
        </span>
      </Show>
      {props.item.trailing}
    </>
  )
}

function createRowMenu(props: OutlineNavProps) {
  let element: HTMLElement | undefined
  const find = (id: string) =>
    props.groups.flatMap(group => group.items).find(item => item.id === id)
  const [menuTarget, setMenuTarget] = createSignal<string | null>(null)
  const menuGroups = createMemo(() => {
    const item = menuTarget() === null ? undefined : find(menuTarget()!)
    return item && props.itemMenu ? props.itemMenu(item) : []
  })
  const rowFor = (id: string | null) =>
    id === null
      ? undefined
      : ([...(element?.querySelectorAll<HTMLElement>('[data-outline-item]') ?? [])].find(
          row => row.dataset.outlineId === id
        ) ?? undefined)
  return {
    attach(value: HTMLElement) {
      element = value
      if (!untrack(() => props.itemMenu)) return
      value.addEventListener(
        'contextmenu',
        event => {
          const row = (event.target as Element | null)?.closest<HTMLElement>('[data-outline-item]')
          const item = row?.dataset.outlineId ? find(row.dataset.outlineId) : undefined
          if (!item || !untrack(() => props.itemMenu?.(item) ?? []).some(group => group.length)) {
            event.stopPropagation()
            return
          }
          setMenuTarget(item.id)
        },
        true
      )
    },
    onRowKeyDown(event: KeyboardEvent) {
      if (!props.itemMenu) return
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
      event.preventDefault()
      event.stopPropagation()
      const row = event.currentTarget as HTMLElement
      const rect = row.getBoundingClientRect()
      row.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + Math.min(24, rect.width / 2),
          clientY: rect.top + rect.height / 2,
          button: 2
        })
      )
    },
    wrap(content: JSX.Element) {
      if (!untrack(() => props.itemMenu)) return content
      return (
        <ContextMenu
          ariaLabel={`${props.ariaLabel} actions`}
          groups={menuGroups()}
          triggerTabIndex={-1}
          triggerClass="block w-full"
          returnFocus={() => rowFor(untrack(menuTarget))}
        >
          {content}
        </ContextMenu>
      )
    }
  }
}

const HEADER_LABEL = 'min-w-0 flex-1 truncate text-2xs font-semibold text-[var(--salp-text-muted)]'
// Hidden until its section is hovered or holds focus; touch screens, which cannot hover, always show it.
const REVEALED =
  '-my-1 opacity-0 transition-opacity duration-[var(--salp-motion-fast)] group-hover/outline-section:opacity-100 group-focus-within/outline-section:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none'

function OutlineHeaderAction(props: { action: OutlineNavAction }) {
  const button = (attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement> = {}) => (
    <ToolbarButton
      {...attributes}
      label={props.action.label}
      tooltip={props.action.tooltip}
      icon={props.action.icon ?? 'plus'}
      size="xs"
      disabled={props.action.disabled}
      class={REVEALED}
      onClick={props.action.menu ? attributes.onClick : () => props.action.onSelect?.()}
    />
  )
  return (
    <Show when={props.action.menu} fallback={button()}>
      {groups => <Menu ariaLabel={props.action.label} groups={groups()} renderTrigger={button} />}
    </Show>
  )
}

/** A group header: its label, and its action while the section is hovered or focused. */
function OutlineSectionHeader(props: {
  label: string
  action?: OutlineNavAction
  compact?: boolean
}) {
  return (
    <Show when={!props.compact} fallback={<p class="sr-only">{props.label}</p>}>
      <div class="flex min-w-0 items-center gap-1 ps-2 pb-1">
        <p class={HEADER_LABEL}>{props.label}</p>
        <Show when={props.action}>{action => <OutlineHeaderAction action={action()} />}</Show>
      </div>
    </Show>
  )
}

/**
 * A labelled run of rows built outside `OutlineNav`, such as a sortable list,
 * whose header shows `action` like an outline group's.
 */
export function OutlineSection(props: {
  label: string
  action?: OutlineNavAction
  ariaLabel?: string
  class?: string
  children: JSX.Element
}) {
  return (
    <section
      aria-label={props.ariaLabel ?? props.label}
      class={`group/outline-section space-y-px ${props.class ?? ''}`}
    >
      <OutlineSectionHeader label={props.label} action={props.action} />
      {props.children}
    </section>
  )
}

/** The first group's rows as a sortable list, each row keyed by its item id. */
function SortableOutline(props: OutlineNavProps) {
  const items = () => props.groups[0]?.items ?? []
  const item = (id: string) => items().find(candidate => candidate.id === id)
  const menu = createRowMenu(props)
  return menu.wrap(
    <SortableList
      ref={(value: HTMLDivElement) => menu.attach(value)}
      ariaLabel={props.ariaLabel}
      class={`space-y-px ${props.class ?? ''}`}
      value={items().map(candidate => candidate.id)}
      onValueChange={(_, moved) => props.onReorder?.(moved)}
      selected={props.value}
      onSelectedChange={id => props.onValueChange(id)}
      locked={props.reorderLocked}
      itemLabel={id => item(id)?.label}
    >
      {id => (
        <Show when={item(id)}>
          {current => (
            <SortableItem
              value={id}
              data-outline-item=""
              data-outline-id={id}
              onKeyDown={(event: KeyboardEvent) => menu.onRowKeyDown(event)}
              class={classes(
                ROW,
                props.value === id ? CURRENT : RESTING,
                'touch-none data-[grabbed]:relative data-[grabbed]:z-10 data-[grabbed]:ring-2 data-[grabbed]:ring-inset data-[grabbed]:ring-[var(--salp-accent)]/60 data-[dragging]:bg-[var(--salp-surface-elevated)] data-[dragging]:[transform:translate(var(--drag-x,0),var(--drag-y,0))]'
              )}
            >
              <OutlineRow item={current()} current={props.value === id} />
            </SortableItem>
          )}
        </Show>
      )}
    </SortableList>
  )
}

/** Grouped section navigation for studio side panels: icon, label, count chip and problem marker per row. */
export function OutlineNav(props: OutlineNavProps) {
  if (props.onReorder) return <SortableOutline {...props} />
  const menu = createRowMenu(props)
  return menu.wrap(
    <NavRoot
      ref={(value: HTMLElement) => menu.attach(value)}
      aria-label={props.ariaLabel}
      class={`space-y-3 ${props.class ?? ''}`}
      current={props.value}
    >
      <For each={props.groups} keyed={group => group.id}>
        {group => (
          <div
            role="group"
            aria-label={group().label ?? props.ariaLabel}
            class="group/outline-section space-y-px"
          >
            <Show when={group().label}>
              {label => (
                <OutlineSectionHeader
                  label={label()}
                  action={group().action}
                  compact={props.compact}
                />
              )}
            </Show>
            <For each={group().items} keyed={item => item.id}>
              {item => {
                const current = () => props.value === item().id
                const row = (attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement> = {}) => (
                  <NavItem
                    {...(mergeOverlayTriggerProps(attributes, {}) as object)}
                    type="button"
                    value={item().id}
                    data-outline-item=""
                    data-outline-id={item().id}
                    disabled={item().disabled}
                    aria-current={current() ? 'page' : undefined}
                    class={classes(
                      ROW,
                      current() ? CURRENT : RESTING,
                      props.compact && 'h-8 justify-center px-0'
                    )}
                    onClick={() => props.onValueChange(item().id)}
                    onKeyDown={(event: KeyboardEvent) => menu.onRowKeyDown(event)}
                  >
                    <OutlineRow item={item()} current={current()} compact={props.compact} />
                  </NavItem>
                )
                return (
                  <Show when={props.compact} fallback={row()}>
                    <Tooltip content={item().label} placement="right" trigger={row} />
                  </Show>
                )
              }}
            </For>
          </div>
        )}
      </For>
    </NavRoot>
  )
}
