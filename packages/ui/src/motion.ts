import { createEffect, createSignal, untrack } from 'solid-js'

export const motionTokens = {
  fast: 100,
  normal: 160,
  slow: 220,
  ease: 'cubic-bezier(0.2, 0, 0, 1)'
} as const
/** `data-salp-motion="reduce" | "full"` on the root element overrides the operating-system preference. */
export function prefersReducedMotion(): boolean {
  const override =
    typeof document === 'undefined' ? undefined : document.documentElement.dataset.salpMotion
  if (override === 'reduce') return true
  if (override === 'full') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}
/** True while `open`, then through the exit animation. Feed it to a headless `forceMount` so closed content can play its `data-closed` exit. */
export function createExitPresence(
  open: () => boolean,
  duration: number = motionTokens.fast
): () => boolean {
  const [exiting, setExiting] = createSignal(false, { ownedWrite: true })
  let previous = untrack(open)
  createEffect(open, isOpen => {
    const closing = previous && !isOpen
    previous = isOpen
    if (!closing || prefersReducedMotion()) {
      setExiting(false)
      return
    }
    setExiting(true)
    const timer = setTimeout(() => setExiting(false), duration)
    return () => clearTimeout(timer)
  })
  return () => open() || exiting()
}
