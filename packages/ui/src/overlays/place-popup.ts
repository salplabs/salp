import type { placementSide } from './placement'

/** What a popup is beside: an element, a point, or what something draws, which may move. */
export type PopupAnchor =
  | Element
  | { x: number; y: number }
  | { getBoundingClientRect(): { x: number; y: number; width: number; height: number } }
export type PopupPlacement = ReturnType<typeof placementSide> & { offset: number }

const EDGE = 8
const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const

const boxOf = (anchor: PopupAnchor) => {
  // At a point there is no side to keep clear, so the popup slides instead.
  const point = !('getBoundingClientRect' in anchor)
  const { x, y, width, height } = point
    ? { x: anchor.x, y: anchor.y, width: 0, height: 0 }
    : anchor.getBoundingClientRect()
  return { point, left: x, right: x + width, top: y, bottom: y + height, width }
}
type Box = ReturnType<typeof boxOf>

/** What is between the anchor and the edge of the window. */
const roomAround = (box: Box, offset: number) => ({
  top: box.top - offset - EDGE,
  bottom: window.innerHeight - box.bottom - offset - EDGE,
  left: box.left - offset - EDGE,
  right: window.innerWidth - box.right - offset - EDGE
})
const isVertical = (side: PopupPlacement['side']) => side === 'top' || side === 'bottom'
const heightAt = (box: Box, side: PopupPlacement['side'], offset: number) =>
  Math.max(
    0,
    isVertical(side) && !box.point ? roomAround(box, offset)[side] : window.innerHeight - 2 * EDGE
  )

/**
 * Tells the styles of a popup what room it has. Everything inside inherits these, so a change
 * restyles all of it: before the popup shows for the first time that costs nothing.
 */
function limitPopup({ style }: HTMLElement, box: Box, available: number) {
  const limits = {
    '--anchor-width': `${box.width}px`,
    '--available-width': `${window.innerWidth - 2 * EDGE}px`,
    '--available-height': `${available}px`
  }
  for (const [name, value] of Object.entries(limits))
    if (style.getPropertyValue(name) !== value) style.setProperty(name, value)
}

/**
 * Puts a fixed popup beside its anchor: on the other side when there is more room, and always
 * within the window. Reads the layout once, so call it when the popup is complete.
 */
export function placePopup(
  popup: HTMLElement,
  anchor: PopupAnchor,
  placement: PopupPlacement,
  from = boxOf(anchor)
) {
  const { point } = from
  const view = { width: window.innerWidth, height: window.innerHeight }
  const rtl = getComputedStyle(popup).direction === 'rtl'
  const vertical = isVertical(placement.side)
  // Its size without the scale of an opening animation.
  const width = Math.min(popup.offsetWidth, view.width - 2 * EDGE)
  const height = popup.offsetHeight
  const { offset } = placement
  const room = roomAround(from, offset)
  let side = placement.side
  if (!vertical && rtl) side = OPPOSITE[side]
  const needed = vertical ? height : width
  // A popup as tall as its limit may want more, and its height is rounded.
  if (!point && room[side] - 1 < needed && room[OPPOSITE[side]] > room[side]) side = OPPOSITE[side]
  const available = heightAt(from, side, offset)
  const shown = Math.min(height, available)
  const align = (start: number, end: number, size: number, mirrored: boolean) =>
    placement.align === 'center'
      ? (start + end - size) / 2
      : (placement.align === 'start') !== mirrored
        ? start
        : end - size
  const clamp = (value: number, size: number, limit: number) =>
    Math.max(EDGE, Math.min(value, limit - size - EDGE))
  const left = vertical
    ? align(from.left, from.right, width, rtl)
    : side === 'right'
      ? from.right + offset
      : from.left - offset - width
  const top = vertical
    ? side === 'bottom'
      ? from.bottom + offset
      : from.top - offset - shown
    : align(from.top, from.bottom, shown, false)
  const x = clamp(left, width, view.width)
  const y = clamp(top, shown, view.height)
  limitPopup(popup, from, available)
  const { style } = popup
  style.left = `${x}px`
  style.top = `${y}px`
  // It opens out of its anchor.
  style.transformOrigin = `${Math.round((from.left + from.right) / 2 - x)}px ${Math.round((from.top + from.bottom) / 2 - y)}px`
}

/** Shows a popup in the top layer and keeps it beside its anchor. Returns what ends that. */
export function openPopup(
  popup: HTMLElement,
  anchor: () => PopupAnchor | undefined,
  placement: () => PopupPlacement
) {
  const place = (box?: Box) => {
    const beside = anchor()
    if (beside && popup.isConnected) placePopup(popup, beside, placement(), box)
  }
  const beside = anchor()
  const box = beside && boxOf(beside)
  if (box) {
    const { side, offset } = placement()
    // The larger side, or it would always fit the preferred one.
    limitPopup(
      popup,
      box,
      Math.max(heightAt(box, side, offset), heightAt(box, OPPOSITE[side], offset))
    )
  }
  // A hint moves between triggers while it is open, which older WebKit rejects.
  if (!popup.matches(':popover-open')) popup.showPopover()
  place(box)
  let frame = 0
  // What moves the anchor also moves the page in the same frame.
  const follow = (event: Event) => {
    if (event.target instanceof Node && popup.contains(event.target)) return
    frame ||= requestAnimationFrame(() => {
      frame = 0
      place()
    })
  }
  const events = ['resize', 'scroll']
  // Something drawn, like a key on a timeline, moves without a scroll event.
  if (beside && !(beside instanceof Element)) events.push('pointermove', 'wheel', 'keydown')
  for (const type of events) window.addEventListener(type, follow, { capture: true, passive: true })
  // Contents that arrive later can need the other side.
  let first = true
  const observer = new ResizeObserver(() => {
    if (first) first = false
    else place()
  })
  observer.observe(popup)
  return () => {
    observer.disconnect()
    cancelAnimationFrame(frame)
    for (const type of events) window.removeEventListener(type, follow, { capture: true })
  }
}
