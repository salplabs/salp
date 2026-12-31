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

/** Whether Tab has another stop to go to in a surface. */
function hasNextStop(event: KeyboardEvent, stops: readonly HTMLElement[]) {
  const active = document.activeElement
  const ahead = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING
  // Focus can also be on something that isn't a stop, like a text that was clicked.
  return stops.some(stop => active && active.compareDocumentPosition(stop) & ahead)
}

/** Runs `leave` when Tab goes past the first or last stop of a surface. */
export function onTabOut(event: KeyboardEvent & { currentTarget: HTMLElement }, leave: () => void) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  if (!hasNextStop(event, tabStops(event.currentTarget))) leave()
}

/** The open dialogs and popovers, the topmost last. */
const surfaces: { element: HTMLElement; modal: boolean }[] = []

/** Keeps Tab in the topmost modal surface and what is above it. Returns what ends that. */
export function trackSurface(element: HTMLElement, modal: boolean) {
  // The page gets the key, not the surface, when what had the focus was disabled or removed.
  if (!surfaces.length) window.addEventListener('keydown', keepInTopModal)
  const surface = { element, modal }
  surfaces.push(surface)
  return () => {
    surfaces.splice(surfaces.indexOf(surface), 1)
    if (!surfaces.length) window.removeEventListener('keydown', keepInTopModal)
  }
}

function keepInTopModal(event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const index = surfaces.map(surface => surface.modal).lastIndexOf(true)
  if (index < 0) return
  const modal = surfaces[index]!
  const isBeneath = () => {
    const active = document.activeElement
    // Toasts are above everything.
    if (active?.closest('[data-slot="toast"]')) return false
    return !surfaces.slice(index).some(({ element }) => element.contains(active))
  }
  const isAtEnd = () =>
    modal.element.contains(document.activeElement) && !hasNextStop(event, tabStops(modal.element))
  const enter = () => {
    const stops = tabStops(modal.element)
    ;((event.shiftKey ? stops.at(-1) : stops[0]) ?? modal.element).focus()
  }
  if (isBeneath() || isAtEnd()) {
    event.preventDefault()
    enter()
  }
  // Safari's Tab skips buttons, so it can leave although there are more stops.
  else
    setTimeout(() => {
      if (surfaces[index] === modal && isBeneath()) enter()
    })
}
