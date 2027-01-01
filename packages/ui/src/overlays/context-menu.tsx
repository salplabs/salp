import { createMemo, createSignal, createUniqueId, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { overlayStyles as o } from '../overlays.styles'
import { Icon } from '../icon'
import { resolveMenuAction } from './menu-action'
import { afterMenuClose, restoreMenuFocus } from './menu-close'
import { MenuEntries, MenuSeparator, useMenuItem } from './menu-entries'
import { MenuPopup, type MenuFocus } from './menu-popup'
import { Tooltip } from './tooltip'
import type { PopupAnchor } from './place-popup'
import type { MenuHeader, MenuItem, MenuProps } from './menu-types'
import { classes } from '../classes'

type ContextMenuProps = Omit<MenuProps, 'label' | 'trigger' | 'renderTrigger' | 'placement'> & {
  children: JSX.Element
  /** The area stays keyboard reachable: Shift+F10 or the Context Menu key opens the menu. */
  ariaLabel: string
  /** Names what the menu acts on, above the icon bar of `quick` items. */
  header?: MenuHeader
  triggerClass?: JSX.ClassValue
  triggerTabIndex?: number
  /** Restore focus to a composite widget's native focus owner after dismissal. */
  returnFocus?: () => HTMLElement | undefined
}

/**
 * A right-click or Shift+F10 opens it at the pointer or the focused element.
 * Items marked `quick` leave the list for an icon bar under the optional header.
 */
export function ContextMenu(props: ContextMenuProps) {
  return contextMenu(props, false)
}

/** The tree owns keyboard focus. Closing actions run once focus returns to its row. */
export function TreeContextMenu(props: ContextMenuProps) {
  return contextMenu(props, true)
}

function contextMenu(props: ContextMenuProps, tree: boolean) {
  const [internalOpen, setInternalOpen] = createSignal(false)
  const [at, setAt] = createSignal<{ anchor: PopupAnchor; focus: MenuFocus }>()
  let trigger!: HTMLDivElement
  const open = createMemo(() => !props.disabled && (props.open ?? internalOpen()))
  const setOpen = (next: boolean) =>
    untrack(() => {
      if (next === open()) return
      setInternalOpen(next)
      props.onOpenChange?.(next)
    })
  const returnFocus = () => props.returnFocus?.() ?? trigger
  const dispatch = tree ? treeSelection(props, open, returnFocus) : undefined
  if (!tree) restoreMenuFocus(open, returnFocus, () => props.onAfterClose?.())
  return (
    <>
      <div
        ref={element => {
          trigger = element
        }}
        role="group"
        aria-label={props.ariaLabel}
        tabindex={props.disabled ? undefined : (props.triggerTabIndex ?? (tree ? -1 : 0))}
        class={classes(
          o.contextTrigger,
          tree && 'flex min-h-0 flex-1 flex-col',
          props.triggerClass
        )}
        data-menu-disabled={props.disabled ? '' : undefined}
        data-open={open() ? '' : undefined}
        onContextMenu={event => {
          if (props.disabled || event.defaultPrevented) return
          // A right-click inside the open menu reaches its owner through the portal.
          if (!event.currentTarget.contains(event.target as Node)) return
          event.preventDefault()
          const byKeyboard =
            event.button !== 2 &&
            !event.ctrlKey &&
            event.pointerType !== 'touch' &&
            event.pointerType !== 'pen'
          const { clientX: x, clientY: y } = event
          // Not every browser gives the keyboard's request a position.
          setAt({
            anchor: x || y ? { x, y } : (document.activeElement ?? trigger),
            focus: byKeyboard ? 'first' : 'menu'
          })
          setOpen(true)
        }}
      >
        {props.children}
      </div>
      <Show when={open()}>
        <Show when={at()} keyed>
          {at => (
            <MenuPopup
              anchor={() => at.anchor}
              placement={{ side: 'bottom', align: 'start', offset: 2 }}
              focus={at.focus}
              ariaLabel={props.ariaLabel}
              class={props.class}
              size={props.size}
              density={props.density}
              dispatch={dispatch}
              onSelect={props.onSelect}
              onClose={() => setOpen(false)}
            >
              <MenuBody header={props.header} groups={props.groups} />
            </MenuPopup>
          )}
        </Show>
      </Show>
    </>
  )
}

function treeSelection(
  props: ContextMenuProps,
  open: () => boolean,
  returnFocus: () => HTMLElement | undefined
) {
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  const select = (item: MenuItem | undefined) => {
    if (!item) return
    const onSelect = props.onSelect
    item.onSelect?.()
    onSelect?.(item.id)
  }
  const defer = afterMenuClose(props, open, returnFocus, item => {
    select(item)
    if (!disposed) props.onAfterClose?.()
  })
  return (path: readonly string[], closes: boolean) => {
    if (disposed || props.disabled) return
    if (closes) defer(path, true)
    else select(resolveMenuAction(props.groups, path))
  }
}

/** A menu's contents: the optional header and icon bar of `quick` items, then the list. */
export function MenuBody(props: {
  header?: MenuHeader
  groups: readonly (readonly MenuItem[])[]
  /** A name above each listed group, by its index in `groups`. */
  labels?: readonly (string | undefined)[]
}) {
  const id = createUniqueId()
  const quick = createMemo(() => props.groups.flatMap(group => group.filter(item => item.quick)))
  const listed = createMemo(() => props.groups.map(group => group.filter(item => !item.quick)))
  const hasList = () => listed().some(group => group.length)
  return (
    <>
      <Show when={props.header || quick().length}>
        <div
          role="group"
          class={o.menuQuickGroup}
          aria-labelledby={props.header ? id : undefined}
          aria-label={props.header ? undefined : 'Quick actions'}
        >
          <Show when={props.header}>{header => <MenuHeaderLabel id={id} header={header()} />}</Show>
          <Show when={quick().length}>
            <div class={o.menuQuickBar}>
              <For each={quick()}>{item => <QuickMenuItem item={item} path={[item.id]} />}</For>
            </div>
          </Show>
        </div>
        <Show when={hasList()}>
          <MenuSeparator />
        </Show>
      </Show>
      <MenuEntries groups={listed()} labels={props.labels} />
    </>
  )
}

function MenuHeaderLabel(props: { id: string; header: MenuHeader }) {
  return (
    <div id={props.id} class={o.menuHeader}>
      <Show when={props.header.icon}>
        {icon => (
          <span class={o.menuHeaderIcon} aria-hidden="true">
            <Icon name={icon()} size={16} style={{ color: props.header.iconColor }} />
          </span>
        )}
      </Show>
      <span class="min-w-0 flex-1">
        <span class={o.menuHeaderTitle}>{props.header.title}</span>
        <Show when={props.header.detail}>
          <span class={o.menuHeaderDetail}>{props.header.detail}</span>
        </Show>
      </span>
    </div>
  )
}

/** An icon-only menu item; its tooltip names it for pointer users. */
function QuickMenuItem(props: { item: MenuItem; path: readonly string[] }) {
  const { disabled, choose, point } = useMenuItem(props)
  return (
    <Tooltip
      content={props.item.label}
      shortcuts={props.item.shortcuts ?? (props.item.shortcut ? [props.item.shortcut] : undefined)}
      placement="top"
      trigger={attributes => (
        <div
          {...(attributes as JSX.HTMLAttributes<HTMLDivElement>)}
          role="menuitem"
          tabindex="-1"
          aria-label={props.item.label}
          aria-disabled={disabled() ? 'true' : undefined}
          class={o.menuQuickItem}
          data-danger={props.item.danger ? '' : undefined}
          data-disabled={disabled() ? '' : undefined}
          onPointerMove={point}
          onClick={event => {
            event.stopPropagation()
            choose()
          }}
        >
          <Icon name={props.item.iconName ?? 'circle'} size={16} />
        </div>
      )}
    />
  )
}
