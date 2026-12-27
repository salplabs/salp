import { prefersReducedMotion } from '../motion'

/** Floating content must have two stable placed frames before its interaction-origin animation starts. */
export function waitForMorphPosition(element: HTMLElement, ready: () => void) {
  let frame: number | undefined
  let previous: DOMRect | undefined
  let cancelled = false
  const initial = element.getBoundingClientRect()
  if (
    prefersReducedMotion() ||
    typeof element.animate !== 'function' ||
    initial.width === 0 ||
    initial.height === 0
  ) {
    ready()
    return () => {}
  }
  const sample = () => {
    frame = undefined
    if (cancelled || !element.isConnected) return
    const bounds = element.getBoundingClientRect()
    if (
      bounds.width > 0 &&
      bounds.height > 0 &&
      previous &&
      (['x', 'y', 'width', 'height'] as const).every(
        key => Math.abs(bounds[key] - previous![key]) < 0.5
      )
    ) {
      ready()
      return
    }
    previous = bounds
    frame = requestAnimationFrame(sample)
  }
  frame = requestAnimationFrame(sample)
  return () => {
    cancelled = true
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
