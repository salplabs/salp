export type MorphOrigin =
  | 'top-start'
  | 'top-center'
  | 'bottom-start'
  | 'bottom-center'
  | (() => HTMLElement | DOMRect | null | undefined)

/** Origins choose a nearby vertical entry edge, never a flight path to the trigger. */
export function morphOriginFrame(element: HTMLElement, origin: MorphOrigin = 'top-start') {
  let below = origin === 'bottom-center' || origin === 'bottom-start'
  if (typeof origin === 'function') {
    const target = origin()
    if (target) {
      const from = 'getBoundingClientRect' in target ? target.getBoundingClientRect() : target
      const bounds = element.getBoundingClientRect()
      below = from.y + from.height / 2 > bounds.y + bounds.height / 2
    }
  }
  return {
    transform: `translate(0px, ${below ? 8 : -8}px) scale(0.96)`,
    anchor: below ? 'bottom center' : 'top center'
  }
}

export function morphOriginTransform(element: HTMLElement, origin: MorphOrigin = 'top-start') {
  return morphOriginFrame(element, origin).transform
}
