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
/** True while `open`, and until the exit animation is over. Closed content stays the same elements. */
export function createExitPresence(
  open: () => boolean,
  duration: number = motionTokens.fast
): () => boolean {
  const [present, setPresent] = createSignal<boolean>(held => open() || held === true)
  createEffect(open, isOpen => {
    if (isOpen || !untrack(present)) return
    if (prefersReducedMotion()) return void setPresent(false)
    const timer = setTimeout(() => setPresent(false), duration)
    return () => clearTimeout(timer)
  })
  return present
}
