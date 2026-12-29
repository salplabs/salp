import type { placementSide } from './placement'

export type PopupAnchor = Element | { x: number; y: number }
export type PopupPlacement = ReturnType<typeof placementSide> & { offset: number }

const EDGE = 8
const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' } as const

/**
 * Puts a fixed popup beside its anchor: on the other side when there is more room, and always
 * within the window. Reads the layout once, so call it when the popup is complete.
 */
export function placePopup(popup: HTMLElement, anchor: PopupAnchor, placement: PopupPlacement) {
  const from =
    anchor instanceof Element
      ? anchor.getBoundingClientRect()
      : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y, width: 0, height: 0 }
  const view = { width: window.innerWidth, height: window.innerHeight }
  const rtl = getComputedStyle(popup).direction === 'rtl'
  const vertical = placement.side === 'top' || placement.side === 'bottom'
  // Its size without the scale of an opening animation.
  const width = Math.min(popup.offsetWidth, view.width - 2 * EDGE)
  const height = popup.offsetHeight
  const { offset } = placement
  const room = {
    top: from.top - offset - EDGE,
    bottom: view.height - from.bottom - offset - EDGE,
    left: from.left - offset - EDGE,
    right: view.width - from.right - offset - EDGE
  }
  let side = placement.side
  if (!vertical && rtl) side = OPPOSITE[side]
  const needed = vertical ? height : width
  // At a point there is no side to keep clear, so the popup slides instead.
  const point = !(anchor instanceof Element)
  if (!point && room[side] < needed && room[OPPOSITE[side]] > room[side]) side = OPPOSITE[side]
  const available = Math.max(0, vertical && !point ? room[side] : view.height - 2 * EDGE)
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
  const { style } = popup
  style.left = `${x}px`
  style.top = `${y}px`
  style.setProperty('--anchor-width', `${from.width}px`)
  style.setProperty('--available-width', `${view.width - 2 * EDGE}px`)
  style.setProperty('--available-height', `${available}px`)
  // It opens out of its anchor.
  style.setProperty(
    '--transform-origin',
    `${Math.round((from.left + from.right) / 2 - x)}px ${Math.round((from.top + from.bottom) / 2 - y)}px`
  )
}
