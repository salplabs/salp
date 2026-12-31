import { createMemo, createSignal, createUniqueId, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { useMenuGroup, type GroupedMenu } from '../menu-group'
import { Button } from '../primitives'
import { overlayStyles as o } from '../overlays.styles'
import { classes } from '../classes'
import { resolveMenuAction } from './menu-action'
import { afterMenuClose } from './menu-close'
import { MenuEntries } from './menu-entries'
import { MenuPopup, type MenuFocus, type MenuRelease } from './menu-popup'
import { placementSide } from './placement'
import type { MenuItem, MenuProps } from './menu-types'

/** How long a press on a trigger lasts before it can end on an item, in milliseconds. */
const HOLD = 200
/** When a trigger was last pressed. The pointer can hold on to it over the menus of a bar. */
let pressedAt = 0
/** A press that is held and ends on an item chooses it, like in the system's menus. */
const choosesOnRelease: MenuRelease = event =>
  event.pointerType === 'mouse' && event.timeStamp - pressedAt >= HOLD

type TriggerAttributes = JSX.ButtonHTMLAttributes<HTMLButtonElement>

/** A button with a menu; inside a MenuGroup it joins the group's menu bar. */
export function Menu(props: MenuProps) {
  const group = useMenuGroup()
  const id = `salp-menu-${createUniqueId()}`
  const density = () => props.density ?? group?.density() ?? 'default'
  const [internalOpen, setInternalOpen] = createSignal(false)
  const [focus, setFocus] = createSignal<MenuFocus>('menu')
  const [trigger, setTrigger] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  const open = createMemo(() => !props.disabled && (props.open ?? internalOpen()))
  let disposed = false
  let pendingActionPath: readonly string[] | undefined
  /** The press that opened or closed it already; the click that ends it does nothing more. */
  let pressed = false

  const setOpen = (next: boolean, start: MenuFocus = 'menu') =>
    untrack(() => {
      if (next === open() || (next && props.disabled)) return
      if (next) group?.opening(member)
      // The click of a press that ended on an item never came.
      pressed = false
      setFocus(start)
      setInternalOpen(next)
      props.onOpenChange?.(next)
    })
  const member: GroupedMenu = {
    trigger: () => untrack(trigger),
    open: () => untrack(open),
    disabled: () => !!props.disabled,
    setOpen
  }
  onSettled(() => {
    const leave = group?.join(member)
    return () => {
      disposed = true
      pendingActionPath = undefined
      leave?.()
    }
  })
  afterMenuClose(open, member.trigger, () =>
    untrack(() => {
      const path = pendingActionPath
      pendingActionPath = undefined
      if (disposed) return
      if (path && !props.disabled) {
        const item = resolveMenuAction(props.groups, path)
        item?.onSelect?.()
        if (!disposed && item) props.onSelect?.(item.id)
      }
      if (!disposed) props.onAfterClose?.()
    })
  )
  const dispatch = (path: readonly string[], item: MenuItem, run: () => void) => {
    if (
      (group || props.deferSelection !== false) &&
      (item.closeOnSelect ?? item.checked === undefined)
    )
      pendingActionPath = [...path]
    else run()
  }

  const attributes: TriggerAttributes = {
    ref: setTrigger,
    'aria-haspopup': 'menu',
    get id() {
      return `${id}-trigger`
    },
    get role() {
      return group ? 'menuitem' : undefined
    },
    get tabindex() {
      return group ? (group.entry() === trigger() && trigger() ? 0 : -1) : undefined
    },
    get disabled() {
      return !group && props.disabled ? true : undefined
    },
    get 'aria-disabled'() {
      return group && props.disabled ? 'true' : undefined
    },
    get 'aria-expanded'() {
      return open() ? 'true' : 'false'
    },
    get 'aria-controls'() {
      return open() ? id : undefined
    },
    get 'data-density'() {
      return density()
    },
    get class() {
      return props.triggerClass
    },
    // A menu opens with the press, like the system's own.
    onPointerDown(event) {
      const opens = event.button === 0 && event.pointerType === 'mouse' && !event.ctrlKey
      if (opens) {
        pressedAt = event.timeStamp
        setOpen(!untrack(open))
      }
      pressed = opens
    },
    onClick(event) {
      if (pressed) pressed = false
      else setOpen(!untrack(open), event.detail ? 'menu' : 'first')
    },
    onKeyDown(event) {
      if (event.defaultPrevented) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setOpen(true, event.key === 'ArrowUp' ? 'last' : 'first')
      } else if (event.key === 'Enter' || event.key === ' ') pressed = false
    },
    onPointerEnter(event) {
      if (event.pointerType === 'mouse') group?.hover(member)
    }
  }
  return (
    <>
      {props.renderTrigger ? (
        props.renderTrigger(attributes)
      ) : (
        <Button
          {...attributes}
          disabled={props.disabled}
          focusableWhenDisabled={!!group}
          variant="ghost"
          size="md"
          class={classes(o.menuTrigger, props.triggerClass)}
          aria-label={props.ariaLabel}
        >
          {props.trigger ?? props.label}
        </Button>
      )}
      <Show when={open() && trigger()}>
        <MenuPopup
          id={id}
          anchor={() => trigger()!}
          placement={{ ...placementSide(props.placement ?? 'bottom-start'), offset: 4 }}
          focus={focus()}
          labelledBy={`${id}-trigger`}
          class={props.class}
          size={props.size}
          density={density()}
          onSelect={props.onSelect}
          dispatch={dispatch}
          choosesOnRelease={choosesOnRelease}
          owner={target => (group?.contains(target) ?? trigger()?.contains(target)) || false}
          onClose={() => setOpen(false)}
          onStep={group ? direction => group.step(member, direction) : undefined}
        >
          <MenuEntries groups={props.groups} />
        </MenuPopup>
      </Show>
    </>
  )
}

export const DropdownMenu = Menu
