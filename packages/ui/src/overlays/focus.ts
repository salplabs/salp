const FOCUSABLE =
  'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]'
const isTabStop = (element: HTMLElement) =>
  element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility()

const tabStops = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isTabStop)

/** Where focus starts in a surface that opened. */
export function firstTabStop(root: HTMLElement): HTMLElement {
  const marked = root.querySelector<HTMLElement>('[autofocus]')
  if (marked && isTabStop(marked)) return marked
  for (const element of root.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (isTabStop(element)) return element
  return root
}

/** Runs `leave` when Tab goes past the first or last stop of a surface. */
export function onTabOut(
  event: KeyboardEvent & { currentTarget: HTMLElement },
  leave: (event: KeyboardEvent, stops: readonly HTMLElement[]) => void
) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const stops = tabStops(event.currentTarget)
  const active = document.activeElement
  const ahead = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING
  // Focus can also be on something that isn't a stop, like a text that was clicked.
  if (stops.some(stop => active && active.compareDocumentPosition(stop) & ahead)) return
  leave(event, stops)
}

/** Keeps Tab inside a modal surface. */
export function keepTabInside(event: KeyboardEvent & { currentTarget: HTMLElement }) {
  onTabOut(event, (event, stops) => {
    event.preventDefault()
    ;(event.shiftKey ? stops.at(-1) : stops[0])?.focus()
  })
}
