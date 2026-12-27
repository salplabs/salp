/** Scroll progress, shared by the landing page and the scenes in guides. */

export const clamp = (value: number) => Math.max(0, Math.min(1, value))
export const mix = (from: number, to: number, amount: number) => from + (to - from) * amount
export const ease = (value: number) => value * value * (3 - 2 * value)

/**
 * How far a page has scrolled, counted in steps: 1.5 is halfway through the second.
 * `starts` are the scroll positions where steps begin and `end` is where the last one
 * finishes, so steps of any length keep their timing.
 */
export function stepProgress(starts: readonly number[], end: number, passed: number): number {
  const step = Math.max(
    0,
    starts.findLastIndex(start => start <= passed)
  )
  const start = starts[step]!
  return step + clamp((passed - start) / ((starts[step + 1] ?? end) - start))
}

/** Calls `frame` with the seconds since the last one, but only while an element is on screen. */
export function whileVisible(
  elements: readonly Element[],
  frame: (delta: number, clock: number) => void,
  rest: () => void
) {
  const visible = new Set<Element>()
  let request = 0
  let before = 0
  let clock = 0
  const tick = (now: number) => {
    request = requestAnimationFrame(tick)
    const delta = Math.max(0, Math.min(0.05, (now - before) / 1000))
    before = now
    clock += delta
    frame(delta, clock)
  }
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries)
      if (isIntersecting) visible.add(target)
      else visible.delete(target)
    if (visible.size && !request) {
      before = performance.now()
      request = requestAnimationFrame(tick)
    } else if (!visible.size && request) {
      cancelAnimationFrame(request)
      request = 0
      rest()
    }
  })
  for (const element of elements) observer.observe(element)
}
