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

/** The open modal surfaces, the topmost last. */
const modals: HTMLElement[] = []

/** Keeps Tab inside a modal surface while it is the topmost one. Returns what ends that. */
export function keepTabInside(surface: HTMLElement) {
  // The page gets the key, not the surface, when what had the focus was disabled or removed.
  if (!modals.length) window.addEventListener('keydown', keepInTopModal)
  modals.push(surface)
  return () => {
    modals.splice(modals.indexOf(surface), 1)
    if (!modals.length) window.removeEventListener('keydown', keepInTopModal)
  }
}

function keepInTopModal(event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const surface = modals.at(-1)!
  const isInside = () => surface.contains(document.activeElement)
  // Something above the surface, like a toast, can have the focus too.
  const isBeneath = () => !isInside() && !document.activeElement?.closest('[popover]')
  const enter = () => {
    const stops = tabStops(surface)
    ;((event.shiftKey ? stops.at(-1) : stops[0]) ?? surface).focus()
  }
  if (isBeneath() || (isInside() && !hasNextStop(event, tabStops(surface)))) {
    event.preventDefault()
    enter()
  }
  // Safari's Tab skips buttons, so it can leave although there are more stops.
  else
    setTimeout(() => {
      if (modals.at(-1) === surface && isBeneath()) enter()
    })
}
