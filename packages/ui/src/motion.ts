import { createEffect, createSignal, untrack } from 'solid-js'
import { animate } from 'motion/mini'

export const motionTokens = {
  fast: 100,
  normal: 160,
  slow: 220,
  ease: 'cubic-bezier(0.2, 0, 0, 1)'
} as const
export type MotionPreset = 'fade-in' | 'fade-out' | 'popover-in' | 'popover-out'
/** `finished` settles after completion or cancellation; cancellation is idempotent. */
export type MotionHandle = { finished: Promise<void>; cancel(): void }
/** `data-salp-motion="reduce" | "full"` on the root element overrides the operating-system preference. */
export function prefersReducedMotion(): boolean {
  const override =
    typeof document === 'undefined' ? undefined : document.documentElement.dataset.salpMotion
  if (override === 'reduce') return true
  if (override === 'full') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}
/** The caller owns this handle and cancels it when its view closes or changes. */
export function animateElement(
  element: HTMLElement,
  preset: MotionPreset,
  reduced = prefersReducedMotion()
): MotionHandle {
  const entering = preset.endsWith('-in')
  const popover = preset.startsWith('popover')
  const finalOpacity = entering ? '1' : '0'
  const finalTransform = entering ? 'none' : 'translateY(4px) scale(0.98)'
  if (reduced || typeof element.animate !== 'function') {
    element.style.opacity = finalOpacity
    if (popover) element.style.transform = finalTransform
    return { finished: Promise.resolve(), cancel() {} }
  }
  const animation = animate(
    element,
    {
      opacity: entering ? [0, 1] : [1, 0],
      ...(popover
        ? {
            transform: entering ? ['translateY(4px) scale(0.98)', 'none'] : ['none', finalTransform]
          }
        : {})
    },
    { duration: (entering ? motionTokens.normal : motionTokens.fast) / 1000, ease: [0.2, 0, 0, 1] }
  )
  let settle!: () => void
  let cancelled = false
  const finished = new Promise<void>(resolve => {
    settle = resolve
  })
  // Motion's cancelled playback thenable may remain pending. The owned handle
  // always settles so callers can release work waiting on an exit transition.
  Promise.resolve(animation).then(settle, settle)
  return {
    finished,
    cancel() {
      if (!cancelled) {
        cancelled = true
        animation.cancel()
        settle()
      }
    }
  }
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
