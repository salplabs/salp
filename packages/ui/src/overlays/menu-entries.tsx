import { createMemo, createUniqueId, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  MenuCheckboxItem,
  MenuGroup as UiMenuGroup,
  MenuGroupLabel,
  MenuItem as UiMenuItem,
  MenuItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger
} from '@ui-sdk/solid/menu'
import { overlayStyles as o } from '../overlays.styles'
import { Badge, Icon, Kbd, Spinner, type Size } from '../primitives'
import type { MenuDensity, MenuItem } from './menu-types'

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

function MenuEntry(props: {
  item: MenuItem
  size?: Size
  density?: MenuDensity
  onSelect?: (id: string) => void
  path: readonly string[]
  dispatch?: (path: readonly string[], item: MenuItem, run: () => void) => void
}) {
  const descriptionId = `salp-menu-description-${createUniqueId()}`
  const disabled = () => props.item.disabled || props.item.loading
  const select = () => {
    if (disabled()) return
    const run = () =>
      untrack(() => {
        if (!disabled()) {
          props.item.onSelect?.()
          props.onSelect?.(props.item.id)
        }
      })
    if (props.dispatch) props.dispatch(props.path, props.item, run)
    else run()
  }
  // A disabled submenu keeps its indicator even while it has nothing to open.
  const hasChildren = () =>
    !!props.item.children &&
    (props.item.children.some(group => group.length) || !!props.item.disabled)
  const shared = {
    class: o.menuItem,
    get 'data-density'() {
      return props.density ?? 'default'
    },
    get label() {
      return props.item.label
    },
    get 'aria-label'() {
      return props.item.label
    },
    get 'aria-describedby'() {
      return menuItemDescribedBy(props.item, descriptionId)
    },
    get 'data-tone'() {
      return props.item.tone
    },
    get 'data-danger'() {
      return props.item.danger ? '' : undefined
    },
    get 'data-loading'() {
      return props.item.loading ? '' : undefined
    },
    get 'aria-busy'() {
      return props.item.loading ? ('true' as const) : undefined
    }
  }
  return (
    <Show
      when={hasChildren()}
      fallback={
        <Show
          when={props.item.checked !== undefined}
          fallback={
            <UiMenuItem
              {...shared}
              value={props.item.id}
              disabled={disabled()}
              destructive={props.item.danger}
              closeOnSelect={props.item.closeOnSelect ?? true}
              onSelect={select}
            >
              <MenuItemContent item={props.item} descriptionId={descriptionId} />
            </UiMenuItem>
          }
        >
          <MenuCheckboxItem
            {...shared}
            value={props.item.id}
            checked={props.item.checked}
            disabled={disabled()}
            closeOnSelect={props.item.closeOnSelect ?? false}
            onCheckedChange={checked => {
              if (disabled()) return
              props.item.onCheckedChange?.(checked)
              select()
            }}
          >
            <MenuItemContent item={props.item} descriptionId={descriptionId}>
              <MenuItemIndicator class={o.menuIndicator} aria-hidden="true">
                <Icon name="check" />
              </MenuItemIndicator>
            </MenuItemContent>
          </MenuCheckboxItem>
        </Show>
      }
    >
      <MenuSub>
        <MenuSubTrigger {...shared} disabled={disabled()}>
          <MenuItemContent item={props.item} descriptionId={descriptionId}>
            <span class={o.menuSubIndicator} aria-hidden="true">
              <Icon name="chevron-right" />
            </span>
          </MenuItemContent>
        </MenuSubTrigger>
        <MenuSubContent
          class={o.menuSubContent}
          data-size={props.size ?? 'sm'}
          sideOffset={4}
          collisionPadding={8}
        >
          <MenuEntries
            groups={props.item.children ?? []}
            size={props.size}
            density={props.density}
            onSelect={props.onSelect}
            path={props.path}
            dispatch={props.dispatch}
          />
        </MenuSubContent>
      </MenuSub>
    </Show>
  )
}

export function MenuEntries(props: {
  groups: readonly (readonly MenuItem[])[]
  size?: Size
  density?: MenuDensity
  onSelect?: (id: string) => void
  path?: readonly string[]
  dispatch?: (path: readonly string[], item: MenuItem, run: () => void) => void
  /** A name above each group, by the group's index in `groups`. */
  labels?: readonly (string | undefined)[]
}) {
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
          <Show when={groupIndex > 0}>
            <MenuSeparator class="salp-menu-separator mx-1 my-1 h-px bg-[var(--salp-divider-color)]" />
          </Show>
          <UiMenuGroup class={o.menuGroup}>
            <Show when={labels()[groupIndex]}>
              {label => <MenuGroupLabel class={o.menuGroupLabel}>{label()}</MenuGroupLabel>}
            </Show>
            <For each={group()} keyed={item => item.id}>
              {item => (
                <MenuEntry
                  item={item()}
                  size={props.size}
                  density={props.density}
                  onSelect={props.onSelect}
                  path={[...(props.path ?? []), item().id]}
                  dispatch={props.dispatch}
                />
              )}
            </For>
          </UiMenuGroup>
        </>
      )}
    </For>
  )
}
