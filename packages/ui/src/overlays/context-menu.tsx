import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Menu as UiMenu,
  MenuContent,
  MenuContextTrigger,
  MenuGroup as UiMenuGroup,
  MenuGroupLabel,
  MenuItem as UiMenuItem,
  MenuSeparator
} from '@ui-sdk/solid/menu'
import { OverlayMountContext } from '../overlay-mount'
import { overlayStyles as o } from '../overlays.styles'
import { Icon } from '../primitives'
import { MenuEntries } from './menu-entries'
import { usePopupContainer } from './placement'
import { Tooltip } from './tooltip'
import type { Size } from '../primitives'
import type { MenuDensity, MenuHeader, MenuItem, MenuProps } from './menu-types'
import { classes } from '../classes'

export type ContextMenuProps = Omit<
  MenuProps,
  'label' | 'trigger' | 'renderTrigger' | 'placement'
> & {
  children: JSX.Element
  /** The area stays keyboard reachable: Shift+F10 or the Context Menu key opens the menu. */
  ariaLabel: string
  /** Names what the menu acts on, above the icon bar of `quick` items. */
  header?: MenuHeader
  triggerClass?: JSX.ClassValue
  triggerTabIndex?: number
  /** Restore focus to a composite widget's native focus owner after dismissal. */
  returnFocus?: () => HTMLElement | undefined
  /** Run follow-up actions after the menu releases keyboard focus. */
  onAfterClose?: () => void
}

/**
 * ui-sdk's context menu: a right-click, long press or Shift+F10 opens it at the pointer.
 * Items marked `quick` leave the list for an icon bar under the optional header.
 */
export function ContextMenu(props: ContextMenuProps) {
  const container = usePopupContainer()
  const [contentElement, setContentElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const [internalOpen, setInternalOpen] = createSignal(false, { ownedWrite: true })
  let trigger: HTMLElement | undefined
  const open = () => !props.disabled && (props.open ?? internalOpen())
  return (
    <UiMenu
      container={container()}
      open={open()}
      onOpenChange={next => {
        if (props.open === undefined) setInternalOpen(next)
        props.onOpenChange?.(next)
      }}
      onOpenChangeComplete={next => {
        if (next) return
        // Follow-up actions run once focus is back where the menu was opened.
        const active = document.activeElement
        if (!active || active === document.body || contentElement()?.contains(active))
          (props.returnFocus?.() ?? trigger)?.focus({ preventScroll: true })
        queueMicrotask(() => props.onAfterClose?.())
      }}
    >
      <MenuContextTrigger
        ref={(element: HTMLElement) => {
          trigger = element
        }}
        disabled={props.disabled}
        class={classes(o.contextTrigger, props.triggerClass)}
        tabindex={props.disabled ? undefined : (props.triggerTabIndex ?? 0)}
        role="group"
        aria-label={props.ariaLabel}
        data-menu-disabled={props.disabled ? '' : undefined}
      >
        {props.children}
      </MenuContextTrigger>
      <OverlayMountContext value={contentElement}>
        <MenuContent
          ref={setContentElement}
          collisionPadding={8}
          class={`${o.menuContent} ${props.class ?? ''}`}
          data-size={props.size ?? 'sm'}
          data-density={props.density ?? 'default'}
          aria-label={props.ariaLabel}
          finalFocus={
            untrack(() => props.returnFocus) ? () => props.returnFocus?.() ?? null : undefined
          }
        >
          <MenuBody
            header={props.header}
            groups={props.groups}
            size={props.size}
            density={props.density}
            onSelect={props.onSelect}
          />
        </MenuContent>
      </OverlayMountContext>
    </UiMenu>
  )
}

type MenuDispatch = (path: readonly string[], item: MenuItem, run: () => void) => void

/** A menu's contents: the optional header and icon bar of `quick` items, then the list. */
export function MenuBody(props: {
  header?: MenuHeader
  groups: readonly (readonly MenuItem[])[]
  /** A name above each listed group, by its index in `groups`. */
  labels?: readonly (string | undefined)[]
  size?: Size
  density?: MenuDensity
  onSelect?: (id: string) => void
  dispatch?: MenuDispatch
}) {
  const quick = createMemo(() => props.groups.flatMap(group => group.filter(item => item.quick)))
  const listed = createMemo(() => props.groups.map(group => group.filter(item => !item.quick)))
  const hasList = () => listed().some(group => group.length)
  return (
    <>
      <Show when={props.header || quick().length}>
        <UiMenuGroup class={o.menuQuickGroup} aria-label={props.header?.title ?? 'Quick actions'}>
          <Show when={props.header}>{header => <MenuHeaderLabel header={header()} />}</Show>
          <Show when={quick().length}>
            <div class={o.menuQuickBar}>
              <For each={quick()}>
                {item => (
                  <QuickMenuItem item={item} onSelect={props.onSelect} dispatch={props.dispatch} />
                )}
              </For>
            </div>
          </Show>
        </UiMenuGroup>
        <Show when={hasList()}>
          <MenuSeparator class="salp-menu-separator mx-1 my-1 h-px bg-[var(--salp-divider-color)]" />
        </Show>
      </Show>
      <MenuEntries
        groups={listed()}
        labels={props.labels}
        size={props.size}
        density={props.density}
        onSelect={props.onSelect}
        dispatch={props.dispatch}
      />
    </>
  )
}

function MenuHeaderLabel(props: { header: MenuHeader }) {
  return (
    <MenuGroupLabel class={o.menuHeader}>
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
    </MenuGroupLabel>
  )
}

/** An icon-only menu item; its tooltip names it for pointer users. */
function QuickMenuItem(props: {
  item: MenuItem
  onSelect?: (id: string) => void
  dispatch?: MenuDispatch
}) {
  const disabled = () => props.item.disabled || props.item.loading
  return (
    <Tooltip
      content={props.item.label}
      shortcuts={props.item.shortcuts ?? (props.item.shortcut ? [props.item.shortcut] : undefined)}
      placement="top"
      trigger={attributes => (
        <UiMenuItem
          {...(attributes as Omit<JSX.HTMLAttributes<HTMLDivElement>, 'style'>)}
          value={props.item.id}
          label={props.item.label}
          aria-label={props.item.label}
          disabled={disabled()}
          destructive={props.item.danger}
          closeOnSelect={props.item.closeOnSelect ?? true}
          class={o.menuQuickItem}
          data-danger={props.item.danger ? '' : undefined}
          onSelect={() => {
            if (disabled()) return
            const run = () => {
              props.item.onSelect?.()
              props.onSelect?.(props.item.id)
            }
            if (props.dispatch) props.dispatch([props.item.id], props.item, run)
            else run()
          }}
        >
          <Icon name={props.item.iconName ?? 'circle'} size={16} />
        </UiMenuItem>
      )}
    />
  )
}
