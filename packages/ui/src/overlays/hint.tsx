import { isFocusFromKeyboard } from '@ui-sdk/core'
import { Portal } from '@solidjs/web'
import {
  children,
  createEffect,
  createRoot,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import { classes } from '../classes'
import { bindLayer } from '../layer'
import { overlayStyles as o } from '../overlays.styles'
import { Kbd } from '../primitives'
import { placePopup } from './place-popup'
import { placementSide } from './placement'
import type { OverlayPlacement } from './types'

/** Reactive properties, which nothing reads before the hint opens. */
export type HintProps = {
  /** Short title only. Put explanations in visible help or a popover. */
  readonly content: string | undefined
  readonly shortcuts?: readonly string[]
  readonly placement?: OverlayPlacement
  readonly delay?: number
  readonly closeDelay?: number
  readonly disabled?: boolean
  /** Its text is already part of the trigger's name or description. */
  readonly described?: boolean
  readonly class?: string
}

type Hint = { element: Element; props: HintProps }
const HINT = Symbol('hint')
const HINT_ID = 'salp-hint'
/** While a hint is open, or was this long ago, the next one opens at once. */
const WARM_MS = 400

/**
 * All hints share one popup. An element that has a hint only carries a reference to its props, and
 * the document's listeners find it when the pointer or the focus arrives. So a hint costs nothing
 * until someone sees it, however many buttons and rows there are.
 */
const [shown, setShown] = createSignal<Hint | null>(null, { ownedWrite: true })
const [open, setOpen] = createSignal(false, { ownedWrite: true })
/** A popup inside another stays within that one's focus trap, inert boundary and outside presses. */
const [container, setContainer] = createSignal<{ element: Element } | null>(null, {
  ownedWrite: true
})
let popup: HTMLElement | undefined
let current: Hint | null = null
let isOpen = false
let byFocus = false
let closedAt = -Infinity
let pointed: Hint | undefined
let openTimer: ReturnType<typeof setTimeout> | undefined
let closeTimer: ReturnType<typeof setTimeout> | undefined
let listening = false

function hintAt(target: EventTarget | null): Hint | undefined {
  for (let node = target as (Node & { [HINT]?: Hint }) | null; node; node = node.parentNode)
    if (node[HINT]) return node[HINT]
  return undefined
}

function describe(hint: Hint, add: boolean) {
  if (hint.props.described) return
  const others = (hint.element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter(id => id && id !== HINT_ID)
  if (add) others.push(HINT_ID)
  if (others.length) hint.element.setAttribute('aria-describedby', others.join(' '))
  else hint.element.removeAttribute('aria-describedby')
}

function show(hint: Hint, focus: boolean) {
  clearTimeout(openTimer)
  stopClosing()
  const { content, disabled } = hint.props
  if (!hint.element.isConnected || disabled || !content) return
  if (isOpen && current) describe(current, false)
  const element = hint.element.closest('[popover], dialog') ?? document.body
  current = hint
  isOpen = true
  byFocus = focus
  if (untrack(container)?.element !== element || !popup?.isConnected) setContainer({ element })
  setShown(hint)
  setOpen(true)
  describe(hint, true)
  mount()
}

function hide() {
  clearTimeout(openTimer)
  stopClosing()
  if (!isOpen) return
  isOpen = false
  closedAt = performance.now()
  if (current) describe(current, false)
  setOpen(false)
}

/** Closes the open hint, for a surface that opens over its trigger. */
export const closeTooltips = hide

/** Whether a point is on the hint, its trigger or on the way between them. */
function onTheWay(event: PointerEvent) {
  if (!popup || !current) return false
  const from = current.element.getBoundingClientRect()
  const to = popup.getBoundingClientRect()
  return (
    event.clientX >= Math.min(from.left, to.left) &&
    event.clientX <= Math.max(from.right, to.right) &&
    event.clientY >= Math.min(from.top, to.top) &&
    event.clientY <= Math.max(from.bottom, to.bottom)
  )
}
const leaveWay = (event: PointerEvent) => {
  if (!onTheWay(event)) scheduleClose()
}
function stopClosing() {
  clearTimeout(closeTimer)
  document.removeEventListener('pointermove', leaveWay)
}
function scheduleClose() {
  stopClosing()
  closeTimer = setTimeout(hide, current?.props.closeDelay ?? 100)
}

function pointerOver(event: PointerEvent) {
  if (event.pointerType === 'touch') return
  if (popup?.contains(event.target as Node)) return stopClosing()
  const hint = hintAt(event.target)
  if (hint === pointed) return
  pointed = hint
  clearTimeout(openTimer)
  if (hint && isOpen && hint === current) return stopClosing()
  if (hint && !hint.props.disabled) {
    const warm = isOpen || performance.now() - closedAt < WARM_MS
    const delay = warm ? 0 : (hint.props.delay ?? 400)
    if (delay > 0) openTimer = setTimeout(() => show(hint, false), delay)
    else show(hint, false)
  } else if (isOpen && !byFocus) {
    stopClosing()
    if (onTheWay(event)) document.addEventListener('pointermove', leaveWay)
    else scheduleClose()
  }
}
function pointerOut(event: PointerEvent) {
  // The pointer left the window, or the element that it was on is gone.
  if (event.relatedTarget) return
  pointed = undefined
  clearTimeout(openTimer)
  if (isOpen && !byFocus) scheduleClose()
}
function focusIn(event: FocusEvent) {
  const hint = hintAt(event.target)
  if (hint && isFocusFromKeyboard()) show(hint, true)
}
function focusOut(event: FocusEvent) {
  if (isOpen && byFocus && !current?.element.contains(event.relatedTarget as Node | null)) hide()
}
/** Pressing a trigger closes its hint, which would cover what the press changed. */
function press(event: Event) {
  clearTimeout(openTimer)
  if (!popup?.contains(event.target as Node)) hide()
}

function listen() {
  if (listening || typeof document === 'undefined') return
  listening = true
  // ui-sdk starts to follow the input device when it is first asked.
  isFocusFromKeyboard()
  document.addEventListener('pointerover', pointerOver, true)
  document.addEventListener('pointerout', pointerOut, true)
  document.addEventListener('focusin', focusIn, true)
  document.addEventListener('focusout', focusOut, true)
  document.addEventListener('pointerdown', press, true)
  document.addEventListener('click', press, true)
}

let mounted = false
function mount() {
  if (mounted) return
  mounted = true
  createRoot(() => {
    createEffect(
      children(() => <HintPopup />),
      () => {}
    )
  })
}

function HintPopup() {
  createEffect(
    () => {
      const props = shown()?.props
      return !props || props.disabled || !props.content
    },
    gone => {
      if (gone) hide()
    }
  )
  return (
    <Show when={open() && container()} keyed>
      {host => (
        <Portal mount={host.element}>
          <HintBox />
        </Portal>
      )}
    </Show>
  )
}

function HintBox() {
  let element!: HTMLDivElement
  const place = () => {
    const { side, align } = placementSide(current?.props.placement ?? 'bottom')
    if (current) placePopup(element, current.element, { side, align, offset: 6 })
  }
  createEffect(
    () => [shown(), shown()?.props.content, shown()?.props.shortcuts],
    () => {
      element.showPopover()
      place()
    }
  )
  onSettled(() => {
    // Escape closes a hint before what is around it, but in a menu it closes both.
    const release = element.closest('[role="menu"]')
      ? undefined
      : bindLayer(element, { onDismiss: hide })
    document.addEventListener('scroll', place, { capture: true, passive: true })
    return () => {
      release?.()
      document.removeEventListener('scroll', place, { capture: true })
    }
  })
  return (
    <div
      ref={node => {
        element = popup = node
      }}
      popover="manual"
      role="tooltip"
      id={HINT_ID}
      // The hint repeats its trigger's name, so agents act on the trigger alone.
      data-agent-hidden=""
      class={classes(o.tooltip, shown()?.props.class)}
    >
      <span class={o.tooltipText}>{shown()?.props.content}</span>
      <Show when={shown()?.props.shortcuts?.length}>
        <span class={o.tooltipShortcuts} aria-hidden="true">
          <Kbd size="xs" class="salp-menu-kbd" keys={shown()!.props.shortcuts} />
        </span>
      </Show>
    </div>
  )
}

/** Call it in a component's body and pass the result as the `ref` of the element with the hint. */
export function hintRef(props: HintProps) {
  listen()
  let hint: Hint | undefined
  onCleanup(() => {
    if (!hint) return
    if (pointed === hint) {
      pointed = undefined
      clearTimeout(openTimer)
    }
    if (current !== hint) return
    hide()
    current = null
    setShown(null)
  })
  return (element: Element) => {
    hint = { element, props }
    ;(element as { [HINT]?: Hint })[HINT] = hint
  }
}
