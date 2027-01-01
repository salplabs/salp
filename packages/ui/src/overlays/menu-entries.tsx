import { createMemo, createUniqueId, For, Show, untrack, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { overlayStyles as o } from '../overlays.styles'
import { Badge } from '../badge'
import { Icon } from '../icon'
import { Kbd } from '../kbd'
import { Spinner } from '../spinner'
import { MenuContext, MenuPopup } from './menu-popup'
import type { MenuItem } from './menu-types'

const hasBadge = (item: MenuItem) => item.badge !== undefined && item.badge !== ''

/** Descriptions and count feedback stay separate from the command's stable name. */
export function menuItemDescribedBy(item: MenuItem, descriptionId: string) {
  return (
    [item.description ? descriptionId : '', hasBadge(item) ? `${descriptionId}-badge` : '']
      .filter(Boolean)
      .join(' ') || undefined
  )
}

export function MenuItemContent(props: {
  item: MenuItem
  descriptionId: string
  children?: JSX.Element
}) {
  const shortcuts = () =>
    props.item.shortcuts?.length
      ? props.item.shortcuts
      : props.item.shortcut
        ? [props.item.shortcut]
        : undefined
  const icon = () =>
    props.item.loading ? (
      <Spinner size="sm" />
    ) : props.item.iconName ? (
      <Icon name={props.item.iconName} />
    ) : (
      props.item.icon
    )
  return (
    <>
      {props.item.loading || props.item.iconName || props.item.icon ? (
        <span class={o.menuIcon} aria-hidden="true">
          {icon()}
        </span>
      ) : undefined}
      <span class={o.menuItemWrapper}>
        <span class={o.menuItemLabel}>{props.item.label}</span>
        {props.item.description ? (
          <span id={props.descriptionId} class={o.menuItemDescription}>
            {props.item.description}
          </span>
        ) : undefined}
      </span>
      <span class={o.menuTrailing}>
        {hasBadge(props.item) ? (
          <Badge
            id={`${props.descriptionId}-badge`}
            label={props.item.badge}
            tone={
              props.item.badgeTone ?? props.item.tone ?? (props.item.danger ? 'danger' : 'default')
            }
            size="xs"
            shape="pill"
          />
        ) : undefined}
        {shortcuts() ? (
          <span class={o.menuShortcut} aria-hidden="true">
            <Kbd size="xs" class="salp-menu-kbd" keys={shortcuts()} />
          </span>
        ) : undefined}
        {props.children}
      </span>
    </>
  )
}

/** What an item of any kind does when it is chosen. */
export function useMenuItem(props: { item: MenuItem; path: readonly string[] }) {
  const menu = useContext(MenuContext)!
  const disabled = () => !!(props.item.disabled || props.item.loading)
  const checkable = () => props.item.checked !== undefined
  const choose = () =>
    untrack(() => {
      const { item } = props
      if (disabled()) return
      if (checkable()) item.onCheckedChange?.(!item.checked)
      const run = () =>
        untrack(() => {
          if (disabled()) return
          props.item.onSelect?.()
          menu.onSelect?.(props.item.id)
        })
      // Read before the command, which can replace the item or close the menu.
      const closes = item.closeOnSelect ?? !checkable()
      if (menu.dispatch) menu.dispatch(props.path, closes, run)
      else run()
      if (closes) menu.close()
    })
  return {
    disabled,
    choose,
    /** Highlights the item under the pointer. Focus is the highlight. */
    point: (event: PointerEvent & { currentTarget: HTMLElement }) => {
      if (event.pointerType !== 'touch' && document.activeElement !== event.currentTarget)
        menu.point(event.currentTarget)
    }
  }
}

function MenuEntry(props: { item: MenuItem; path: readonly string[] }) {
  const menu = useContext(MenuContext)!
  const descriptionId = `salp-menu-description-${createUniqueId()}`
  const { disabled, choose, point } = useMenuItem(props)
  // A disabled submenu keeps its indicator even while it has nothing to open.
  const hasChildren = () =>
    !!props.item.children &&
    (props.item.children.some(group => group.length) || !!props.item.disabled)
  const checkable = () => !hasChildren() && props.item.checked !== undefined
  let trigger: HTMLElement
  const submenu = () => {
    const open = menu.submenu()
    return open?.trigger === trigger ? open : undefined
  }
  trigger = (
    <div
      role={checkable() ? 'menuitemcheckbox' : 'menuitem'}
      tabindex="-1"
      class={o.menuItem}
      data-density={menu.density ?? 'default'}
      data-tone={props.item.tone}
      data-danger={props.item.danger ? '' : undefined}
      data-loading={props.item.loading ? '' : undefined}
      data-disabled={disabled() ? '' : undefined}
      aria-label={props.item.label}
      aria-describedby={menuItemDescribedBy(props.item, descriptionId)}
      aria-busy={props.item.loading ? 'true' : undefined}
      aria-disabled={disabled() ? 'true' : undefined}
      aria-checked={checkable() ? (props.item.checked ? 'true' : 'false') : undefined}
      aria-haspopup={hasChildren() ? 'menu' : undefined}
      aria-expanded={hasChildren() ? (submenu() ? 'true' : 'false') : undefined}
      onPointerMove={point}
      onClick={event => {
        event.stopPropagation()
        if (!hasChildren()) choose()
        // Enter and Space click without a position, and then go on by keyboard.
        else if (!disabled()) menu.openSubmenu(trigger, event.detail ? 'menu' : 'first')
      }}
    >
      <MenuItemContent item={props.item} descriptionId={descriptionId}>
        <Show when={checkable() && props.item.checked}>
          <span class={o.menuIndicator} aria-hidden="true">
            <Icon name="check" />
          </span>
        </Show>
        <Show when={hasChildren()}>
          <span class={o.menuSubIndicator} aria-hidden="true">
            <Icon name="chevron-right" />
          </span>
        </Show>
      </MenuItemContent>
    </div>
  ) as HTMLElement
  return (
    <>
      {trigger}
      <Show when={submenu()}>
        {open => (
          <MenuPopup
            anchor={() => trigger}
            placement={{ side: 'right', align: 'start', offset: 4 }}
            focus={open().focus}
            ariaLabel={props.item.label}
            size={menu.size}
            density={menu.density}
            onSelect={menu.onSelect}
            dispatch={menu.dispatch}
            choosesOnRelease={menu.choosesOnRelease}
            owner={target => trigger.contains(target)}
            onClose={() => {
              trigger.focus({ preventScroll: true })
              menu.closeSubmenu()
            }}
          >
            <MenuEntries groups={props.item.children ?? []} path={props.path} />
          </MenuPopup>
        )}
      </Show>
    </>
  )
}

export function MenuSeparator() {
  return (
    <div
      role="separator"
      class="salp-menu-separator mx-1 my-1 h-px bg-[var(--salp-divider-color)]"
    />
  )
}

export function MenuEntries(props: {
  groups: readonly (readonly MenuItem[])[]
  path?: readonly string[]
  /** A name above each group, by the group's index in `groups`. */
  labels?: readonly (string | undefined)[]
}) {
  const id = createUniqueId()
  const groups = createMemo(() => props.groups.filter(group => group.length))
  const labels = createMemo(() => {
    const { labels } = props
    return labels
      ? props.groups.flatMap((group, index) => (group.length ? [labels[index]] : []))
      : []
  })
  // Menu snapshots are replaced after commands; retain rows by ID so focus survives a checked-state refresh.
  return (
    <For each={groups()} keyed={false}>
      {(group, groupIndex) => (
        <>
          {groupIndex > 0 && <MenuSeparator />}
          <div
            role="group"
            class={o.menuGroup}
            aria-labelledby={labels()[groupIndex] ? `${id}-${groupIndex}` : undefined}
          >
            <Show when={labels()[groupIndex]}>
              {label => (
                <div id={`${id}-${groupIndex}`} class={o.menuGroupLabel}>
                  {label()}
                </div>
              )}
            </Show>
            <For each={group()} keyed={item => item.id}>
              {item => <MenuEntry item={item()} path={[...(props.path ?? []), item().id]} />}
            </For>
          </div>
        </>
      )}
    </For>
  )
}
